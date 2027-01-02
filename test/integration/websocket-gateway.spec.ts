import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { io, Socket } from 'socket.io-client';
import { bootEscalatedModule } from './boot-escalated-module';
import type { EscalatedModuleOptions } from '../../src/config/escalated.config';
import { TicketService } from '../../src/services/ticket.service';
import { ReplyService } from '../../src/services/reply.service';
import { ChatSession, Contact, Tag, Ticket, TicketStatus, TwoFactor } from '../../src/entities';
import { EscalatedGateway } from '../../src/gateway/escalated.gateway';
import { WorkflowExecutorService } from '../../src/services/workflow-executor.service';
import { SettingsService } from '../../src/services/settings.service';
import { GuestAccessService } from '../../src/services/guest-access.service';

jest.setTimeout(60000);

/**
 * Drives the real Socket.IO gateway over the network with the default
 * (unrestricted) visibility, which is what most hosts run.
 */

const AGENT = 1;
const CUSTOMER = 2;
const OTHER_CUSTOMER = 3;

interface Client {
  socket: Socket;
  events: Array<{ name: string; payload: any }>;
  disconnected: Promise<boolean>;
}

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

async function startApp(escalated: EscalatedModuleOptions) {
  const moduleRef = await bootEscalatedModule({
    escalated: {
      enableWebsockets: true,
      websocketAuth: (socket: any) => socket.handshake.auth?.userId ?? null,
      ...escalated,
    },
  });
  const source = moduleRef.get(DataSource);
  await source.initialize();
  await source.synchronize();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  return { app, source, url: await app.getUrl(), moduleRef };
}

function connect(url: string, auth: Record<string, unknown>): Promise<Client> {
  const socket = io(`${url.replace('[::1]', '127.0.0.1')}/escalated`, {
    auth,
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
  });
  const events: Client['events'] = [];
  socket.onAny((name, payload) => events.push({ name, payload }));
  const disconnected = new Promise<boolean>((resolve) => {
    socket.on('disconnect', () => resolve(true));
    setTimeout(() => resolve(false), 1500).unref();
  });
  return new Promise((resolve, reject) => {
    socket.on('connect', () => resolve({ socket, events, disconnected }));
    socket.on('connect_error', reject);
  });
}

