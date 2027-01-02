import { TicketAction, TicketActionConfig } from '../contracts/ticket-action.interface';
import { TicketSubject } from '../contracts/ticket-subject.interface';
import { UserId } from './user-id-column';
import type { ThrottlerStorage } from '@nestjs/throttler';

import type { AccountIdentity, AccountReference, TicketActor } from './ticket-access';
import type { EscalatedUiOptions } from '../ui/ui-options';
import type { ImportAdapter } from '../services/import-adapter';
import type { AttachmentStorage } from '../services/email/attachment-downloader.service';
import type { EscalatedPluginDefinition } from '../plugins/plugin-definition';

export interface EscalatedModuleOptions {
  visibility?: 'all' | 'department';
  ticketAccess?: {
    /** Resolve authoritative host roles for every authenticated user, including token owners. */
    resolveUser: (id: UserId) => TicketActor | Promise<TicketActor>;
  };
  accounts?: {
    enabled?: boolean;
    scopeAgents?: boolean;
    resolver?: (
      reference: AccountReference,
    ) => AccountIdentity | null | Promise<AccountIdentity | null>;
  };
  targetedSlas?: boolean;

  /**
   * Minutes before an SLA deadline at which `sla.warning` fires, once per
   * deadline (default: 30). Set 0 to turn warnings off.
   */
  slaWarningMinutes?: number;

  /** Route prefix for all Escalated endpoints (default: 'escalated') */
  routePrefix?: string;

  /**
   * The host's user entity class (or its table name), on the host's default
   * TypeORM DataSource. Single sign-on finds users in it by email (column
   * `sso.userEmailColumn`, default `email`, case-insensitive) when
   * `sso.findUserByEmail` is not set. Its primary key must be `id`.
   */
  userEntity?: any;

  /**
   * Escalated's own session for its routes, used only when the host mounts no
   * session middleware (`req.session` absent) and two-factor or SSO is on.
   * Needs `express-session` installed. `false` turns it off. The key is
   * `secret`, else `ESCALATED_SESSION_SECRET`, else derived from
   * `twoFactor.secret` (and the keys it falls back to). The cookie is
   * `escalated.sid` (HttpOnly, SameSite=Lax). Without a `store`, sessions live
   * in express-session's MemoryStore: one process only, lost on restart; pass a
   * store (connect-redis, connect-pg-simple, ...) for anything else.
   */
  session?:
    | false
    | {
        secret?: string;
        store?: unknown;
        name?: string;
        cookie?: Record<string, unknown>;
      };

  /**
   * The TypeORM DataSource that Escalated's own tables live on, named as you
   * registered it with `TypeOrmModule.forRoot({ name: '...' })`.
   *
   * Undefined means the default DataSource, which is the historical behaviour
   * and what almost every host wants. Name one when the support tables belong
   * somewhere other than your primary database: a schema shared with a legacy
   * system, a separate reporting or archive store, or simply keeping ticketing
   * data out of the application database.
   *
   * This does NOT move your user entity. The host owns that, and Escalated
   * stores host user ids as plain unconstrained columns precisely so the two
   * can live on different connections.
   */
  connection?: string;

  /** Function to resolve user from request */
  userResolver?: (req: any) => { id: UserId; name?: string; email?: string } | null;

  /**
   * Guard for the admin routes (`/escalated/admin/*`). A `CanActivate` class or
   * instance. A class the host registers as a provider is used as that
   * instance; otherwise it is created with dependency injection.
   *
   * Required to use the admin routes: when unset they refuse every request
   * (403). The guard should set `req.user` (with an `id`) for the acting user.
   */
  adminGuard?: any;

  /**
   * Guard for the agent routes (`/escalated/agent/*`). Same shape and
   * fail-closed behaviour as `adminGuard`. Attachment downloads are admitted
   * by either `agentGuard` or `customerGuard`.
   */
  agentGuard?: any;

  /**
   * Guard for the customer ticket routes (`/escalated/customer/tickets/*`).
   * Same shape and fail-closed behaviour as `adminGuard`. The customer
   * knowledge base stays public.
   */
  customerGuard?: any;

