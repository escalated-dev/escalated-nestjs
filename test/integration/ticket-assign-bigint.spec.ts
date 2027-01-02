// Read when the entities are loaded, so set before the imports.
process.env.ESCALATED_USER_KEY_TYPE = 'bigint';

import type { TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Department, Reply, Ticket, TicketActivity } from '../../src/entities';
import { TicketService } from '../../src/services/ticket.service';
import { WorkflowExecutorService } from '../../src/services/workflow-executor.service';
import { bootEscalatedModule } from './boot-escalated-module';

/** User IDs that a number cannot hold: better-sqlite3 reads each odd one as an even neighbour. */
const USER = '9007199254740993';
const NEXT = '9007199254740995';

describe('a ticket whose assignee ID a number cannot hold', () => {
  let nest: TestingModule;
  let source: DataSource;
  let id: number;
  const assignee = async () => {
    const sql = 'SELECT CAST(assigneeId AS TEXT) AS value FROM escalated_tickets';
    return (await source.query(sql))[0].value;
  };
  const stored = () => source.getRepository(Ticket).findOneByOrFail({ id });

  beforeEach(async () => {
    nest = await bootEscalatedModule();
    source = nest.get(DataSource);
    await source.initialize();
    await source.synchronize();
    ({ id } = await source.getRepository(Ticket).save({
      referenceNumber: 'BIG-1',
      subject: 'x',
      description: 'x',
      requesterId: '1',
      assigneeId: USER,
    } as Partial<Ticket>));
  });
  afterEach(() => source.destroy());

  it('is assigned again', async () => {
    const tickets = nest.get(TicketService, { strict: false });
    expect((await tickets.assignChecked(id, NEXT))!.assigneeId).toBe(USER);
    expect(await assignee()).toBe(NEXT);

    const assign = { type: 'assign_agent', value: USER };
    const executor = nest.get(WorkflowExecutorService, { strict: false });
    expect(await executor.execute(await stored(), [assign, assign])).toEqual([assign]);
    expect(await assignee()).toBe(USER);
    expect(await source.getRepository(TicketActivity).countBy({ ticketId: id })).toBe(1);
  });

  it('is updated, also by a workflow', async () => {
    const tickets = nest.get(TicketService, { strict: false });
    const high = { priority: 'high', assigneeId: USER } as any;
    expect(await tickets.update(id, high, '1')).toMatchObject(high);

    const { id: department } = await source
      .getRepository(Department)
      .save({ name: 'New', slug: 'new' });
    const move = { type: 'set_department', value: String(department) };
    const ticket = await stored();
    const executor = nest.get(WorkflowExecutorService, { strict: false });
    expect(await executor.execute(ticket, [move])).toEqual([move]);
    expect(ticket).toMatchObject({ departmentId: department, assigneeId: USER });
    expect(await assignee()).toBe(USER);
    const unassigned = { action: 'unassigned' };
    expect(await source.getRepository(TicketActivity).countBy(unassigned)).toBe(0);

    await tickets.update(id, { assigneeId: NEXT } as any, '1');
    expect(await assignee()).toBe(NEXT);
  });

  it('shows that ID in a workflow note', async () => {
    const executor = nest.get(WorkflowExecutorService, { strict: false });
    await executor.execute(await stored(), [
      { type: 'add_note', value: '{{assigned_to}}' },
      { type: 'insert_canned_reply', value: '{{assigneeId}}' },
    ]);
    const written = await source.getRepository(Reply).find();
    expect(written.map((reply) => reply.body)).toEqual([USER, USER]);
  });
});