describe('websocket gateway authentication and scoping', () => {
  let app: INestApplication;
  let source: DataSource;
  let url: string;
  let tickets: TicketService;
  let replies: ReplyService;
  let guestAccess: GuestAccessService;
  const clients: Client[] = [];

  /** A guest grant for `ticket`, as verified guest access issues it. */
  const grantFor = async (ticket: Ticket) => {
    const contact = await source
      .getRepository(Contact)
      .save({ email: `guest${ticket.id}@example.com`, metadata: {} });
    await source.getRepository(Ticket).update(ticket.id, { contactId: contact.id });
    ticket.contactId = contact.id;
    guestAccess.markVerified(ticket, contact.email);
    return (await guestAccess.issue(ticket)).token;
  };

  const open = async (auth: Record<string, unknown>) => {
    const client = await connect(url, auth);
    clients.push(client);
    return client;
  };

  beforeAll(async () => {
    const started = await startApp({
      ticketAccess: {
        resolveUser: async (id) => ({ id, isAgent: Number(id) === AGENT, isAdmin: false }),
      },
    });
    ({ app, source, url } = started);
    tickets = started.moduleRef.get(TicketService);
    replies = started.moduleRef.get(ReplyService);
    guestAccess = started.moduleRef.get(GuestAccessService);
  });

  afterEach(() => {
    while (clients.length) clients.pop()!.socket.disconnect();
  });

  afterAll(async () => {
    await app?.close();
  });

  const newTicket = (requesterId: number, subject = 'Help') =>
    tickets.create({ subject, description: 'Details', priority: 'medium' } as any, requesterId);

  it('disconnects a socket with neither a user nor a guest token', async () => {
    const anonymous = await open({});
    expect(await anonymous.disconnected).toBe(true);
  });

  it('sends new tickets to agents only, without the guest token', async () => {
    const agent = await open({ userId: AGENT });
    const customer = await open({ userId: CUSTOMER });
    const guest = await open({ guestToken: 'not-a-real-token' });
    const ticket = await newTicket(CUSTOMER);
    await settle();

    const created = agent.events.filter((e) => e.name === 'ticket:created');
    expect(created).toHaveLength(1);
    expect(created[0].payload.ticket.id).toBe(ticket.id);
    expect(created[0].payload.ticket.guestAccessToken).toBeUndefined();
    expect(JSON.stringify(created[0].payload)).not.toContain(ticket.guestAccessToken);
    expect(customer.events).toEqual([]);
    expect(guest.events).toEqual([]);
  });

  it('handles joins and leaves of a connection in the order they came', async () => {
    const ticket = await newTicket(CUSTOMER);
    const agent = await open({ userId: AGENT });
    for (const event of ['join:ticket', 'leave:ticket']) {
      agent.socket.emit(event, { ticketId: ticket.id });
    }
    await settle();
    const room = () => app.get(EscalatedGateway).server.in(`ticket:${ticket.id}`).fetchSockets();
    expect(await room()).toHaveLength(0);
    agent.socket.emit('join:ticket', { ticketId: ticket.id });
    await settle();
    expect(await room()).toHaveLength(1);
  });

  it('waits for an adapter that joins and leaves asynchronously', async () => {
    const done: string[] = [];
    const slowly = (name: string, ms: number) => async () => {
      await settle(ms);
      done.push(name);
    };
    const client = {
      id: 'x',
      data: {},
      join: slowly('join', 50),
      leave: slowly('leave', 0),
    } as any;
    const gateway = app.get(EscalatedGateway);
    await Promise.all([
      gateway.handleJoinPlugin(client, { channel: 'a' }),
      gateway.handleLeavePlugin(client, { channel: 'a' }),
    ]);
    expect(done).toEqual(['join', 'leave']);
  });

  it('identifies each socket once per event', async () => {
    const ticket = await newTicket(CUSTOMER);
    await open({ userId: AGENT });
    await open({ userId: CUSTOMER });
    await settle();
    const gateway = app.get(EscalatedGateway) as any;
    const identified = jest.spyOn(gateway, 'socketActor');
    await gateway.deliverScoped(undefined, 'x', { ticket });
    expect(identified).toHaveBeenCalledTimes(2);
    identified.mockRestore();
  });

  it('lets a guest join only the ticket its token belongs to, and hides internal notes', async () => {
    const own = await newTicket(0, 'Guest ticket');
    const other = await newTicket(OTHER_CUSTOMER, 'Someone else');
    const guest = await open({ guestToken: await grantFor(own) });
    guest.socket.emit('join:ticket', { ticketId: own.id });
    guest.socket.emit('join:ticket', { ticketId: other.id });
    guest.socket.emit('join:agent', { agentId: AGENT });
    guest.socket.emit('join:chat-queue');
    await settle();

    await replies.create(own.id, { body: 'Public answer', type: 'reply' } as any, AGENT);
    await replies.create(
      own.id,
      { body: 'Internal only', type: 'note', isInternal: true } as any,
      AGENT,
    );
    await replies.create(other.id, { body: 'Other ticket', type: 'reply' } as any, AGENT);
    await tickets.update(other.id, { assigneeId: AGENT } as any, AGENT);
    await settle();

    const bodies = guest.events
      .filter((e) => e.name === 'ticket:reply')
      .map((e) => e.payload.reply.body);
    expect(bodies).toEqual(['Public answer']);
    expect(guest.events.some((e) => e.name === 'ticket:assigned')).toBe(false);
  });

  it('keeps customers out of other tickets, agent rooms and internal notes', async () => {
    const own = await newTicket(CUSTOMER, 'Mine');
    const other = await newTicket(OTHER_CUSTOMER, 'Not mine');
    const customer = await open({ userId: CUSTOMER });
    const agent = await open({ userId: AGENT });
    customer.socket.emit('join:ticket', { ticketId: own.id });
    customer.socket.emit('join:ticket', { ticketId: other.id });
    customer.socket.emit('join:agent', { agentId: CUSTOMER });
    agent.socket.emit('join:ticket', { ticketId: own.id });
    await settle();

    await replies.create(own.id, { body: 'Visible', type: 'reply' } as any, AGENT);
    await replies.create(
      own.id,
      { body: 'Staff note', type: 'note', isInternal: true } as any,
      AGENT,
    );
    await replies.create(other.id, { body: 'Leak?', type: 'reply' } as any, AGENT);
    await settle();

    const seen = (client: Client) =>
      client.events.filter((e) => e.name === 'ticket:reply').map((e) => e.payload.reply.body);
    expect(seen(customer)).toEqual(['Visible']);
    expect(seen(agent)).toEqual(['Visible', 'Staff note']);
  });

  it('sends requesters public fields and events, and agents everything', async () => {
    const own = await newTicket(CUSTOMER, 'Fields');
    const customer = await open({ userId: CUSTOMER });
    const agent = await open({ userId: AGENT });
    for (const client of [customer, agent]) client.socket.emit('join:ticket', { ticketId: own.id });
    await settle();

    await tickets.update(own.id, { assigneeId: AGENT } as any, AGENT);
    const change = { priority: 'high', ticketType: 'task', description: 'More' };
    await tickets.update(own.id, change as any, AGENT);
    await replies.create(own.id, { body: 'Answer', type: 'reply' } as any, AGENT);
    await replies.create(own.id, { body: 'Thanks', type: 'reply' } as any, CUSTOMER);
    await settle();

    const updates = customer.events.filter((e) => e.name === 'ticket:updated');
    expect(updates).toHaveLength(1);
    expect(updates[0].payload.changes).toEqual({
      priority: { old: 'medium', new: 'high' },
      ticketType: { old: 'question', new: 'task' },
      description: { old: 'Details', new: 'More' },
    });
    expect(updates[0].payload.ticket).toMatchObject({ id: own.id, priority: 'high' });
    for (const key of ['assigneeId', 'metadata', 'slaPolicyId', 'contactId'])
      expect(updates[0].payload.ticket).not.toHaveProperty(key);
    const seen = customer.events.filter((e) => e.name === 'ticket:reply').map((e) => e.payload);
    expect(seen.map((p) => [p.reply.body, p.reply.userId, p.reply.author.name])).toEqual([
      ['Answer', null, 'Support'],
      ['Thanks', CUSTOMER, `User #${CUSTOMER}`],
    ]);
    expect(seen[0].reply).not.toHaveProperty('metadata');

    const staff = agent.events.filter((e) => e.name === 'ticket:updated');
    expect(staff.slice(-1)[0]!.payload.ticket.assigneeId).toBe(AGENT);
    const staffReply = agent.events.find((e) => e.name === 'ticket:reply')!;
    expect(staffReply.payload.reply.userId).toBe(AGENT);
  });

  it('tells requesters about a status that a workflow changed', async () => {
    const own = await newTicket(CUSTOMER, 'Workflow');
    const done = await source
      .getRepository(TicketStatus)
      .save({ name: 'Done', slug: 'done', isClosed: true });
    const customer = await open({ userId: CUSTOMER });
    customer.socket.emit('join:ticket', { ticketId: own.id });
    await settle();
    await app
      .get(WorkflowExecutorService, { strict: false })
      .execute(own, [{ type: 'change_status', value: 'done' }]);
    await settle();
    const [update] = customer.events.filter((e) => e.name === 'ticket:updated');
    expect(update.payload.changes).toMatchObject({ statusId: { new: done.id } });
  });

  it('tells requesters about tags', async () => {
    const own = await newTicket(CUSTOMER, 'Tagged');
    const tag = await source.getRepository(Tag).save({ name: 'Bug', slug: 'bug' });
    const customer = await open({ userId: CUSTOMER });
    customer.socket.emit('join:ticket', { ticketId: own.id });
    await settle();
    await tickets.update(own.id, { tagIds: [tag.id] } as any, AGENT);
    await settle();
    const [update] = customer.events.filter((e) => e.name === 'ticket:updated');
    expect(update.payload.changes).toEqual({ tags: { added: [tag.id], removed: [] } });
    expect(update.payload.ticket.tags).toMatchObject([{ id: tag.id, name: 'Bug' }]);
  });

  it('sends a chat visitor no staff ids', async () => {
    const own = await newTicket(CUSTOMER, 'Chat');
    const session = await source.getRepository(ChatSession).save({
      ticketId: own.id,
      visitorName: 'Vera',
      agentId: AGENT,
      status: 'active',
      lastActivityAt: new Date(),
    } as any);
    const customer = await open({ userId: CUSTOMER });
    const agent = await open({ userId: AGENT });
    for (const client of [customer, agent])
      client.socket.emit('join:chat', { sessionId: session.id });
    await settle();
    const gateway = app.get(EscalatedGateway);
    gateway.handleChatAccepted({ session, agentId: AGENT });
    gateway.handleChatEnded({ session });
    gateway.handleChatMessage({
      session,
      reply: { id: 1, ticketId: own.id, userId: AGENT, body: 'Hi', type: 'reply' },
      authorType: 'agent',
    });
    await settle();
    expect(customer.events.map((e) => e.name).sort()).toEqual([
      'chat:accepted',
      'chat:ended',
      'chat:message',
    ]);
    for (const event of customer.events) {
      expect(event.payload).not.toHaveProperty('agentId');
      expect(event.payload.session ?? {}).not.toHaveProperty('agentId');
    }
    expect(customer.events.find((e) => e.name === 'chat:message')!.payload.reply).toMatchObject({
      body: 'Hi',
      userId: null,
    });
    expect(agent.events.find((e) => e.name === 'chat:accepted')!.payload).toMatchObject({
      agentId: AGENT,
      session: { agentId: AGENT },
    });
  });

  it('only lets an agent join its own agent room', async () => {
    const agent = await open({ userId: AGENT });
    const customer = await open({ userId: CUSTOMER });
    agent.socket.emit('join:agent', { agentId: AGENT });
    customer.socket.emit('join:agent', { agentId: AGENT });
    await settle();
    const ticket = await newTicket(CUSTOMER, 'Assign me');
    await tickets.update(ticket.id, { assigneeId: AGENT } as any, AGENT);
    await settle();

    expect(agent.events.some((e) => e.name === 'ticket:assigned')).toBe(true);
    expect(customer.events.some((e) => e.name === 'ticket:assigned')).toBe(false);
    expect(
      agent.events
        .filter((e) => e.name === 'ticket:assigned')
        .every((e) => e.payload.ticket.guestAccessToken === undefined),
    ).toBe(true);
    await source.getRepository(Ticket).delete({ id: ticket.id });
  });
});