  /**
   * Extra guards for the customer routes, run after `customerGuard` (default
   * `[]`). They apply to the customer ticket routes (JSON and screens), the
   * customer side of attachment downloads, and the customer knowledge base
   * (`/escalated/customer/kb/*`, `/escalated/kb`). While the list is empty the
   * knowledge base stays public as before; once it is set, the knowledge base
   * also runs `customerGuard` and then these guards. Each entry is a
   * `CanActivate` class or instance, like `customerGuard`; every one must
   * admit the request (one returning false gives 403).
   *
   * Use it to make the portal staff-only: pass a guard that admits only your
   * support staff, together with `guest.routesEnabled: false` and
   * `widget.enabled: false`.
   */
  customerRouteGuards?: any[];

  /**
   * The embeddable widget. `enabled` (default true, else env
   * `ESCALATED_WIDGET_ENABLED`): false registers none of the widget routes
   * (`/escalated/widget/*`, widget chat, `embed.js`).
   */
  widget?: { enabled?: boolean };

  /**
   * The guest portal. `routesEnabled` (default true, else env
   * `ESCALATED_GUEST_ROUTES`): false registers none of the guest routes
   * (`/escalated/guest/*`, JSON and screens).
   */
  guest?: { routesEnabled?: boolean };

  /** Enable WebSocket broadcasting (default: false) */
  enableWebsockets?: boolean;

  /**
   * Identifies the host user behind a Socket.IO connection (e.g. by verifying
   * a token from `socket.handshake.auth`). Return the user id, or null for a
   * guest. When unset, `userResolver(handshake request)` is used, then a
   * `user` set on the handshake request by host socket middleware.
   *
   * Agent features (agent rooms, the chat queue, new-ticket broadcasts and
   * internal notes) also need `ticketAccess.resolveUser` to confirm the role;
   * without it an identified user is treated as a customer. Connections with
   * neither a user nor a guest token (`handshake.auth.guestToken` /
   * `handshake.auth.chatToken`) are refused.
   */
  websocketAuth?: (socket: any) => UserId | null | undefined | Promise<UserId | null | undefined>;

  /** Enable knowledge base feature (default: true) */
  enableKnowledgeBase?: boolean;

  /**
   * Customer online status on agent pages (ADR 2026-11-05-agent-panel-data):
   * a customer is online when the portal or the widget saw them within
   * `onlineWindowSeconds` (default 120).
   */
  presence?: { onlineWindowSeconds?: number };

  /**
   * The agents' in-app notifications feed and bell (default: true). `false`
   * stores none, leaves the shared prop out, and the feed routes answer 404.
   */
  agentNotifications?: boolean;

  /** Enable CSAT surveys (default: true) */
  enableCsat?: boolean;

  /** @deprecated Unused. Two-factor is `access.twoFactor` (docs/access-control.md). */
  enable2fa?: boolean;

  /** Email sender address (legacy — prefer `mail.from`). */
  emailFrom?: string;

  /**
   * Structured outbound mail configuration. When present, the module
   * registers `@nestjs-modules/mailer` with the given transport.
   */
  mail?: {
    from: string;
    transport:
      | {
          host: string;
          port: number;
          auth: { user: string; pass: string };
          secure?: boolean;
        }
      | {
          service: 'postmark' | 'sendgrid' | 'mailgun';
          auth: { user: string; pass: string };
        };
  };

