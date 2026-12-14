# Browser extensions

Apply migration `1794009600000-ExtensionConsent` before updating the application and use the shared frontend 0.12.14 or later. Enable the Inertia UI and configure the host's session-based `agentGuard` and `ticketAccess.resolveUser`. The resolver must return current staff membership at exchange time. Set `ui.resolveUsers` to include the agent's name and email in the response.

Clients discover the connect URL at `GET /escalated/api/v1/meta`. An unauthenticated guard should raise `UnauthorizedException`. The login handler must accept the local `return_to` path and query, validate it and return the agent there after sign-in. Forward the XSRF-TOKEN cookie in the X-XSRF-TOKEN header on forms. Keep session authentication on the consent pages and configure the API guard for bearer tokens on staff endpoints.

The approval page shows the extension ID. Check it against the installed extension before approving. The callback receives a single-use code that expires after 60 seconds. Exchange the code with its S256 verifier and original callback at `POST /escalated/api/v1/auth/exchange`. A repeated exchange revokes the issued token. The client can disconnect with `POST /escalated/api/v1/auth/revoke`. Agents can review or revoke their connections at `/escalated/agent/browser-extensions`.

Configure shared throttler storage through `guestRateLimit.storage` when running multiple instances. Configure the trusted proxy boundary in the host so client IP addresses and HTTPS scheme are accurate.
