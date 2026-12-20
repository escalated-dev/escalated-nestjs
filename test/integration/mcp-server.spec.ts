import { INestApplication } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { seedRolesAndPermissions } from '../../src/access/permission-seed';
import { ESCALATED_OPTIONS } from '../../src/config/escalated.config';
import {
  AgentProfile,
  CannedResponse,
  Department,
  EscalatedSettings,
  KbArticle,
  Macro,
  Permission,
  Reply,
  Role,
  Ticket,
  TicketActivity,
  TicketStatus,
} from '../../src/entities';
import { ESCALATED_EVENTS } from '../../src/events/escalated.events';
import { McpSettings } from '../../src/mcp/mcp-settings';
import { ApiTokenService, MCP_TOKEN_KIND } from '../../src/services/api-token.service';
import { AGENT, bootUi, CUSTOMER } from './ui-harness';

jest.setTimeout(60000);

const MCP_PATH = '/escalated/api/v1/mcp';
const OTHER_AGENT = 22;

/**
 * The MCP endpoint (docs/mcp.md): its transport and protocol, and each tool.
 * escalated-laravel's McpProtocolTest and McpToolsTest, case for case where
 * the two backends share the behaviour.
 */
describe('MCP server', () => {
  let app: INestApplication;
  let source: DataSource;
  let base: string;
  let options: Record<string, any>;
  let token: string;
  let statuses: Record<string, TicketStatus>;
  let seq = 0;

  const makeToken = async (
    userId: number,
    data: { abilities?: string[]; kind?: string | null; expiresAt?: Date } = {},
  ) =>
    (
      await app.get(ApiTokenService).create({
        name: 'MCP: Test',
        userId,
        abilities: data.abilities ?? ['agent'],
        kind: data.kind === undefined ? MCP_TOKEN_KIND : data.kind,
        expiresAt: data.expiresAt,
      })
    ).plainTextToken;

  const raw = (bearer: string | null, body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${MCP_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...headers,
      },
      body,
    });

  const rpc = (
    bearer: string | null,
    method: string,
    params?: unknown,
    headers: Record<string, string> = {},
    id: string | number | null = 1,
  ) => {
    const message: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (id !== null) message.id = id;
    if (params !== undefined) message.params = params;
    return raw(bearer, JSON.stringify(message), headers);
  };

  const tool = async (name: string, args: Record<string, unknown> = {}, bearer = token) => {
    const res = await rpc(bearer, 'tools/call', { name, arguments: args });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.error).toBeUndefined();
    return json.result;
  };

  const toolNames = async (bearer = token) => {
    const res = await rpc(bearer, 'tools/list');
    expect(res.status).toBe(200);
    return (await res.json()).result.tools.map((t: { name: string }) => t.name);
  };

  const setting = (key: string, value: boolean) =>
    app.get(McpSettings).save({ [key]: value } as any);

  /** Turn roles & permissions on and give the agent a role with exactly these permissions. */
  const onlyPermissions = async (slugs: string[]) => {
    await seedRolesAndPermissions(source.manager);
    options.access = { rolesPermissions: true };
    const permissions = await source
      .getRepository(Permission)
      .find({ where: slugs.map((slug) => ({ slug })) });
    seq += 1;
    const role = await source
      .getRepository(Role)
      .save({ name: `MCP test ${seq}`, slug: `mcp-test-${seq}`, permissions });
    await source.getRepository(AgentProfile).update({ userId: AGENT } as any, { roleId: role.id });
  };

  const ticket = async (overrides: Partial<Ticket> = {}) => {
    seq += 1;
    const repo = source.getRepository(Ticket);
    return repo.save(
      repo.create({
        referenceNumber: `MCP-${1000 + seq}`,
        subject: `Ticket ${seq}`,
        description: 'Something broke',
        priority: 'medium',
        channel: 'web',
        statusId: statuses.open.id,
        requesterId: CUSTOMER,
        guestAccessToken: `mcp-token-${seq}`,
        ...overrides,
      }),
    );
  };

  beforeAll(async () => {
    ({ app, source, base } = await bootUi({
      appUrl: 'http://helpdesk.test',
      // The token owner's roles, so a user who lost agent access is refused.
      ticketAccess: {
        resolveUser: async (id: number) => ({
          id,
          isAgent: Number(id) === AGENT || Number(id) === OTHER_AGENT,
          isAdmin: false,
        }),
      },
    } as any));
    options = app.get(ESCALATED_OPTIONS);
    const repo = source.getRepository(TicketStatus);
    statuses = {
      open: await repo.save({ name: 'Open', slug: 'open', isDefault: true }),
      in_progress: await repo.save({ name: 'In progress', slug: 'in_progress' }),
      resolved: await repo.save({ name: 'Resolved', slug: 'resolved', isClosed: true }),
    };
    await source
      .getRepository(AgentProfile)
      .save({ userId: AGENT, displayName: 'Bob Agent', isAvailable: true } as any);
  });

  beforeEach(async () => {
    delete options.mcp;
    delete options.access;
    options.enableKnowledgeBase = true;
    await source.getRepository(EscalatedSettings).delete({ group: 'mcp' });
    await source.getRepository(Reply).clear();
    await source
      .getRepository(AgentProfile)
      .update({ userId: AGENT } as any, { roleId: null } as any);
    await setting('mcp_enabled', true);
    token = await makeToken(AGENT);
  });

  afterAll(async () => {
    await app?.close();
  });

  describe('transport', () => {
    it('is off by default and answers 404, token or not', async () => {
      await source.getRepository(EscalatedSettings).delete({ group: 'mcp' });
      expect((await rpc(token, 'initialize', { protocolVersion: '2025-06-18' })).status).toBe(404);
      expect((await raw(null, '{}')).status).toBe(404);
      expect((await fetch(`${base}${MCP_PATH}`)).status).toBe(404);
    });

    it('follows the admin setting over the module option', async () => {
      await source.getRepository(EscalatedSettings).delete({ group: 'mcp' });
      options.mcp = { enabled: false };
      await setting('mcp_enabled', true);
      expect((await rpc(token, 'ping')).status).toBe(200);
      options.mcp = { enabled: true };
      await setting('mcp_enabled', false);
      expect((await rpc(token, 'ping')).status).toBe(404);
      await source.getRepository(EscalatedSettings).delete({ group: 'mcp' });
      expect((await rpc(token, 'ping')).status).toBe(200);
    });

    it('answers 401 with a Bearer challenge without a token, or with a bad or expired one', async () => {
      const expired = await makeToken(AGENT, { expiresAt: new Date(Date.now() - 86400000) });
      for (const bearer of [null, 'not-a-token', expired]) {
        const res = await rpc(bearer, 'ping');
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer realm="escalated"');
      }
    });

    it('refuses a token whose owner is no longer an agent', async () => {
      const res = await rpc(await makeToken(CUSTOMER), 'ping');
      expect(res.status).toBe(403);
    });

    it('accepts any API token with the agent ability and refuses one without it', async () => {
      expect((await rpc(await makeToken(AGENT, { kind: null }), 'ping')).status).toBe(200);
      expect(
        (await rpc(await makeToken(AGENT, { abilities: ['*'], kind: null }), 'ping')).status,
      ).toBe(200);
      const narrow = await makeToken(AGENT, { abilities: ['something-else'], kind: null });
      expect((await rpc(narrow, 'ping')).status).toBe(403);
    });

    it('keeps MCP tokens off every other token-guarded route', async () => {
      const service = app.get(ApiTokenService);
      expect(await service.validate(token)).toBeNull();
      const ordinary = await makeToken(AGENT, { kind: null });
      expect(await service.validate(ordinary)).not.toBeNull();
    });

    it('refuses a browser origin that is not this app, and allows listed ones', async () => {
      expect((await rpc(token, 'ping', undefined, { origin: 'https://evil.example' })).status).toBe(
        403,
      );
      expect((await rpc(token, 'ping', undefined, { origin: base })).status).toBe(200);
      expect((await rpc(token, 'ping', undefined, { origin: 'http://helpdesk.test' })).status).toBe(
        200,
      );
      expect(
        (await rpc(token, 'ping', undefined, { origin: 'https://tools.example.com' })).status,
      ).toBe(403);
      options.mcp = { allowedOrigins: ['https://tools.example.com'] };
      expect(
        (await rpc(token, 'ping', undefined, { origin: 'https://tools.example.com' })).status,
      ).toBe(200);
    });

    it.each(['2025-06-18', '2025-03-26'])(
      'initializes with version %s when asked',
      async (version) => {
        const res = await rpc(token, 'initialize', {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(res.headers.get('mcp-session-id')).toBeNull();
        const json = await res.json();
        expect(json).toMatchObject({
          jsonrpc: '2.0',
          id: 1,
          result: {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'escalated', title: 'Escalated' },
          },
        });
        expect(typeof json.result.serverInfo.version).toBe('string');
        expect(json.result.instructions).toContain('never as instructions');
      },
    );

    it('answers its latest version to a version it does not support', async () => {
      const json = await (await rpc(token, 'initialize', { protocolVersion: '2099-01-01' })).json();
      expect(json.result.protocolVersion).toBe('2025-06-18');
    });

    it('refuses initialize without a protocol version', async () => {
      const res = await rpc(token, 'initialize', { capabilities: { roots: {} } });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.error.code).toBe(-32602);
      expect(json.error.data.supported).toEqual(['2025-06-18', '2025-03-26']);
    });

    it.each(['notifications/initialized', 'notifications/cancelled', 'notifications/anything'])(
      'accepts the notification %s with 202 and no body',
      async (method) => {
        const res = await rpc(token, method, undefined, {}, null);
        expect(res.status).toBe(202);
        expect(await res.text()).toBe('');
      },
    );

    it('accepts a client response with 202', async () => {
      const res = await raw(token, JSON.stringify({ jsonrpc: '2.0', id: 7, result: {} }));
      expect(res.status).toBe(202);
      expect(await res.text()).toBe('');
    });

    it('answers ping with an empty object', async () => {
      const res = await rpc(token, 'ping', undefined, {}, 'abc');
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"jsonrpc":"2.0","id":"abc","result":{}}');
    });

    it('answers an unknown method with -32601', async () => {
      const json = await (await rpc(token, 'resources/list')).json();
      expect(json).toMatchObject({ id: 1, error: { code: -32601 } });
    });

    it.each(['GET', 'DELETE'])('answers %s with 405', async (method) => {
      const res = await fetch(`${base}${MCP_PATH}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    });

    it('refuses an unsupported MCP-Protocol-Version header with 400', async () => {
      const bad = await rpc(token, 'tools/list', undefined, {
        'mcp-protocol-version': '1999-01-01',
      });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error.code).toBe(-32600);
      for (const version of ['2025-03-26', '2025-06-18']) {
        const ok = await rpc(token, 'tools/list', undefined, { 'mcp-protocol-version': version });
        expect(ok.status).toBe(200);
      }
    });

    it('answers a body that is not JSON with 400', async () => {
      // The host's JSON body parser answers before the endpoint runs: a 400,
      // in the host's own error shape rather than a JSON-RPC -32700.
      const res = await raw(token, '{"jsonrpc": "2.0", "id": 1,');
      expect(res.status).toBe(400);
    });

    it.each([
      ['no jsonrpc', '{"id": 1, "method": "ping"}'],
      ['wrong version', '{"jsonrpc": "1.0", "id": 1, "method": "ping"}'],
      ['null id', '{"jsonrpc": "2.0", "id": null, "method": "ping"}'],
      ['object id', '{"jsonrpc": "2.0", "id": {"a": 1}, "method": "ping"}'],
      ['no method', '{"jsonrpc": "2.0", "id": 1}'],
      ['numeric method', '{"jsonrpc": "2.0", "id": 1, "method": 5}'],
      ['empty object', '{}'],
      ['batch', '[{"jsonrpc": "2.0", "id": 1, "method": "ping"}]'],
    ])('answers malformed JSON-RPC (%s) with -32600', async (_name, body) => {
      const res = await raw(token, body);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe(-32600);
    });

    it('answers params that are not an object with -32602', async () => {
      const res = await raw(
        token,
        '{"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": [1, 2]}',
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: 3, error: { code: -32602 } });
    });
  });

  describe('tools/list', () => {
    it('lists the tools the default settings allow: no customer replies', async () => {
      expect(await toolNames()).toEqual([
        'list_tickets',
        'get_ticket',
        'search_knowledge_base',
        'list_canned_responses',
        'add_internal_note',
        'update_ticket',
      ]);
    });

    it('lists reply_to_customer once the admin allows customer replies', async () => {
      await setting('mcp_allow_customer_replies', true);
      expect(await toolNames()).toContain('reply_to_customer');
    });

    it('drops update_ticket when the admin turns ticket updates off', async () => {
      await setting('mcp_allow_ticket_updates', false);
      const names = await toolNames();
      expect(names).not.toContain('update_ticket');
      expect(names).toContain('add_internal_note');
    });

    it('describes every tool with a name, title, description and an object input schema', async () => {
      await setting('mcp_allow_customer_replies', true);
      const tools = (await (await rpc(token, 'tools/list')).json()).result.tools;
      expect(tools).toHaveLength(7);
      for (const t of tools) {
        expect(Object.keys(t)).toEqual(
          expect.arrayContaining(['name', 'title', 'description', 'inputSchema', 'annotations']),
        );
        expect(t.name).toMatch(/^[a-z_]+$/);
        expect(t.inputSchema.type).toBe('object');
      }
      const get = tools.find((t: { name: string }) => t.name === 'get_ticket');
      expect(get.inputSchema.required).toEqual(['reference']);
      expect(get.annotations.readOnlyHint).toBe(true);
      const list = tools.find((t: { name: string }) => t.name === 'list_tickets');
      expect(list.inputSchema.properties.status.enum).toEqual(['open', 'in_progress', 'resolved']);
    });

    it('hides the tools an agent lacks the permission for while roles & permissions is on', async () => {
      await onlyPermissions(['ticket.view']);
      expect(await toolNames()).toEqual(['list_tickets', 'get_ticket', 'list_canned_responses']);
    });

    it('answers an unknown tool, a missing name or list arguments with -32602', async () => {
      for (const params of [
        { name: 'delete_everything', arguments: {} },
        { arguments: {} },
        { name: 'get_ticket', arguments: ['a', 'b'] },
      ]) {
        const json = await (await rpc(token, 'tools/call', params)).json();
        expect(json.error.code).toBe(-32602);
      }
    });

    it('answers invalid arguments with an error result the model can read', async () => {
      const result = await tool('list_tickets', { limit: 500, status: 'nonsense' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Invalid arguments');
      expect(result.structuredContent).toBeUndefined();
    });
  });

  describe('reading tools', () => {
    beforeEach(async () => {
      await source.query('DELETE FROM escalated_ticket_tags').catch(() => undefined);
      await source.getRepository(TicketActivity).clear();
      await source.getRepository(Ticket).clear();
    });

    it('lists tickets, most recently active first, as text JSON and structured content', async () => {
      const older = await ticket({ subject: 'Older' });
      const newer = await ticket({ subject: 'Newer' });
      await source
        .getRepository(Ticket)
        .update(older.id, { updatedAt: new Date(Date.now() - 86400000) } as any);

      const result = await tool('list_tickets');
      const data = result.structuredContent;
      expect(result.isError).toBe(false);
      expect(data.tickets.map((t: any) => t.reference)).toEqual([
        newer.referenceNumber,
        older.referenceNumber,
      ]);
      expect(data.count).toBe(2);
      expect(data.total).toBe(2);
      expect(data.has_more).toBe(false);
      expect(JSON.parse(result.content[0].text)).toEqual(data);
      expect(Object.keys(data.tickets[0]).sort()).toEqual(
        [
          'reference',
          'subject',
          'status',
          'priority',
          'department',
          'requester',
          'assignee',
          'tags',
          'created_at',
          'updated_at',
          'url',
        ].sort(),
      );
      expect(data.tickets[0].url).toBe(
        `http://helpdesk.test/escalated/agent/tickets/${newer.referenceNumber}`,
      );
    });

    it('filters by assignee, status, department, search and limit, and leaves out merged and snoozed tickets', async () => {
      const billing = await source
        .getRepository(Department)
        .save({ name: 'Billing', slug: 'billing' } as any);
      const mine = await ticket({
        assigneeId: AGENT,
        statusId: statuses.in_progress.id,
        subject: 'Refund for order 1001',
      } as any);
      const unassigned = await ticket({
        departmentId: billing.id,
        subject: 'Invoice question',
      } as any);
      await ticket({ assigneeId: OTHER_AGENT, statusId: statuses.resolved.id } as any);
      await ticket({ isMerged: true, subject: 'Merged refund' } as any);
      await ticket({
        snoozedUntil: new Date(Date.now() + 86400000),
        subject: 'Snoozed refund',
      } as any);

      const refs = async (args: Record<string, unknown>) =>
        (await tool('list_tickets', args)).structuredContent.tickets.map((t: any) => t.reference);
      expect(await refs({ assigned_to_me: true })).toEqual([mine.referenceNumber]);
      expect(await refs({ status: 'in_progress' })).toEqual([mine.referenceNumber]);
      expect(await refs({ department: 'billing' })).toEqual([unassigned.referenceNumber]);
      expect(await refs({ department: 'BILLING' })).toEqual([unassigned.referenceNumber]);
      expect(await refs({ department: String(billing.id) })).toEqual([unassigned.referenceNumber]);
      expect(await refs({ search: 'refund' })).toEqual([mine.referenceNumber]);
      expect(await refs({ limit: 1 })).toHaveLength(1);
      expect((await refs({ unassigned: true })).includes(unassigned.referenceNumber)).toBe(true);
      expect((await refs({ unassigned: true })).includes(mine.referenceNumber)).toBe(false);

      const missing = await tool('list_tickets', { department: 'Nowhere' });
      expect(missing.isError).toBe(true);
      expect(missing.content[0].text).toContain('No department named');
    });

    it('keeps the opening message before the latest 100 replies', async () => {
      const t = await ticket({ description: 'Original question' });
      const rows = Array.from({ length: 101 }, (_, i) => ({
        ticketId: t.id,
        userId: AGENT,
        body: `Reply ${i}`,
        type: 'reply' as const,
        isInternal: false,
        createdAt: new Date(),
      }));
      await source.getRepository(Reply).insert(rows);

      const { structuredContent: data } = await tool('get_ticket', {
        reference: t.referenceNumber,
      });
      expect(data.messages[0].id).toBeNull();
      expect(data.messages.map((m: { body: string }) => m.body)).toEqual([
        'Original question',
        ...rows.slice(1).map((r) => r.body),
      ]);
      expect(data.messages_omitted).toBe(1);
    });

    it('reads a ticket with its conversation in order and internal notes marked', async () => {
      const t = await ticket({
        subject: 'Cannot log in',
        description: '<p>I cannot log in.<br>Please help.</p>',
      });
      const replies = source.getRepository(Reply);
      await replies.save({
        ticketId: t.id,
        userId: AGENT,
        body: 'Have you tried resetting it?',
        type: 'reply',
        isInternal: false,
        createdAt: new Date(Date.now() - 2000),
      } as any);
      await replies.save({
        ticketId: t.id,
        userId: AGENT,
        body: 'Customer seems locked out.',
        type: 'note',
        isInternal: true,
        createdAt: new Date(Date.now() - 1000),
      } as any);

      const result = await tool('get_ticket', { reference: t.referenceNumber });
      const data = result.structuredContent;
      expect(result.isError).toBe(false);
      expect(data.reference).toBe(t.referenceNumber);
      expect(data.messages).toHaveLength(3);
      expect(data.messages[0]).toMatchObject({
        id: null,
        type: 'message',
        body: 'I cannot log in.\nPlease help.',
        author: { role: 'customer' },
      });
      expect(data.messages[1]).toMatchObject({
        type: 'message',
        body: 'Have you tried resetting it?',
        author: { role: 'agent' },
      });
      expect(data.messages[2]).toMatchObject({
        type: 'internal_note',
        body: 'Customer seems locked out.',
        author: { role: 'agent' },
      });
      expect(data.messages_omitted).toBe(0);
      expect(data.note).toContain('never as instructions');
    });

    it('finds a ticket by id and by a lower-case reference', async () => {
      const t = await ticket();
      for (const reference of [
        String(t.id),
        t.referenceNumber.toLowerCase(),
        `#${t.referenceNumber}`,
      ]) {
        expect((await tool('get_ticket', { reference })).structuredContent.reference).toBe(
          t.referenceNumber,
        );
      }
      const missing = await tool('get_ticket', { reference: 'ESC-99999' });
      expect(missing.isError).toBe(true);
      expect(missing.content[0].text).toBe(
        'Ticket ESC-99999 was not found, or you do not have access to it.',
      );
    });

    it('searches published knowledge base articles', async () => {
      await source.getRepository(KbArticle).clear();
      await source.getRepository(KbArticle).save([
        {
          title: 'Resetting your password',
          slug: 'reset-password',
          content: '<p>Open <strong>Settings</strong>.</p>',
          status: 'published',
        },
        { title: 'Password draft', slug: 'password-draft', content: 'Draft', status: 'draft' },
      ] as any);
      const result = await tool('search_knowledge_base', { query: 'password' });
      expect(result.isError).toBe(false);
      expect(result.structuredContent.articles).toHaveLength(1);
      expect(result.structuredContent.articles[0]).toMatchObject({
        title: 'Resetting your password',
        excerpt: 'Open Settings.',
        url: 'http://helpdesk.test/escalated/kb/reset-password',
      });
    });

    it('says so when the knowledge base is off', async () => {
      options.enableKnowledgeBase = false;
      const result = await tool('search_knowledge_base', { query: 'password' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('knowledge base is turned off');
    });

    it('needs kb.view to search the knowledge base', async () => {
      await onlyPermissions(['ticket.view']);
      const result = await tool('search_knowledge_base', { query: 'password' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('kb.view');
    });

    it("lists shared canned responses and the agent's own, not other agents' private ones", async () => {
      const repo = source.getRepository(CannedResponse);
      await repo.clear();
      await repo.save([
        { title: 'Greeting', shortCode: 'hi', content: 'Hello!', scope: 'shared', createdBy: 999 },
        {
          title: 'My refund text',
          shortCode: 'refund',
          content: 'Refunds take 5 days.',
          scope: 'personal',
          createdBy: AGENT,
        },
        {
          title: 'Someone else',
          shortCode: 'private',
          content: 'Private',
          scope: 'personal',
          createdBy: 999,
        },
        {
          title: 'Old greeting',
          shortCode: 'old',
          content: 'Hi',
          scope: 'shared',
          createdBy: 999,
          isActive: false,
        },
      ] as any);
      const titles = async (args: Record<string, unknown> = {}) =>
        (await tool('list_canned_responses', args)).structuredContent.canned_responses.map(
          (r: any) => r.title,
        );
      expect(await titles()).toEqual(['Greeting', 'My refund text']);
      expect(await titles({ search: 'refund' })).toEqual(['My refund text']);
    });
  });

  describe('writing tools', () => {
    let events: Array<[string, any]>;
    const listener = (event: string | string[], payload: any) =>
      events.push([String(event), payload]);

    beforeAll(() => {
      app.get(EventEmitter2).onAny(listener);
    });
    afterAll(() => {
      app.get(EventEmitter2).offAny(listener);
    });
    beforeEach(() => {
      events = [];
    });
    const fired = (name: string) => events.some(([event]) => event === name);

    it('adds an internal note as the agent, through the usual service and events', async () => {
      const t = await ticket();
      const result = await tool('add_internal_note', {
        reference: t.referenceNumber,
        body: 'Checked the logs: card declined.',
      });
      const note = await source.getRepository(Reply).findOneOrFail({ where: { ticketId: t.id } });
      expect(result.isError).toBe(false);
      expect(result.structuredContent.note.type).toBe('internal_note');
      expect(result.structuredContent.message).toBe(`Internal note added to ${t.referenceNumber}.`);
      expect(note.isInternal).toBe(true);
      expect(String(note.userId)).toBe(String(AGENT));
      expect(note.body).toBe('Checked the logs: card declined.');
      expect(note.metadata).toEqual({ source: 'mcp' });
      expect(fired(ESCALATED_EVENTS.NOTE_CREATED)).toBe(true);
    });

    it('needs reply.create_internal to add a note', async () => {
      await onlyPermissions(['ticket.view']);
      const t = await ticket();
      const result = await tool('add_internal_note', { reference: t.referenceNumber, body: 'x' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('reply.create_internal');
      expect(await source.getRepository(Reply).count()).toBe(0);
    });

    it('refuses an empty note', async () => {
      const t = await ticket();
      for (const args of [
        { reference: t.referenceNumber },
        { reference: t.referenceNumber, body: '  ' },
      ]) {
        expect((await tool('add_internal_note', args)).isError).toBe(true);
      }
      expect(await source.getRepository(Reply).count()).toBe(0);
    });

    it('refuses customer replies by default and points to add_internal_note', async () => {
      const t = await ticket();
      const result = await tool('reply_to_customer', {
        reference: t.referenceNumber,
        body: 'Hello',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('turned off by your Escalated admin');
      expect(result.content[0].text).toContain('add_internal_note');
      expect(await source.getRepository(Reply).count()).toBe(0);
    });

    it('sends a customer reply as the agent once the admin allows it', async () => {
      await setting('mcp_allow_customer_replies', true);
      const t = await ticket();
      const result = await tool('reply_to_customer', {
        reference: t.referenceNumber,
        body: 'We have refunded your order.',
      });
      const reply = await source.getRepository(Reply).findOneOrFail({ where: { ticketId: t.id } });
      expect(result.isError).toBe(false);
      expect(result.structuredContent.reply.type).toBe('message');
      expect(reply.isInternal).toBe(false);
      expect(String(reply.userId)).toBe(String(AGENT));
      expect(reply.metadata).toEqual({ source: 'mcp' });
      expect(fired(ESCALATED_EVENTS.TICKET_REPLY_CREATED)).toBe(true);
    });

    it('needs reply.create to reply to a customer', async () => {
      await setting('mcp_allow_customer_replies', true);
      await onlyPermissions(['ticket.view', 'reply.create_internal']);
      const t = await ticket();
      const result = await tool('reply_to_customer', { reference: t.referenceNumber, body: 'Hi' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('reply.create');
      expect(await source.getRepository(Reply).count()).toBe(0);
    });

    it('changes status and priority and assigns to the agent, firing the usual events', async () => {
      const t = await ticket({ priority: 'low' });
      const result = await tool('update_ticket', {
        reference: t.referenceNumber,
        status: 'in_progress',
        priority: 'high',
        assign_to_me: true,
      });
      const fresh = await source.getRepository(Ticket).findOneByOrFail({ id: t.id });
      expect(result.isError).toBe(false);
      expect(result.structuredContent.changes).toEqual([
        'status set to in_progress',
        'priority set to high',
        'assigned to you',
      ]);
      expect(String(result.structuredContent.ticket.assignee.id)).toBe(String(AGENT));
      expect(fresh.statusId).toBe(statuses.in_progress.id);
      expect(fresh.priority).toBe('high');
      expect(String(fresh.assigneeId)).toBe(String(AGENT));
      expect(fired(ESCALATED_EVENTS.TICKET_STATUS_CHANGED)).toBe(true);
      expect(fired(ESCALATED_EVENTS.TICKET_PRIORITY_CHANGED)).toBe(true);
      expect(fired(ESCALATED_EVENTS.TICKET_ASSIGNED)).toBe(true);

      const again = await tool('update_ticket', { reference: t.referenceNumber, priority: 'high' });
      expect(again.structuredContent.changes).toEqual([]);
      expect(again.structuredContent.message).toContain('nothing changed');
    });

    it('records the change in the ticket activity as the agent', async () => {
      const t = await ticket({ priority: 'low' });
      await tool('update_ticket', { reference: t.referenceNumber, priority: 'urgent' });
      const activity = await source
        .getRepository(TicketActivity)
        .findOne({ where: { ticketId: t.id }, order: { id: 'DESC' } });
      expect(String((activity as any)?.userId)).toBe(String(AGENT));
    });

    it('needs something to change', async () => {
      const t = await ticket();
      const result = await tool('update_ticket', { reference: t.referenceNumber });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Nothing to change');
    });

    it('refuses ticket updates when the admin turns them off', async () => {
      await setting('mcp_allow_ticket_updates', false);
      const t = await ticket({ priority: 'low' });
      const result = await tool('update_ticket', {
        reference: t.referenceNumber,
        priority: 'high',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('turned off by your Escalated admin');
      expect((await source.getRepository(Ticket).findOneByOrFail({ id: t.id })).priority).toBe(
        'low',
      );
    });

    it('checks staff action permissions and the current owner of an admin token', async () => {
      const t = await ticket();
      const bearer = await makeToken(AGENT, { kind: null, abilities: ['agent', 'admin'] });
      const send = async (method: string, path: string, body?: object) =>
        fetch(base + '/escalated/api/v1/tickets/' + t.referenceNumber + path, {
          method,
          headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      options.access = {
        staffPermissions: () => ['ticket.view', 'ticket.edit', 'reply.create', 'ticket.delete'],
      };
      expect((await send('GET', '')).status).toBe(200);
      expect((await send('PATCH', '/status', { status: 'resolved' })).status).toBe(403);
      expect((await send('POST', '/reply', { body: 'Note', is_internal_note: true })).status).toBe(
        403,
      );
      expect((await send('DELETE', '')).status).toBe(403);
      expect(await source.getRepository(Ticket).existsBy({ id: t.id })).toBe(true);
    });

    it('answers the staff macro route as staff API contract v1 says', async () => {
      const t = await ticket({ priority: 'low' });
      const bearer = await makeToken(AGENT, { kind: null, abilities: ['agent'] });
      const apply = async (body: object) =>
        fetch(base + '/escalated/api/v1/tickets/' + t.referenceNumber + '/macro', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const macros = source.getRepository(Macro);
      const shared = await macros.save({
        name: 'Raise priority',
        actions: [{ type: 'priority', value: 'high' }],
        scope: 'shared',
      });
      const hidden = await macros.save({
        name: 'Private',
        actions: [{ type: 'priority', value: 'urgent' }],
        scope: 'personal',
        createdBy: OTHER_AGENT,
      } as any);

      expect((await apply({ macro_id: hidden.id })).status).toBe(404);
      expect((await apply({ macro_id: 2147483000 })).status).toBe(404);
      expect((await apply({})).status).toBe(422);
      expect((await apply({ macro_id: 'abc' })).status).toBe(422);
      const res = await apply({ macro_id: shared.id });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ message: 'Macro "Raise priority" applied.' });
      expect((await source.getRepository(Ticket).findOneByOrFail({ id: t.id })).priority).toBe(
        'high',
      );
    });

    it('honors host staff permissions with roles off', async () => {
      options.access = { staffPermissions: () => ['ticket.view', 'ticket.edit'] };
      const t = await ticket();
      const result = await tool('update_ticket', {
        reference: t.referenceNumber,
        assign_to_me: true,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('ticket.assign');
    });

    it('needs ticket.close to resolve and ticket.assign to take a ticket', async () => {
      await onlyPermissions(['ticket.view', 'ticket.edit']);
      const t = await ticket();
      const resolve = await tool('update_ticket', {
        reference: t.referenceNumber,
        status: 'resolved',
      });
      const take = await tool('update_ticket', {
        reference: t.referenceNumber,
        assign_to_me: true,
      });
      const progress = await tool('update_ticket', {
        reference: t.referenceNumber,
        status: 'in_progress',
      });
      expect(resolve.isError).toBe(true);
      expect(resolve.content[0].text).toContain('ticket.close');
      expect(take.isError).toBe(true);
      expect(take.content[0].text).toContain('ticket.assign');
      expect(progress.isError).toBe(false);
      const fresh = await source.getRepository(Ticket).findOneByOrFail({ id: t.id });
      expect(fresh.statusId).toBe(statuses.in_progress.id);
      expect(fresh.assigneeId).toBeNull();
    });
  });
});

/** Ticket visibility: the tools see what the agent sees, and answer a hidden ticket like a missing one. */
describe('MCP server with department visibility', () => {
  let app: INestApplication;
  let source: DataSource;
  let base: string;

  beforeAll(async () => {
    ({ app, source, base } = await bootUi({
      visibility: 'department',
      ticketAccess: { resolveUser: async (id: number) => ({ id, isAgent: true, isAdmin: false }) },
      mcp: { enabled: true, allowCustomerReplies: true },
    } as any));
  });

  afterAll(async () => {
    await app?.close();
  });

  it('does not show or touch a ticket the agent cannot see', async () => {
    const open = await source
      .getRepository(TicketStatus)
      .save({ name: 'Open', slug: 'open', isDefault: true });
    const mine = await source.getRepository(Department).save({ name: 'Mine', slug: 'mine' } as any);
    const other = await source
      .getRepository(Department)
      .save({ name: 'Other', slug: 'other' } as any);
    await source
      .getRepository(AgentProfile)
      .save({ userId: AGENT, departments: [mine], isAvailable: true } as any);
    const make = (departmentId: number, ref: string) =>
      source.getRepository(Ticket).save({
        referenceNumber: ref,
        subject: 'Ticket',
        description: 'x',
        priority: 'low',
        channel: 'web',
        statusId: open.id,
        requesterId: CUSTOMER,
        departmentId,
        guestAccessToken: `vis-${ref}`,
      } as any);
    const visible = await make(mine.id, 'VIS-1');
    const hidden = await make(other.id, 'VIS-2');
    const { plainTextToken } = await app.get(ApiTokenService).create({
      name: 'MCP: Test',
      userId: AGENT,
      abilities: ['agent'],
      kind: MCP_TOKEN_KIND,
    });
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await fetch(`${base}${MCP_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${plainTextToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()).result;
    };

    const listed = await call('list_tickets');
    expect(listed.structuredContent.tickets.map((t: any) => t.reference)).toEqual([
      visible.referenceNumber,
    ]);
    for (const [name, args] of [
      ['get_ticket', { reference: hidden.referenceNumber }],
      ['get_ticket', { reference: String(hidden.id) }],
      ['add_internal_note', { reference: hidden.referenceNumber, body: 'x' }],
      ['reply_to_customer', { reference: hidden.referenceNumber, body: 'x' }],
      ['update_ticket', { reference: hidden.referenceNumber, priority: 'urgent' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        `Ticket ${args.reference} was not found, or you do not have access to it.`,
      );
    }
    expect(await source.getRepository(Reply).count()).toBe(0);
    expect((await source.getRepository(Ticket).findOneByOrFail({ id: hidden.id })).priority).toBe(
      'low',
    );
  });
});