  /**
   * Inbound email ingress configuration.
   *   - `replyDomain` is the host of the signed Reply-To address.
   *   - `replySecret` signs the reply-to token (HMAC-SHA256). When set, inbound
   *     mail is matched to a ticket only through that signed address.
   *   - `webhookSecret` authenticates provider webhook calls.
   */
  inbound?: {
    replyDomain: string;
    replySecret: string;
    webhookSecret: string;
    provider?: 'postmark' | 'mailgun' | 'ses' | 'sendgrid';
    /** Optional mailbox source. Enable on one scheduler worker only. */
    imap?: {
      enabled: boolean;
      host: string;
      port?: number;
      encryption?: 'ssl' | 'tls';
      username: string;
      password: string;
      mailbox?: string;
      attachmentStorage?: import('../services/email/attachment-downloader.service').AttachmentStorage;
    };
    /**
     * SES through an SNS topic. Every SNS request's signature is checked
     * against the certificate AWS publishes at its SigningCertURL (https,
     * sns.<region>.amazonaws.com only); a request that fails is refused with
     * 403. Set `verifySignature: false` only for a host that cannot reach
     * Amazon SNS, and only behind something else that authenticates SNS.
     */
    ses?: {
      verifySignature?: boolean;
      /**
       * Saves the attachments of mail SES stored in S3 (see
       * docs/agent-email-replies.md), under the `maxFileSize` and
       * `allowedFileTypes` rules, as IMAP does. Needs the optional
       * `postal-mime` package. Without it, attachments are dropped and a
       * warning is logged.
       */
      attachmentStorage?: AttachmentStorage;
    };
    /**
     * Postmark. `attachmentStorage` saves the files Postmark sends in the
     * webhook's `Attachments` (inline images included) on the new ticket or
     * reply, under the `maxFileSize` and `allowedFileTypes` rules, as IMAP
     * does. Without it, the files are dropped and a warning is logged. The
     * host's JSON body limit must allow the payload (Postmark sends up to
     * 35 MB).
     */
    postmark?: {
      attachmentStorage?: AttachmentStorage;
    };
    /**
     * Mailgun. `attachmentStorage` saves the files a route forwards to the
     * webhook (the multipart `attachment-1..N`, inline images included, or
     * the base64 `attachments` of a JSON post) on the new ticket or reply,
     * under the `maxFileSize` and `allowedFileTypes` rules, as IMAP does.
     * Without it, the files are dropped and a warning is logged. The webhook
     * reads the multipart body itself; a stored message's files, listed only
     * by URL, are not fetched (Mailgun serves them only with an API key).
     */
    mailgun?: {
      attachmentStorage?: AttachmentStorage;
    };
    /**
     * Agent replies by email (docs/agent-email-replies.md): staff answer a
     * ticket notification from their own mailbox and the reply posts on the
     * ticket. Off by default. Each value can be changed on Admin > Settings;
     * a saved setting wins over these, and these over the `ESCALATED_*` env
     * variables named in the docs.
     */
    agentReplies?: {
      /** Default false. Needs `replySecret`, `replyDomain` and `ticketAccess.resolveUser`. */
      enabled?: boolean;
      /** DMARC, or aligned SPF and DKIM, must pass. Default true. */
      requireAuthentication?: boolean;
      /** Sender domains allowed to reply, e.g. ['example.com']. Default: any. */
      allowedDomains?: string[] | string;
      /** Email the staff member when their reply is rejected (3 an hour at most). Default true. */
      notifyOnRejection?: boolean;
      /**
       * Authentication-Results authserv-ids to trust (your receiving server's
       * name, e.g. 'mx.example.com'). Postmark and Mailgun replies need one to
       * pass sender authentication; SES does not. Default: none.
       */
      trustedAuthservIds?: string[] | string;
    };
    /**
     * What an emailed reply does to a resolved or closed ticket: 'always'
     * reopens both, 'resolved_only' reopens a resolved ticket and leaves a
     * closed one, 'never' leaves the status alone. Defaults: requester
     * 'never' (inbound replies have never reopened tickets here), agent 'never'.
     */
    reopenOnReply?: {
      requester?: 'always' | 'resolved_only' | 'never';
      agent?: 'always' | 'resolved_only' | 'never';
    };
    /**
     * Cut quoted history from a requester's emailed reply before it is saved.
     * An agent's emailed reply is always cut. Default false.
     */
    stripQuotedRequesterReplies?: boolean;
  };

  /**
   * Ticket notification email (docs/getting-started.md, "Ticket notification
   * email"). The confirmation and agent-reply emails a ticket's contact has
   * always received are not affected by these switches.
   */
  notifications?: {
    /**
     * Email agents: a new ticket's assignee, the assignee and followers of a
     * replied ticket, a newly assigned agent, and followers when the status
     * changes. Default false. The admin setting `notify_agents_by_email` wins
     * over this; env `ESCALATED_NOTIFY_AGENTS_BY_EMAIL` is read when neither is set.
     */
    agentsByEmail?: boolean;
    /**
     * Email requesters about status changes, and requesters who are host users
     * (not contacts) about their new tickets and agents' replies. Default false.
     * The admin setting `notify_requesters_by_email` wins over this; env
     * `ESCALATED_NOTIFY_REQUESTERS_BY_EMAIL` is read when neither is set.
     */
    requestersByEmail?: boolean;
    /**
     * Email addresses (and names) for host user ids. Escalated owns no users.
     * Default: `ui.resolveUsers`. Without either, only contacts are mailed.
     */
    resolveUsers?: (
      ids: UserId[],
    ) =>
      | Array<{ id: UserId; name?: string | null; email?: string | null }>
      | Promise<Array<{ id: UserId; name?: string | null; email?: string | null }>>;
    /**
     * The ticket link in a notification. Default: the agent or customer
     * ticket screen under `appUrl` when the UI is on, and for a contact the
     * guest link the confirmation email uses. Return null for no link.
     */
    ticketUrl?: (
      ticket: { id: number; referenceNumber: string },
      recipient: { userId: UserId | null; isAgent: boolean; email: string },
    ) => string | null | Promise<string | null>;
  };

