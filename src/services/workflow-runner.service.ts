import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { TicketAccess } from '../config/ticket-access';
import { Workflow } from '../entities/workflow.entity';
import { WorkflowLog } from '../entities/workflow-log.entity';
import { Ticket } from '../entities/ticket.entity';
import { WorkflowEngineService, ticketConditionMap } from './workflow-engine.service';
import { aliasesOf, canonicalEvent } from '../events/event-names';
import { WorkflowExecutorService, type WorkflowAction } from './workflow-executor.service';

/**
 * The workflows that ran, per ticket, since the event that started the first of them. What
 * a workflow changes sends events too: the listeners of those events run in this context.
 */
const chain = new AsyncLocalStorage<Set<string>>();

/**
 * Orchestrates evaluation + execution of Workflows for a given trigger
 * event. For each active Workflow matching the trigger (in `position` order),
 * evaluates conditions via WorkflowEngineService and, if matched, dispatches
 * to WorkflowExecutorService. Writes a WorkflowLog row per Workflow
 * considered. Honors `stopOnMatch`.
 *
 * Executor errors are caught so one misbehaving workflow doesn't block the
 * rest — the failure is stamped on its log row.
 *
 * A workflow can start others with what it changes, but each runs once for a ticket
 * in such a chain, so workflows that undo each other come to an end.
 */
@Injectable()
export class WorkflowRunnerService {
  private readonly logger = new Logger(WorkflowRunnerService.name);

  constructor(
    @InjectRepository(Workflow) private readonly workflowRepo: Repository<Workflow>,
    @InjectRepository(WorkflowLog) private readonly logRepo: Repository<WorkflowLog>,
    private readonly engine: WorkflowEngineService,
    private readonly executor: WorkflowExecutorService,
    @Optional() @InjectRepository(Ticket) private readonly ticketRepo?: Repository<Ticket>,
    @Optional() private readonly access?: TicketAccess,
  ) {}

  async runForEvent(event: string, ticket: Ticket): Promise<void> {
    const ran = chain.getStore();
    if (ran) return this.run(event, ticket, ran);
    const started = new Set<string>();
    return chain.run(started, () => this.run(event, ticket, started));
  }

  private async run(event: string, ticket: Ticket, ran: Set<string>): Promise<void> {
    const triggerEvent = canonicalEvent(event);
    // Workflows saved with a legacy trigger name (`ticket.replied`, ...) still run.
    const workflows = await this.workflowRepo.find({
      where: { triggerEvent: In(aliasesOf(triggerEvent)), isActive: true },
      order: { position: 'ASC' },
    });
    if (workflows.length === 0) return;

    const current = await this.withRelations(ticket);
    const conditionMap = ticketConditionMap(current);

    for (const wf of workflows) {
      const startedAt = new Date();
      const matched = this.engine.evaluateConditions(wf.conditions as any, conditionMap);
      if (matched) {
        const run = `${wf.id}:${ticket.id}`;
        if (ran.has(run)) {
          if (wf.stopOnMatch) break;
          continue;
        }
        ran.add(run);
      }
      const log = await this.logRepo.save({
        workflow: { id: wf.id },
        ticket: { id: ticket.id },
        triggerEvent,
        conditionsMatched: matched,
        // Filled once the actions have run.
        actionsExecutedRaw: [],
        startedAt,
      });

      if (matched) {
        // Without the actions that were skipped or not reached.
        const executed: WorkflowAction[] = [];
        const actionsExecutedRaw = executed as unknown as Array<Record<string, any>>;
        try {
          await this.executor.execute(current, wf.actions as unknown as WorkflowAction[], executed);
          await this.finish(log, { actionsExecutedRaw });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.error(
            `Workflow #${wf.id} (${wf.name}) failed on ticket #${ticket.id}: ${msg}`,
          );
          await this.finish(log, { actionsExecutedRaw, errorMessage: msg });
        }
        if (wf.stopOnMatch) break;
      }
    }
  }

  /**
   * Completes a log row, also when the workflow moved the ticket out of sight of the
   * agent whose change started it.
   */
  private async finish(log: Pick<WorkflowLog, 'id'>, result: Partial<WorkflowLog>): Promise<void> {
    const write = () =>
      this.logRepo.update({ id: log.id }, { ...result, completedAt: new Date() } as object);
    await (this.access ? this.access.withActor(null, write) : write());
  }

  /**
   * The ticket as stored, with the status and tags that conditions read.
   * Events can carry a copy taken before the change was written.
   */
  private async withRelations(ticket: Ticket): Promise<Ticket> {
    if (!this.ticketRepo || ticket?.id == null) return ticket;
    const loaded = await this.ticketRepo.findOne({
      where: { id: ticket.id },
      relations: { status: true, tags: true },
    });
    return loaded ?? ticket;
  }
}
