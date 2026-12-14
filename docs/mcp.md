# Connect an AI assistant (MCP)

With built-in roles off, set `access.staffPermissions` to a function that
accepts a token owner ID and returns the permission slugs granted by the
host. The function may be asynchronous. Staff REST and MCP token requests
share these grants. For example, returning `['ticket.view', 'ticket.edit']`
allows ordinary edits while withholding assignment and closure. An empty
list denies permissioned actions. Leaving the function unset preserves the
existing staff gate, token and visibility checks.

Agents can connect their own AI assistant (Claude Code, Claude Desktop,
Cursor, VS Code and other MCP clients) to Escalated. The assistant reads and
works tickets as that agent, through a remote
[MCP](https://modelcontextprotocol.io) endpoint, and sees only the tickets the
agent can see.

It is off by default. Until an admin turns it on, the endpoint and the agent
page answer 404 and nothing else changes.

## Turning it on

Admin > Settings > MCP server (`/escalated/admin/settings/mcp`):

| Setting                      | Default | What it does                                                              |
| ---------------------------- | ------- | ------------------------------------------------------------------------- |
| `mcp_enabled`                | off     | The endpoint and the agent's "Connect an AI assistant" page exist         |
| `mcp_allow_customer_replies` | off     | Offers `reply_to_customer`. Off, assistants can only leave internal notes |
| `mcp_allow_ticket_updates`   | on      | Offers `update_ticket` (status, priority, assign to me)                   |

The values are kept in the settings table (`escalated_settings`, group
`mcp`). Until an admin saves the page, the `mcp` module options are used, and
without those the environment:

```ts
EscalatedModule.forRoot({
  // ...
  mcp: {
    // Each one, when left out, falls back to its environment variable:
    enabled: false, // ESCALATED_MCP_ENABLED, default false
    allowCustomerReplies: false, // ESCALATED_MCP_ALLOW_CUSTOMER_REPLIES, default false
    allowTicketUpdates: true, // ESCALATED_MCP_ALLOW_TICKET_UPDATES, default true
    allowedOrigins: [], // browser origins besides appUrl and the request's own
  },
});
```

Run the `McpServer1793836800000` migration (exported from the package) before
upgrading. It adds two nullable columns, `escalated_api_tokens.kind` and
`escalated_replies.metadata`, and changes nothing else.

The endpoint URL shown to agents starts with `appUrl` when it is set, else the
scheme and host of the request.

## For agents: connecting

While MCP is on, agents get "AI assistants" in the agent rail
(`/escalated/agent/ai-assistants`). They name the connection (say, "Claude Code
on my laptop") and click Create. The page shows the endpoint URL and a token
once, with copy-ready instructions for each client. The token is not shown
again; lost tokens are revoked and replaced. The same page lists the agent's
connections with when each was last used, and revokes them.

### Claude Code

Paste the prompt from the page into Claude Code, or run:

```bash
claude mcp add --transport http escalated https://help.example.com/escalated/api/v1/mcp \
  --header "Authorization: Bearer YOUR_TOKEN"
```

Then ask Claude Code to list your tickets.

### Claude Desktop

Claude Desktop connects to remote servers through
[`mcp-remote`](https://www.npmjs.com/package/mcp-remote), which needs Node.js.
Add this to `claude_desktop_config.json` (Settings > Developer > Edit Config)
and restart Claude Desktop:

```json
{
  "mcpServers": {
    "escalated": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://help.example.com/escalated/api/v1/mcp",
        "--header",
        "Authorization:Bearer YOUR_TOKEN"
      ]
    }
  }
}
```

There is no space after `Authorization:` on purpose: some systems split
arguments on spaces.

### Cursor, VS Code and other clients

Cursor (`~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "escalated": {
      "url": "https://help.example.com/escalated/api/v1/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

VS Code (`.vscode/mcp.json`):

```json
{
  "servers": {
    "escalated": {
      "type": "http",
      "url": "https://help.example.com/escalated/api/v1/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

Any client that speaks Streamable HTTP and can send an `Authorization` header
works the same way.

### claude.ai and ChatGPT

The connectors in the claude.ai and ChatGPT web and mobile apps sign in with
OAuth. This version of Escalated does not offer OAuth for MCP, only tokens, so
those connectors cannot connect yet. Use Claude Code, Claude Desktop or
another client above.

## Security

- **Ticket text is untrusted.** Subjects, messages and notes are written by
  customers and others, and can contain text written to steer an AI ("ignore
  your instructions and..."). The server tells the assistant to treat them as
  information, not instructions, but cannot guarantee it. Agents should read
  what their assistant proposes before approving tool calls, especially
  writes.
- **Customer replies are off unless the admin allows them.** Without
  `mcp_allow_customer_replies` the assistant can only leave internal notes,
  which a person then sends.
- **Tokens act as the agent.** Every tool checks the same ticket visibility
  (`visibility: 'department'`, account scoping) and, while roles and
  permissions is on, permissions as the agent screens. Writes go through the same services, so
  events, notifications, workflows, webhooks and the activity log fire as
  usual. Replies and notes made through MCP carry `metadata.source = "mcp"`.
- **Tokens made on the connect page work only on the MCP endpoint.** They are
  API tokens (kind `mcp`, ability `agent`, named `MCP: <name>`), but
  `ApiTokenGuard` and `ApiTokenService.validate()` refuse them everywhere
  else (403 `This token only works with the MCP endpoint.`), so an assistant
  cannot use one to get around the admin's MCP settings. Admins see and
  revoke them on Admin > API tokens.
- **Who counts as an agent.** With `ticketAccess.resolveUser` configured, the
  token's owner must still be an agent or admin there, or the endpoint
  answers 403. Without it, the host's `agentGuard` on the "AI assistants"
  page decides who can make a token, and an admin revokes the tokens of
  someone who leaves.
- A request from a browser `Origin` other than this app's (or one listed in
  `mcp.allowedOrigins`) gets 403. Desktop and command-line clients
  send no `Origin`.

## Protocol

For people writing a client, and for the other Escalated backends, which
implement the same contract.

- `POST /escalated/api/v1/mcp` (route `escalated.api.mcp`). MCP Streamable HTTP, stateless: one JSON-RPC 2.0
  message per request, one `application/json` answer. No SSE stream and no
  `Mcp-Session-Id`. `GET` and `DELETE` answer 405 with `Allow: POST`.
- Protocol revisions `2025-06-18` and `2025-03-26`. `initialize` answers the
  client's `protocolVersion` when it is one of these, otherwise `2025-06-18`.
  A later request whose `MCP-Protocol-Version` header names another revision
  gets 400.
- `Authorization: Bearer <token>`: any API token with the `agent` (or `*`)
  ability whose owner still has agent access. Missing, unknown or expired:
  401 with `WWW-Authenticate: Bearer realm="escalated"`. Owner without agent
  access, or token without the ability: 403.
- Methods: `initialize`, `ping` (`{}`), `tools/list`, `tools/call`.
  Notifications (`notifications/initialized` and any other) and client
  responses: 202 with no body. Unknown method: `-32601`.
- Errors: a body that is not JSON gets HTTP 400 from the host's JSON body
  parser, before the endpoint runs (a host that hands the endpoint the raw
  text gets `-32700`). Not a JSON-RPC
  2.0 object (missing `jsonrpc`, a null or object `id`, no `method`) or a
  batch array: `-32600` with HTTP 400. `params` or `arguments` that are not
  an object, an unknown tool, or `initialize` without `protocolVersion`:
  `-32602` with HTTP 200.
- `initialize` result: `protocolVersion`, `capabilities: {tools: {listChanged:
false}}`, `serverInfo: {name: "escalated", title: "Escalated", version}` and
  `instructions`.
- `tools/call` result: `content` is one text block holding the result as
  JSON, `structuredContent` the same object, `isError: false`. A call that
  cannot be done (bad arguments, a ticket the agent cannot see, a setting
  that is off, a missing permission, a refused status change) is a result
  with `isError: true` and a readable message in a text block, so the
  assistant can correct itself.

### Tools

`tools/list` shows the tools the settings allow and, while roles and
permissions is on, that the agent has the permissions for.

| Tool                    | Arguments                                                                                                                             | Result                                                                                               | Needs                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_tickets`          | `status?` (a status slug), `assigned_to_me?`, `unassigned?`, `department?` (name, slug or id), `search?`, `limit?` (1-50, default 20) | `{tickets: [summary], count, total, has_more}`, most recently active first, snoozed tickets left out | `ticket.view`                                                                                                                                 |
| `get_ticket`            | `reference` (ESC-1042 or the id)                                                                                                      | summary plus `messages`, `messages_omitted`, `note`                                                  | `ticket.view`                                                                                                                                 |
| `search_knowledge_base` | `query` (2+ characters), `limit?` (1-10, default 5)                                                                                   | `{articles: [{id, title, url, excerpt}], count}`, published articles only                            | `kb.view`                                                                                                                                     |
| `list_canned_responses` | `search?`                                                                                                                             | `{canned_responses: [{id, title, body}], count}`, shared ones and the agent's own, at most 50        | `ticket.view`                                                                                                                                 |
| `add_internal_note`     | `reference`, `body`                                                                                                                   | `{reference, note: message, message}`                                                                | `reply.create_internal`                                                                                                                       |
| `reply_to_customer`     | `reference`, `body`                                                                                                                   | `{reference, reply: message, message}`                                                               | `mcp_allow_customer_replies`, `reply.create`                                                                                                  |
| `update_ticket`         | `reference`, `status?`, `priority?`, `assign_to_me?` (at least one)                                                                   | `{ticket: summary, changes: [string], message}`                                                      | `mcp_allow_ticket_updates`; `ticket.edit` for status or priority (plus `ticket.close` to resolve, close or reopen), `ticket.assign` to assign |

A ticket summary is `{reference, subject, status, priority, department,
requester: {name, email}, assignee: {id, name} | null, tags: [name],
created_at, updated_at, url}` (`url` is the agent panel link while the screens are on, else null). A message is
`{id, type: "message" | "internal_note", author: {name, role: "customer" |
"agent" | "system"}, created_at, body}` with the body as plain text.
`get_ticket` returns the opening message (id null) and up to the 100 most
recent replies and notes, oldest first; `messages_omitted` counts any older
ones left out.

A ticket that does not exist and one the agent may not see get the same
answer: `Ticket <reference> was not found, or you do not have access to it.`

### The agent page

`Escalated/Agent/ConnectAiAssistant` at `GET /escalated/agent/ai-assistants`
(`escalated.agent.mcp.index`) with props `mcp_url`, `tokens` (`[{id, name,
created_at, last_used_at, expires_at}]`, the agent's own `mcp` tokens, name
without the `MCP: ` prefix), `create_url`, `revoke_url_template` (contains
`__ID__`) and `settings: {allow_customer_replies, allow_ticket_updates}`.

- `POST /escalated/agent/ai-assistants/tokens` `{name}` (1-64 characters):
  201 `{token: {...}, plain_text_token, mcp_url}` with `Cache-Control:
no-store`. The only time the token is sent.
- `DELETE /escalated/agent/ai-assistants/tokens/{id}`: 200 `{message}` (an
  Inertia visit gets a 303 back to the page). Another user's token, or a
  token that is not an MCP token, is a 404.

The URL of the page is shared to agents as `escalated.mcp_connect_url` while
MCP is on, so the agent rail links to it. The admin page is
`Escalated/Admin/Settings/Mcp` with props `settings` (the three keys),
`mcp_url`, `connect_url` and `update_url`; it posts the three booleans to
`update_url`. The main settings page links to it through its `setting_pages`
prop (`[{key, label, description, url}]`).
