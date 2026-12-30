import { Inject, Injectable, Logger, NestMiddleware, Optional } from '@nestjs/common';
import { createHmac } from 'crypto';
import { ServerResponse } from 'http';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';
import { resolveEmbed } from '../ui/embed';
import { accessFeatureEnabled } from './access-features';
import { hasSession, restoreSsoSessionUser } from './two-factor-session';

const logger = new Logger('EscalatedSession');

type Handler = (req: any, res: any, next: (error?: unknown) => void) => void;

/**
 * The key for Escalated's own session cookie: `session.secret`, else
 * `ESCALATED_SESSION_SECRET`, else derived from the two-factor sealing key
 * chain (`twoFactor.secret`, `ESCALATED_TWO_FACTOR_SECRET`,
 * `guestAccess.secret`, `ESCALATED_GUEST_ACCESS_SECRET`,
 * `inbound.replySecret`), so an install that set any of those needs nothing
 * more.
 */
export function escalatedSessionSecret(options: EscalatedModuleOptions): string | null {
  const configured = options.session ? options.session.secret : undefined;
  if (configured) return configured;
  if (process.env.ESCALATED_SESSION_SECRET) return process.env.ESCALATED_SESSION_SECRET;
  const key =
    options.twoFactor?.secret ||
    process.env.ESCALATED_TWO_FACTOR_SECRET ||
    options.guestAccess?.secret ||
    process.env.ESCALATED_GUEST_ACCESS_SECRET ||
    options.inbound?.replySecret;
  return key ? createHmac('sha256', key).update('escalated-session').digest('hex') : null;
}

/**
 * Escalated's routes live under `/escalated/` (after any global prefix the
 * host set), and the embedded admin under its prefix (ADR 2026-11-05).
 */
function isEscalatedPath(req: any, options: EscalatedModuleOptions): boolean {
  const url = String(req?.originalUrl ?? req?.url ?? '').split('?')[0];
  if (/(^|\/)escalated(\/|$)/.test(url)) return true;
  const embed = resolveEmbed(options);
  if (!embed) return false;
  const prefix = '/' + embed.prefix;
  return url.endsWith(prefix) || url.includes(`${prefix}/`);
}

/**
 * Gives Escalated's routes a session when the host mounts none, so two-factor
 * and SSO work out of the box (ADR 2026-10-29-configurable-access-features).
 *
 * - The host's session wins: if `req.session` is already there (express-session,
 *   cookie-session, passport's), nothing is mounted.
 * - Otherwise, while two-factor or SSO is on, `express-session` is installed,
 *   `session` is not `false` and a key is configured (see
 *   {@link escalatedSessionSecret}), express-session is mounted on Escalated's
 *   routes only, with cookie `escalated.sid` (HttpOnly, SameSite=Lax, saved
 *   only once something is stored in it).
 * - A user SSO signed in to the session (no passport, no `sso.signIn`) becomes
 *   `req.user` on Escalated's routes when nothing else set one.
 */
@Injectable()
export class EscalatedSessionMiddleware implements NestMiddleware {
  constructor(
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  use(req: any, res: any, next: (error?: unknown) => void): void {
    if (!isEscalatedPath(req, this.options ?? {})) return next();
    const done = () => {
      restoreSsoSessionUser(req);
      next();
    };
    if (hasSession(req)) return done();
    const handler = sessionHandler(this.options ?? {});
    if (!handler) return done();
    handler(req, res, (error?: unknown) => (error ? next(error) : done()));
  }
}

/** One handler per configuration, so routes and sockets share its session store. */
const handlers = new WeakMap<object, Handler | null>();

function sessionHandler(options: EscalatedModuleOptions): Handler | null {
  let handler = handlers.get(options);
  if (handler === undefined) {
    handler = buildSessionHandler(options);
    handlers.set(options, handler);
  }
  return handler;
}

/**
 * Reads Escalated's own session into a WebSocket handshake request, which no
 * route middleware sees. The host's session wins, as on the routes.
 */
export async function loadEscalatedSession(
  request: any,
  options: EscalatedModuleOptions,
): Promise<void> {
  if (!request || hasSession(request)) return;
  const handler = sessionHandler(options);
  if (!handler) return;
  // Only read: the handshake is answered already, so nothing may be sent.
  const response = new ServerResponse(request);
  await new Promise<void>((resolve, reject) =>
    handler(request, response, (error?: unknown) => (error ? reject(error) : resolve())),
  );
}

function buildSessionHandler(options: EscalatedModuleOptions): Handler | null {
  if (options.session === false) return null;
  if (!accessFeatureEnabled(options, 'two_factor') && !accessFeatureEnabled(options, 'sso')) {
    return null;
  }
  let factory: (config: Record<string, unknown>) => Handler;
  try {
    // An optional peer: only hosts that want Escalated's own session install it.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    factory = require('express-session');
  } catch {
    return null;
  }
  const secret = escalatedSessionSecret(options);
  if (!secret) {
    logger.warn(
      'No session on the host and no key for one: set session.secret or ESCALATED_SESSION_SECRET (or twoFactor.secret) so Escalated can keep a session.',
    );
    return null;
  }
  const config = options.session || {};
  return factory({
    name: config.name ?? 'escalated.sid',
    secret,
    store: config.store,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', path: '/', ...(config.cookie ?? {}) },
  });
}
