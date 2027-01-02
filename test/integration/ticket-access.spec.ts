import { INestApplication, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, In, Not } from 'typeorm';
import { bootEscalatedModule } from './boot-escalated-module';
import { TicketAccess, validateTicketAccess } from '../../src/config/ticket-access';
import { WIDGET_EMBED_ORIGIN } from '../../src/config/widget-embed';
import { ChatSessionService } from '../../src/services/chat-session.service';
import { MacroService } from '../../src/services/macro.service';
import { AutomationService } from '../../src/services/automation.service';
import { WorkflowExecutorService } from '../../src/services/workflow-executor.service';
import { WorkflowRunnerService } from '../../src/services/workflow-runner.service';
import { TicketService } from '../../src/services/ticket.service';
import { TicketSubjectService } from '../../src/services/ticket-subject.service';
import { EscalationService } from '../../src/services/escalation.service';
import { WorkflowEngineService } from '../../src/services/workflow-engine.service';
import { ESCALATED_EVENTS } from '../../src/events/escalated.events';
import { EscalatedGateway } from '../../src/gateway/escalated.gateway';
import { ApiTokenGuard } from '../../src/guards/api-token.guard';
import { hashApiToken } from '../../src/services/api-token.service';
import {
  Ticket,
  Department,
  AgentProfile,
  ApiToken,
  Reply,
  TicketActivity,
  TicketLink,
  SlaPolicy,
  ChatSession,
  Macro,
  Workflow,
  WorkflowLog,
} from '../../src/entities';

jest.setTimeout(60000);

// Hosts can expose token-authenticated routes over the same package services.
@Controller('ticket-access-api')
@UseGuards(ApiTokenGuard)
class AccessApi {
  constructor(
    private readonly tickets: TicketService,
    private readonly source: DataSource,
  ) {}
  @Get() list() {
    return this.tickets.findAll({});
  }
  @Get('report') report() {
    return this.source
      .getRepository(Ticket)
      .createQueryBuilder('ticket')
      .select('ticket.departmentId', 'department')
      .addSelect('COUNT(*)', 'count')
      .groupBy('ticket.departmentId')
      .getRawMany();
  }
  @Post('bulk') bulk() {
    return this.source
      .getRepository(Ticket)
      .createQueryBuilder()
      .update()
      .set({ priority: 'high' })
      .where('1 = 1')
      .orWhere('1 = 1')
      .execute();
  }
}

