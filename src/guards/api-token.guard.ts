import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TicketAccess } from '../config/ticket-access';
import { ApiToken } from '../entities/api-token.entity';
import { hashApiToken, MCP_TOKEN_KIND, tokenHasAbility } from '../services/api-token.service';
import {
  ESCALATED_REQUESTED_GROUP,
  EscalatedAdminGuard,
  EscalatedAgentGuard,
} from './escalated-route.guard';

export const API_TOKEN_ABILITY_KEY = 'escalated:apiTokenAbility';

/**
 * Names the ability an API token needs for a host route or controller
 * (`agent`, `admin`, or any ability the host issues). Escalated's own admin
 * and agent routes need no decorator: they require `admin` and `agent`.
 */
export const ApiTokenAbility = (ability: string) => SetMetadata(API_TOKEN_ABILITY_KEY, ability);

export const MCP_ENDPOINT_KEY = 'escalated:mcpEndpoint';

/**
 * Marks the MCP endpoint, the one route that accepts the tokens agents make
 * on the "AI assistants" page (kind `mcp`). Every other route refuses them.
 */
export const McpEndpoint = () => SetMetadata(MCP_ENDPOINT_KEY, true);

/**
 * Authenticates a request by its `Authorization: Bearer <token>` API token and
 * enforces the token's abilities, as escalated-laravel's AuthenticateApiToken:
 * admin routes need `admin`, agent routes need `agent`, `*` grants every
 * ability, and a token without the needed ability is refused with 403.
 *
 * The needed ability comes from `@ApiTokenAbility()`, else from the Escalated
 * route group the guard is checking for (`adminGuard` / `agentGuard`), else
 * from an Escalated admin/agent group guard on the route. Customer routes and
 * host routes that name none need no ability.
 */
@Injectable()
export class ApiTokenGuard implements CanActivate {
  constructor(
    @InjectRepository(ApiToken)
    private readonly apiTokenRepo: Repository<ApiToken>,
    @Optional() private readonly reflector: Reflector = new Reflector(),
    @Optional() private readonly ticketAccess?: TicketAccess,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers['authorization'];

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing API token');
    }

    const token = authHeader.substring(7);
    const apiToken = await this.apiTokenRepo.findOne({
      where: { token: hashApiToken(token), isActive: true },
    });

    if (!apiToken) {
      throw new UnauthorizedException('Invalid API token');
    }

    if (apiToken.expiresAt && new Date(apiToken.expiresAt) < new Date()) {
      throw new UnauthorizedException('API token has expired');
    }

    // A token made for an AI assistant works on the MCP endpoint only, so the
    // assistant cannot go around the admin's MCP settings through other routes.
    if (
      apiToken.kind === MCP_TOKEN_KIND &&
      !this.reflector.getAllAndOverride<boolean>(MCP_ENDPOINT_KEY, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      throw new ForbiddenException('This token only works with the MCP endpoint.');
    }

    const ability = this.requiredAbility(context, request);
    if (ability && !tokenHasAbility(apiToken, ability)) {
      throw new ForbiddenException('Insufficient permissions.');
    }

    // A token's abilities say what it may be used for; its owner must still be
    // staff to use it on agent and admin routes, so a deactivated agent's token
    // stops working. Escalated owns no users: this is checked when the host
    // says who is staff (`ticketAccess.resolveUser`).
    if ((ability === 'agent' || ability === 'admin') && !(await this.ownerIsStaff(apiToken))) {
      throw new ForbiddenException('User no longer has agent access.');
    }

    // Update last used timestamp
    await this.apiTokenRepo.update(apiToken.id, { lastUsedAt: new Date() });

    // Attach token info to request
    request.apiToken = apiToken;
    request.apiUserId = apiToken.userId;

    return true;
  }

  private async ownerIsStaff(apiToken: ApiToken): Promise<boolean> {
    if (!this.ticketAccess?.options?.ticketAccess?.resolveUser) return true;
    const actor = await this.ticketAccess.resolveUser(apiToken.userId).catch(() => null);
    return Boolean(actor?.isAgent || actor?.isAdmin);
  }

  private requiredAbility(context: ExecutionContext, request: any): string | null {
    const targets = [context.getHandler(), context.getClass()];

    const explicit = this.reflector.getAllAndOverride<string | undefined>(
      API_TOKEN_ABILITY_KEY,
      targets,
    );
    if (explicit) return explicit;

    const group = request?.[ESCALATED_REQUESTED_GROUP];
    if (group === 'admin' || group === 'agent') return group;
    if (group === 'customer') return null;

    // The token guard ran ahead of Escalated's group guard (a global guard,
    // or listed first): read the group from the route's own guards.
    const guards = targets.flatMap(
      (target) => (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[]) ?? [],
    );
    if (guards.some((guard) => isGuard(guard, EscalatedAdminGuard))) return 'admin';
    if (guards.some((guard) => isGuard(guard, EscalatedAgentGuard))) return 'agent';
    return null;
  }
}

function isGuard(guard: unknown, type: new (...args: any[]) => unknown): boolean {
  return guard === type || guard instanceof type;
}