describe('websocket gateway with two-factor on', () => {
  let started: Awaited<ReturnType<typeof startApp>>;
  let tickets: TicketService;
  const clients: Client[] = [];
  /** Handshakes whose session has passed the challenge, as host session middleware leaves them. */
  let passed: string | null = null;
  let delay = 0;

  const open = async (auth: Record<string, unknown>) => {
    const client = await connect(started.url, auth);
    clients.push(client);
    return client;
  };

  beforeAll(async () => {
    started = await startApp({
      access: { twoFactor: true },
      twoFactor: { secret: 'test-two-factor-key' },
      websocketAuth: async (socket: any) => {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (passed) socket.request.session = { escalatedTwoFactorPassed: passed };
        return socket.handshake.auth?.userId ?? null;
      },
      ticketAccess: {
        resolveUser: async (id) => ({ id, isAgent: Number(id) === AGENT, isAdmin: false }),
      },
    });
    tickets = started.moduleRef.get(TicketService);
  });

  afterEach(async () => {
    passed = null;
    delay = 0;
    while (clients.length) clients.pop()!.socket.disconnect();
    await started.source.getRepository(TwoFactor).clear();
  });

  afterAll(async () => {
    await started?.app.close();
  });

  /** The names of the events an agent gets for a new ticket and a direct plugin broadcast. */
  const received = async () => {
    const agent = await open({ userId: AGENT });
    await tickets.create({ subject: 'x', description: 'y' } as any, CUSTOMER);
    await started.app.get(EscalatedGateway).pluginBroadcast({ userId: AGENT }, 'plugin:hello', {});
    await settle();
    return agent.events.map((e) => e.name).sort();
  };
  const enrol = () =>
    started.source.getRepository(TwoFactor).save({
      userId: AGENT,
      secret: 'sealed',
      recoveryCodes: '[]',
      confirmedAt: new Date(),
    } as any);

  it('admits staff who are not enrolled and need not be', async () => {
    expect(await received()).toEqual(['plugin:hello', 'ticket:created']);
  });

  it('keeps enrolled staff out until their session has passed the challenge', async () => {
    await enrol();
    expect(await received()).toEqual([]);
    passed = String(AGENT);
    expect(await received()).toEqual(['plugin:hello', 'ticket:created']);
  });

  it('lets a join wait until the session is loaded', async () => {
    await enrol();
    passed = String(AGENT);
    delay = 100;
    const agent = await open({ userId: AGENT });
    agent.socket.emit('join:agent', { agentId: AGENT });
    await new Promise((resolve) => setTimeout(resolve, delay));
    await settle();
    started.app.get(EscalatedGateway).agentNotification(AGENT, { id: 1 } as any);
    await settle();
    expect(agent.events.map((e) => e.name)).toEqual(['notification.created']);
  });

  it('leaves a channel that was left again while the connection was being identified', async () => {
    delay = 100;
    const agent = await open({ userId: AGENT });
    for (const channel of ['kept', 'left']) agent.socket.emit('join:plugin', { channel });
    agent.socket.emit('leave:plugin', { channel: 'left' });
    await settle(delay + 300);
    const gateway = started.app.get(EscalatedGateway);
    for (const channel of ['kept', 'left']) {
      await gateway.pluginBroadcast({ channel }, `plugin:${channel}`, {});
    }
    await settle();
    expect(agent.events.map((e) => e.name)).toEqual(['plugin:kept']);
  });

  it('keeps staff who still have to enrol out while two-factor is required', async () => {
    const settings = started.app.get(SettingsService);
    await settings.set('two_factor_required', '1');
    expect(await received()).toEqual([]);
    await settings.set('two_factor_required', '0');
  });
});

describe('websocket gateway without a role resolver', () => {
  let app: INestApplication;
  let tickets: TicketService;
  let url: string;

  beforeAll(async () => {
    const started = await startApp({});
    ({ app, url } = started);
    tickets = started.moduleRef.get(TicketService);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('treats identified users as customers (fails closed for agent features)', async () => {
    const user = await connect(url, { userId: AGENT });
    user.socket.emit('join:agent', { agentId: AGENT });
    user.socket.emit('join:chat-queue');
    await settle();
    await tickets.create({ subject: 'x', description: 'y' } as any, CUSTOMER);
    await settle();
    expect(user.events).toEqual([]);
    user.socket.disconnect();
  });
});
