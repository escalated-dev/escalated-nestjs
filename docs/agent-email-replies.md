# Agent replies by email

Staff can answer a ticket notification from their own mailbox. The reply
posts on the ticket as them, and the customer is emailed as for a reply typed
in the app. Off by default. This is a port of escalated-laravel's feature:
same address format, checks, rejection codes and setting names.

## Turning it on

Agent replies need, in `EscalatedModule.forRoot()`:

- `inbound` with `replyDomain`, `replySecret` (signs the reply addresses) and
  `webhookSecret`, and your provider posting to
  `POST /escalated/webhook/email/inbound`;
- `ticketAccess.resolveUser`, which says who is an agent or admin. Email
  arrives without a session, so this is how Escalated knows the sender is
  staff. Without it nobody is staff and the option stays off;
- `notifications.resolveUsers` (or `ui.resolveUsers`), which gives each user's
  email address, and the notification switches from "Ticket notification
  email" in getting-started.md, so staff are emailed at all.

Then turn the option on, on **Admin > Settings > Replies by Email**, with
`inbound.agentReplies.enabled: true`, or with `ESCALATED_AGENT_EMAIL_REPLIES=true`.
Until the host has everything above, the page leaves the agent options out
and says what is missing (`agent_replies_notice`).

```typescript
EscalatedModule.forRoot({
  inbound: {
    replyDomain: 'reply.example.com',
    replySecret: process.env.ESCALATED_INBOUND_SECRET,
    webhookSecret: process.env.ESCALATED_INBOUND_WEBHOOK_SECRET,
    provider: 'ses',
    agentReplies: { enabled: true },
  },
  ticketAccess: {
    resolveUser: async (id) => {
      const user = await users.findOne(id);
      return { id, isAgent: user.isAgent, isAdmin: user.isAdmin };
    },
  },
  notifications: { resolveUsers: async (ids) => users.findByIds(ids) },
});
```

Every option can be changed on the Settings page. A value saved there wins
over the module option, and the module option over the environment.

| Setting key                            | Module option (`inbound.`)           | Env                                                                    | Default                  |
| -------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------- | ------------------------ |
| `agent_replies_enabled`                | `agentReplies.enabled`               | `ESCALATED_AGENT_EMAIL_REPLIES`                                        | `false`                  |
| `agent_replies_require_authentication` | `agentReplies.requireAuthentication` | `ESCALATED_AGENT_EMAIL_REPLIES_REQUIRE_AUTH`                           | `true`                   |
| `agent_replies_allowed_domains`        | `agentReplies.allowedDomains`        |                                                                        | `[]` (any domain)        |
| `agent_replies_notify_on_rejection`    | `agentReplies.notifyOnRejection`     |                                                                        | `true`                   |
| `agent_replies_trusted_authserv_ids`   | `agentReplies.trustedAuthservIds`    | `ESCALATED_AGENT_EMAIL_REPLIES_TRUSTED_AUTHSERV_IDS` (comma-separated) | `[]` (no header trusted) |
| `reopen_on_requester_reply`            | `reopenOnReply.requester`            | `ESCALATED_REOPEN_ON_REQUESTER_REPLY`                                  | `never`                  |
| `reopen_on_agent_reply`                | `reopenOnReply.agent`                | `ESCALATED_REOPEN_ON_AGENT_REPLY`                                      | `never`                  |
| `strip_quoted_requester_replies`       | `stripQuotedRequesterReplies`        | `ESCALATED_STRIP_QUOTED_REQUESTER_REPLIES`                             | `false`                  |

`reopen_on_requester_reply` defaults to `never` here, where escalated-laravel
defaults to `always`: an emailed requester reply has never reopened a ticket
in this package, and existing installs keep that.

## What changes in outgoing mail

While the option is on, every ticket notification sent to a staff member who
is not the ticket's requester carries a Reply-To bound to that person:

```
reply+{ticketId}.a{userId}.{mac}@{replyDomain}
mac = first 16 hex characters of HMAC-SHA256("{ticketId}|{userId}|agent", replySecret)
```

Customers, contacts and staff who are the requester keep the ticket's
Reply-To (`reply+{ticketId}.{hmac8}@{replyDomain}`), unchanged. With the
option off, every message keeps exactly the Reply-To it had before.

Messages also start with a marker line, `##- Reply above this line -##`, and
staff copies with their own Reply-To add: "Reply to this email to answer the
customer, or start with #note for an internal note." The marker is added only
while agent replies or requester stripping are on.

User ids are written into the address as they are, so they must match
`[A-Za-z0-9-]{1,64}`; a user whose id does not keeps the ticket's Reply-To.
With UUID ids the local part is about 70 characters, over the 64 that RFC 5321
allows. Many servers accept longer local parts, but send a test reply through
your provider and your agents' mail clients before relying on it.