  /**
   * Default guest identity policy for public (anonymous) ticket submission.
   *   - `unassigned`: ticket.requesterId = 0. Contact carries the identity.
   *   - `guest_user`: ticket.requesterId = guestUserId (single shared host user).
   *   - `prompt_signup`: ticket.requesterId = 0; emit a signup invite event.
   *
   * Admins may override this at runtime via the settings store.
   */
  guestPolicy?:
    | { mode: 'unassigned' }
    | { mode: 'guest_user'; guestUserId: UserId }
    | { mode: 'prompt_signup'; signupUrlTemplate?: string };

  /**
   * Per-client-IP rate limits on the unauthenticated guest endpoints
   * (`POST widget/tickets`, `POST widget/tickets/:id/replies`,
   * `POST widget/chat/start`, and `verification`/`lookup` on the widget and
   * guest routes). A request over
   * the limit gets `429` with `Retry-After`. The client IP is `req.ip`; behind
   * a proxy the host must configure its HTTP adapter's `trust proxy`, or every
   * guest shares the proxy's address.
   */
  guestRateLimit?: {
    /** Default true. Set false only when the host already throttles upstream. */
    enabled?: boolean;
    /** Guest ticket submissions per IP per minute. Default 5. */
    ticketsPerMinute?: number;
    /** Guest replies per IP per minute. Default 10. */
    repliesPerMinute?: number;
    /** Widget chats started per IP per minute. Default 5. */
    chatsPerMinute?: number;
    /** Guest code requests and lookups per IP per minute. Default 10. */
    verificationsPerMinute?: number;
    /**
     * Where the counters live. Default: the in-memory `@nestjs/throttler`
     * store, which is per process. A multi-instance deployment should pass a
     * shared `ThrottlerStorage` (e.g. a Redis-backed one).
     */
    storage?: ThrottlerStorage;
  };

  /**
   * Verified guest access (docs/guest-access.md): guests prove their email
   * with an emailed code and open tickets with expiring grants.
   */
  guestAccess?: {
    /**
     * Key for the email and code digests and the grant encryption. Default:
     * `ESCALATED_GUEST_ACCESS_SECRET`, else `inbound.replySecret`. Without one
     * a random per-process key is used, so grants do not survive a restart
     * and are not shared between instances.
     */
    secret?: string;
    /** Grant lifetime in minutes. Default 1440 (24 h), clamped to 5 minutes .. 7 days. */
    ttlMinutes?: number;
    /** Codes one client IP may request for one mailbox per hour. Default 3. */
    challengesPerClientPerHour?: number;
    /** Codes one mailbox may receive per hour, across clients. Default 10. */
    challengesPerMailboxPerHour?: number;
    /**
     * Keep accepting the permanent guest tokens issued before verified access
     * (`?guest_token=`, `X-Guest-Token`), during a transition. Default false.
     */
    legacyTokens?: boolean;
    /**
     * Delivers a code. Default: the package mailer (`mail`). Hosts may send it
     * their own way.
     */
    sendCode?: (
      email: string,
      code: string,
      purpose: 'ticket' | 'chat' | 'lookup',
    ) => Promise<void> | void;
  };

  /**
   * The shared Vue 3 + Inertia screens (`@escalated-dev/escalated`) for agents,
   * customers and admins. Off by default, which keeps the package API-only;
   * escalated-laravel defaults this to on, and a future minor will too. See
   * docs/ui.md.
   */
  ui?: EscalatedUiOptions;

