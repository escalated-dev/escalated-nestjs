import {
  BadRequestException,
  Controller,
  Delete,
  ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { inTransaction } from '../services/transaction';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AccessControlService } from '../access/access-control.service';
import {
  ESCALATED_OPTIONS,
  ESCALATED_THROTTLER_STORAGE,
  type EscalatedModuleOptions,
} from '../config/escalated.config';
import { comparableUserId, type UserId } from '../config/user-id-column';
import { AgentProfile, ApiToken, ExtensionCode } from '../entities';
import { EscalatedAgentGuard } from '../guards/escalated-route.guard';
import { version } from '../mcp/mcp-server';
import {
  ApiTokenService,
  findActiveApiToken,
  hashApiToken,
  MCP_TOKEN_KIND,
} from '../services/api-token.service';
import { back, inertia } from '../ui/inertia';
import { BrowserFormGuard, EscalatedUi } from '../ui/inertia.interceptor';
import { uiEnabled } from '../ui/ui-options';

const KIND = 'browser_extension';
const CALLBACK = /^https:\/\/([a-p]{32})\.chromiumapp\.org\/$/;
const random = () => randomBytes(32).toString('base64url');
const agentPath = (req: any) =>
  req.originalUrl
    .split('?')[0]
    .replace(/\/agent\/(?:connect-extension|browser-extensions)(?:\/[^/]+)?$/, '/agent');
const headers = (res: any) => {
  res.header('Cache-Control', 'no-store');
  res.header('Content-Security-Policy', "frame-ancestors 'none'");
  res.header('X-Frame-Options', 'DENY');
  res.header('Referrer-Policy', 'no-referrer');
};

@Injectable()
class ConsentGuard extends EscalatedAgentGuard {
  constructor(ref: ModuleRef, @Inject(ESCALATED_OPTIONS) options: EscalatedModuleOptions) {
    super(ref, options);
  }
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest(),
      res = context.switchToHttp().getResponse();
    headers(res);
    const data = req.method === 'GET' ? req.query : req.body;
    if (['show', 'approve', 'deny'].includes(context.getHandler().name)) {
      const match = typeof data?.redirect_uri === 'string' && CALLBACK.exec(data.redirect_uri);
      if (!match || match[0] !== data.redirect_uri)
        throw new BadRequestException('Invalid extension redirect.');
      req.extensionId = match[1];
    }
    const cookie = String(req.headers.cookie ?? '').match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/)?.[1];
    if (req.method !== 'GET') {
      const token = req.headers['x-xsrf-token'];
      if (
        !cookie ||
        typeof token !== 'string' ||
        token !== cookie ||
        ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])
      )
        throw new ForbiddenException('Invalid CSRF token.');
      if (req.headers.origin && req.headers.origin !== req.protocol + '://' + req.headers.host)
        throw new ForbiddenException('Invalid origin.');
    }
    try {
      if (!(await super.canActivate(context))) {
        throw new ForbiddenException();
      }
    } catch (error) {
      if (error instanceof UnauthorizedException && req.method === 'GET') {
        res.header('Location', '/login?return_to=' + encodeURIComponent(req.originalUrl));
        throw new HttpException('Sign in required.', 302);
      }
      throw error;
    }
    if (req.method === 'GET' && !cookie)
      res.header(
        'Set-Cookie',
        'XSRF-TOKEN=' +
          random() +
          '; Path=/; SameSite=Lax' +
          (req.protocol === 'https' ? '; Secure' : ''),
      );
    return true;
  }
}

@UseGuards(ConsentGuard, BrowserFormGuard)
@EscalatedUi()
@Controller('escalated/agent')
export class ExtensionConsentController {
  constructor(
    @InjectRepository(ExtensionCode) private readonly codes: Repository<ExtensionCode>,
    @InjectRepository(ApiToken) private readonly tokens: Repository<ApiToken>,
    private readonly access: AccessControlService,
    @Inject(ESCALATED_OPTIONS) private readonly opts: EscalatedModuleOptions,
  ) {}

  @Get('connect-extension')
  show(@Req() req: any, @Res({ passthrough: true }) res: any) {
    const params = this.params(req, req.query);
    if (!params) {
      const link = this.target(req.query, 'error', 'invalid_request');
      res.header('Location', link);
      throw new HttpException('Invalid consent request.', 302);
    }
    const url = agentPath(req) + '/connect-extension';
    return inertia('Escalated/Agent/ConnectExtension', {
      client_name: params.client_name,
      extension_id: req.extensionId,
      origin_host: new URL(params.redirect_uri).host,
      approve_url: url + '/approve',
      deny_url: url + '/deny',
      params: {
        redirect_uri: params.redirect_uri,
        code_challenge: params.code_challenge,
        code_challenge_method: params.code_challenge_method,
        client_name: params.client_name,
        state: params.state,
      },
    });
  }

