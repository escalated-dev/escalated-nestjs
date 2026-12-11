import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ApiToken, EscalatedSettings } from '../../src/entities';
import { McpSettings } from '../../src/mcp/mcp-settings';
import {
  ApiTokenService,
  hashApiToken,
  MCP_TOKEN_KIND,
} from '../../src/services/api-token.service';
import { AGENT, apiFetch, bootUi, expectManifestProps, inertiaFetch, page } from './ui-harness';

jest.setTimeout(60000);

const PAGE = '/escalated/agent/ai-assistants';
const TOKENS = '/escalated/agent/ai-assistants/tokens';
const SETTINGS = '/escalated/admin/settings/mcp';
const MCP_URL = 'http://helpdesk.test/escalated/api/v1/mcp';
const OTHER_AGENT = 22;

/**
 * The MCP server's two pages (docs/mcp.md): the agent's "Connect an AI
 * assistant" page (Escalated/Agent/ConnectAiAssistant) and Admin > Settings >
 * MCP server (Escalated/Admin/Settings/Mcp). escalated-laravel's
 * McpConnectPageTest, case for case.
 */
describe('MCP pages', () => {
  let app: INestApplication;
  let source: DataSource;
  let base: string;

  const token = async (userId: number, name: string, kind: string | null = MCP_TOKEN_KIND) =>
    (await app.get(ApiTokenService).create({ name, userId, abilities: ['agent'], kind })).token;
  const enable = () => app.get(McpSettings).save({ mcp_enabled: true });
  const shared = async (as: 'agent' | 'customer' = 'agent') =>
    (await page(base, as === 'agent' ? '/escalated/agent' : '/escalated', { as })).props.escalated;

  beforeAll(async () => {
    ({ app, source, base } = await bootUi({ appUrl: 'http://helpdesk.test' }));
  });

  beforeEach(async () => {
    await source.getRepository(EscalatedSettings).delete({ group: 'mcp' });
    await source.getRepository(ApiToken).clear();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers 404 on every agent route while MCP is off', async () => {
    const old = await token(AGENT, 'MCP: Old');
    expect((await inertiaFetch(base, PAGE)).status).toBe(404);
    expect((await apiFetch(base, TOKENS, { body: { name: 'Laptop' } })).status).toBe(404);
    expect((await apiFetch(base, `${TOKENS}/${old.id}`, { method: 'DELETE' })).status).toBe(404);
    expect(await source.getRepository(ApiToken).count({ where: { kind: MCP_TOKEN_KIND } })).toBe(1);
  });

  it('shares no connect page link while MCP is off', async () => {
    expect(await shared()).not.toHaveProperty('mcp_connect_url');
  });

  it('shares the connect page link with agents only while MCP is on', async () => {
    await enable();
    expect((await shared()).mcp_connect_url).toBe(PAGE);
    expect(await shared('customer')).not.toHaveProperty('mcp_connect_url');
  });

  it("renders the connect page with the endpoint, the agent's MCP tokens and what assistants may do", async () => {
    await enable();
    const mine = await token(AGENT, 'MCP: Laptop');
    await token(AGENT, 'Admin-made', null);
    await token(OTHER_AGENT, 'MCP: Theirs');

    const result = await page(base, PAGE);
    expect(result.component).toBe('Escalated/Agent/ConnectAiAssistant');
    expectManifestProps(result);
    expect(result.props).toMatchObject({
      mcp_url: MCP_URL,
      create_url: TOKENS,
      revoke_url_template: `${TOKENS}/__ID__`,
      settings: { allow_customer_replies: false, allow_ticket_updates: true },
    });
    expect(result.props.tokens).toHaveLength(1);
    expect(result.props.tokens[0]).toMatchObject({
      id: mine.id,
      name: 'Laptop',
      last_used_at: null,
    });
    expect(result.props.tokens[0]).not.toHaveProperty('token');
  });

  it('creates a token once: an agent MCP token, shown in the answer and never again', async () => {
    await enable();
    const res = await apiFetch(base, TOKENS, { body: { name: '  Claude Code on my laptop ' } });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const json = await res.json();
    expect(json.token.name).toBe('Claude Code on my laptop');
    expect(json.mcp_url).toBe(MCP_URL);

    const stored = await source.getRepository(ApiToken).findOneByOrFail({ id: json.token.id });
    expect(stored.name).toBe('MCP: Claude Code on my laptop');
    expect(stored.kind).toBe(MCP_TOKEN_KIND);
    expect(stored.abilities).toEqual(['agent']);
    expect(stored.expiresAt ?? null).toBeNull();
    expect(stored.token).toBe(hashApiToken(json.plain_text_token));
    expect(String(stored.userId)).toBe(String(AGENT));

    // It works on the MCP endpoint as this agent.
    const ping = await fetch(`${base}/escalated/api/v1/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${json.plain_text_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(ping.status).toBe(200);

    // The page lists it without the secret.
    const listed = (await page(base, PAGE)).props.tokens;
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('token');
    expect(listed[0]).not.toHaveProperty('plain_text_token');
  });

  it.each([[''], ['   '], ['x'.repeat(65)], [null], [['Laptop']]])(
    'needs a name for a new token (%p)',
    async (name) => {
      await enable();
      const res = await apiFetch(base, TOKENS, { body: { name } });
      expect(res.status).toBe(422);
      expect((await res.json()).errors).toHaveProperty('name');
      expect(await source.getRepository(ApiToken).count()).toBe(0);
    },
  );

  it("revokes the agent's own MCP token, and no other", async () => {
    await enable();
    const mine = await token(AGENT, 'MCP: Laptop');
    const theirs = await token(OTHER_AGENT, 'MCP: Theirs');
    const notMcp = await token(AGENT, 'Admin-made', null);
    const del = (id: number) => apiFetch(base, `${TOKENS}/${id}`, { method: 'DELETE' });

    expect((await del(theirs.id)).status).toBe(404);
    expect((await del(notMcp.id)).status).toBe(404);
    const res = await del(mine.id);
    expect(res.status).toBe(200);
    expect((await res.json()).message).toBe('Token revoked.');
    const repo = source.getRepository(ApiToken);
    expect(await repo.findOneBy({ id: mine.id })).toBeNull();
    expect(await repo.findOneBy({ id: theirs.id })).not.toBeNull();
    expect(await repo.findOneBy({ id: notMcp.id })).not.toBeNull();
  });

  it('refuses the connect page to a user without agent access', async () => {
    await enable();
    expect((await inertiaFetch(base, PAGE, { as: 'customer' })).status).toBe(403);
    expect((await apiFetch(base, TOKENS, { as: 'customer', body: { name: 'x' } })).status).toBe(
      403,
    );
  });

  it('shows the MCP settings with their defaults', async () => {
    const result = await page(base, SETTINGS, { as: 'admin' });
    expect(result.component).toBe('Escalated/Admin/Settings/Mcp');
    expectManifestProps(result);
    expect(result.props).toMatchObject({
      settings: {
        mcp_enabled: false,
        mcp_allow_customer_replies: false,
        mcp_allow_ticket_updates: true,
      },
      mcp_url: MCP_URL,
      connect_url: PAGE,
      update_url: SETTINGS,
    });
  });

  it('saves the MCP settings to the settings store', async () => {
    const res = await inertiaFetch(base, SETTINGS, {
      as: 'admin',
      body: { mcp_enabled: true, mcp_allow_customer_replies: '1', mcp_allow_ticket_updates: false },
      headers: { referer: `${base}${SETTINGS}` },
    });
    expect([302, 303]).toContain(res.status);
    const settings = app.get(McpSettings);
    expect(await settings.all()).toEqual({
      mcp_enabled: true,
      mcp_allow_customer_replies: true,
      mcp_allow_ticket_updates: false,
    });
    const rows = await source.getRepository(EscalatedSettings).find({ where: { group: 'mcp' } });
    expect(Object.fromEntries(rows.map((row) => [row.key, row.value]))).toEqual({
      mcp_enabled: 'true',
      mcp_allow_customer_replies: 'true',
      mcp_allow_ticket_updates: 'false',
    });

    const json = await apiFetch(base, SETTINGS, {
      as: 'admin',
      body: {
        mcp_enabled: false,
        mcp_allow_customer_replies: false,
        mcp_allow_ticket_updates: true,
      },
    });
    expect(json.status).toBe(200);
    expect((await json.json()).message).toBe('MCP settings updated.');
    expect(await settings.enabled()).toBe(false);
  });

  it('validates the MCP settings', async () => {
    const res = await apiFetch(base, SETTINGS, { as: 'admin', body: { mcp_enabled: 'maybe' } });
    expect(res.status).toBe(422);
    expect(Object.keys((await res.json()).errors).sort()).toEqual([
      'mcp_allow_customer_replies',
      'mcp_allow_ticket_updates',
      'mcp_enabled',
    ]);
    expect(await source.getRepository(EscalatedSettings).count({ where: { group: 'mcp' } })).toBe(
      0,
    );
  });

  it('keeps the MCP settings from agents', async () => {
    expect((await inertiaFetch(base, SETTINGS)).status).toBe(403);
    expect((await apiFetch(base, SETTINGS, { body: { mcp_enabled: true } })).status).toBe(403);
  });

  it('links the MCP settings page from the main settings page', async () => {
    const result = await page(base, '/escalated/admin/settings', { as: 'admin' });
    expect(result.component).toBe('Escalated/Admin/Settings');
    expect(result.props.setting_pages[0]).toMatchObject({ key: 'mcp', url: SETTINGS });
  });
});