  /**
   * Debug mode (default: false). While on, an Inertia visit to an Escalated
   * screen that fails with a 500 is not answered with the generic
   * `Escalated/Error` page: the exception goes on to the app's global filters
   * and Nest's own handling (which logs the stack), as escalated-laravel leaves
   * it to the framework's debug page under `APP_DEBUG`. Other statuses still get
   * the page. Never turn it on in production.
   */
  debug?: boolean;

  /** App name for branding */
  appName?: string;

  /** App URL for links in emails */
  appUrl?: string;

  /** Max file upload size in bytes (default: 10MB) */
  maxFileSize?: number;

  /**
   * File types accepted from inbound mail: a type (`application/pdf`), a group
   * (`image/*`) or an extension (`.docx`). A group leaves out markup and scripts
   * such as HTML and SVG; name `image/svg+xml` or `.svg` to accept one.
   */
  allowedFileTypes?: string[];

  /** Webhook retry attempts (default: 3) */
  webhookMaxRetries?: number;

  /**
   * Other sites that may embed the widget: `scheme://host[:port]` origins,
   * optionally `https://*.example.com` for every subdomain (not the apex).
   * Merged with `ESCALATED_WIDGET_ALLOWED_ORIGINS` (comma separated) and the
   * `widget_allowed_origins` admin setting. A bare `*` and entries with a path
   * are ignored. Empty by default: no other site gets CORS access until listed.
   * See docs/embedding-the-widget.md.
   */
  widgetOrigins?: string[];

  /**
   * Install-level access switches (ADR 2026-10-29-configurable-access-features),
   * all off by default. Each falls back to its env var (`ESCALATED_ROLES_PERMISSIONS`,
   * `ESCALATED_TWO_FACTOR`, `ESCALATED_SSO`, `true`/`1` for on). They are read
   * from configuration only: no admin setting changes them.
   *
   * Off: the feature's screens and routes answer 404, nothing is enforced and
   * the host's admin/agent guards decide everything, as before. On: enforced.
   * See docs/access-control.md.
   */
  access?: {
    /**
     * Every admin and agent route also needs its permission (the map in
     * `src/access/route-permissions.ts`) from the user's Escalated role.
     */
    rolesPermissions?: boolean;
    /** Host permission slugs for REST and MCP token owners when built-in roles are off. */
    staffPermissions?: (userId: UserId) => string[] | Promise<string[]>;
    /**
     * Staff with a confirmed TOTP enrolment must pass the two-factor challenge
     * (`/escalated/two-factor/challenge`) in their session before any admin or
     * agent route. Needs a sealing key (`twoFactor.secret`) and a session: the
     * host's (`req.session`), else Escalated's own when express-session is
     * installed (see `session`).
     */
    twoFactor?: boolean;
    /**
     * Sign-in through the provider chosen in Admin > Settings > SSO (SAML,
     * OAuth 2 / OIDC or JWT) at `/escalated/sso/*`. Finds users through
     * `userEntity` and signs them in with passport or the session unless the
     * `sso` hooks below say otherwise.
     */
    sso?: boolean;
  };

  /**
   * Single sign-on, used while `access.sso` is on. The provider and its
   * fields are chosen in Admin > Settings > SSO; these are the install-level
   * rules around it, and the hooks into the host's users and login.
   */
  sso?: {
    /**
     * The host user with this email (match case-insensitively), or null.
     * Default: the `userEntity` row whose `userEmailColumn` matches.
     */
    findUserByEmail?: (email: string) => Promise<SsoHostUser | null> | SsoHostUser | null;
    /** The email column of `userEntity` for the default lookup. Default `email`. */
    userEmailColumn?: string;
    /**
     * Creates a host user for an unknown email when `createUsers` is on, with
     * an unusable random password. There is no default: without it unknown
     * emails are refused even with `createUsers` on.
     */
    createUser?: (identity: { email: string; name: string }) => Promise<SsoHostUser> | SsoHostUser;
    /**
     * Signs the user in on the host. Default: passport's `req.login(user)` when
     * the request has one; else the user is kept in the session (the host's or
     * Escalated's own) and becomes `req.user` on Escalated's routes (read it on
     * your own routes with `ssoSessionUser(req)`); else sign-in is refused.
     */
    signIn?: (request: any, user: SsoHostUser) => Promise<void> | void;
    /** SAML SP entity ID. Default `ESCALATED_SSO_SP_ENTITY_ID`, else the SP metadata URL. */
    spEntityId?: string;
    /** Accept SAML responses that answer no request. Default `ESCALATED_SSO_ALLOW_IDP_INITIATED`, else false. */
    allowIdpInitiated?: boolean;
    /** The `aud` a JWT must carry. Default `ESCALATED_SSO_JWT_AUDIENCE`, else `appUrl`. */
    jwtAudience?: string;
    /** Seconds of clock skew for SAML and JWT times (max 300). Default `ESCALATED_SSO_CLOCK_SKEW`, else 120. */
    clockSkew?: number;
    /** Create a host user for an unknown email. Default `ESCALATED_SSO_CREATE_USERS`, else false. */
    createUsers?: boolean;
    /**
     * With roles & permissions on, give the user the Escalated role the IdP
     * asserts (by slug). Default `ESCALATED_SSO_SYNC_ROLES`, else false.
     */
    syncRoles?: boolean;
    /** Where to land after sign-in. Default `ESCALATED_SSO_REDIRECT_TO`, else the agent dashboard. */
    redirectTo?: string;
  };

