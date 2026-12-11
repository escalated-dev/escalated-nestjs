import {
  All,
  Controller,
  ForbiddenException,
  Inject,
  Logger,
  Optional,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';
import { TicketAccess } from '../config/ticket-access';
import { ApiTokenAbility, ApiTokenGuard, McpEndpoint } from '../guards/api-token.guard';
import { JsonRpcError } from './json-rpc';
import { McpEndpointGuard, McpUnauthorizedFilter } from './mcp-endpoint.guard';
import { McpServer, MCP_PROTOCOL_VERSIONS, supportsProtocolVersion } from './mcp-server';
import { McpSettings } from './mcp-settings';

type Id = string | number | null;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The MCP endpoint (docs/mcp.md): Streamable HTTP, stateless, one JSON-RPC
 * 2.0 message per POST and one JSON answer (no SSE stream, no session id).
 * GET and DELETE answer 405, as the transport allows for a server that offers
 * neither a server-to-client stream nor sessions.
 *
 * Notifications and client responses are accepted with 202 and no body. A
 * body that is not a JSON-RPC 2.0 message, or a batch (the 2025-06-18
 * transport sends one message per POST), answers 400 with a JSON-RPC error.
 * Method errors (unknown method or tool, bad params) answer 200 with the
 * error in the body, as JSON-RPC does.
 *
 * Off by default (404). Needs an agent's API token with the `agent` ability;
 * the tokens agents make on the "AI assistants" page work only here.
 */
@Controller('escalated/api/v1/mcp')
@UseFilters(McpUnauthorizedFilter)
@UseGuards(McpEndpointGuard, ApiTokenGuard)
@ApiTokenAbility('agent')
@McpEndpoint()
export class McpController {
  private readonly logger = new Logger('EscalatedMcp');

  constructor(
    private readonly server: McpServer,
    private readonly settings: McpSettings,
    @Optional() private readonly ticketAccess?: TicketAccess,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  @All()
  async handle(@Req() req: any, @Res() res: Response): Promise<void> {
    if (String(req.method).toUpperCase() !== 'POST') {
      res.status(405).setHeader('Allow', 'POST');
      res.end();
      return;
    }

    await this.requireAgent(req.apiUserId);

    const message = this.message(req.body);
    if (message === undefined) {
      this.error(
        res,
        null,
        new JsonRpcError(JsonRpcError.PARSE_ERROR, 'Parse error: the body is not valid JSON.'),
        400,
      );
      return;
    }
    if (!isObject(message) || Object.keys(message).length === 0) {
      const batch = Array.isArray(message) && message.length > 0;
      this.error(
        res,
        null,
        new JsonRpcError(
          JsonRpcError.INVALID_REQUEST,
          batch
            ? 'Batch requests are not supported: send one JSON-RPC message per request.'
            : 'Invalid Request: expected a JSON-RPC 2.0 message object.',
        ),
        400,
      );
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const rawId = message.id;
    const validId =
      typeof rawId === 'string' || (typeof rawId === 'number' && Number.isInteger(rawId));
    const id: Id = validId ? (rawId as string | number) : null;
    if (message.jsonrpc !== '2.0' || (hasId && !validId)) {
      this.error(
        res,
        id,
        new JsonRpcError(
          JsonRpcError.INVALID_REQUEST,
          'Invalid Request: expected "jsonrpc": "2.0" and a string or number id.',
        ),
        400,
      );
      return;
    }

    const method = message.method;
    if (method === undefined || method === null) {
      // A client's response to a server request. This server sends none, so
      // there is nothing to match it to: accept and drop it.
      if (hasId && ('result' in message || 'error' in message)) {
        res.status(202).end();
        return;
      }
      this.error(
        res,
        id,
        new JsonRpcError(JsonRpcError.INVALID_REQUEST, 'Invalid Request: no method.'),
        400,
      );
      return;
    }
    if (typeof method !== 'string' || method === '') {
      this.error(
        res,
        id,
        new JsonRpcError(JsonRpcError.INVALID_REQUEST, 'Invalid Request: method must be a string.'),
        400,
      );
      return;
    }

    // A notification (no id): notifications/initialized, cancelled, ...
    if (!hasId) {
      res.status(202).end();
      return;
    }

    const version = req.headers?.['mcp-protocol-version'];
    if (
      method !== 'initialize' &&
      typeof version === 'string' &&
      !supportsProtocolVersion(version)
    ) {
      this.error(
        res,
        id,
        new JsonRpcError(
          JsonRpcError.INVALID_REQUEST,
          `Unsupported MCP-Protocol-Version: ${version}.`,
          {
            supported: MCP_PROTOCOL_VERSIONS,
          },
        ),
        400,
      );
      return;
    }

    const params = message.params ?? {};
    if (!isObject(params)) {
      this.error(
        res,
        id,
        new JsonRpcError(JsonRpcError.INVALID_PARAMS, 'Invalid params: params must be an object.'),
      );
      return;
    }

    try {
      const result = await this.server.call(method, params, {
        userId: req.apiUserId,
        origin: this.settings.origin(req),
      });
      res.status(200).json({ jsonrpc: '2.0', id, result });
    } catch (error) {
      if (error instanceof JsonRpcError) {
        this.error(res, id, error);
        return;
      }
      this.logger.error(
        `MCP ${method} failed: ${(error as Error)?.message}`,
        (error as Error)?.stack,
      );
      this.error(res, id, new JsonRpcError(JsonRpcError.INTERNAL_ERROR, 'Internal error.'));
    }
  }

  /**
   * With `ticketAccess.resolveUser` configured, the token's owner must still
   * be an agent: someone who lost agent access cannot keep using a token they
   * made earlier. Without it, the host's agentGuard on the "AI assistants"
   * page decided who could make a token.
   */
  private async requireAgent(userId: unknown): Promise<void> {
    if (!this.options.ticketAccess?.resolveUser || !this.ticketAccess) return;
    const actor = await this.ticketAccess.resolveUser(userId as any).catch(() => null);
    if (!actor?.isAgent && !actor?.isAdmin) {
      throw new ForbiddenException('User no longer has agent access.');
    }
  }

  /** The parsed JSON body; undefined when it cannot be read as JSON. */
  private message(body: unknown): unknown {
    if (Buffer.isBuffer(body)) body = body.toString('utf8');
    if (typeof body === 'string') {
      try {
        return JSON.parse(body);
      } catch {
        return undefined;
      }
    }
    return body ?? {};
  }

  private error(res: Response, id: Id, error: JsonRpcError, status = 200): void {
    res.status(status).json({ jsonrpc: '2.0', id, error: error.toError() });
  }
}
