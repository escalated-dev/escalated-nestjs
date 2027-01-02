import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Ticket } from '../entities/ticket.entity';
import { TicketStatus } from '../entities/ticket-status.entity';
import { Tag } from '../entities/tag.entity';
import { TicketActivity } from '../entities/ticket-activity.entity';
import { Reply } from '../entities/reply.entity';
import { TicketFollower } from '../entities/ticket-follower.entity';
import { resolveFollowerUserIds } from './follower-recipients';
import { findStatusBySlugOrId } from './status-lookup';
import { solvedTimestamps } from '../entities/status-category';
import { TicketService } from './ticket.service';
import type { UpdateTicketDto } from '../dto/update-ticket.dto';
import {
  ESCALATED_EVENTS,
  TicketAssignedEvent,
  TicketDepartmentChangedEvent,
  TicketPriorityChangedEvent,
  TicketStatusChangedEvent,
  TicketTagAddedEvent,
  TicketTagRemovedEvent,
} from '../events/escalated.events';
import { lifecycleEvent } from '../events/ticket-lifecycle';
import { WorkflowEngineService } from './workflow-engine.service';
import { isStoredUserId, UserId } from '../config/user-id-column';

export interface WorkflowAction {
  type: string;
  value?: string;
}

/**
 * Performs the side-effects dictated by a matched Workflow. Distinct from
 * WorkflowEngineService (which only evaluates conditions).
 *
 * Action catalog: change_priority, add_tag, remove_tag, change_status,
 * set_department, assign_agent, add_note, insert_canned_reply,
 * add_follower. Additional actions (send_webhook, delay,
 * assign_round_robin) are scheduled for a follow-up.
 */
@Injectable()
export class WorkflowExecutorService {
  private readonly logger = new Logger(WorkflowExecutorService.name);

  constructor(
    @InjectRepository(Ticket) private readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(TicketStatus) private readonly statusRepo: Repository<TicketStatus>,
    @InjectRepository(Tag) private readonly tagRepo: Repository<Tag>,
    @InjectRepository(TicketActivity) private readonly activityRepo: Repository<TicketActivity>,
    @InjectRepository(Reply) private readonly replyRepo: Repository<Reply>,
    @InjectRepository(TicketFollower)
    private readonly followerRepo: Repository<TicketFollower>,
    private readonly eventEmitter: EventEmitter2,
    private readonly engine: WorkflowEngineService,
    @Optional() private readonly tickets?: TicketService,
  ) {}

  /**
   * Runs the actions in order and returns those that were carried out: one whose agent,
   * tag, status or other value cannot be used is skipped, and so is one that would leave
   * the ticket as it is. `executed` is filled on the way, for a caller that wants to know
   * what was done before an action failed.
   */
  async execute(
    ticket: Ticket,
    actions: WorkflowAction[],
    executed: WorkflowAction[] = [],
  ): Promise<WorkflowAction[]> {
    for (const action of actions) {
      if ((await this.dispatch(ticket, action)) !== false) executed.push(action);
    }
    return executed;
  }

  /** Resolves to false for a skipped action. */
  private async dispatch(ticket: Ticket, action: WorkflowAction): Promise<void | false> {
    switch (action.type) {
      case 'change_priority':
        return this.changePriority(ticket, action.value ?? 'medium');
      case 'add_tag':
        return this.addTag(ticket, action.value ?? '');
      case 'remove_tag':
        return this.removeTag(ticket, action.value ?? '');
      case 'change_status':
        return this.changeStatus(ticket, action.value ?? '');
      case 'set_department':
        return this.setDepartment(ticket, action.value ?? '');
      case 'assign_agent':
        return this.assignAgent(ticket, action.value ?? '');
      case 'add_note':
        return this.addNote(ticket, action.value ?? '');
      case 'insert_canned_reply':
        return this.insertCannedReply(ticket, action.value ?? '');
      case 'add_follower':
        return this.addFollower(ticket, action.value ?? '');
      default:
        throw new Error(`Unknown workflow action: ${action.type}`);
    }
  }

