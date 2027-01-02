// Read when the entities are loaded, so set before the imports.
process.env.ESCALATED_USER_KEY_TYPE = 'bigint';

import { DataSource } from 'typeorm';
import { Ticket, TicketActivity } from '../../src/entities';
import { TicketService } from '../../src/services/ticket.service';
import { WorkflowExecutorService } from '../../src/services/workflow-executor.service';
import { bootEscalatedModule } from './boot-escalated-module';

/** User IDs that a number cannot hold: better-sqlite3 reads each odd one as an even neighbour. */
const USER = '9007199254740993';
const NEXT = '9007199254740995';

it('assigns a ticket again when a number cannot hold the ID of its assignee', async () => {
  const nest = await bootEscalatedModule();
  const source = nest.get(DataSource);
  await source.initialize();
  await source.synchronize();
  try {
    const { id } = await source.getRepository(Ticket).save({
      referenceNumber: 'BIG-1',
      subject: 'x',
      description: 'x',
      requesterId: '1',
      assigneeId: USER,
    } as Partial<Ticket>);
    const assignee = async () => {
      const sql = 'SELECT CAST(assigneeId AS TEXT) AS value FROM escalated_tickets';
      return (await source.query(sql))[0].value;
    };
    const tickets = nest.get(TicketService, { strict: false });
    expect((await tickets.assignChecked(id, NEXT))!.assigneeId).toBe(USER);
    expect(await assignee()).toBe(NEXT);

    const ticket = await source.getRepository(Ticket).findOneByOrFail({ id });
    const assign = { type: 'assign_agent', value: USER };
    const executor = nest.get(WorkflowExecutorService, { strict: false });
    expect(await executor.execute(ticket, [assign, assign])).toEqual([assign]);
    expect(await assignee()).toBe(USER);
    expect(await source.getRepository(TicketActivity).countBy({ ticketId: id })).toBe(1);
  } finally {
    await source.destroy();
  }
});