  /**
   * Two-factor settings, used while `access.twoFactor` is on.
   */
  twoFactor?: {
    /**
     * Every staff user must enrol before using anything else. Default
     * `ESCALATED_TWO_FACTOR_REQUIRED`, else false. The `two_factor_required`
     * admin setting wins once saved.
     */
    required?: boolean;
    /** The issuer authenticator apps show. Default `ESCALATED_TWO_FACTOR_ISSUER`, else `appName`. */
    issuer?: string;
    /**
     * Key that seals TOTP secrets and recovery codes at rest. Default
     * `ESCALATED_TWO_FACTOR_SECRET`, else `guestAccess.secret`, else
     * `ESCALATED_GUEST_ACCESS_SECRET`, else `inbound.replySecret`. Keep it
     * stable: enrolments sealed with another key cannot be read.
     */
    secret?: string;
  };

  /**
   * Fallback language for i18n when none is detected from the request
   * (default: `'en'`). The full set of supported languages comes from
   * the central `@escalated-dev/locale` package.
   */
  fallbackLanguage?: string;

  /**
   * Absolute path to a host-app override directory for translations.
   * Files placed here win over both the central package and the
   * in-repo overrides, namespaced by `<lang>/<namespace>.json`.
   */
  i18nOverridesPath?: string;

  /**
   * Newsletter system. Disabled by default. When `enableNewsletters` is
   * false, the NewsletterModule is not imported, no entities are
   * registered, and the scheduler tick does not run.
   */
  enableNewsletters?: boolean;

  newsletters?: {
    defaultFrom?: string;
    defaultReplyTo?: string;
    defaultTheme?: string;
    /** Sends per minute. Default 60. */
    rateLimitPerMinute?: number;
    /** Deliveries pulled per dispatcher tick. Default 50. */
    batchSize?: number;
    /** When false, the renderer skips pixel injection and click rewriting. */
    trackingEnabled?: boolean;
    /** Bounce rate at which a campaign auto-pauses. Default 0.05 (5%). */
    autoPauseBounceRate?: number;
    /** Minimum deliveries before auto-pause kicks in. Default 100. */
    autoPauseThreshold?: number;
    /** Reclaim `queued` rows older than this. Default 10 minutes. */
    claimTimeoutMinutes?: number;
    /** Absolute path to a directory containing `<slug>.hbs` theme files. */
    themesDir?: string;
    brand?: {
      name?: string;
      accent?: string;
      logoUrl?: string;
      physicalAddress?: string;
    };
  };

  /**
   * Host-defined custom ticket actions. Each visible action renders as a button
   * on the agent ticket screen and, when clicked, dispatches the
   * `TicketCustomActionTriggered` event. Actions may be objects implementing
   * the `TicketAction` interface or plain `TicketActionConfig` objects.
   */
  ticketActions?: {
    actions?: (TicketAction | TicketActionConfig)[];
  };

  /**
   * Host-app entities a ticket can be *about* (Project, Customer, asset, …).
   * `types` is the allowlist for the agent API; `resolver` maps a stored
   * type/id pair to a {@link TicketSubject} for serialization.
   */
  ticketSubjects?: {
    types?: string[];
    resolver?: (type: string, id: string) => Promise<TicketSubject | null>;
  };

