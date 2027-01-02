import { INestApplication } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager } from 'typeorm';
import {
  AgentProfile,
  ChatSession,
  Department,
  EscalationRule,
  KbArticle,
  KbCategory,
  Macro,
  Permission,
  Reply,
  Role,
  SideConversation,
  SideConversationReply,
  Tag,
  Ticket,
  TicketActivity,
  TicketLink,
  TicketStatus,
  Workflow,
} from '../../src/entities';
import { seedRolesAndPermissions } from '../../src/access/permission-seed';
import { ESCALATED_EVENTS } from '../../src/events/escalated.events';
import { AutomationService } from '../../src/services/automation.service';
import { ChatSessionService } from '../../src/services/chat-session.service';
import { EscalationService } from '../../src/services/escalation.service';
import { ReplyService } from '../../src/services/reply.service';
import { TicketService } from '../../src/services/ticket.service';
import { inTransaction } from '../../src/services/transaction';
import { WorkflowExecutorService } from '../../src/services/workflow-executor.service';
import { apiFetch, bootUi, CUSTOMER } from './ui-harness';

jest.setTimeout(120000);

const LIMITED = 21;
const COLLEAGUE = 22;
const INACTIVE = 23;

/** Ticket actions over real HTTP and SQLite, with roles & permissions on. */
describe('checks on ticket actions', () => {
  let app: INestApplication;
  let source: DataSource;
  let base: string;
  let open: TicketStatus;
  let seq = 0;

  const ticket = () =>
    source.getRepository(Ticket).save({
      referenceNumber: `TA-${++seq}`,
      subject: `Ticket ${seq}`,
      description: 'x',
      priority: 'low',
      channel: 'web',
      requesterId: CUSTOMER,
      statusId: open.id,
    } as Partial<Ticket>);
  const fresh = (id: number) => source.getRepository(Ticket).findOneByOrFail({ id });
  const send = (path: string, body: unknown = {}, method = 'POST') =>
    apiFetch(base, `/escalated/agent/${path}`, {
      as: 'agent',
      body,
      method,
      headers: { 'x-requested-with': 'XMLHttpRequest' },
    });

  beforeAll(async () => {
    ({ app, source, base } = await bootUi({ access: { rolesPermissions: true } }));
    await seedRolesAndPermissions(source.manager);
    const statuses = source.getRepository(TicketStatus);
    open = await statuses.save({ name: 'Open', slug: 'open', isDefault: true });
    await statuses.save({ name: 'Closed', slug: 'closed', isClosed: true });
    const slugs = ['ticket.view', 'ticket.edit', 'ticket.assign', 'macro.view', 'reply.create'];
    const role = await source.getRepository(Role).save({
      name: 'Limited',
      slug: 'limited',
      permissions: await source
        .getRepository(Permission)
        .find({ where: slugs.map((slug) => ({ slug })) }),
    });
    const profiles = source.getRepository(AgentProfile);
    await profiles.save({ userId: LIMITED, roleId: role.id } as Partial<AgentProfile>);
    await profiles.save({ userId: COLLEAGUE } as Partial<AgentProfile>);
    await profiles.save({ userId: INACTIVE, isActive: false } as Partial<AgentProfile>);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('assigns tickets only to staff', async () => {
    const target = await ticket();
    for (const id of [CUSTOMER, INACTIVE]) {
      expect((await send(`tickets/${target.id}/assign`, { agent_id: id })).status).toBe(422);
      expect((await send(`tickets/${target.id}`, { assigneeId: id }, 'PUT')).status).toBe(400);
    }
    expect((await fresh(target.id)).assigneeId).toBeNull();

    expect((await send(`tickets/${target.id}/assign`, { agent_id: COLLEAGUE })).status).toBe(200);
    expect((await fresh(target.id)).assigneeId).toBe(COLLEAGUE);
    expect((await send(`tickets/${target.id}`, { assigneeId: LIMITED }, 'PUT')).status).toBe(200);
  });

  it('assigns tickets only to staff in automations, workflows and escalation rules', async () => {
    const ways: Array<[string, (id: number) => Promise<unknown>]> = [
      [
        'automation',
        async (id) => {
          const automations = app.get(AutomationService, { strict: false });
          const { id: rule } = await automations.create({
            name: 'Assign',
            active: true,
            conditions: [],
            actions: [{ type: 'assign', value: String(id) }],
          });
          await automations.run();
          await automations.delete(rule);
        },
      ],
      [
        'workflow',
        (id) =>
          app
            .get(WorkflowExecutorService, { strict: false })
            .execute(target, [{ type: 'assign_agent', value: String(id) }]),
      ],
      [
        'escalation rule',
        async (id) => {
          const escalations = app.get(EscalationService, { strict: false });
          const { id: rule } = await escalations.create({
            name: 'Assign',
            isActive: true,
            triggerType: 'time_based',
            conditions: [],
            actions: [{ type: 'assign_to', value: String(id) }],
          } as Partial<EscalationRule>);
          await escalations.processEscalations();
          await escalations.delete(rule);
        },
      ],
    ];
    let target: Ticket;
    for (const [way, assign] of ways) {
      target = await ticket();
      for (const id of [CUSTOMER, INACTIVE]) {
        await assign(id);
        expect([way, (await fresh(target.id)).assigneeId]).toEqual([way, null]);
      }
      await assign(COLLEAGUE);
      expect([way, (await fresh(target.id)).assigneeId]).toEqual([way, COLLEAGUE]);
    }
  });

  describe('a chain of workflows', () => {
    const department = (slug: string) =>
      source.getRepository(Department).save({ name: slug, slug });
    const when = (status: string) => ({
      all: [{ field: 'status', operator: 'equals', value: status }],
    });

    /** Applies `change` with the workflows active, and returns the notes they wrote, sorted. */
    const notesAfter = async (
      target: Ticket,
      change: object,
      defined: Array<Record<string, unknown>>,
    ) => {
      const workflows = source.getRepository(Workflow);
      const saved = await workflows.save(
        defined.map((fields, position) => ({
          name: `Chain ${position}`,
          conditions: {},
          position,
          ...fields,
        })) as any[],
      );
      const notes = async () =>
        (await source.getRepository(Reply).findBy({ ticketId: target.id }))
          .map((note) => note.body)
          .sort();
      try {
        await app.get(TicketService, { strict: false }).update(target.id, change as any, 1);
        for (let i = 0; i < 100 && (await notes()).length < defined.length; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
        return await notes();
      } finally {
        await workflows.update(
          saved.map((workflow) => workflow.id),
          { isActive: false },
        );
      }
    };
    const note = (value: string) => ({ type: 'add_note', value });

    it('runs two workflows on ticket.updated that disagree once each', async () => {
      const target = await ticket();
      const [first, second] = [await department('first'), await department('second')];
      const change = (id: number, status: string, priority: string) => [
        { type: 'set_department', value: String(id) },
        { type: 'change_status', value: status },
        { type: 'change_priority', value: priority },
        { type: 'assign_agent', value: String(COLLEAGUE) },
      ];
      const notes = await notesAfter(target, { subject: 'New' }, [
        {
          triggerEvent: 'ticket.updated',
          actions: [...change(first.id, 'closed', 'high'), note('a')],
        },
        {
          triggerEvent: 'ticket.updated',
          actions: [...change(second.id, 'open', 'low'), note('b')],
        },
      ]);
      expect(notes).toEqual(['a', 'b']);
      expect((await fresh(target.id)).departmentId).toBe(second.id);
    });

    it('finishes the workflows of an event before those it leads to', async () => {
      const target = await ticket();
      const { id } = await department('ordered');
      const tickets = app.get(TicketService, { strict: false });
      const assign = tickets.assignChecked.bind(tickets);
      const slow = jest.spyOn(tickets, 'assignChecked').mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return assign(...args);
      });
      const notes = await notesAfter(target, { subject: 'New' }, [
        {
          triggerEvent: 'ticket.updated',
          actions: [
            { type: 'set_department', value: String(id) },
            { type: 'assign_agent', value: String(COLLEAGUE) },
            note('assigned'),
          ],
        },
        { triggerEvent: 'ticket.updated', actions: [note('for {{assigned_to}}')] },
      ]);
      slow.mockRestore();
      expect(notes).toEqual(['assigned', `for ${COLLEAGUE}`]);
    });

    it('ends when workflows close and reopen a ticket in turn', async () => {
      const target = await ticket();
      const closed = await source.getRepository(TicketStatus).findOneByOrFail({ slug: 'closed' });
      await source.getRepository(Ticket).update(target.id, { statusId: closed.id });
      const triggerEvent = 'ticket.status_changed';
      const notes = await notesAfter(target, { statusId: open.id }, [
        {
          triggerEvent,
          conditions: when('open'),
          actions: [{ type: 'change_status', value: 'closed' }, note('a')],
        },
        {
          triggerEvent,
          conditions: when('open'),
          actions: [{ type: 'change_status', value: 'open' }, note('b')],
        },
      ]);
      expect(notes).toEqual(['a', 'b']);
      expect((await fresh(target.id)).statusId).toBe(open.id);
    });

    it('ends when workflows move a ticket to and fro', async () => {
      const target = await ticket();
      const ids = [];
      for (const slug of ['to', 'fro', 'start']) ids.push((await department(slug)).id);
      const notes = await notesAfter(
        target,
        { departmentId: ids[2] },
        ['a', 'b'].map((name, i) => ({
          triggerEvent: 'ticket.department_changed',
          actions: [{ type: 'set_department', value: String(ids[i]) }, note(name)],
        })),
      );
      expect(notes).toEqual(['a', 'b']);
      expect((await fresh(target.id)).departmentId).toBe(ids[1]);
    });

    it('lets a workflow start another one', async () => {
      const target = await ticket();
      const notes = await notesAfter(target, { subject: 'New' }, [
        {
          triggerEvent: 'ticket.updated',
          conditions: when('open'),
          actions: [{ type: 'change_status', value: 'closed' }, note('closed it')],
        },
        // Does not match the first change, only the one of the workflow.
        {
          triggerEvent: 'ticket.updated',
          conditions: when('closed'),
          actions: [note('saw the update')],
        },
        { triggerEvent: 'ticket.closed', actions: [note('saw it close')] },
      ]);
      expect(notes).toEqual(['closed it', 'saw it close', 'saw the update']);
    });
  });

  it('leaves a ticket untouched when its assignee is assigned again', async () => {
    const target = await ticket();
    const updatedAt = new Date('2026-01-01T00:00:00Z');
    await source.getRepository(Ticket).update(target.id, { assigneeId: COLLEAGUE, updatedAt });
    const assign = { type: 'assign_agent', value: String(COLLEAGUE) };
    const executor = app.get(WorkflowExecutorService, { strict: false });
    expect(await executor.execute(await fresh(target.id), [assign])).toEqual([]);
    expect((await fresh(target.id)).updatedAt).toEqual(updatedAt);
  });

  it('fills a workflow note with what the actions before it changed', async () => {
    const target = await ticket();
    const department = await source
      .getRepository(Department)
      .save({ name: 'Notes', slug: 'notes' });
    await source.getRepository(Tag).save({ name: 'Noted', slug: 'noted' });
    await app.get(WorkflowExecutorService, { strict: false }).execute(target, [
      { type: 'assign_agent', value: String(COLLEAGUE) },
      { type: 'change_status', value: 'closed' },
      { type: 'add_note', value: '{{assigneeId}} {{statusId}}' },
      { type: 'insert_canned_reply', value: 'Agent {{assigneeId}}' },
      { type: 'set_department', value: String(department.id) },
      { type: 'add_tag', value: 'Noted' },
      {
        type: 'add_note',
        value: '{{status}} {{assigned_to}} {{department_id}} {{tags}} {{ticket_type}} {{other}}',
      },
    ]);
    const { statusId } = await fresh(target.id);
    expect(statusId).not.toBe(open.id);
    const written = await source.getRepository(Reply).findBy({ ticketId: target.id });
    expect(written.map((reply) => reply.body)).toEqual([
      `${COLLEAGUE} ${statusId}`,
      `Agent ${COLLEAGUE}`,
      `closed ${COLLEAGUE} ${department.id} Noted, noted question {{other}}`,
    ]);
  });

  it('returns only the workflow actions that changed the ticket', async () => {
    const target = await ticket();
    const department = await source
      .getRepository(Department)
      .save({ name: 'Third', slug: 'third' });
    await source.getRepository(Tag).save({ name: 'Seen', slug: 'seen' });
    const executor = app.get(WorkflowExecutorService, { strict: false });
    const actions = [
      { type: 'change_priority', value: 'high' },
      { type: 'set_department', value: String(department.id) },
      { type: 'change_status', value: 'closed' },
      { type: 'assign_agent', value: String(COLLEAGUE) },
      { type: 'add_tag', value: 'Seen' },
      { type: 'add_follower', value: String(COLLEAGUE) },
    ];
    expect(await executor.execute(target, actions)).toEqual(actions);
    expect(await executor.execute(target, actions)).toEqual([]);
    expect(await executor.execute(await fresh(target.id), actions)).toEqual([]);

    const back = [
      { type: 'change_status', value: 'open' },
      { type: 'remove_tag', value: 'Seen' },
    ];
    expect(await executor.execute(target, [...back, ...back])).toEqual(back);
    expect((await fresh(target.id)).statusId).toBe(open.id);
  });

  it('writes the note of an automation as an internal note', async () => {
    const target = await ticket();
    const automations = app.get(AutomationService, { strict: false });
    const { id } = await automations.create({
      name: 'Note',
      active: true,
      conditions: [],
      actions: [{ type: 'add_note', value: 'Waiting for two days' }],
    });
    await automations.run();
    await automations.delete(id);

    const notes = await source.getRepository(Reply).findBy({ ticketId: target.id });
    expect(notes).toMatchObject([
      {
        body: 'Waiting for two days',
        type: 'note',
        isInternal: true,
        metadata: { system_note: true, automation_id: id },
      },
    ]);
  });

  it("applies a macro only with every action's permission, and changes nothing otherwise", async () => {
    const target = await ticket();
    const run = async (...actions: Array<Record<string, unknown>>) => {
      const macro = await source.getRepository(Macro).save({
        name: `Macro ${++seq}`,
        scope: 'shared',
        isActive: true,
        actions: [{ type: 'priority', value: 'urgent' }, ...actions],
      } as Partial<Macro>);
      return [
        (await send(`macros/${macro.id}/execute/${target.id}`)).status,
        (await send(`tickets/${target.id}/macro`, { macro_id: macro.id })).status,
      ];
    };

    expect(await run({ type: 'note', value: 'x' })).toEqual([403, 403]);
    expect(await run({ type: 'add_note', value: 'x' })).toEqual([403, 403]);
    expect(await run({ type: 'status', value: 'closed' })).toEqual([403, 403]);
    expect(await run({ type: 'assign', value: CUSTOMER })).toEqual([400, 400]);
    expect((await fresh(target.id)).priority).toBe('low');
    expect(await source.getRepository(Reply).countBy({ ticketId: target.id })).toBe(0);

    expect((await run({ type: 'reply', value: 'Hello' }))[0]).toBe(201);
    expect((await fresh(target.id)).priority).toBe('urgent');
  });

  it('needs the close permission for a status that only has the closed flag', async () => {
    const statuses = source.getRepository(TicketStatus);
    const done = await statuses.save({ name: 'Done', slug: 'done' } as Partial<TicketStatus>);
    await statuses.update(done.id, { isClosed: true, category: null } as any);
    const target = await ticket();
    const change = (statusId: number) =>
      send(`tickets/${target.id}`, { statusId }, 'PUT').then((response) => response.status);
    expect(await change(done.id)).toBe(403);
    expect((await fresh(target.id)).statusId).toBe(open.id);
    await statuses.update(done.id, { isClosed: false, category: 'open' } as any);
    expect(await change(done.id)).toBe(200);
  });

  /** Runs `act` while someone else's transaction, which is rolled back, is open. */
  const duringRollback = async <T>(
    act: () => Promise<T>,
    change: (manager: EntityManager) => Promise<unknown> = async () => undefined,
  ): Promise<T> => {
    const other = inTransaction(source.manager, async (manager) => {
      await change(manager);
      await new Promise((resolve) => setTimeout(resolve, 100));
      throw new Error('rolled back');
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    try {
      return await act();
    } finally {
      await other;
    }
  };

  it('closes a ticket by the status it has, not by one that is rolled back', async () => {
    const target = await ticket();
    const closed = await source.getRepository(TicketStatus).findOneByOrFail({ slug: 'closed' });
    const statusId = closed.id;
    await duringRollback(
      () => app.get(TicketService).update(target.id, { statusId }, COLLEAGUE),
      (manager) => manager.update(Ticket, target.id, { statusId }),
    );
    const saved = await fresh(target.id);
    expect(saved.statusId).toBe(statusId);
    expect(saved.closedAt).not.toBeNull();
    const activities = source.getRepository(TicketActivity);
    expect(await activities.countBy({ ticketId: target.id })).toBe(1);
  });

  it('announces an accepted chat only once it is committed', async () => {
    const chats = source.getRepository(ChatSession);
    const { id } = await chats.save({
      ticketId: (await ticket()).id,
      status: 'waiting',
      lastActivityAt: new Date(),
    } as Partial<ChatSession>);
    const accepted = jest.fn();
    app.get(EventEmitter2).once(ESCALATED_EVENTS.CHAT_ACCEPTED, accepted);
    await duringRollback(() => app.get(ChatSessionService).accept(id, COLLEAGUE));
    const active = { id, status: 'active', agentId: COLLEAGUE };
    expect(accepted.mock.calls[0][0].session).toMatchObject(active);
    expect(await chats.findOneByOrFail({ id })).toMatchObject(active);
  });

  it('keeps announced tickets, replies, merges and chats when another transaction is rolled back', async () => {
    const tickets = app.get(TicketService);
    const chats = app.get(ChatSessionService);
    const target = await ticket();
    const dto = { subject: 'Kept', description: 'x' } as any;
    const created = await duringRollback(() => tickets.create(dto, CUSTOMER));
    await duringRollback(() => app.get(ReplyService).create(created.id, { body: 'Hi' }, COLLEAGUE));
    await duringRollback(() => tickets.merge(created.id, target.id, COLLEAGUE));
    const part = await duringRollback(() => tickets.split(target.id, [], COLLEAGUE));
    const chat = await duringRollback(() => chats.start('Visitor', 'v@example.com', 'Hi'));
    await duringRollback(() => chats.end(chat.id));

    expect(await fresh(created.id)).toMatchObject({ mergedIntoTicketId: target.id });
    expect((await fresh(created.id)).firstRespondedAt).not.toBeNull();
    expect(await source.getRepository(Reply).countBy({ ticketId: created.id })).toBe(1);
    const activities = source.getRepository(TicketActivity);
    expect(await activities.countBy({ ticketId: created.id })).toBe(3);
    expect(await activities.countBy({ ticketId: target.id })).toBe(2);
    expect(await fresh(part.id)).toBeDefined();
    const saved = await source.getRepository(ChatSession).findOneByOrFail({ id: chat.id });
    expect(saved.status).toBe('ended');
  });

  it('does not bring back a chat assignment that was rolled back', async () => {
    const chats = source.getRepository(ChatSession);
    const service = app.get(ChatSessionService);
    const { id } = await chats.save({
      ticketId: (await ticket()).id,
      status: 'active',
      agentId: COLLEAGUE,
      lastActivityAt: new Date(),
    } as Partial<ChatSession>);
    for (const act of [() => service.sendMessage(id, 'Hi'), () => service.end(id)]) {
      await duringRollback<unknown>(act, (manager) =>
        manager.update(ChatSession, id, { agentId: LIMITED }),
      );
      expect((await chats.findOneByOrFail({ id })).agentId).toBe(COLLEAGUE);
    }
    expect((await chats.findOneByOrFail({ id })).status).toBe('ended');
  });

  it('creates tickets and replies only together with their activity', async () => {
    const target = await ticket();
    const [tickets, replies] = [source.getRepository(Ticket), source.getRepository(Reply)];
    const before = await tickets.count();
    await source.query(
      `CREATE TRIGGER no_activity BEFORE INSERT ON escalated_ticket_activities
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    const dto = { subject: 'Half', description: 'x' } as any;
    try {
      await expect(app.get(TicketService).create(dto, CUSTOMER)).rejects.toThrow('disk full');
      await expect(
        app.get(ReplyService).create(target.id, { body: 'Hi' }, COLLEAGUE),
      ).rejects.toThrow('disk full');
    } finally {
      await source.query('DROP TRIGGER no_activity');
    }
    expect(await tickets.count()).toBe(before);
    expect(await replies.countBy({ ticketId: target.id })).toBe(0);
    expect((await fresh(target.id)).firstRespondedAt).toBeNull();
  });

  it('changes a ticket only together with its activity', async () => {
    const target = await ticket();
    await source.query(
      `CREATE TRIGGER no_activity BEFORE INSERT ON escalated_ticket_activities
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    const change = () => send(`tickets/${target.id}`, { priority: 'high' }, 'PUT');
    expect((await change()).status).toBe(500);
    expect((await fresh(target.id)).priority).toBe('low');
    await source.query('DROP TRIGGER no_activity');
    expect((await change()).status).toBe(200);
    expect((await fresh(target.id)).priority).toBe('high');
  });

  it('changes nothing for a macro that names a deleted department', async () => {
    const target = await ticket();
    const macro = await source.getRepository(Macro).save({
      name: 'Gone',
      scope: 'shared',
      isActive: true,
      actions: [
        { type: 'department', value: '9999' },
        { type: 'reply', value: 'Hello' },
      ],
    } as Partial<Macro>);
    expect((await send(`macros/${macro.id}/execute/${target.id}`)).status).toBe(400);
    expect(await source.getRepository(Reply).countBy({ ticketId: target.id })).toBe(0);
  });

  it("does not run another agent's personal or an inactive macro", async () => {
    const target = await ticket();
    const macros = source.getRepository(Macro);
    const actions = [{ type: 'priority', value: 'urgent' }];
    for (const fields of [
      { scope: 'personal', createdBy: COLLEAGUE, isActive: true },
      { scope: 'shared', isActive: false },
    ]) {
      const macro = await macros.save({ name: 'Not theirs', actions, ...fields } as Partial<Macro>);
      expect((await send(`macros/${macro.id}/execute/${target.id}`)).status).toBe(404);
    }
    expect((await fresh(target.id)).priority).toBe('low');
  });

  it('lists only published articles in the customer categories', async () => {
    const category = await source
      .getRepository(KbCategory)
      .save({ name: 'Help', slug: 'help' } as Partial<KbCategory>);
    for (const status of ['published', 'draft', 'archived']) {
      await source.getRepository(KbArticle).save({
        title: status,
        slug: `cat-${status}`,
        content: 'x',
        status,
        categoryId: category.id,
      } as Partial<KbArticle>);
    }
    const response = await apiFetch(base, '/escalated/customer/kb/categories', { as: 'customer' });
    const [found] = await response.json();
    expect(found.articles.map((article: KbArticle) => article.title)).toEqual(['published']);
  });

  it('changes side conversations and links only through a ticket they belong to', async () => {
    const [own, other, third] = [await ticket(), await ticket(), await ticket()];
    const aside = await source.getRepository(SideConversation).save({
      ticketId: own.id,
      subject: 'aside',
      createdBy: 1,
    } as Partial<SideConversation>);
    const link = await source.getRepository(TicketLink).save({
      ticketId: own.id,
      linkedTicketId: third.id,
      linkType: 'related',
    } as Partial<TicketLink>);

    for (const action of ['replies', 'close', 'reopen']) {
      const path = `side-conversations/${aside.id}/${action}`;
      expect((await send(`tickets/${other.id}/${path}`, { body: 'x' })).status).toBe(404);
    }
    expect(await source.getRepository(SideConversationReply).count()).toBe(0);
    expect((await send(`tickets/${own.id}/side-conversations/${aside.id}/close`)).status).toBe(201);

    const links = source.getRepository(TicketLink);
    expect((await send(`tickets/${other.id}/links/${link.id}`, {}, 'DELETE')).status).toBe(404);
    expect(await links.existsBy({ id: link.id })).toBe(true);
    expect((await send(`tickets/${third.id}/links/${link.id}`, {}, 'DELETE')).status).toBe(204);
  });

  it("counts a reader's vote on a published article once", async () => {
    const articles = source.getRepository(KbArticle);
    const article = (slug: string, status: string) =>
      articles.save({ title: slug, slug, content: 'x', status } as Partial<KbArticle>);
    const published = await article('published', 'published');
    const draft = await article('draft', 'draft');
    const rate = (id: number, helpful: unknown, user = CUSTOMER) =>
      apiFetch(base, `/escalated/customer/kb/articles/${id}/rate`, {
        as: 'customer',
        headers: { 'x-user': String(user) },
        body: { helpful },
      });

    // Neither true nor false: refused, and the vote stays available.
    for (const helpful of [undefined, 'maybe']) {
      expect((await rate(published.id, helpful)).status).toBe(422);
    }
    for (const helpful of [true, true, false]) {
      expect((await rate(published.id, helpful)).status).toBe(201);
    }
    expect((await rate(draft.id, true)).status).toBe(404);

    expect(await articles.findOneByOrFail({ id: published.id })).toMatchObject({
      helpfulCount: 1,
      notHelpfulCount: 0,
    });
    expect((await articles.findOneByOrFail({ id: draft.id })).helpfulCount).toBe(0);

    // A vote whose row cannot be written still counts.
    const full = await article('full', 'published');
    await source.query(
      `CREATE TRIGGER no_votes BEFORE INSERT ON escalated_sso_message_ids
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    for (const helpful of [true, false]) {
      expect((await rate(full.id, helpful)).status).toBe(201);
    }
    expect(await articles.findOneByOrFail({ id: full.id })).toMatchObject({
      helpfulCount: 1,
      notHelpfulCount: 0,
    });

    // An install without SSO may never have created the table votes are kept in.
    await source.query('DROP TABLE escalated_sso_message_ids');
    const later = await article('later', 'published');
    for (const helpful of [true, false]) {
      expect((await rate(later.id, helpful)).status).toBe(201);
    }
    expect(await articles.findOneByOrFail({ id: later.id })).toMatchObject({
      helpfulCount: 1,
      notHelpfulCount: 0,
    });
  });
});