  /**
   * The normal path for a change, but without `ticket.updated`: that would start the
   * workflows on it again, this one included.
   */
  private change(ticket: Ticket, dto: UpdateTicketDto): Promise<Ticket> {
    return this.tickets!.update(ticket.id, dto, 0, undefined, false);
  }

  private async changePriority(ticket: Ticket, priority: string): Promise<void | false> {
    const previous = ticket.priority;
    if (previous === priority) return false;
    await this.ticketRepo.update(ticket.id, { priority });
    ticket.priority = priority;
    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_PRIORITY_CHANGED,
      new TicketPriorityChangedEvent({ ...ticket }, previous, priority, 0),
    );
  }

  private async setDepartment(ticket: Ticket, value: string): Promise<void | false> {
    const departmentId = Number(value);
    const previous = ticket.departmentId ?? null;
    if (!Number.isFinite(departmentId) || previous === departmentId) return false;
    if (this.tickets) {
      // Checks the assignee, who may not have the ticket in the new department, and
      // announces the move.
      const { assigneeId } = await this.change(ticket, { departmentId });
      Object.assign(ticket, { departmentId, assigneeId: assigneeId ?? null });
      return;
    }
    await this.ticketRepo.update(ticket.id, { departmentId });
    ticket.departmentId = departmentId;
    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_DEPARTMENT_CHANGED,
      new TicketDepartmentChangedEvent({ ...ticket }, previous, departmentId, 0),
    );
  }

  private async addTag(ticket: Ticket, value: string): Promise<void | false> {
    const tag = await this.resolveTag(value);
    if (!tag) {
      this.logger.debug(`add_tag: tag "${value}" not found`);
      return false;
    }
    const fresh =
      (await this.ticketRepo.findOne({
        where: { id: ticket.id },
        relations: { tags: true },
      })) ?? ticket;
    const tags = fresh.tags ?? [];
    if (tags.some((t) => t.id === tag.id)) return false;
    tags.push(tag);
    fresh.tags = tags;
    await this.ticketRepo.save(fresh);
    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_TAG_ADDED,
      new TicketTagAddedEvent(fresh, { id: tag.id, name: tag.name, slug: tag.slug }, 0),
    );
  }

  private async removeTag(ticket: Ticket, value: string): Promise<void | false> {
    const tag = await this.resolveTag(value);
    if (!tag) return false;
    const fresh =
      (await this.ticketRepo.findOne({
        where: { id: ticket.id },
        relations: { tags: true },
      })) ?? ticket;
    const before = fresh.tags ?? [];
    if (!before.some((t) => t.id === tag.id)) return false;
    fresh.tags = before.filter((t) => t.id !== tag.id);
    await this.ticketRepo.save(fresh);
    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_TAG_REMOVED,
      new TicketTagRemovedEvent(fresh, { id: tag.id, name: tag.name, slug: tag.slug }, 0),
    );
  }

  /** The builder sends the tag name; a slug or id also works. */
  private async resolveTag(value: string): Promise<Tag | null> {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const nameHit = await this.tagRepo.findOne({ where: { name: trimmed } });
    if (nameHit) return nameHit;
    value = trimmed;
    const slugHit = await this.tagRepo.findOne({ where: { slug: value } });
    if (slugHit) return slugHit;
    const asId = Number(value);
    if (Number.isFinite(asId) && asId > 0) {
      const idHit = await this.tagRepo.findOne({ where: { id: asId } });
      if (idHit) return idHit;
    }
    return null;
  }

  private async changeStatus(ticket: Ticket, value: string): Promise<void | false> {
    const status = await findStatusBySlugOrId(this.statusRepo, value);
    if (!status) {
      this.logger.debug(`change_status: status "${value}" not found`);
      return false;
    }
    const previousStatusId = ticket.statusId;
    if (previousStatusId === status.id) return false;
    if (this.tickets) {
      // The normal status-change path: a solved status stamps resolvedAt (which
      // stops SLA), and the status and lifecycle events go out from there.
      const { resolvedAt, closedAt } = await this.change(ticket, { statusId: status.id });
      Object.assign(ticket, { statusId: status.id, status, resolvedAt, closedAt });
      return;
    }
    const previousStatus =
      ticket.status ??
      (previousStatusId != null
        ? await this.statusRepo.findOne({ where: { id: previousStatusId } })
        : null);
    await this.ticketRepo.update(ticket.id, {
      statusId: status.id,
      ...solvedTimestamps(ticket, status),
    });
    const followerUserIds = await resolveFollowerUserIds(this.followerRepo, ticket.id, 0);
    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_STATUS_CHANGED,
      new TicketStatusChangedEvent(
        { ...ticket, statusId: status.id },
        previousStatusId,
        status.id,
        0,
        followerUserIds,
      ),
    );
    const lifecycle = lifecycleEvent(previousStatus, status, { ...ticket, statusId: status.id }, 0);
    if (lifecycle) this.eventEmitter.emit(lifecycle[0], lifecycle[1]);
  }

  private async assignAgent(ticket: Ticket, value: string): Promise<void | false> {
    const assigneeId: UserId = value.trim();
    if (!assigneeId || assigneeId === '0') return false;
    const before = this.tickets ? await this.tickets.assignChecked(ticket.id, assigneeId) : ticket;
    if (!before) {
      this.logger.warn(
        `assign_agent: user #${assigneeId} cannot be assigned ticket #${ticket.id}, skipping`,
      );
      return false;
    }
    const previousAssigneeId = before.assigneeId ?? null;
    if (previousAssigneeId !== null && isStoredUserId(assigneeId, String(previousAssigneeId))) {
      return false;
    }
    if (!this.tickets) await this.ticketRepo.update(ticket.id, { assigneeId });
    await this.activityRepo.save({
      ticketId: ticket.id,
      userId: 0,
      action: 'assigned',
      description: `Workflow assigned ticket to agent #${assigneeId}`,
    });
    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_ASSIGNED,
      new TicketAssignedEvent({ ...ticket, assigneeId }, previousAssigneeId, assigneeId, 0),
    );
    ticket.assigneeId = assigneeId;
  }

  private async addNote(ticket: Ticket, template: string): Promise<void | false> {
    if (!template) return false;
    const body = await this.interpolate(ticket, template);
    await this.replyRepo.save({
      ticketId: ticket.id,
      userId: 0,
      body,
      type: 'note',
      isInternal: true,
    });
  }

  /**
   * `{{field}}` placeholders replaced with the ticket's values, as the actions before
   * left them. Unknown ones stay as they are, so the reader can see the gap.
   */
  private async interpolate(ticket: Ticket, template: string): Promise<string> {
    const ticketMap: Record<string, string> = {};
    const stored = await this.ticketRepo.findOne({ where: { id: ticket.id } });
    const raw = { ...ticket, ...stored } as unknown as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
      const v = raw[key];
      if (v === null || v === undefined) continue;
      if (typeof v === 'object') continue;
      ticketMap[key] = String(v);
    }
    return this.engine.interpolateVariables(template, ticketMap);
  }

  /**
   * Insert an external-visible reply built from a template with `{{field}}`
   * placeholders.
   */
  private async insertCannedReply(ticket: Ticket, template: string): Promise<void | false> {
    if (!template) return false;
    const body = await this.interpolate(ticket, template);
    await this.replyRepo.save({
      ticketId: ticket.id,
      userId: 0,
      body,
      type: 'reply',
      isInternal: false,
    });
  }

  /**
   * Add a host-app user as a follower on the ticket. Idempotent: if the
   * user is already following, this is a no-op. The value is a host user
   * key, treated the same way as assign_agent — trimmed and stored as-is
   * so uuid/string-keyed hosts work alongside integer-keyed ones. Skips
   * silently on an empty / "0" value.
   */
  private async addFollower(ticket: Ticket, value: string): Promise<void | false> {
    const userId: UserId = (value ?? '').trim();
    if (!userId || userId === '0') {
      this.logger.warn(`add_follower: invalid user id "${value}" — skipping`);
      return false;
    }

    const existing = await this.followerRepo.findOne({
      where: { ticketId: ticket.id, userId },
    });
    if (existing) return false;

    await this.followerRepo.save({ ticketId: ticket.id, userId });
  }
}