  /**
   * Host-app authentication callbacks for the general JSON API
   * (`/api/v1/auth/*`) consumed by the Flutter app. Escalated owns no
   * credentials or sessions, so it ships no password-hashing dependency; the
   * host implements only the callbacks it needs. Each returns the JSON payload
   * to send (e.g. token + user) on success, or `null` for an auth failure
   * (401). An unconfigured callback responds `501`.
   */
  apiAuth?: {
    authenticate?: (params: Record<string, any>) => Promise<Record<string, any> | null>;
    register?: (params: Record<string, any>) => Promise<Record<string, any> | null>;
    validate?: (token: string) => Promise<Record<string, any> | null>;
    refresh?: (token: string) => Promise<Record<string, any> | null>;
    updateProfile?: (
      token: string,
      attrs: Record<string, any>,
    ) => Promise<Record<string, any> | null>;
    logout?: (token: string) => Promise<void>;
  };

  /**
   * Sources the admin Import wizard offers (`/escalated/admin/import`), as
   * escalated-laravel's `import.adapters` filter. Escalated ships none: a
   * Zendesk or Freshdesk adapter is the host's or a plugin package's.
   */
  importAdapters?: ImportAdapter[];

  /**
   * Key that seals source credentials between wizard steps and on the job.
   * Default: `guestAccess.secret`, else `ESCALATED_GUEST_ACCESS_SECRET`, else
   * `inbound.replySecret`, else a random per-process key (a restart then
   * drops the credentials of jobs not yet finished).
   */
  importSecret?: string;

  /**
   * The host user with this email, or null. Imported agents must resolve
   * through it; imported contacts that do become those users, the others
   * Escalated contacts.
   */
  importUserIdByEmail?: (email: string) => Promise<UserId | null> | UserId | null;

  /**
   * Hands a started or resumed import to the host's queue, whose worker calls
   * `ImportJobService.run(jobId)`. Default: runs in this process after the
   * response.
   */
  importDispatcher?: (jobId: string) => void;

  /**
   * Stores the bytes of imported attachments (a `LocalFileAttachmentStorage`
   * rooted outside anything the web server serves, or the host's S3/GCS
   * storage); they are served only by the authorised download route. Default:
   * the `ATTACHMENT_STORAGE` provider when one is visible, else none, and then
   * every imported attachment fails.
   */
  importAttachmentStorage?: AttachmentStorage;

  /** Caps one imported attachment, in KB. Default: Laravel's live-upload limit, 10240. */
  importAttachmentMaxKb?: number;

  /**
   * AI assist (docs/ai-assist.md): Suggest reply, Summarize and Rewrite on the
   * agent ticket page, through a provider connection an admin adds under
   * Admin > Settings > AI assist (bring your own key). Off by default: while
   * it is off every AI route answers 404 and nothing is sent anywhere.
   *
   * Every value except `timeout`, `maxContextCharacters`, `secret` and
   * `storage` is a fallback for an admin setting (`ai_enabled`,
   * `ai_default_connection_id`, `ai_feature_suggest_reply`, ...): a value
   * saved on the admin page wins.
   */
  ai?: {
    /** `ai_enabled`. Default `ESCALATED_AI_ENABLED`, else false. */
    enabled?: boolean;
    /** `ai_default_connection_id`. Default null: the oldest active connection. */
    defaultConnectionId?: number | null;
    /** `ai_feature_suggest_reply`. Default true. */
    featureSuggestReply?: boolean;
    /** `ai_feature_summarize`. Default true. */
    featureSummarize?: boolean;
    /** `ai_feature_rewrite`. Default true. */
    featureRewrite?: boolean;
    /** `ai_instructions`: added to every prompt (tone, company facts, sign-off). Default ''. */
    instructions?: string;
    /** `ai_include_internal_notes`. Default false. */
    includeInternalNotes?: boolean;
    /** `ai_include_customer_email`. Default false. */
    includeCustomerEmail?: boolean;
    /** `ai_knowledge_base`: up to 3 matching published articles in Suggest reply. Default true. */
    knowledgeBase?: boolean;
    /** `ai_max_output_tokens`. Default 800. */
    maxOutputTokens?: number;
    /** `ai_temperature`. Default 0.3. */
    temperature?: number;
    /** `ai_requests_per_minute`, per agent. Default 10. */
    requestsPerMinute?: number;
    /** `ai_log_content`: keep prompts and answers in the usage log, sealed. Default false. */
    logContent?: boolean;
    /** Seconds to wait for the provider. Default `ESCALATED_AI_TIMEOUT`, else 60. */
    timeout?: number;
    /** Characters of ticket text sent at most; the oldest messages go first. Default 24000. */
    maxContextCharacters?: number;
    /**
     * Key that seals provider API keys (and logged content) at rest. Default
     * `ESCALATED_AI_SECRET`, else `twoFactor.secret`,
     * `ESCALATED_TWO_FACTOR_SECRET`, `guestAccess.secret`,
     * `ESCALATED_GUEST_ACCESS_SECRET`, then `inbound.replySecret`. Keep it
     * stable: keys sealed with another one cannot be read. Without any, only
     * connections without an API key (local servers) can be saved.
     */
    secret?: string;
    /**
     * Where the per-agent rate limit counts. Default: the in-memory
     * `@nestjs/throttler` storage, which is per process.
     */
    storage?: ThrottlerStorage;
  };