describe('configurable ticket access over HTTP', () => {
  let app: INestApplication;
  let source: DataSource;
  let base: string;
  let visible: Ticket;
  let hidden: Ticket;
  let access: TicketAccess;

  beforeAll(async () => {
    const moduleRef = await bootEscalatedModule({
      database: process.env.ESCALATED_TEST_POSTGRES_URL
        ? { type: 'postgres', url: process.env.ESCALATED_TEST_POSTGRES_URL, dropSchema: true }
        : process.env.ESCALATED_TEST_MYSQL_URL
          ? {
              type: 'mysql',
              url: process.env.ESCALATED_TEST_MYSQL_URL,
              extra: { allowPublicKeyRetrieval: true },
              dropSchema: true,
            }
          : undefined,
      host: { controllers: [AccessApi], providers: [ApiTokenGuard] },
      escalated: {
        visibility: 'department',
        ticketAccess: {
          resolveUser: async (id: number) => ({ id, isAgent: true, isAdmin: id === 9 }),
        },
        agentGuard: { canActivate: () => true },
        // The hidden ticket's permanent token stays valid, so only scoping can refuse it.
        guestAccess: { legacyTokens: true, secret: 'test' },
      } as any,
    });
    source = moduleRef.get(DataSource);
    access = moduleRef.get(TicketAccess);
    await source.initialize();
    await source.synchronize();
    const departments = source.getRepository(Department);
    const own = await departments.save({ name: 'Own', slug: 'own' });
    const other = await departments.save({ name: 'Other', slug: 'other' });
    await source.getRepository(AgentProfile).save({ userId: 1, departments: [own] });
    const tickets = source.getRepository(Ticket);
    visible = await tickets.save({
      referenceNumber: 'ESC-1',
      subject: 'Visible',
      description: 'Details',
      requesterId: 2,
      departmentId: own.id,
    });
    hidden = await tickets.save({
      referenceNumber: 'ESC-2',
      subject: 'Hidden',
      description: 'Details',
      requesterId: 2,
      departmentId: other.id,
      assigneeId: 1,
      guestAccessToken: 'secret',
    });
    await source
      .getRepository(ApiToken)
      .save({ name: 'Visibility', token: hashApiToken('private-api-token'), userId: 1 });
    app = moduleRef.createNestApplication({ logger: false });
    app.use((req: any, _res: any, next: () => void) => {
      req.user = { id: Number(req.headers['x-test-user'] || 1) };
      next();
    });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    if (app) await app.close();
    else if (source?.isInitialized) await source.destroy();
  });
  afterEach(async () => {
    if (!visible || !hidden) return;
    access.options.visibility = 'department';
    access.options.accounts = undefined;
    access.options.targetedSlas = false;
    await source.getRepository(TicketLink).clear();
    await source.getRepository(Ticket).delete({ id: Not(In([visible.id, hidden.id])) });
    await source.getRepository(Ticket).update([visible.id, hidden.id], {
      accountType: null,
      accountId: null,
      priority: 'medium',
      ticketType: 'question',
      slaPolicyId: null,
    });
  });

  it('scopes agent lists', async () => {
    const result = await fetch(`${base}/escalated/agent/tickets`);
    expect(result.status).toBe(200);
    expect((await result.json()).data.map((ticket: Ticket) => ticket.id)).toEqual([visible.id]);
  });

  it('takes the chat agent from authentication and scopes chats to visible tickets', async () => {
    const chats = source.getRepository(ChatSession);
    const hiddenChat = await chats.save({
      ticketId: hidden.id,
      visitorName: 'Hidden visitor',
      status: 'waiting',
      lastActivityAt: new Date(),
    });
    const visibleChat = await chats.save({
      ticketId: visible.id,
      visitorName: 'Visible visitor',
      status: 'waiting',
      lastActivityAt: new Date(),
    });
    try {
      // A restricted agent naming an administrator must not bypass visibility.
      const smuggled = await fetch(`${base}/escalated/agent/chat/${hiddenChat.id}/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: 9 }),
      });
      expect(smuggled.status).toBe(404);
      expect((await chats.findOneByOrFail({ id: hiddenChat.id })).agentId).toBeNull();
      expect((await fetch(`${base}/escalated/agent/chat/${hiddenChat.id}`)).status).toBe(404);
      const ended = await fetch(`${base}/escalated/agent/chat/${hiddenChat.id}/end`, {
        method: 'POST',
      });
      expect(ended.status).toBe(404);

      const accepted = await fetch(`${base}/escalated/agent/chat/${visibleChat.id}/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: 9 }),
      });
      expect(accepted.status).toBe(201);
      expect(String((await chats.findOneByOrFail({ id: visibleChat.id })).agentId)).toBe('1');
      const message = await fetch(`${base}/escalated/agent/chat/${visibleChat.id}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'Hello', agentId: 9 }),
      });
      expect(message.status).toBe(201);
      expect(String((await message.json()).userId)).toBe('1');
      const active = await fetch(`${base}/escalated/agent/chat/active?agentId=9`);
      expect((await active.json()).map((chat: ChatSession) => chat.id)).toEqual([visibleChat.id]);
    } finally {
      await chats.delete({ id: In([hiddenChat.id, visibleChat.id]) });
      await source.getRepository(Reply).delete({ ticketId: visible.id });
    }
  });

  describe('assigning a ticket', () => {
    const [OWN_AGENT, OTHER_AGENT, INACTIVE, ADMIN] = [51, 52, 53, 9];
    let seq = 0;
    const inOwn = () =>
      source.getRepository(Ticket).save({
        referenceNumber: `ASSIGN-${++seq}`,
        subject: 'Assign',
        description: 'x',
        requesterId: 2,
        departmentId: visible.departmentId,
      } as Partial<Ticket>);
    const fresh = (id: number) => source.getRepository(Ticket).findOneByOrFail({ id });

    beforeAll(async () => {
      const profiles = source.getRepository(AgentProfile);
      const [own, other] = [{ id: visible.departmentId }, { id: hidden.departmentId }] as any;
      await profiles.save({ userId: OWN_AGENT, departments: [own] });
      await profiles.save({ userId: OTHER_AGENT, departments: [other] });
      await profiles.save({ userId: INACTIVE, isActive: false, departments: [own, other] });
    });

    it('judges the assignee by the department the ticket moves to', async () => {
      const tickets = app.get(TicketService);
      const target = await inOwn();
      const moved = (assigneeId: number, departmentId?: number | null) =>
        tickets.update(target.id, { assigneeId, departmentId } as any, ADMIN);
      await expect(moved(OTHER_AGENT)).rejects.toThrow('cannot be assigned');
      await expect(moved(OWN_AGENT, hidden.departmentId)).rejects.toThrow('cannot be assigned');
      await expect(moved(OWN_AGENT, null)).rejects.toThrow('cannot be assigned');
      await moved(OTHER_AGENT, hidden.departmentId);
      expect(await fresh(target.id)).toMatchObject({
        assigneeId: OTHER_AGENT,
        departmentId: hidden.departmentId,
      });
    });

    it('does so for a macro, whose user may lose sight of the ticket', async () => {
      const run = async (target: Ticket, assignee: number) => {
        const macro = await source.getRepository(Macro).save({
          name: 'Hand over',
          scope: 'shared',
          isActive: true,
          actions: [
            { type: 'department', value: String(hidden.departmentId) },
            { type: 'assign', value: assignee },
          ],
        } as Partial<Macro>);
        const actor = { id: 1, isAgent: true, isAdmin: false };
        return access.withActor(actor, () => app.get(MacroService).execute(macro.id, target.id, 1));
      };
      const target = await inOwn();
      await expect(run(target, OWN_AGENT)).rejects.toThrow('cannot be assigned');
      expect((await fresh(target.id)).departmentId).toBe(visible.departmentId);
      await run(target, OTHER_AGENT);
      expect(await fresh(target.id)).toMatchObject({
        assigneeId: OTHER_AGENT,
        departmentId: hidden.departmentId,
      });
    });

    it('does so for a chat transfer', async () => {
      const target = await inOwn();
      const session = await source.getRepository(ChatSession).save({
        ticketId: target.id,
        status: 'active',
        lastActivityAt: new Date(),
      } as Partial<ChatSession>);
      const transfer = (toAgentId: number) =>
        app
          .get(ChatSessionService)
          .transfer(session.id, { toAgentId, toDepartmentId: hidden.departmentId }, ADMIN);
      await expect(transfer(OWN_AGENT)).rejects.toThrow('cannot access');
      expect((await transfer(OTHER_AGENT)).agentId).toBe(OTHER_AGENT);
      await source.getRepository(ChatSession).delete(session.id);
    });

    it('hands a chat to a department the caller cannot see, or changes nothing', async () => {
      const target = await inOwn();
      const chats = source.getRepository(ChatSession);
      const session = await chats.save({
        ticketId: target.id,
        status: 'active',
        agentId: 1,
        lastActivityAt: new Date(),
      } as Partial<ChatSession>);
      const transfer = (toDepartmentId: number) =>
        access.withActor({ id: 1, isAgent: true, isAdmin: false }, () =>
          app.get(ChatSessionService).transfer(session.id, { toDepartmentId }, 1),
        );
      try {
        // No such department: the ticket's foreign key refuses it.
        await expect(transfer(999999)).rejects.toThrow();
        const activity = source.getRepository(TicketActivity);
        expect(await activity.countBy({ ticketId: target.id })).toBe(0);
        expect(await chats.findOneByOrFail({ id: session.id })).toMatchObject({
          status: 'active',
          agentId: 1,
        });
        await transfer(hidden.departmentId);
        expect(await chats.findOneByOrFail({ id: session.id })).toMatchObject({
          status: 'waiting',
          agentId: null,
          departmentId: hidden.departmentId,
        });
        expect(await chats.count()).toBe(1);
        expect((await fresh(target.id)).departmentId).toBe(hidden.departmentId);
      } finally {
        await chats.delete(session.id);
      }
    });

    it('reads the chat again when it was transferred by someone else during the check', async () => {
      const tickets = app.get(TicketService);
      const target = await inOwn();
      const chats = source.getRepository(ChatSession);
      const session = await chats.save({
        ticketId: target.id,
        departmentId: visible.departmentId,
        status: 'active',
        lastActivityAt: new Date(),
      } as Partial<ChatSession>);
      const both = { departmentId: hidden.departmentId };
      const checks = jest.spyOn(tickets as any, 'checkCustomFields');
      checks.mockImplementationOnce(async () => {
        await chats.update(session.id, both);
        await source.getRepository(Ticket).update(target.id, both);
        return null;
      });
      try {
        const moved = await app
          .get(ChatSessionService)
          .transfer(session.id, { toAgentId: ADMIN }, ADMIN);
        expect(moved).toMatchObject({ ...both, agentId: ADMIN });
        expect(await chats.findOneByOrFail({ id: session.id })).toMatchObject(both);
        expect(await fresh(target.id)).toMatchObject({ ...both, assigneeId: ADMIN });
      } finally {
        checks.mockRestore();
        await chats.delete(session.id);
      }
    });

    it('checks a macro assignment again when the ticket moved meanwhile', async () => {
      const tickets = app.get(TicketService);
      const target = await inOwn();
      const macro = await source.getRepository(Macro).save({
        name: 'Assign',
        scope: 'shared',
        isActive: true,
        actions: [{ type: 'assign', value: OWN_AGENT }],
      } as Partial<Macro>);
      const check = jest.spyOn(tickets, 'canTake').mockImplementationOnce(async () => {
        await source.getRepository(Ticket).update(target.id, { departmentId: hidden.departmentId });
        return true;
      });
      await expect(app.get(MacroService).execute(macro.id, target.id, ADMIN)).rejects.toThrow(
        'cannot be assigned',
      );
      check.mockRestore();
      expect((await fresh(target.id)).assigneeId).toBeNull();
    });

    it('checks an automation or workflow assignment again when the ticket moved meanwhile', async () => {
      const tickets = app.get(TicketService);
      const assign: Array<(target: Ticket) => Promise<unknown>> = [
        async () => {
          const automations = app.get(AutomationService, { strict: false });
          const { id } = await automations.create({
            name: 'Assign',
            active: true,
            conditions: [],
            actions: [{ type: 'assign', value: String(OWN_AGENT) }],
          });
          await automations.run();
          await automations.delete(id);
        },
        (target) =>
          app
            .get(WorkflowExecutorService, { strict: false })
            .execute(target, [{ type: 'assign_agent', value: String(OWN_AGENT) }]),
      ];
      for (const run of assign) {
        const target = await inOwn();
        const canTake = tickets.canTake.bind(tickets);
        let moved = false;
        const check = jest.spyOn(tickets, 'canTake').mockImplementation(async (ticket, ...rest) => {
          const allowed = await canTake(ticket, ...rest);
          if (ticket.id === target.id && !moved) {
            moved = true;
            await source
              .getRepository(Ticket)
              .update(target.id, { departmentId: hidden.departmentId });
          }
          return allowed;
        });
        try {
          await run(target);
        } finally {
          check.mockRestore();
        }
        expect(moved).toBe(true);
        expect((await fresh(target.id)).assigneeId).toBeNull();
      }
    });

    it('unassigns an agent who may not have the ticket where a workflow moves it', async () => {
      const target = await inOwn();
      const tickets = app.get(TicketService);
      await tickets.update(target.id, { assigneeId: OWN_AGENT }, 1);
      await app
        .get(WorkflowExecutorService, { strict: false })
        .execute(await fresh(target.id), [
          { type: 'set_department', value: String(hidden.departmentId) },
        ]);
      expect(await fresh(target.id)).toMatchObject({
        departmentId: hidden.departmentId,
        assigneeId: null,
      });
    });

    it('carries out and logs a whole workflow that moves a ticket out of sight', async () => {
      const actor = await access.resolveUser(OWN_AGENT);
      const workflows = source.getRepository(Workflow);
      const move = { type: 'set_department', value: String(hidden.departmentId) };
      const raise = { type: 'change_priority', value: 'urgent' };
      for (const [actions, errorMessage] of [
        [[move, raise], null],
        [[move, raise, { type: 'nonsense' }], 'Unknown workflow action: nonsense'],
      ] as const) {
        const target = await inOwn();
        const workflow = await workflows.save({
          name: 'Move',
          triggerEvent: 'ticket.updated',
          conditions: {},
          actions,
        } as any);
        try {
          await access.withActor(actor, () =>
            app.get(WorkflowRunnerService, { strict: false }).runForEvent('ticket.updated', target),
          );
        } finally {
          await workflows.update(workflow.id, { isActive: false });
        }
        expect(await fresh(target.id)).toMatchObject({
          departmentId: hidden.departmentId,
          priority: 'urgent',
        });
        const log = await source
          .getRepository(WorkflowLog)
          .findOneByOrFail({ workflow: { id: workflow.id }, ticket: { id: target.id } });
        await source.getRepository(WorkflowLog).delete(log.id);
        expect(log).toMatchObject({ actionsExecutedRaw: [move, raise], errorMessage });
        expect(log.completedAt).not.toBeNull();
      }
    });

    it('announces nothing for an assignee who stays, whatever the type of the id', async () => {
      const events = app.get(EventEmitter2);
      const target = await inOwn();
      await source.getRepository(Ticket).update(target.id, { assigneeId: OWN_AGENT });
      const emit = jest.spyOn(events, 'emit');
      await app
        .get(TicketService)
        .update(target.id, { assigneeId: String(OWN_AGENT) } as any, ADMIN);
      expect(emit).not.toHaveBeenCalled();
      emit.mockRestore();
      expect(await source.getRepository(TicketActivity).countBy({ ticketId: target.id })).toBe(0);
    });

    it('refuses a chat transfer whose agent stops being eligible during it', async () => {
      const tickets = app.get(TicketService);
      const target = await inOwn();
      await source.getRepository(Ticket).update(target.id, { assigneeId: ADMIN });
      const chats = source.getRepository(ChatSession);
      const session = await chats.save({
        ticketId: target.id,
        status: 'waiting',
        lastActivityAt: new Date(),
      } as Partial<ChatSession>);
      const check = jest.spyOn(tickets, 'canTake');
      check.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      try {
        await expect(
          app
            .get(ChatSessionService)
            .transfer(session.id, { toAgentId: ADMIN, toDepartmentId: hidden.departmentId }, ADMIN),
        ).rejects.toThrow('cannot access');
        expect((await chats.findOneByOrFail({ id: session.id })).status).toBe('waiting');
        expect(await fresh(target.id)).toMatchObject({
          assigneeId: ADMIN,
          departmentId: visible.departmentId,
        });
      } finally {
        check.mockRestore();
        await chats.delete(session.id);
      }
    });

    it('writes the ticket row for a change of its tags only, but not for an empty one', async () => {
      const target = await inOwn();
      const rows = source.getRepository(Ticket);
      await rows.update(target.id, { updatedAt: new Date('2020-01-01T00:00:00Z') });
      await app.get(TicketService).update(target.id, {} as any, ADMIN);
      expect((await fresh(target.id)).updatedAt.getFullYear()).toBeLessThanOrEqual(2020);
      await app.get(TicketService).update(target.id, { tagIds: [] } as any, ADMIN);
      expect((await fresh(target.id)).updatedAt.getFullYear()).toBeGreaterThan(2020);
    });

    it('changes two tickets at the same moment', async () => {
      const targets = [await inOwn(), await inOwn()];
      const tickets = app.get(TicketService);
      await Promise.all(
        targets.map(({ id }) => tickets.update(id, { subject: `New ${id}` } as any, ADMIN)),
      );
      for (const { id } of targets) expect((await fresh(id)).subject).toBe(`New ${id}`);
    });

    it('refuses a chat transfer that names the present assignee, if they may not have it there', async () => {
      const target = await inOwn();
      await source.getRepository(Ticket).update(target.id, { assigneeId: OWN_AGENT });
      const session = await source.getRepository(ChatSession).save({
        ticketId: target.id,
        status: 'waiting',
        lastActivityAt: new Date(),
      } as Partial<ChatSession>);
      try {
        await source.getRepository(AgentProfile).update({ userId: OWN_AGENT }, { isActive: false });
        for (const toDepartmentId of [visible.departmentId, null]) {
          await expect(
            app
              .get(ChatSessionService)
              .transfer(session.id, { toAgentId: OWN_AGENT, toDepartmentId }, ADMIN),
          ).rejects.toThrow('cannot access');
        }
        expect((await fresh(target.id)).assigneeId).toBe(OWN_AGENT);
      } finally {
        await source.getRepository(AgentProfile).update({ userId: OWN_AGENT }, { isActive: true });
        await source.getRepository(ChatSession).delete(session.id);
      }
    });

    it('checks again when the ticket was reassigned or moved during the check, then gives up', async () => {
      const tickets = app.get(TicketService);
      const rows = source.getRepository(Ticket);
      const target = await inOwn();
      await rows.update(target.id, { assigneeId: OWN_AGENT });
      const canTake = tickets.canTake.bind(tickets);
      const during = (assigneeId: number) =>
        (async (...args: Parameters<typeof canTake>) => {
          const answer = await canTake(...args);
          await rows.update(target.id, { assigneeId });
          return answer;
        }) as typeof canTake;
      const move = () =>
        tickets.update(target.id, { departmentId: hidden.departmentId } as any, ADMIN);
      const check = jest.spyOn(tickets, 'canTake');

      check.mockImplementationOnce(during(ADMIN)).mockImplementationOnce(during(OTHER_AGENT));
      await expect(move()).rejects.toThrow('changed in the meantime');
      expect((await fresh(target.id)).departmentId).toBe(visible.departmentId);

      await rows.update(target.id, { assigneeId: OWN_AGENT });
      check.mockImplementationOnce(during(OTHER_AGENT));
      await move();
      check.mockRestore();
      expect(await fresh(target.id)).toMatchObject({
        assigneeId: OTHER_AGENT,
        departmentId: hidden.departmentId,
      });
      const log = await source.getRepository(TicketActivity).findBy({ ticketId: target.id });
      expect(log.map((entry) => entry.action)).toEqual(['department_changed']);
    });

    it('keeps the assignee when the role resolver fails, and drops one it does not know', async () => {
      access.options.visibility = 'all';
      const tickets = app.get(TicketService);
      const target = await inOwn();
      await source.getRepository(Ticket).update(target.id, { assigneeId: OWN_AGENT });
      const move = () =>
        tickets.update(target.id, { departmentId: hidden.departmentId } as any, ADMIN);
      const resolver = jest.spyOn(access.options.ticketAccess!, 'resolveUser');
      resolver.mockRejectedValueOnce(new Error('directory offline'));
      await expect(move()).rejects.toThrow('directory offline');
      expect(await fresh(target.id)).toMatchObject({
        assigneeId: OWN_AGENT,
        departmentId: visible.departmentId,
      });
      resolver.mockResolvedValueOnce(null);
      await move();
      resolver.mockRestore();
      expect(await fresh(target.id)).toMatchObject({
        assigneeId: null,
        departmentId: hidden.departmentId,
      });
    });

    it('does not return a ticket that left the sight of the caller while its tags changed', async () => {
      const tickets = app.get(TicketService);
      const target = await inOwn();
      const check = jest
        .spyOn(tickets as any, 'checkCustomFields')
        .mockImplementationOnce(async () => {
          await access.withActor(null, () =>
            source.getRepository(Ticket).update(target.id, { departmentId: hidden.departmentId }),
          );
          return null;
        });
      await expect(
        access.withActor({ id: 1, isAgent: true, isAdmin: false }, () =>
          tickets.update(target.id, { tagIds: [] } as any, 1),
        ),
      ).rejects.toThrow('not found');
      check.mockRestore();
    });

    it('reports a ticket that left the sight of the caller during the change, and no event', async () => {
      const updated = jest.fn();
      app.get(EventEmitter2).on(ESCALATED_EVENTS.TICKET_UPDATED, updated);
      const tickets = app.get(TicketService);
      const target = await inOwn();
      const check = jest.spyOn(tickets, 'canTake').mockImplementationOnce(async () => {
        await access.withActor(null, () =>
          source.getRepository(Ticket).update(target.id, { departmentId: hidden.departmentId }),
        );
        return true;
      });
      await expect(
        access.withActor({ id: 1, isAgent: true, isAdmin: false }, () =>
          tickets.update(target.id, { assigneeId: OWN_AGENT } as any, 1),
        ),
      ).rejects.toThrow('not found');
      check.mockRestore();
      expect(updated).not.toHaveBeenCalled();
      expect(await source.getRepository(TicketActivity).countBy({ ticketId: target.id })).toBe(0);
    });

    it('does not leave the assignment of a macro behind when its move is never reached', async () => {
      const target = await inOwn();
      const macro = await source.getRepository(Macro).save({
        name: 'Deleted tag',
        scope: 'shared',
        isActive: true,
        actions: [
          { type: 'department', value: String(hidden.departmentId) },
          { type: 'assign', value: OTHER_AGENT },
          { type: 'tags', value: '9999' },
        ],
      } as Partial<Macro>);
      await expect(app.get(MacroService).execute(macro.id, target.id, ADMIN)).rejects.toThrow();
      expect(await fresh(target.id)).toMatchObject({
        assigneeId: null,
        departmentId: visible.departmentId,
      });
    });

    it('unassigns an agent who may not take the ticket in its new department', async () => {
      const unassigned = jest.fn();
      app.get(EventEmitter2).on(ESCALATED_EVENTS.TICKET_UNASSIGNED, unassigned);
      const tickets = app.get(TicketService);
      const target = await inOwn();
      await tickets.update(target.id, { assigneeId: OWN_AGENT } as any, ADMIN);
      await tickets.update(target.id, { departmentId: hidden.departmentId } as any, ADMIN);
      expect(await fresh(target.id)).toMatchObject({
        assigneeId: null,
        departmentId: hidden.departmentId,
      });
      expect(unassigned).toHaveBeenCalledTimes(1);
      // One who may take it there keeps it.
      await tickets.update(target.id, { assigneeId: OTHER_AGENT } as any, ADMIN);
      await tickets.update(target.id, { departmentId: hidden.departmentId } as any, ADMIN);
      expect((await fresh(target.id)).assigneeId).toBe(OTHER_AGENT);
    });

    it('applies only the last department of a macro, and unassigns there too', async () => {
      const tickets = app.get(TicketService);
      const target = await inOwn();
      await tickets.update(target.id, { assigneeId: OWN_AGENT } as any, ADMIN);
      const third = await source
        .getRepository(Department)
        .save({ name: 'Third', slug: 'third' } as Partial<Department>);
      const macro = await source.getRepository(Macro).save({
        name: 'Two moves',
        scope: 'shared',
        isActive: true,
        actions: [
          { type: 'department', value: String(third.id) },
          { type: 'set_department', value: hidden.departmentId },
        ],
      } as Partial<Macro>);
      await access.withActor({ id: 1, isAgent: true, isAdmin: false }, () =>
        app.get(MacroService).execute(macro.id, target.id, 1),
      );
      expect(await fresh(target.id)).toMatchObject({
        assigneeId: null,
        departmentId: hidden.departmentId,
      });
    });

    it('refuses an inactive profile, also for oneself and with a role resolver', async () => {
      const tickets = app.get(TicketService);
      const target = await inOwn();
      for (const actor of [ADMIN, INACTIVE]) {
        await expect(
          tickets.update(target.id, { assigneeId: INACTIVE } as any, actor),
        ).rejects.toThrow('cannot be assigned');
      }
    });
  });

  it('scopes search', async () => {
    const result = await fetch(`${base}/escalated/agent/tickets?search=Hidden`);
    expect((await result.json()).total).toBe(0);
  });

  it('denies an update to an assigned ticket in another department', async () => {
    const result = await fetch(`${base}/escalated/agent/tickets/${hidden.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 'Changed' }),
    });
    expect(result.status).toBe(404);
    expect((await source.getRepository(Ticket).findOneByOrFail({ id: hidden.id })).subject).toBe(
      'Hidden',
    );
  });

  it('scopes widget lookups even with a valid private token', async () => {
    const result = await fetch(`${base}/escalated/widget/tickets/${hidden.id}?guest_token=secret`);
    expect(result.status).toBe(403);
    expect(await result.text()).not.toContain('Hidden');
  });

  it('resolves no user for a widget request embedded on another site', async () => {
    const user = { id: 1 };

    await expect(access.requestActor({ user })).resolves.toMatchObject({ id: 1 });
    await expect(
      access.requestActor({ user, [WIDGET_EMBED_ORIGIN]: 'https://shop.example.com' }),
    ).resolves.toBeNull();
  });

  it('preserves administrator access', async () => {
    const result = await fetch(`${base}/escalated/agent/tickets`, {
      headers: { 'x-test-user': '9' },
    });
    expect((await result.json()).total).toBe(2);
  });

  it('scopes real token API lists', async () => {
    const response = await fetch(`${base}/ticket-access-api`, {
      headers: { authorization: 'Bearer private-api-token' },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).data.map((ticket: Ticket) => ticket.id)).toEqual([visible.id]);
  });

  it('scopes report aggregates', async () => {
    const response = await fetch(`${base}/ticket-access-api/report`, {
      headers: { authorization: 'Bearer private-api-token' },
    });
    expect(response.status).toBe(200);
    const rows = await response.json();
    expect(
      rows.map((row: any) => ({ department: Number(row.department), count: Number(row.count) })),
    ).toEqual([{ department: visible.departmentId, count: 1 }]);
  });

  it('scopes bulk writes even when the caller uses an OR predicate', async () => {
    const response = await fetch(`${base}/ticket-access-api/bulk`, {
      method: 'POST',
      headers: { authorization: 'Bearer private-api-token' },
    });
    expect(response.status).toBe(201);
    expect((await source.getRepository(Ticket).findOneByOrFail({ id: visible.id })).priority).toBe(
      'high',
    );
    expect((await source.getRepository(Ticket).findOneByOrFail({ id: hidden.id })).priority).toBe(
      'medium',
    );
  });

  it('denies replies and direct detail, while preserving legacy access when disabled', async () => {
    expect((await fetch(`${base}/escalated/agent/tickets/${hidden.id}`)).status).toBe(404);
    expect(
      (
        await fetch(`${base}/escalated/agent/tickets/${hidden.id}/replies`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ body: 'Private' }),
        })
      ).status,
    ).toBe(404);
    access.options.visibility = 'all';
    expect((await fetch(`${base}/escalated/agent/tickets/${hidden.id}`)).status).toBe(200);
  });

  it('scopes child records and both ends of links', async () => {
    await source.getRepository(Reply).save({ ticketId: hidden.id, body: 'Secret', userId: 2 });
    await source
      .getRepository(TicketLink)
      .save({ ticketId: visible.id, linkedTicketId: hidden.id });
    await access.withActor({ id: 1, isAgent: true, isAdmin: false }, async () => {
      expect(await source.getRepository(Reply).count()).toBe(0);
      expect(await source.getRepository(TicketLink).count()).toBe(0);
    });
  });

  it('isolates concurrent actors and resets the background context', async () => {
    const counts = await Promise.all(
      [1, 9, 8].map((id) =>
        access.withActor({ id, isAgent: true, isAdmin: id === 9 }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return source.getRepository(Ticket).count();
        }),
      ),
    );
    expect(counts).toEqual([1, 2, 0]);
    expect(await source.getRepository(Ticket).count()).toBe(2);
  });

  it('intersects account and department and compares account type and id case', async () => {
    access.options.accounts = {
      enabled: true,
      scopeAgents: true,
      resolver: () => ({ type: 'Company', id: 'North' }),
    };
    await source
      .getRepository(Ticket)
      .update([visible.id, hidden.id], { accountType: 'Company', accountId: 'North' });
    await source.getRepository(Ticket).save({
      referenceNumber: 'ESC-3',
      subject: 'Other account',
      description: 'Details',
      requesterId: 2,
      departmentId: visible.departmentId,
      accountType: 'Company',
      accountId: 'north',
    });
    const response = await fetch(`${base}/escalated/agent/tickets`);
    expect((await response.json()).data.map((ticket: Ticket) => ticket.id)).toEqual([visible.id]);
    access.options.accounts.resolver = () => ({ type: 'Partner', id: 'North' });
    expect((await (await fetch(`${base}/escalated/agent/tickets`)).json()).total).toBe(0);
    access.options.accounts.resolver = () => null;
    expect((await (await fetch(`${base}/escalated/agent/tickets`)).json()).total).toBe(0);
  });

  it('resolves requester and subject accounts without overwriting through stale objects', async () => {
    access.options.accounts = {
      enabled: true,
      resolver: (reference) =>
        reference.kind === 'requester'
          ? { type: 'Company', id: 'first' }
          : { type: 'Company', id: reference.id },
    };
    const ticket = await app
      .get(TicketService)
      .create({ subject: 'Account', description: 'Details' }, 2);
    expect(ticket.accountId).toBe('first');
    await app.get(TicketSubjectService).attach(visible, 'Shipment', 'subject-account');
    await app
      .get(TicketSubjectService)
      .attach({ ...visible, accountType: null, accountId: null } as Ticket, 'Shipment', 'second');
    expect((await source.getRepository(Ticket).findOneByOrFail({ id: visible.id })).accountId).toBe(
      'subject-account',
    );
  });

  it('validates account filters and preserves exact-case matching', async () => {
    access.options.accounts = { enabled: true };
    await source
      .getRepository(Ticket)
      .update(visible.id, { accountType: 'Company', accountId: 'North' });
    expect((await fetch(`${base}/escalated/agent/tickets?accountId=North`)).status).toBe(400);
    expect(
      (
        await (
          await fetch(`${base}/escalated/agent/tickets?accountType=Company&accountId=north`)
        ).json()
      ).total,
    ).toBe(0);
  });

  it('selects targeted SLAs by specificity and retains the clock after a department change', async () => {
    access.options.targetedSlas = true;
    const policies = source.getRepository(SlaPolicy);
    await policies.save({ name: 'Default', isDefault: true });
    await policies.save({ name: 'Type', ticketType: 'incident' });
    await policies.save({ name: 'Department', departmentId: visible.departmentId });
    const both = await policies.save({
      name: 'Both',
      ticketType: 'incident',
      departmentId: visible.departmentId,
    });
    const ticket = await app.get(TicketService).create(
      {
        subject: 'Incident',
        description: 'Details',
        ticketType: 'incident',
        departmentId: visible.departmentId,
      },
      2,
    );
    expect(ticket.slaPolicyId).toBe(both.id);
    const updated = await app
      .get(TicketService)
      .update(ticket.id, { departmentId: hidden.departmentId }, 1);
    expect(updated.slaPolicyId).toBe(both.id);
    expect(updated.firstResponseDueAt).toEqual(ticket.firstResponseDueAt);
  });

  it('routes by complete account and type in all three rule engines', async () => {
    await source
      .getRepository(Ticket)
      .update(visible.id, { accountType: 'Company', accountId: 'North', ticketType: 'incident' });
    await source
      .getRepository(Ticket)
      .update(hidden.id, { accountType: 'Partner', accountId: 'North', ticketType: 'incident' });
    const conditions = [
      { field: 'account', operator: 'equals', value: { type: 'Company', id: 'North' } },
      { field: 'ticket_type', operator: 'equals', value: 'incident' },
    ];
    const matches = await (app.get(AutomationService) as any).findMatchingTickets({ conditions });
    expect(matches.map((ticket: Ticket) => ticket.id)).toEqual([visible.id]);
    const engine = app.get(WorkflowEngineService);
    expect(
      engine.evaluateConditions(conditions, {
        accountType: 'Company',
        accountId: 'North',
        ticketType: 'incident',
      }),
    ).toBe(true);
    expect(
      engine.evaluateConditions(
        [{ field: 'account', operator: 'not_equals', value: { id: 'North' } }],
        {},
      ),
    ).toBe(false);
    const policy = await source.getRepository(SlaPolicy).save({ name: 'Rule target' });
    await source.getRepository(Ticket).update([visible.id, hidden.id], { slaPolicyId: policy.id });
    const result = await (app.get(EscalationService) as any).getEscalationCandidates(
      {
        slaPolicyId: policy.id,
        conditions: { account: { type: 'Company', id: 'North' }, ticket_type: 'incident' },
      },
      new Date(),
    );
    expect(result.map((ticket: Ticket) => ticket.id)).toEqual([visible.id]);
  });

  it('validates opt-in configuration before boot', () => {
    expect(() => validateTicketAccess({ visibility: 'department' })).toThrow('resolveUser');
    expect(() =>
      validateTicketAccess({
        accounts: { scopeAgents: true },
        ticketAccess: { resolveUser: async (id) => ({ id, isAgent: true, isAdmin: false }) },
      }),
    ).toThrow('enabled accounts');
    expect(() => validateTicketAccess({})).not.toThrow();
  });

  it('checks each broadcast delivery against current membership', async () => {
    const gateway = new EscalatedGateway(access);
    const client = {
      data: { escalatedUserId: 1 },
      rooms: new Set([`ticket:${visible.id}`]),
      emit: jest.fn(),
    };
    gateway.server = { fetchSockets: async () => [client] } as any;
    await (gateway as any).deliverScoped(undefined, 'ticket:created', { ticket: hidden });
    expect(client.emit).not.toHaveBeenCalled();
    await (gateway as any).deliverScoped(undefined, 'ticket:created', { ticket: visible });
    expect(client.emit).toHaveBeenCalledTimes(1);
    const profile = await source.getRepository(AgentProfile).findOneByOrFail({ userId: 1 });
    await source.getRepository(AgentProfile).save({ ...profile, departments: [] });
    await (gateway as any).deliverScoped(`ticket:${visible.id}`, 'ticket:updated', {
      ticket: visible,
    });
    expect(client.emit).toHaveBeenCalledTimes(1);
    await source
      .getRepository(AgentProfile)
      .save({ ...profile, departments: [{ id: visible.departmentId }] });
  });
});