## What happens to an incoming reply

A message whose provider recipient, `To`, `Delivered-To` or `X-Original-To`
has the agent address shape is handled here and never opens a ticket. An
out-of-office reply (`Auto-Submitted` other than `no`, `Precedence`
bulk/junk/auto_reply, `X-Autoreply`, `X-Autorespond`) is ignored with no
notice. Then, in order:

| Check                                                                                                                                                                          | Rejection reason                                                                                           | Notice |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------ |
| The address MAC verifies                                                                                                                                                       | `invalid_address`                                                                                          | no     |
| The user it names exists (`resolveUsers` returns an email for them)                                                                                                            | `unknown_user`                                                                                             | no     |
| The ticket it names exists                                                                                                                                                     | `ticket_not_found`                                                                                         | yes    |
| `From` equals the user's stored email (case-insensitive)                                                                                                                       | `sender_mismatch`                                                                                          | yes    |
| `ticketAccess.resolveUser` says agent or admin, the user can see the ticket (department and account scoping), and with roles & permissions on their role grants `reply.create` | `no_access`                                                                                                | yes    |
| The `From` domain is in `allowed_domains`, when the list is set                                                                                                                | `domain_not_allowed`                                                                                       | yes    |
| Sender authentication passes, when `require_authentication` is on                                                                                                              | `not_authenticated`, or `authentication_not_configured` for header results with no trusted authserv-id set | yes    |
| Text is left after the quoted history is cut                                                                                                                                   | `empty_body`                                                                                               | yes    |

Identity comes from the signed address. `From` and sender authentication only
confirm it.

A rejected message is kept in `escalated_inbound_emails` with outcome
`rejected` and the reason in `error`, and is logged as a warning. The webhook
answers `{ ok: true, outcome: 'rejected' }`, so the provider does not retry.
The notice goes to the address `resolveUsers` gives for the user, never to the
`From` address, at most three per person per hour, and only while
`notify_on_rejection` is on. It is marked `Auto-Submitted: auto-generated` and
has no Reply-To, so answering it cannot post anything. The hourly count is
kept in `guestRateLimit.storage` when the host sets one, otherwise in the
process.

An accepted reply is posted with `ReplyService.create()`, so the reply events
fire and the customer is emailed as usual. The ticket's status then follows
`reopen_on_agent_reply`.

### Internal notes

If the first non-empty line of the reply is `#note` (on its own, any case),
that line is removed and the rest is saved as an internal note. With roles &
permissions on, it also needs `reply.create_internal`. Notes email no
customer and never reopen the ticket.

### An agent writing to the ticket's address

A staff member who replies to the ticket's own Reply-To (a copy received
before the option was on, say) gets the behaviour from before: the message
opens a new ticket. Only the agent address posts.

## Reopening

`reopen_on_requester_reply` and `reopen_on_agent_reply` decide what an emailed
reply does to a solved ticket: `always` reopens any solved status,
`resolved_only` reopens everything but `closed`, and `never` leaves the status
alone. A reopened ticket moves to the `reopened` status, else the default open
status, else `open`, as the customer's reopen action does.

## Receiving messages over IMAP

Install the optional clients with `npm install imapflow@^2.12.4 postal-mime@^4.2.1`.
Run the `InboundDeliveryKey1793923200000` migration before upgrading.
Webhooks and IMAP reserve a unique hash of the sender and Message-ID before
routing. A concurrent poll leaves the message unread. A failed attempt
releases its key and a later delivery can reclaim a stale attempt after ten
minutes. The built-in ticket and reply services commit the write and receipt
together, before dispatching events. A worker that loses its claim rolls
back the write.

Set `inbound.imap` alongside the inbound reply settings on **one** scheduler
worker. Other workers should omit this option. It defaults to off.

```ts
imap: {
  enabled: true,
  host: 'mail.example.org',
  username: process.env.SUPPORT_USER!,
  password: process.env.SUPPORT_PASSWORD!,
  encryption: 'ssl',
  port: 993,
  mailbox: 'INBOX',
},
```

Use a dedicated inbox. SSL uses implicit TLS. For STARTTLS use `tls` and
port 143. Every minute the poller reads up to 20 unread messages, including
older mail. It checks the first Authentication-Results header using the same
trusted-server list as the webhook adapters. Only trust a receiving server
that removes untrusted results claiming its identity.

Handled messages, including ignored mail and rejections, are marked read.
Routing failures and messages over 10 MiB remain unread. No mail is deleted.
The poller imports text and HTML. To save attached files, supply a private
`inbound.imap.attachmentStorage` implementation of `AttachmentStorage`
whose paths the host can serve through its attachment controller. The
configured file type and size limits apply. An existing receipt prevents
reposting a ticket or reply, including when file storage failed afterwards.
Check the original mailbox if a file is missing.