  /**
   * The MCP server (docs/mcp.md): agents connect their own AI assistant
   * (Claude Code, Claude Desktop, Cursor, VS Code and other MCP clients) to
   * work tickets as themselves at `POST /escalated/api/v1/mcp`. Off by
   * default: while it is off the endpoint and the agent's "AI assistants"
   * page answer 404.
   *
   * `enabled`, `allowCustomerReplies` and `allowTicketUpdates` are fallbacks
   * for the admin settings `mcp_enabled`, `mcp_allow_customer_replies` and
   * `mcp_allow_ticket_updates` (Admin > Settings > MCP server): a value saved
   * there wins.
   */
  mcp?: {
    /** `mcp_enabled`. Default `ESCALATED_MCP_ENABLED`, else false. */
    enabled?: boolean;
    /** `mcp_allow_customer_replies`. Default `ESCALATED_MCP_ALLOW_CUSTOMER_REPLIES`, else false. */
    allowCustomerReplies?: boolean;
    /** `mcp_allow_ticket_updates`. Default `ESCALATED_MCP_ALLOW_TICKET_UPDATES`, else true. */
    allowTicketUpdates?: boolean;
    /**
     * Browser origins, besides this app's own (and `appUrl`), allowed to call
     * the endpoint. Desktop and command-line clients send no Origin.
     */
    allowedOrigins?: string[];
  };

  /**
   * Plugins built with `@escalated-dev/plugin-sdk`: pass the `definePlugin()`
   * objects. They run in this process, are listed in Admin > Plugins, and do
   * nothing until an admin activates them there. Installing one is a
   * deployment (add the package, list it here); there is no upload. Two
   * plugins whose names give one slug fail at boot.
   */
  plugins?: EscalatedPluginDefinition[];
}

/** A host user as single sign-on sees it. */
export interface SsoHostUser {
  id: UserId;
  email?: string | null;
  name?: string | null;
}

export const ESCALATED_OPTIONS = 'ESCALATED_OPTIONS';

/**
 * Where the package's own rate limits count when the options name no storage. A
 * token of its own, so it is never the host's `ThrottlerStorage`.
 */
export const ESCALATED_THROTTLER_STORAGE = 'ESCALATED_THROTTLER_STORAGE';

export const defaultOptions: EscalatedModuleOptions = {
  routePrefix: 'escalated',
  enableWebsockets: false,
  enableKnowledgeBase: true,
  enableCsat: true,
  enable2fa: false,
  appName: 'Escalated',
  maxFileSize: 10 * 1024 * 1024,
  allowedFileTypes: ['image/*', 'application/pdf', 'text/*', '.doc', '.docx', '.xls', '.xlsx'],
  webhookMaxRetries: 3,
  slaWarningMinutes: 30,
  widgetOrigins: [],
  fallbackLanguage: 'en',
  guestRateLimit: {
    enabled: true,
    ticketsPerMinute: 5,
    repliesPerMinute: 10,
  },
  enableNewsletters: false,
  newsletters: {
    defaultTheme: 'default',
    rateLimitPerMinute: 60,
    batchSize: 50,
    trackingEnabled: true,
    autoPauseBounceRate: 0.05,
    autoPauseThreshold: 100,
    claimTimeoutMinutes: 10,
  },
  ticketActions: {
    actions: [],
  },
  ticketSubjects: {
    types: [],
  },
};