  @Post('connect-extension/approve')
  async approve(@Req() req: any, @Res() res: any) {
    const consent = this.params(req, req.body);
    if (!consent) return this.finish(req, res, 'error', 'invalid_request');
    const code = random();
    await this.codes.delete({ expiresAt: LessThan(String(Date.now())) });
    await this.codes.insert({
      digest: hashApiToken(code),
      userId: consent.userId,
      clientName: consent.client_name,
      challenge: consent.code_challenge,
      redirectUri: consent.redirect_uri,
      extensionId: req.extensionId,
      expiresAt: String(Date.now() + 60000),
    });
    this.finish(req, res, 'code', code);
  }

  @Post('connect-extension/deny')
  deny(@Req() req: any, @Res() res: any) {
    this.finish(
      req,
      res,
      'error',
      this.params(req, req.body) ? 'access_denied' : 'invalid_request',
    );
  }

  @Get('browser-extensions')
  async index(@Req() req: any) {
    const rows = await this.tokens.find({
      where: { userId: comparableUserId(this.owner(req)), kind: KIND, isActive: true },
      order: { id: 'DESC' },
    });
    return inertia('Escalated/Agent/BrowserExtensions', {
      revoke_url_template: agentPath(req) + '/browser-extensions/__ID__',
      tokens: rows.map((t) => ({
        id: t.id,
        name: t.name,
        extension_id: t.extensionId,
        created_at: t.createdAt,
        last_used_at: t.lastUsedAt,
        expires_at: t.expiresAt,
      })),
    });
  }

  @Delete('browser-extensions/:id')
  async destroy(@Req() req: any, @Param('id') id: string) {
    if (
      !/^[0-9]+$/.test(id) ||
      !(
        await this.tokens.delete({
          id: Number(id),
          kind: KIND,
          userId: comparableUserId(this.owner(req)),
        })
      ).affected
    )
      throw new NotFoundException();
    return back(agentPath(req) + '/browser-extensions');
  }

  private owner(req: any): UserId {
    const id = this.access.userId(req);
    if (
      id == null ||
      !this.opts.ticketAccess?.resolveUser ||
      req.apiToken ||
      req.headers.authorization
    )
      throw new ForbiddenException();
    return id as UserId;
  }
  private params(req: any, data: any) {
    const userId = this.owner(req);
    if (
      typeof data.state !== 'string' ||
      !data.state ||
      data.code_challenge_method !== 'S256' ||
      typeof data.code_challenge !== 'string' ||
      data.code_challenge.length !== 43 ||
      !/^[A-Za-z0-9_-]{43}$/.test(data.code_challenge)
    )
      return null;
    return {
      userId,
      client_name:
        typeof data.client_name === 'string'
          ? Array.from(data.client_name).slice(0, 64).join('')
          : '',
      state: data.state,
      redirect_uri: data.redirect_uri,
      code_challenge: data.code_challenge,
      code_challenge_method: 'S256',
    };
  }
  private target(data: any, key: string, value: string) {
    const args = new URLSearchParams({ [key]: value });
    if (typeof data.state === 'string' && data.state) args.set('state', data.state);
    return data.redirect_uri + '?' + args;
  }
  private finish(req: any, res: any, key: string, value: string) {
    const url = this.target(req.body, key, value);
    if (req.headers['x-inertia']) return res.status(409).header('X-Inertia-Location', url).send();
    return res.status(302).header('Location', url).send();
  }
}

@Controller('escalated/api/v1')
export class ExtensionApiController {
  constructor(
    @InjectRepository(ExtensionCode) private readonly codes: Repository<ExtensionCode>,
    @InjectRepository(ApiToken) private readonly tokens: Repository<ApiToken>,
    @Inject(ESCALATED_THROTTLER_STORAGE) private readonly storage: ThrottlerStorage,
    @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions,
  ) {}