## Sender authentication

The rule: DMARC passes for the `From` domain, or SPF and DKIM both pass for
domains aligned with it. "Aligned" is the `From` domain itself or a subdomain
of it.

Which results count:

- **SES receipt verdicts** always count. They come in the SNS notification,
  which AWS signs: with `provider: 'ses'` the webhook checks every SNS
  request's signature against the certificate at its `SigningCertURL` (https,
  `sns.<region>.amazonaws.com` only, SignatureVersion 1 or 2) and refuses one
  that fails with 403. `inbound.ses.verifySignature: false` turns the check
  off for a host that cannot reach Amazon SNS; the verdicts are then only as
  trustworthy as whatever sits in front of the webhook.
- **An `Authentication-Results` header** (Postmark, Mailgun, IMAP) counts only when
  its authserv-id, the name at the start of the header, is listed in
  `trusted_authserv_ids`. Only the first such header on the message is read.
  With the list empty no header counts: while `require_authentication` is on,
  those replies are rejected as `authentication_not_configured`.

This fails closed on purpose. A provider that does not add an
`Authentication-Results` header of its own passes on the headers that came
with the message, so the first one can be one the sender wrote.

| Provider | Source                                                                                                                                                                                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SES      | The receipt verdicts (`receipt.spfVerdict`, `dkimVerdict`, `dmarcVerdict`). The SPF domain is the envelope sender (`mail.source`); a DKIM domain is known only when the message has exactly one `DKIM-Signature`, so in practice SES replies pass on DMARC. |
| Postmark | The first `Authentication-Results` in the payload's `Headers`.                                                                                                                                                                                              |
| Mailgun  | The first `Authentication-Results` in `message-headers`.                                                                                                                                                                                                    |

Postmark's documented inbound payload has no `Authentication-Results` header
of its own, and Mailgun documents its checks only as `X-Mailgun-*` headers,
which Escalated does not read. Either put a receiving mail server of your own
in front that writes `Authentication-Results` and list its authserv-id, or
take agent replies through SES. Turning `require_authentication` off leaves
the signed address and the `From` check as the only protection.

## Quoted history

An agent's emailed reply is always cut at the quoted message. A requester's
is cut when `strip_quoted_requester_replies` is on; new tickets are never cut.

The cut is made at the first of:

1. the marker line (any line between `##-` and `-##`);
2. `-----Original Message-----`;
3. `On <date>, <name> wrote:`, also wrapped over two or three lines or quoted with `>`;
4. Outlook's `From:` line followed within four lines by `Sent:` or `Date:`, with the `____` rule above it.

Items 2 to 4 are also recognised in German, French, Spanish, Dutch and
Italian. The plain-text body is used when there is one. An HTML-only agent
reply is cut at Gmail's `gmail_quote`, Apple Mail's `blockquote type="cite"`,
Outlook's `divRplyFwdMsg` / `appendonsend` or border-top header block, or
text matching the lines above, and then saved as text, as inbound replies
always are here. If nothing is left above the cut, a requester's reply is kept
whole and an agent's is rejected (`empty_body`).

## SES mail stored in S3

Set `ESCALATED_SES_TOPIC_ARN` to the exact SNS topic ARN and keep signature verification enabled. Both checks are required before a storage read.

For an SES receipt rule that stores raw MIME in S3, send its notifications to the
configured SNS topic. Restrict who can publish to that topic. Grant the reader
`s3:GetObject` only on the mail prefix. Use a dedicated bucket with no unrelated
files. The reader expects raw MIME and cannot decrypt SES client-side encryption.

Set `ESCALATED_SES_S3_BUCKET` to that exact bucket and `ESCALATED_SES_S3_REGION`
to its region. Use `ESCALATED_SES_S3_KEY`, `ESCALATED_SES_S3_SECRET` and optionally
`ESCALATED_SES_S3_SESSION_TOKEN`, or the standard `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`. Keep credentials outside source control.

Inline content takes precedence. With no bucket or a different bucket, the
adapter makes no S3 request and retains its previous behavior. For the configured
bucket, a failed, incomplete, empty or oversized read (over 40 MiB) returns HTTP
500 so SNS can retry before a ticket is created.

To keep the attachments of stored mail, install the optional `postal-mime`
package and set `inbound.ses.attachmentStorage` (an `AttachmentStorage`, such as
`LocalFileAttachmentStorage`). They are saved on the new ticket or reply under
the upload rules IMAP uses: at most `maxFileSize` bytes each (default 10 MiB) and
a type in `allowedFileTypes`. Skipped files, a missing storage and storage errors
are logged; the message itself is still delivered.
