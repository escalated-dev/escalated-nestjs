# Getting started

## Requirements

- `@escalated-dev/escalated` 0.12.16 or later for the shared agent and admin pages
- Node.js 22+ for the current dependency graph
- NestJS 11
- TypeORM 0.3.x (the published peer range)
- PostgreSQL, MySQL or SQLite (`better-sqlite3`), the databases the tests run on.
  MariaDB is handled like MySQL but is not part of the test runs. Prefer
  `type: 'mariadb'` for it. Other TypeORM databases, such
  as SQL Server and Oracle, are not supported

The manifest's broader Node 20 and Nest 10 compatibility declarations are under
review. See the [dependency audit](dependency-audit.md) for the existing
engine mismatch, installed-host checks and held major upgrades.

## Installation

The package is not on npm. Run these from your app's directory: they build
the tagged GitHub release next to it and install the archive. Keep
`escalated-packages/` with the app (commit it, or keep it wherever your
deploys install from) so installs from the lockfile keep working. The
[Escalated installer](https://github.com/escalated-dev/escalated/blob/main/installer/README.md)
runs the same build and checks the release commit first.

```bash
git clone --depth 1 --branch v1.2.22 https://github.com/escalated-dev/escalated-nestjs.git ../escalated-nestjs
npm --prefix ../escalated-nestjs ci
npm --prefix ../escalated-nestjs run build
mkdir -p escalated-packages
npm pack ../escalated-nestjs --pack-destination escalated-packages
npm install ./escalated-packages/escalated-dev-escalated-nestjs-1.2.22.tgz
```

For a later release, change both version numbers. Once the package is
published to npm, `npm install @escalated-dev/escalated-nestjs` replaces
these steps.

## Setup

### 1. Import the module

```typescript
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EscalatedModule } from '@escalated-dev/escalated-nestjs';
import { AdminGuard, AgentGuard, CustomerGuard } from './auth'; // your own guards

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: 'localhost',
      port: 5432,
      database: 'myapp',
      username: 'user',
      password: 'pass',
      autoLoadEntities: true,
      synchronize: true, // disable in production
    }),
    EscalatedModule.forRoot({
      routePrefix: 'escalated',
      // Required: admin, agent and customer routes refuse every request without them.
      adminGuard: AdminGuard,
      agentGuard: AgentGuard,
      customerGuard: CustomerGuard,
      appName: 'My App',
      appUrl: 'https://myapp.com',
      enableWebsockets: false,
      enableKnowledgeBase: true,
      enableCsat: true,
    }),
  ],
})
export class AppModule {}
```

### 2. Configuration options

| Option                | Type      | Default       | Description                                                                                                                                                         |
| --------------------- | --------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routePrefix`         | `string`  | `'escalated'` | URL prefix for all routes                                                                                                                                           |
| `connection`          | `string`  | --            | Named TypeORM DataSource for Escalated's tables (default DataSource when unset)                                                                                     |
| `enableWebsockets`    | `boolean` | `false`       | Enable Socket.IO real-time broadcasting                                                                                                                             |
| `enableKnowledgeBase` | `boolean` | `true`        | Enable KB articles and categories                                                                                                                                   |
| `enableCsat`          | `boolean` | `true`        | Enable satisfaction surveys                                                                                                                                         |
| `enable2fa`           | `boolean` | `false`       | Deprecated and unused; two-factor is `access.twoFactor`                                                                                                             |
| `appName`             | `string`  | `'Escalated'` | Branding name for emails                                                                                                                                            |
| `appUrl`              | `string`  | --            | Base URL for links                                                                                                                                                  |
| `debug`               | `boolean` | `false`       | A 500 on an Inertia visit to a screen reaches your filters and Nest's handling instead of the generic Error page (see [docs/ui.md](ui.md#errors)). Development only |

### Database connection

By default Escalated's entities register against your default TypeORM
DataSource. Name a different one to keep the support tables somewhere else — a
schema shared with a legacy system, a separate reporting store, or simply out
of your primary database:

```ts
(TypeOrmModule.forRoot({ name: 'support' /* ... */ }),
  EscalatedModule.forRoot({
    connection: 'support',
  }));
```

The name is whatever you passed to `TypeOrmModule.forRoot({ name })`.

Every service in the package injects its repository with a plain
`@InjectRepository(X)`, which binds the default DataSource's token where the
decorator is written — long before your connection name is known. Escalated
registers its entities against the named DataSource and aliases those default
tokens onto it, so the whole package follows your choice with no change to how
you consume it.

**Your user entity does not move.** It belongs to your application, and
Escalated stores host user ids as plain unconstrained columns precisely so the
two can live on different connections — there is no foreign key that would have
to span them.
| `maxFileSize` | `number` | `10485760` | Max upload size in bytes |
| `webhookMaxRetries` | `number` | `3` | Webhook retry attempts |
| `access` | `object` | all off | Install-level access switches: `rolesPermissions`, `twoFactor`, `sso` (env `ESCALATED_ROLES_PERMISSIONS`, `ESCALATED_TWO_FACTOR`, `ESCALATED_SSO`) (see [docs/access-control.md](access-control.md)) |
| `guestAccess` | `object` | -- | Verified guest access: `secret`, `ttlMinutes`, code budgets, `legacyTokens`, `sendCode` (see [docs/guest-access.md](guest-access.md)) |
| `slaWarningMinutes` | `number` | `30` | Minutes before an SLA deadline that `sla.warning` fires (`0` = off) |
| `widgetOrigins` | `string[]` | `[]` | Sites that may embed the widget (see [Embedding the widget](embedding-the-widget.md)) |
| `adminGuard` | `class` | -- | Guard for `/escalated/admin/*`. Unset refuses every admin route (see Route guards) |
| `agentGuard` | `class` | -- | Guard for `/escalated/agent/*`. Unset refuses every agent route |
| `customerGuard` | `class` | -- | Guard for `/escalated/customer/tickets/*`. Unset refuses every customer ticket route |
| `customerRouteGuards` | `class[]` | `[]` | Extra guards after `customerGuard` on the customer ticket routes and the customer knowledge base (see [Staff-only installs](#staff-only-installs)) |
| `widget.enabled` | `boolean` | `true` | Register the widget routes (`/escalated/widget/*`). Env `ESCALATED_WIDGET_ENABLED` |
| `guest.routesEnabled` | `boolean` | `true` | Register the guest portal routes (`/escalated/guest/*`). Env `ESCALATED_GUEST_ROUTES` |
| `userResolver` | `function` | -- | Extract user from request |
| `userEntity` | `class \| string` | -- | Your user entity (or table); SSO finds users in it by email when `sso.findUserByEmail` is unset |
| `session` | `object \| false` | -- | Escalated's own session for its routes when the host mounts none (two-factor and SSO; needs `express-session`) |
| `mail` | `object` | -- | Outbound email config (see below) |
| `inbound` | `object` | -- | Inbound email config (see below) |
| `notifications` | `object` | all off | Ticket notification email to agents and requesters (see below) |
| `guestPolicy` | `object` | unassigned | Guest identity policy (see below) |
| `ticketActions` | `object` | `{actions:[]}`| Custom agent ticket actions (see below) |
| `ticketSubjects` | `object` | `{types:[]}` | Host entities a ticket is about (see below) |

#### Route guards (`adminGuard`, `agentGuard`, `customerGuard`)

Escalated owns no users or sessions, so your app decides who is an admin, an agent or a customer. Give each route group a guard:

| Option                                 | Routes it protects              |
| -------------------------------------- | ------------------------------- |
| `adminGuard`                           | `/escalated/admin/*`            |
| `agentGuard`                           | `/escalated/agent/*`            |
| `customerGuard`                        | `/escalated/customer/tickets/*` |
| either `agentGuard` or `customerGuard` | `/escalated/attachments/*`      |

**Route groups fail closed.** When a group's guard is not configured, every request to that group is refused with `403` and a warning is logged once. The routes are never open by default.

A guard is any NestJS `CanActivate`, given as a class or an instance. If you also register the class as a provider in your own module, Escalated uses that instance, so the guard can inject your services. Otherwise Escalated creates it with dependency injection inside its own module. An exception thrown by the guard (for example `UnauthorizedException`) is sent as the response; a guard that returns `false` produces `403`.

Controllers read the acting user from `req.user.id`, so authenticate the request and set `req.user` in the guard, or in middleware that runs before it. This is Escalated's user contract: `req.user = { id, name?, email? }`, where `id` is your user's primary key (a number or a string). A passport strategy that returns `{ sub }` or `{ userId }` must map it to `id`. When a guard admits a request without one, staff actions answer `401` with a message naming the contract (and the keys `req.user` did have), and the same message is logged once.

**Setup check.** At startup Escalated logs a warning for each route group guard that is missing or is not a `CanActivate`. Admins can read the same list, with the recurring jobs' status, from `GET /escalated/admin/status`:

```json
{
  "scheduler": {
    "healthy": true,
    "last_run_at": "2026-11-24T12:00:00.000Z",
    "message": "The recurring jobs are running.",
    "commands": [
      { "command": "EscalatedSchedulerService.checkSlaBreaches()", "interval": "every minute" }
    ]
  },
  "setup": [
    {
      "check": "customerGuard",
      "message": "customerGuard is not configured, so every /escalated/customer/tickets/* route answers 403. ..."
    }
  ]
}
```

```typescript
@Injectable()
export class SupportAdminGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.auth.userFromRequest(req); // your authentication
    if (!user) throw new UnauthorizedException();
    req.user = user;
    return user.isAdmin;
  }
}

@Module({
  imports: [
    EscalatedModule.forRoot({
      adminGuard: SupportAdminGuard,
      agentGuard: SupportAgentGuard,
      customerGuard: SupportCustomerGuard,
    }),
  ],
  providers: [AuthService, SupportAdminGuard, SupportAgentGuard, SupportCustomerGuard],
})
export class AppModule {}
```

None of the three guards apply to these routes, which are public or carry their own authentication:

- `/escalated/widget/*`, including widget chat, and `/escalated/guest/*` (public; guests prove their email with a code and read their ticket with an expiring grant, see [Verified guest access](guest-access.md)). Turn either group off with `widget: { enabled: false }` or `guest: { routesEnabled: false }` (env `ESCALATED_WIDGET_ENABLED=false`, `ESCALATED_GUEST_ROUTES=false`): its routes are then not registered at all. Both are on by default.
- `/escalated/customer/kb/*` and `/escalated/kb` (published knowledge base articles; guarded once `customerRouteGuards` is set, see below)
- `/escalated/webhook/email/*` (`X-Escalated-Inbound-Secret`, see below)
- `/escalated/api/v1/auth/*` (your `apiAuth` callbacks)
- `/escalated/api/v1/mobile/guest/*` (the mobile guest API: email codes and expiring grants, see [Verified guest access](guest-access.md#mobile-guest-api))
- `/escalated/n/*` and `/escalated/webhooks/newsletter/*` (newsletter tracking, unsubscribe and ESP webhooks)

The newsletter admin routes (`/admin/newsletters/*`) check the `newsletters.manage` and `newsletters.send` permissions on every request.

#### Staff-only installs

By default any user your `customerGuard` admits can list and raise tickets, and the customer knowledge base is public. When only your staff use Escalated, close the portal:

```typescript
EscalatedModule.forRoot({
  adminGuard: SupportAdminGuard,
  agentGuard: SupportAgentGuard,
  customerGuard: SignedInGuard,
  // Run after customerGuard on the customer ticket routes and the customer
  // knowledge base; every one must admit the request (false gives 403).
  customerRouteGuards: [SupportStaffGuard],
  guest: { routesEnabled: false }, // no /escalated/guest/* routes
  widget: { enabled: false }, // no /escalated/widget/* routes
});
```

`customerRouteGuards` takes `CanActivate` classes or instances, like the other guards. It applies to `/escalated/customer/tickets/*` and the customer screens, to customer attachment downloads, and to the customer knowledge base (`/escalated/customer/kb/*`, `/escalated/kb`). While it is empty (the default) nothing changes; once it is set, the knowledge base also runs `customerGuard` first, so it is no longer public.

#### Required: schedule the recurring jobs

SLA checks, escalation rules, automations and snooze wake-ups are recurring jobs. `EscalatedModule` registers them with `@nestjs/schedule` in the process that imports it, so an app that stays up needs nothing more. If yours does not stay up to run cron jobs (serverless functions, or a setup where the process that imports `EscalatedModule` is not a long-running one), call them from your own scheduler on these intervals:

| Job, on `app.get(EscalatedSchedulerService)`                            | Interval        |
| ----------------------------------------------------------------------- | --------------- |
| `checkSlaBreaches()` (SLA breaches and warnings; records the heartbeat) | every minute    |
| `unsnoozeTickers()` (snooze wake-ups)                                   | every minute    |
| `processEscalations()` (escalation rules)                               | every 5 minutes |
| `runAutomations()` (time-based automations)                             | every 5 minutes |
| `retryWebhooks()`                                                       | every 5 minutes |
| `cleanupIdleChatSessions()`                                             | every minute    |
| `runPluginCron()`                                                       | every minute    |
| `purgeExpiredData()` (data retention)                                   | daily at 03:30  |

Each run of `checkSlaBreaches()` records a heartbeat (the `scheduler_heartbeat_at` row of `escalated_settings`). When it is missing or older than 15 minutes, the admin Settings, Reports and Reports dashboard screens get a `scheduler` prop with `healthy: false` and the list above (the screens show it as a warning), `GET /escalated/admin/status` says the same, and a warning is logged.

#### Outbound email (`mail`)

```typescript
EscalatedModule.forRoot({
  mail: {
    from: 'support@example.com',
    transport: {
      host: 'smtp.example.com',
      port: 587,
      auth: { user: 'x', pass: 'y' },
    },
  },
});
```

When `mail` is absent, the `MailerModule` is not registered and `EmailService` silently no-ops — modules boot cleanly without a transport.

The 3.x mailer can install older versions of `glob` and `minimatch`. npm only
applies overrides from the root project. If `npm audit --omit=dev` flags
that dependency chain, merge this entry into your application's
`package.json` on Node 20 or 22 and later.

```json
{
  "overrides": {
    "@nestjs-modules/mailer": {
      "glob": "^15.0.8"
    }
  }
}
```

Run `npm install`, review the lockfile, then check `npm ls glob minimatch --omit=dev`
and `npm audit --omit=dev`. Remove the override once the mailer resolves
patched versions on its own.

#### Inbound email (`inbound`)

```typescript
EscalatedModule.forRoot({
  inbound: {
    replyDomain: 'reply.example.com', // domain in our Message-ID + Reply-To
    replySecret: '32-byte-hex-secret', // HMAC key for signed reply-to
    webhookSecret: 'shared-secret', // X-Escalated-Inbound-Secret header value
    provider: 'postmark', // parser adapter
  },
});
```

Webhook endpoint: `POST /escalated/webhook/email/inbound`. Guard requires `X-Escalated-Inbound-Secret` header to match `webhookSecret` (constant-time compare).

How an inbound email is routed:

- **Finding the ticket.** With `replySecret` set (outbound mail then carries `reply+{id}.{hmac8}@replyDomain` as its Reply-To), only that signed address identifies a ticket. Without a secret, the `In-Reply-To` / `References` headers and a `[TK-XXX]` subject reference are used instead.
- **Sender check.** A matched email becomes a reply only when the `From` address (case-insensitive) is the ticket's requester: the ticket's Contact, or a Contact linked to the requester user. The reply is posted as that requester. Identity is never taken from `From`, so an email naming an agent's address is not posted as that agent; agents reply in the app.
- **Everything else** (no match, or a sender who is not the requester) creates a new ticket for the sender, so mail is never dropped and the matched ticket is left untouched.
- **Agent replies by email** (off by default): with `inbound.agentReplies.enabled` or the `agent_replies_enabled` setting, staff notifications carry a Reply-To bound to the staff member, and their reply from their own mailbox posts on the ticket. See [agent-email-replies.md](agent-email-replies.md), which also covers the reopen and quote-stripping options for emailed replies.

`From` can still be forged for the requester's own address, so also have your inbound provider enforce SPF/DKIM/DMARC.

**Postmark attachments.** Postmark sends each file, inline images included, base64-encoded in the webhook's `Attachments`. To keep them, set `inbound.postmark.attachmentStorage` to an `AttachmentStorage` (such as `LocalFileAttachmentStorage`) whose paths your attachment controller can serve. They are saved on the new ticket or reply under the upload rules IMAP uses: at most `maxFileSize` bytes each (default 10 MiB) and a type in `allowedFileTypes`. Skipped files, a missing storage and storage errors are logged; the message itself is still delivered, and a redelivered message saves nothing again. Postmark posts up to 35 MB of JSON, more than Express's default 100 KB body limit, so raise it, for example with `app.useBodyParser('json', { limit: '35mb' })` on a `NestExpressApplication`.

```typescript
inbound: {
  // ...
  provider: 'postmark',
  postmark: { attachmentStorage: new LocalFileAttachmentStorage('/var/escalated/attachments') },
},
```

**Mailgun attachments.** A Mailgun route that forwards to the webhook posts a message with files as `multipart/form-data`, each file (inline images included) as `attachment-1`, `attachment-2` and so on; a route whose URL ends in `json` sends them base64-encoded in `attachments` instead. To keep them, set `inbound.mailgun.attachmentStorage`. They are saved in attachment order, under the same rules and with the same logging as Postmark's, and a redelivered message saves nothing again. The webhook reads the multipart body itself, after checking the shared secret, so the host needs no multipart parser; it accepts fields and files of up to 25 MB, the largest message Mailgun takes, and needs `@nestjs/platform-express`. A message without files arrives form-encoded, so raise Express's 100 KB urlencoded limit for long messages, for example with `app.useBodyParser('urlencoded', { limit: '25mb', extended: true })`, and the JSON limit as well if the route uses a `json` URL.

A route that stores the message (`store(notify=...)`) instead lists its files only by URL, and Mailgun serves those only with the account's API key. This package holds no Mailgun API key, so it does not fetch them: the message is delivered without its files and a warning is logged. Use `forward()` to the webhook to receive files, or fetch them yourself with `AttachmentDownloader` and `basicAuth: { username: 'api', password: <your API key> }`.

```typescript
inbound: {
  // ...
  provider: 'mailgun',
  mailgun: { attachmentStorage: new LocalFileAttachmentStorage('/var/escalated/attachments') },
},
```

The inbound email record keeps the webhook payload as an audit copy. File contents sent inline (Postmark's `Attachments`, the `attachments` of a Mailgun JSON post) are left out of that copy; their names, types and content IDs stay.

#### Ticket notification email (`notifications`)

A ticket's contact (a guest known by email) has always been sent a confirmation when their ticket is created and a copy of each agent reply. That does not change. Two switches add the rest of the ticket mail, mirroring escalated-laravel. Both are off by default, so an existing install sends nothing new until an admin or the host turns them on.

| Switch     | Admin setting (wins)         | Option                            | Env                                    | Sends                                                                                                                                                     |
| ---------- | ---------------------------- | --------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agents     | `notify_agents_by_email`     | `notifications.agentsByEmail`     | `ESCALATED_NOTIFY_AGENTS_BY_EMAIL`     | New ticket: its assignee, when created assigned. Public reply: the assignee and the followers. Assigned: the new assignee. Status changed: the followers. |
| Requesters | `notify_requesters_by_email` | `notifications.requestersByEmail` | `ESCALATED_NOTIFY_REQUESTERS_BY_EMAIL` | Status changed (resolved included): the requester. A requester who is a host user rather than a contact: their new ticket and agents' public replies.     |

Admins change both on the Email settings page (`/escalated/admin/settings/email`, fields `notify_agents_by_email` and `notify_requesters_by_email`); a stored setting wins over the option, and the option over the environment.

```typescript
EscalatedModule.forRoot({
  notifications: {
    agentsByEmail: true,
    requestersByEmail: true,
    // Escalated owns no users: give it your users' addresses. Default: ui.resolveUsers.
    resolveUsers: async (ids) => users.findByIds(ids), // [{ id, email, name? }]
    // Optional. Default: the agent or customer screen under appUrl when ui.enabled.
    ticketUrl: (ticket, recipient) =>
      `${appUrl}/${recipient.isAgent ? 'desk' : 'support'}/${ticket.referenceNumber}`,
  },
});
```

Rules, as in escalated-laravel:

- Each recipient gets their own message, never a shared `To` list. Every message carries `X-Escalated-Ticket-Id`, the ticket's threading headers (`Message-ID` for the new-ticket and reply messages, `In-Reply-To` / `References` to the ticket's root otherwise) and, with `inbound` configured, the signed `reply+{id}.{hmac8}@replyDomain` Reply-To. New-ticket, assignment and status messages are marked `Auto-Submitted: auto-generated` so out-of-office replies do not answer them; reply messages carry a person's words and are not.
- Nobody is mailed about their own action: the author of a reply, an agent who assigns a ticket to themselves, a requester who changes their own ticket's status.
- Internal notes are never emailed to anyone, as in escalated-laravel (a note raises `note.created` for webhooks, plugins and workflows only). Followers who are also the requester are mailed as the requester, not as followers.
- Live chat lines and system lines are not mailed, and nothing is sent while an import runs.
- Host users without an address from `resolveUsers` are skipped (a warning is logged once when there is no hook at all); contacts are always reachable.
- A mail failure is logged and never fails the action that caused it. Without `mail`, nothing is sent.

#### Guest policy (`guestPolicy`)

Controls the identity assigned to a ticket submitted via the public form or inbound email.

```typescript
// Default: no host-app user, contact carries identity
{ mode: 'unassigned' }

// Assign all guest tickets to a shared "guest" user in the host app
{ mode: 'guest_user', guestUserId: 42 }

// Ticket stays unassigned until the guest accepts a signup invite
{ mode: 'prompt_signup', signupUrlTemplate: 'https://app.example.com/signup?token={token}' }
```

Admins can override at runtime via `PUT /escalated/admin/settings`:

```json
{ "key": "guest_policy", "type": "json", "value": { "mode": "guest_user", "guestUserId": 99 } }
```

#### Host user key type (UUID / string users)

Escalated stores references to your host app's users (ticket requester,
assignee, reply author, etc.). By default those columns are integers, matching
a classic auto-incrementing user primary key. If your host app's user table
uses a **UUID or other string primary key**, set `ESCALATED_USER_KEY_TYPE`
before the app bootstraps so the TypeORM entity columns are created as
`varchar(255)` instead of `int`:

```bash
# .env — one of: int (default) | bigint | uuid | string
ESCALATED_USER_KEY_TYPE=uuid
```

This is read from the environment (not the module options) because TypeORM
column decorators are evaluated at class-load time, before
`EscalatedModule.forRoot()` runs. Existing integer-keyed installs need no
change — the default (`int`) produces exactly the same schema as before.
`uuid` and `string` both map to a portable `varchar(255)` that can hold a UUID
or a stringified integer id. All Escalated APIs accept a host user id as either
a `number` or a `string` (`UserId`).

With MySQL's default collation, IDs that differ only in case or accents
(`Alice` and `alice`) share one agent profile, role and two-factor enrolment.
Some other collations, such as `utf8mb4_general_ci`, also ignore trailing
spaces. If your user table tells such IDs apart, give Escalated's user ID
columns a binary collation such as `utf8mb4_0900_bin`.

### 3. Database migration

With `synchronize: true`, TypeORM auto-creates tables. For production, generate migrations:

```bash
npx typeorm migration:generate -n EscalatedSetup
npx typeorm migration:run
```

All tables are prefixed with `escalated_` to avoid conflicts.

## Embedding the admin in your own admin panel (optional)

Escalated's admin is a standalone panel at `/escalated/admin` by default, and
needs no setup. If your app already has an admin panel, you can show
Escalated's admin screens inside it instead: under your prefix, your guards
and middleware, your Vue layout or server-rendered template, or in an iframe
for another origin. It is off unless you configure it (it needs the screens,
`ui.enabled`):

```typescript
import { EscalatedModule, embedAdmin } from '@escalated-dev/escalated-nestjs';

EscalatedModule.forRoot({
  adminGuard: AdminGuard, // Escalated's admin gate stays on the embedded admin
  ui: {
    enabled: true,
    embed: embedAdmin({
      prefix: 'admin/support',
      guards: [BackOfficeGuard],
      layout: 'Layouts/AdminLayout',
    }),
  },
});
```

The admin routes then answer under `/admin/support` (the old
`/escalated/admin` URLs 404; route names are unchanged), pages carry an
`escalated.embed` flag, and the admin menu is shared as `escalated.navigation`
for your sidebar. See [docs/embedding-admin.md](embedding-admin.md) for
the three setups (Vue + Inertia layout, server-rendered root view, iframe),
every option and the security notes.

## Screens (Inertia UI)

The shared Vue 3 + Inertia screens for agents, customers and admins are served
when you set `ui: { enabled: true }`. They are off by default, which keeps the
package API-only (escalated-laravel defaults to on; this default will flip in a
future minor). See [docs/ui.md](ui.md).