  @Get('meta')
  async meta(@Req() req: any, @Res({ passthrough: true }) res: any) {
    res.header('Vary', 'Authorization');
    await this.limit(req, res, 'meta', 60);
    const web =
      req.protocol +
      '://' +
      req.headers.host +
      req.originalUrl.split('?')[0].replace(/\/api\/v1\/meta$/, '');
    const enabled = uiEnabled(this.options) && !!this.options.ticketAccess?.resolveUser;
    const token = await this.lookup(req);
    return {
      api_version: '1.0',
      backend: 'nestjs',
      features: [
        ...(enabled ? ['auth.exchange'] : []),
        'auth.revoke',
        'tickets.open_filter',
        'tickets.updated_since',
        'tickets.last_customer_reply_at',
        'macros',
        'tickets.macro',
        'canned_responses',
        'tickets.create',
      ],
      connect_url: enabled ? web + '/agent/connect-extension' : null,
      web_url_template: web + '/agent/tickets/{reference}',
      ...(token && (await this.staff(token.userId)) ? { backend_version: version() } : {}),
    };
  }

  @Post('auth/exchange')
  @HttpCode(200)
  async exchange(@Req() req: any, @Res({ passthrough: true }) res: any) {
    await this.limit(req, res, 'exchange', 10);
    const data = req.body;
    for (const key of ['code', 'code_verifier', 'redirect_uri'])
      if (typeof data?.[key] !== 'string')
        throw new UnprocessableEntityException({
          message: 'Invalid request.',
          errors: { [key]: ['A string is required.'] },
        });
    const digest = hashApiToken(data.code);
    const issued = await inTransaction(this.codes.manager, async (manager) => {
      const codes = manager.getRepository(ExtensionCode),
        tokens = manager.getRepository(ApiToken);
      const claim = await codes.update({ digest, used: false }, { used: true });
      const row = await codes.findOneBy({ digest });
      if (!row) return null;
      if (!claim.affected) {
        if (row.issuedTokenId) await tokens.delete({ id: row.issuedTokenId, kind: KIND });
        return null;
      }
      if (
        Number(row.expiresAt) <= Date.now() ||
        row.redirectUri !== data.redirect_uri ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(data.code_verifier)
      )
        return null;
      const challenge = createHash('sha256').update(data.code_verifier).digest('base64url');
      if (
        !timingSafeEqual(Buffer.from(row.challenge), Buffer.from(challenge)) ||
        !(await this.staff(row.userId)) ||
        (await manager.existsBy(AgentProfile, { userId: row.userId, isActive: false }))
      )
        return null;
      const name = 'Browser extension' + (row.clientName ? ' (' + row.clientName + ')' : '');
      const { token, plainTextToken } = await new ApiTokenService(tokens).create({
        name,
        userId: row.userId,
        abilities: ['agent'],
        kind: KIND,
      });
      await tokens.update(token.id, { extensionId: row.extensionId });
      await codes.update({ digest }, { issuedTokenId: token.id });
      return { plainTextToken, id: row.userId };
    });
    if (!issued) throw new BadRequestException({ message: 'Invalid or expired code.' });
    const { id, plainTextToken } = issued;
    const user = (await this.options.ui?.resolveUsers?.([id]))?.find(
      (u) => String(u.id) === String(id),
    );
    return {
      token: plainTextToken,
      token_type: 'Bearer',
      expires_at: null,
      user: { id, name: user?.name ?? '', email: user?.email ?? '' },
    };
  }

  @Post('auth/revoke')
  @HttpCode(204)
  async revoke(@Req() req: any, @Res({ passthrough: true }) res: any) {
    await this.limit(req, res, 'revoke', 60);
    const token = await this.lookup(req);
    if (!token) throw new UnauthorizedException();
    await this.tokens.delete(token.id);
  }

  private async lookup(req: any) {
    const plain = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!plain) return null;
    const row = await findActiveApiToken(this.tokens, plain);
    return row && row.kind !== MCP_TOKEN_KIND && (!row.expiresAt || row.expiresAt > new Date())
      ? row
      : null;
  }
  private async staff(id: UserId) {
    const actor = await this.options.ticketAccess?.resolveUser?.(id);
    return actor && String(actor.id) === String(id) && (actor.isAgent || actor.isAdmin);
  }
  private async limit(req: any, res: any, scope: string, max: number) {
    res.header('Cache-Control', 'no-store');
    const store = this.options.guestRateLimit?.storage ?? this.storage;
    const counter = await store.increment(
      'extension:' + scope + ':' + (req.ip ?? req.socket?.remoteAddress),
      60000,
      max,
      60000,
      'extension-' + scope,
    );
    res.header('X-RateLimit-Limit', String(max));
    res.header('X-RateLimit-Remaining', String(Math.max(0, max - counter.totalHits)));
    if (counter.isBlocked) {
      const retry = Math.max(1, counter.timeToBlockExpire);
      res.header('Retry-After', String(retry));
      throw new HttpException({ message: 'Too many requests.', retry_after: retry }, 429);
    }
  }
}
