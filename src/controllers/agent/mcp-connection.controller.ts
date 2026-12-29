import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Response } from 'express';
import { Repository } from 'typeorm';
import { AccessControlService } from '../../access/access-control.service';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { comparableUserId } from '../../config/user-id-column';
import { ApiToken } from '../../entities/api-token.entity';
import { EscalatedAgentGuard } from '../../guards/escalated-route.guard';
import { McpSettings, MCP_TOKEN_NAME_PREFIX } from '../../mcp/mcp-settings';
import { ApiTokenService, MCP_TOKEN_KIND } from '../../services/api-token.service';
import { back, inertia } from '../../ui/inertia';
import { BrowserFormGuard, EscalatedUi, UiValidationException } from '../../ui/inertia.interceptor';
import { isInertiaRequest, wantsPage } from '../../ui/request';
import { routeUrl } from '../../ui/routes';

export const MCP_TOKEN_NAME_MAX = 64;

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * "Connect an AI assistant": the agent's own MCP tokens (docs/mcp.md).
 *
 * Creating one answers JSON with the plain-text token, once: it is never
 * stored or shown again (only its hash is kept). The tokens are API tokens of
 * kind `mcp` with the `agent` ability, named "MCP: <name>", and work only on
 * the MCP endpoint. Every route answers 404 while MCP is off.
 */
@UseGuards(EscalatedAgentGuard, BrowserFormGuard)
@EscalatedUi()
@Controller('escalated/agent/ai-assistants')
export class McpConnectionController {
  constructor(
    private readonly settings: McpSettings,
    private readonly tokens: ApiTokenService,
    private readonly access: AccessControlService,
    @InjectRepository(ApiToken) private readonly repo: Repository<ApiToken>,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  @Get()
  async index(@Req() req: any) {
    await this.requireEnabled();
    const props = {
      mcp_url: this.settings.endpointUrl(req),
      tokens: (await this.own(req)).map((token) => this.present(token)),
      create_url: routeUrl('escalated.agent.mcp.tokens.store'),
      revoke_url_template: routeUrl('escalated.agent.mcp.tokens.destroy', { token: '__ID__' }),
      settings: {
        allow_customer_replies: await this.settings.allowCustomerReplies(),
        allow_ticket_updates: await this.settings.allowTicketUpdates(),
      },
    };
    return wantsPage(this.options, req)
      ? inertia('Escalated/Agent/ConnectAiAssistant', props)
      : props;
  }

  @Post('tokens')
  async store(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    await this.requireEnabled();
    const raw = body && typeof body === 'object' ? body.name : undefined;
    const name = typeof raw === 'string' ? raw.trim() : raw;
    if (name === undefined || name === null || name === '') {
      throw new UiValidationException({ name: 'The name field is required.' });
    }
    if (typeof name !== 'string') {
      throw new UiValidationException({ name: 'The name field must be a string.' });
    }
    if (Array.from(name).length > MCP_TOKEN_NAME_MAX) {
      throw new UiValidationException({
        name: `The name field must not be greater than ${MCP_TOKEN_NAME_MAX} characters.`,
      });
    }

    const { token, plainTextToken } = await this.tokens.create({
      name: `${MCP_TOKEN_NAME_PREFIX}${name}`,
      userId: this.access.userId(req) as any,
      abilities: ['agent'],
      kind: MCP_TOKEN_KIND,
    });
    res.status(201);
    res.setHeader('Cache-Control', 'no-store');
    return {
      token: this.present(token),
      plain_text_token: plainTextToken,
      mcp_url: this.settings.endpointUrl(req),
    };
  }

  /** Another user's token, or one that is not an MCP token, is a 404. */
  @Delete('tokens/:token')
  async destroy(@Param('token') param: string, @Req() req: any) {
    await this.requireEnabled();
    const id = /^\d+$/.test(String(param)) ? Number(param) : NaN;
    const token = Number.isFinite(id)
      ? (await this.own(req)).find((candidate) => candidate.id === id)
      : undefined;
    if (!token) throw new NotFoundException();
    await this.repo.delete(token.id);
    if (wantsPage(this.options, req) || isInertiaRequest(req)) {
      return back(routeUrl('escalated.agent.mcp.index'), { success: 'Token revoked.' });
    }
    return { message: 'Token revoked.' };
  }

  private async requireEnabled(): Promise<void> {
    if (!(await this.settings.enabled())) throw new NotFoundException();
  }

  private async own(req: any): Promise<ApiToken[]> {
    const userId = this.access.userId(req);
    if (userId === null || userId === undefined) return [];
    return this.repo.find({
      where: { userId: comparableUserId(userId), kind: MCP_TOKEN_KIND },
      order: { createdAt: 'DESC', id: 'DESC' },
    });
  }

  private present(token: ApiToken) {
    return {
      id: token.id,
      name: token.name.startsWith(MCP_TOKEN_NAME_PREFIX)
        ? token.name.slice(MCP_TOKEN_NAME_PREFIX.length)
        : token.name,
      created_at: iso(token.createdAt),
      last_used_at: iso(token.lastUsedAt),
      expires_at: iso(token.expiresAt),
    };
  }
}
