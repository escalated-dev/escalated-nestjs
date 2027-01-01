import {
  All,
  Controller,
  Get,
  HttpCode,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { HttpAdapterHost, ModuleRef } from '@nestjs/core';
import { getDataSourceToken } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { optionalText } from '../config/request-fields';
import { RequiresAccessFeature } from '../access/access-feature.guard';
import { accessFeatureEnabled } from '../access/access-features';
import {
  forgetTwoFactorSession,
  hasSession,
  regenerateSession,
  rememberSsoSessionUser,
  takeIntendedUrl,
} from '../access/two-factor-session';
import {
  ESCALATED_OPTIONS,
  type EscalatedModuleOptions,
  type SsoHostUser,
} from '../config/escalated.config';
import { RoleService } from '../services/role.service';
import {
  forgetStarted,
  repostPage,
  startedCookies,
  startedInBrowser,
} from '../services/sso-browser';
import {
  SAML_REQUEST_TTL,
  SsoException,
  SsoOtherBrowserException,
  SsoService,
  type SsoIdentity,
  type SsoProvider,
} from '../services/sso.service';
import { routeUrl } from '../ui/routes';

const OAUTH_STATE = 'escalatedSsoOauthState';
const OAUTH_PKCE = 'escalatedSsoOauthPkce';
const REFUSED = 'Single sign-on failed. Contact your administrator.';

function truthy(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  return ['1', 'true', 'yes', 'on'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase(),
  );
}

/**
 * Sign-in through the SSO provider chosen in Admin > Settings > SSO (ADR
 * 2026-10-29-configurable-access-features). Every route answers 404 unless
 * `access.sso` is on and the provider it serves is the chosen one. The
 * routes are for guests: the host's own login stays as it is.
 *
 * Users are found by `sso.findUserByEmail`, else in `userEntity` by email;
 * created only by `sso.createUser`; signed in by `sso.signIn`, else passport's
 * `req.login`, else in the session. Every refusal answers a generic 403 and
 * logs the reason.
 */
@Controller('escalated/sso')
export class SsoController {
  private readonly logger = new Logger('EscalatedSso');

  constructor(
    private readonly sso: SsoService,
    private readonly adapterHost: HttpAdapterHost,
    @Optional() private readonly roles?: RoleService,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  @Get('login')
  @RequiresAccessFeature('sso')
  async login(@Req() req: any, @Res() res: any) {
    const provider = await this.sso.provider();
    if (provider === 'none') throw new NotFoundException();
    try {
      if (provider === 'saml') {
        const { url, id } = await this.sso.samlStart(req);
        for (const cookie of startedCookies(req, id, SAML_REQUEST_TTL, this.https(req)))
          this.adapterHost.httpAdapter.appendHeader(res, 'Set-Cookie', cookie);
        return this.redirect(res, url);
      }
      if (provider === 'jwt') return this.redirect(res, await this.sso.jwtLoginUrl(req));
      if (!hasSession(req)) {
        throw new SsoException('OAuth refused: the host gives requests no session for the state.');
      }
      const { url, state, verifier } = await this.sso.oauthStart(req);
      req.session[OAUTH_STATE] = state;
      req.session[OAUTH_PKCE] = verifier;
      return this.redirect(res, url);
    } catch (error) {
      return this.refuse(res, error);
    }
  }

  @Get('saml/metadata')
  @RequiresAccessFeature('sso')
  async metadata(@Req() req: any, @Res() res: any) {
    await this.require('saml');
    this.send(res, 200, this.sso.samlMetadata(req), 'application/samlmetadata+xml');
  }

  /**
   * The IdP posts here cross-site: the signed, single-use assertion is what
   * authenticates it. It signs in only the browser that started the request;
   * as the cookie that says so is not sent cross-site, a response without it
   * is posted once more from our own page.
   */
  @Post('saml/acs')
  @HttpCode(200)
  @RequiresAccessFeature('sso')
  async samlAcs(@Req() req: any, @Res() res: any) {
    await this.require('saml');
    const samlResponse = optionalText(req.body?.SAMLResponse) ?? '';
    let requestId: string | undefined;
    let identity: SsoIdentity;
    try {
      identity = await this.sso.validateSamlResponse(req, samlResponse, (id) => {
        requestId = id;
        return startedInBrowser(req, id);
      });
    } catch (error) {
      if (!(error instanceof SsoOtherBrowserException) || req.body?.same_site) {
        return this.refuse(res, error);
      }
      this.adapterHost.httpAdapter.setHeader(res, 'Cache-Control', 'no-store');
      const page = repostPage(this.sso.url(req, 'escalated.sso.saml.acs'), samlResponse);
      return this.send(res, 200, page, 'text/html; charset=utf-8');
    }
    if (requestId) {
      const cookie = forgetStarted(requestId, this.https(req));
      this.adapterHost.httpAdapter.appendHeader(res, 'Set-Cookie', cookie);
    }
    return this.signIn(req, res, async () => identity);
  }

  @Get('oauth/callback')
  @RequiresAccessFeature('sso')
  async oauthCallback(@Req() req: any, @Res() res: any) {
    await this.require('oauth');
    const state = hasSession(req) ? String(req.session[OAUTH_STATE] ?? '') : '';
    const verifier = hasSession(req) ? String(req.session[OAUTH_PKCE] ?? '') : '';
    if (hasSession(req)) {
      delete req.session[OAUTH_STATE];
      delete req.session[OAUTH_PKCE];
    }
    const query = req.query ?? {};
    return this.signIn(req, res, async () => {
      if (query.error) {
        throw new SsoException(`OAuth refused: the provider returned ${String(query.error)}.`);
      }
      if (!state || state !== String(query.state ?? '')) {
        throw new SsoException('OAuth refused: missing or mismatched state.');
      }
      if (!query.code || !verifier) {
        throw new SsoException('OAuth refused: no authorization code or PKCE verifier.');
      }
      return this.sso.oauthIdentity(req, String(query.code), verifier);
    });
  }

  @All('jwt/callback')
  @RequiresAccessFeature('sso')
  async jwtCallback(@Req() req: any, @Res() res: any) {
    if (!['GET', 'POST', 'HEAD'].includes(String(req.method).toUpperCase())) {
      throw new NotFoundException();
    }
    await this.require('jwt');
    const token = optionalText(req.body?.jwt ?? req.query?.jwt) ?? '';
    return this.signIn(req, res, () => this.sso.validateJwt(token));
  }

  private https(req: any): boolean {
    return this.sso.baseUrl(req).toLowerCase().startsWith('https:');
  }

  private async require(provider: SsoProvider): Promise<void> {
    if ((await this.sso.provider()) !== provider) throw new NotFoundException();
  }

  private async signIn(req: any, res: any, identify: () => Promise<SsoIdentity>) {
    let user: SsoHostUser;
    try {
      user = await this.resolve(await identify());
      const intended = takeIntendedUrl(req);
      await this.signInOnHost(req, user);
      await regenerateSession(req);
      // A new sign-in passes the two-factor challenge again, SSO or not.
      forgetTwoFactorSession(req);
      this.logger.log(`Signed in user ${user.id} through ${await this.sso.provider()}.`);
      return this.redirect(res, intended ?? this.home());
    } catch (error) {
      return this.refuse(res, error);
    }
  }

  /**
   * The host user for the identity: matched by email, created only when
   * `sso.createUsers` is on; the asserted role (by slug) replaces the user's
   * Escalated role only with roles & permissions on and `sso.syncRoles`.
   * SSO never grants the host's admin or agent guard.
   */
  private async resolve(identity: SsoIdentity): Promise<SsoHostUser> {
    const hooks = this.options?.sso ?? {};
    let user = hooks.findUserByEmail
      ? await hooks.findUserByEmail(identity.email)
      : await this.findInUserEntity(identity.email);
    if (!user) {
      const create = truthy(hooks.createUsers ?? process.env.ESCALATED_SSO_CREATE_USERS);
      if (!create || !hooks.createUser) {
        throw new SsoException(
          `SSO refused: no user has the email [${identity.email}] and creating users is off.`,
        );
      }
      user = await hooks.createUser({
        email: identity.email,
        name: identity.name || identity.email.split('@')[0],
      });
    }

    const sync = truthy(hooks.syncRoles ?? process.env.ESCALATED_SSO_SYNC_ROLES);
    if (
      identity.role &&
      sync &&
      accessFeatureEnabled(this.options, 'roles_permissions') &&
      this.roles
    ) {
      try {
        await this.roles.assignRole(user.id, identity.role);
      } catch {
        // An unknown role changes nothing.
      }
    }
    return user;
  }

  /**
   * Signs the user in: the host's `sso.signIn`, else passport's `req.login`,
   * else the session (the host's or Escalated's own), else refused.
   */
  private async signInOnHost(req: any, user: SsoHostUser): Promise<void> {
    const hook = this.options?.sso?.signIn;
    if (hook) {
      await hook(req, user);
      return;
    }
    if (typeof req?.login === 'function') {
      await new Promise<void>((resolve, reject) =>
        req.login(user, (error: unknown) => (error ? reject(error) : resolve())),
      );
      return;
    }
    if (hasSession(req)) {
      rememberSsoSessionUser(req, user);
      return;
    }
    throw new SsoException(
      'SSO refused: nothing to sign the user in with. Set sso.signIn, use passport (req.login), or give requests a session (mount a session middleware, or install express-session and set session.secret / ESCALATED_SESSION_SECRET / twoFactor.secret).',
    );
  }

  /** The `userEntity` row whose email column matches, case-insensitively. */
  private async findInUserEntity(email: string): Promise<SsoHostUser | null> {
    const entity = this.options?.userEntity;
    if (!entity) {
      throw new SsoException(
        'SSO refused: no sso.findUserByEmail hook and no userEntity to find users in.',
      );
    }
    const column = this.options?.sso?.userEmailColumn || 'email';
    const source = this.userSource(entity);
    if (source.hasMetadata(entity)) {
      const metadata = source.getMetadata(entity);
      const found =
        metadata.findColumnWithPropertyName(column) ?? metadata.findColumnWithDatabaseName(column);
      if (!found) {
        throw new SsoException(`SSO refused: ${metadata.name} has no ${column} column.`);
      }
      return this.onlyMatch(
        (await source
          .getRepository(entity)
          .createQueryBuilder('u')
          .where(`LOWER(u.${found.propertyPath}) = LOWER(:email)`, { email })
          .take(2)
          .getMany()) as unknown as SsoHostUser[],
        email,
      );
    }
    // A table no entity describes: the raw row.
    const rows = await source
      .createQueryBuilder()
      .select('*')
      .from(String(entity), 'u')
      .where(`LOWER(u.${source.driver.escape(column)}) = LOWER(:email)`, { email })
      .limit(2)
      .getRawMany();
    return this.onlyMatch(rows, email);
  }

  private onlyMatch(users: SsoHostUser[], email: string): SsoHostUser | null {
    if (users.length > 1) {
      throw new SsoException(
        `SSO refused: more than one user has the email [${email}] in different letter case.`,
      );
    }
    return users[0] ?? null;
  }

  /** The host's default DataSource, or Escalated's own if only that one knows the entity. */
  private userSource(entity: unknown): DataSource {
    const sources: DataSource[] = [];
    for (const token of [getDataSourceToken(), getDataSourceToken(this.options?.connection)]) {
      try {
        const source = this.moduleRef?.get<DataSource>(token as any, { strict: false });
        if (source && !sources.includes(source)) sources.push(source);
      } catch {
        // Not registered.
      }
    }
    const source = sources.find((s) => s.hasMetadata(entity as any)) ?? sources[0];
    if (!source) throw new SsoException('SSO refused: no TypeORM DataSource for userEntity.');
    return source;
  }

  private home(): string {
    return (
      this.options?.sso?.redirectTo ||
      process.env.ESCALATED_SSO_REDIRECT_TO ||
      routeUrl('escalated.agent.dashboard')
    );
  }

  private redirect(res: any, url: string) {
    const adapter = this.adapterHost.httpAdapter;
    adapter.setHeader(res, 'Location', url);
    adapter.reply(res, '', 302);
  }

  private send(res: any, status: number, body: string, type: string) {
    const adapter = this.adapterHost.httpAdapter;
    adapter.setHeader(res, 'Content-Type', type);
    adapter.reply(res, body, status);
  }

  private refuse(res: any, error: unknown) {
    if (!(error instanceof SsoException)) {
      this.logger.error(`SSO sign-in failed: ${(error as Error)?.message ?? error}`);
    } else {
      this.logger.warn(error.message);
    }
    return this.send(res, 403, REFUSED, 'text/plain; charset=utf-8');
  }
}
