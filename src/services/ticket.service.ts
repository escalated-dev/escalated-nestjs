import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository, In, IsNull, Not } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { v4 as uuidv4 } from 'uuid';
import { TicketSubjectService, TicketSubjectSyncItem } from './ticket-subject.service';
import {
  AccountIdentity,
  TicketAccess,
  UnknownUserError,
  accountIdentity,
  caseSensitiveEquals,
} from '../config/ticket-access';
import { SlaService } from './sla.service';
import { pageNumber, positiveInt } from '../config/request-fields';
import { comparableUserId, isStoredUserId, type UserId } from '../config/user-id-column';
import { accessFeatureEnabled } from '../access/access-features';
import { Ticket } from '../entities/ticket.entity';
import type { InboundRouteResult } from './email/inbound-router.service';
import { saveInboundWrite } from './email/inbound-write';
import { inTransaction } from './transaction';
import { TicketStatus } from '../entities/ticket-status.entity';
import {
  pickDefaultStatus,
  solvedTimestamps,
  type SolvedTimestamps,
} from '../entities/status-category';
import { TicketActivity } from '../entities/ticket-activity.entity';
import { TicketLink } from '../entities/ticket-link.entity';
import { Reply } from '../entities/reply.entity';
import { AgentProfile } from '../entities/agent-profile.entity';
import { ChatSession } from '../entities/chat-session.entity';
import { Tag } from '../entities/tag.entity';
import { CustomFieldValue } from '../entities/custom-field-value.entity';
import { CustomFieldService, PendingCustomFieldValues } from './custom-field.service';
import { TicketFollower } from '../entities/ticket-follower.entity';
import { resolveFollowerUserIds } from './follower-recipients';
import { CreateTicketDto } from '../dto/create-ticket.dto';
import { UpdateTicketDto } from '../dto/update-ticket.dto';
import { TicketFilterDto } from '../dto/ticket-filter.dto';
import {
  ESCALATED_EVENTS,
  TicketCreatedEvent,
  TicketUpdatedEvent,
  TicketAssignedEvent,
  TicketStatusChangedEvent,
  TicketMergedEvent,
  TicketSplitEvent,
  TicketUnassignedEvent,
  TicketPriorityChangedEvent,
  TicketDepartmentChangedEvent,
  TicketTagAddedEvent,
  TicketTagRemovedEvent,
} from '../events/escalated.events';
import { lifecycleEvent } from '../events/ticket-lifecycle';

/** The ticket was reassigned or moved while a change to it was checked. */
class TicketChangedError extends Error {}

@Injectable()
export class TicketService {
  constructor(
    @InjectRepository(Ticket)
    private readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(TicketStatus)
    private readonly statusRepo: Repository<TicketStatus>,
    @InjectRepository(TicketActivity)
    private readonly activityRepo: Repository<TicketActivity>,
    @InjectRepository(Reply)
    private readonly replyRepo: Repository<Reply>,
    @InjectRepository(AgentProfile)
    private readonly agentProfileRepo: Repository<AgentProfile>,
    @InjectRepository(ChatSession)
    private readonly chatSessionRepo: Repository<ChatSession>,
    @InjectRepository(TicketLink)
    private readonly ticketLinkRepo: Repository<TicketLink>,
    @InjectRepository(Tag)
    private readonly tagRepo: Repository<Tag>,
    @InjectRepository(CustomFieldValue)
    private readonly customFieldValueRepo: Repository<CustomFieldValue>,
    @InjectRepository(TicketFollower)
    private readonly followerRepo: Repository<TicketFollower>,
    private readonly eventEmitter: EventEmitter2,
    @Optional() private readonly access?: TicketAccess,
    @Optional() private readonly sla?: SlaService,
    @Optional() private readonly subjects?: TicketSubjectService,
    @Optional() private readonly customFields?: CustomFieldService,
  ) {}

  private generateReferenceNumber(): string {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = Math.random().toString(36).substring(2, 6).toUpperCase();
    return `TK-${timestamp}${random}`;
  }

  /**
   * Populate computed fields (requester_name, requester_email, last_reply_at,
   * last_reply_author) that cannot be derived inside an @AfterLoad hook because
   * they require additional queries.
   */
  private async enrichTickets(tickets: Ticket[]): Promise<Ticket[]> {
    if (tickets.length === 0) return tickets;

    const ticketIds = tickets.map((t) => t.id);

    // --- last reply per ticket (most recent non-internal reply) -----------
    const lastReplies: { ticketId: number; createdAt: Date; userId: UserId }[] =
      await this.replyRepo
        .createQueryBuilder('reply')
        .select('reply.ticketId', 'ticketId')
        .addSelect('MAX(reply.createdAt)', 'createdAt')
        .where('reply.ticketId IN (:...ticketIds)', { ticketIds })
        .andWhere('reply.isInternal = :isInternal', { isInternal: false })
        .andWhere('reply.type <> :note', { note: 'note' })
        .groupBy('reply.ticketId')
        .getRawMany();

    // For author name we need the actual reply row so we can look up the user
    const lastReplyMap = new Map<number, { createdAt: Date; userId: UserId }>();
    if (lastReplies.length > 0) {
      // Fetch the actual reply rows for the max timestamps
      for (const lr of lastReplies) {
        const reply = await this.replyRepo.findOne({
          where: { ticketId: lr.ticketId, isInternal: false, type: Not('note') },
          order: { createdAt: 'DESC' },
          select: { id: true, ticketId: true, userId: true, createdAt: true },
        });
        if (reply) {
          lastReplyMap.set(reply.ticketId, {
            createdAt: reply.createdAt,
            userId: reply.userId,
          });
        }
      }
    }

    // --- collect unique user IDs we need to resolve ---------------------
    const userIds = new Set<UserId>();
    for (const t of tickets) {
      userIds.add(t.requesterId);
    }
    for (const lr of lastReplyMap.values()) {
      userIds.add(lr.userId);
    }

    // Build a userId -> { name, email } lookup from AgentProfile
    const agentProfiles = await this.agentProfileRepo.find({
      where: { userId: In([...userIds]) },
      select: { userId: true, displayName: true },
    });
    const profileMap = new Map<UserId, AgentProfile>();
    for (const p of agentProfiles) {
      profileMap.set(p.userId, p);
    }

    // --- chat sessions for visitor info (requester on chat tickets) ------
    const chatTicketIds = tickets.filter((t) => t.channel === 'chat').map((t) => t.id);
    const chatSessionMap = new Map<number, ChatSession>();
    if (chatTicketIds.length > 0) {
      const sessions = await this.chatSessionRepo.find({
        where: { ticketId: In(chatTicketIds) },
        select: { ticketId: true, visitorName: true, visitorEmail: true },
      });
      for (const s of sessions) {
        chatSessionMap.set(s.ticketId, s);
      }
    }

    // --- assign computed fields -----------------------------------------
    for (const ticket of tickets) {
      // requester_name / requester_email
      const chatSession = chatSessionMap.get(ticket.id);
      const agentProfile = profileMap.get(ticket.requesterId);
      ticket.requester_name =
        chatSession?.visitorName || agentProfile?.displayName || `User #${ticket.requesterId}`;
      ticket.requester_email = chatSession?.visitorEmail || undefined;

      // last_reply_at / last_reply_author
      const lr = lastReplyMap.get(ticket.id);
      if (lr) {
        ticket.last_reply_at = lr.createdAt;
        const authorProfile = profileMap.get(lr.userId);
        ticket.last_reply_author = authorProfile?.displayName || `User #${lr.userId}`;
      }
    }

    return tickets;
  }

  /**
   * The status a new ticket gets when none is given: the default status. Defaults
   * are exclusive per category, so with several the earliest category wins.
   */
  async defaultStatusId(): Promise<number | undefined> {
    const defaults = await this.statusRepo.find({ where: { isDefault: true } });
    return pickDefaultStatus(defaults ?? [])?.id;
  }

  private async enrichTicket(ticket: Ticket): Promise<Ticket> {
    const [enriched] = await this.enrichTickets([ticket]);
    return enriched;
  }

  async create(
    dto: CreateTicketDto,
    requesterId: UserId,
    context?: {
      subjects?: TicketSubjectSyncItem[];
      account?: AccountIdentity | null;
      /**
       * Every required custom field must be filled (the agent, customer and
       * admin create endpoints). Other callers check only the values sent.
       */
      customFieldsRequired?: boolean;
    },
  ): Promise<Ticket> {
    // Checked before anything is written: a refused value creates no ticket.
    const customValues = await this.checkCustomFields(dto, context?.customFieldsRequired === true);

    // Get default status if not provided
    let statusId = dto.statusId;
    if (!statusId) {
      statusId = await this.defaultStatusId();
    }

    const ticket = this.ticketRepo.create({
      referenceNumber: this.generateReferenceNumber(),
      subject: dto.subject,
      ticketType: dto.ticketType ?? 'question',
      description: dto.description,
      priority: dto.priority || 'medium',
      channel: dto.channel || 'web',
      statusId,
      departmentId: dto.departmentId,
      assigneeId: dto.assigneeId,
      requesterId,
      contactId: dto.contactId ?? null,
      metadata: dto.metadata ?? null,
      guestAccessToken: uuidv4(),
      // A new ticket is customer activity: unread for agents until opened.
      lastCustomerActivityAt: new Date(),
    });

    const account = context?.account
      ? accountIdentity(context.account)
      : await this.access?.resolveAccount({ kind: 'requester', type: 'User', id: requesterId });
    if (context?.account && !account) throw new BadRequestException('Invalid account identity');
    if (account) {
      ticket.accountType = account.type;
      ticket.accountId = account.id;
    }
    if (dto.tagIds?.length) ticket.tags = await this.tagRepo.findBy({ id: In(dto.tagIds) });
    const receipt = (record: Ticket): InboundRouteResult => ({
      outcome: 'ticket_created',
      createdTicketId: record.id,
    });
    const saved = await saveInboundWrite(
      this.ticketRepo,
      ticket,
      receipt,
      async (manager, { id }) => {
        await this.writeCustomFields(id, dto, customValues, manager);
        await manager.withRepository(this.activityRepo).save({
          ticketId: id,
          userId: requesterId,
          action: 'created',
          description: 'Ticket created',
        });
      },
    );
    for (const subject of context?.subjects ?? [])
      await this.subjects?.attach(saved, subject.subjectType, subject.subjectId, subject.role);
    if (this.access?.options.targetedSlas) await this.sla?.applyToTicket(saved);

    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_CREATED,
      new TicketCreatedEvent(saved, requesterId),
    );

    return this.findById(saved.id);
  }

  async findById(id: number): Promise<Ticket> {
    const ticket = await this.ticketRepo.findOne({
      where: { id },
      relations: { status: true, department: true, tags: true },
    });

    if (!ticket) {
      throw new NotFoundException(`Ticket #${id} not found`);
    }

    return this.enrichTicket(ticket);
  }

  async findByReference(referenceNumber: string): Promise<Ticket> {
    const ticket = await this.ticketRepo.findOne({
      where: { referenceNumber },
      relations: { status: true, department: true, tags: true },
    });

    if (!ticket) {
      throw new NotFoundException(`Ticket ${referenceNumber} not found`);
    }

    return this.enrichTicket(ticket);
  }

  async findAll(filters: TicketFilterDto): Promise<{ data: Ticket[]; total: number }> {
    const qb = this.ticketRepo
      .createQueryBuilder('ticket')
      .leftJoinAndSelect('ticket.status', 'status')
      .leftJoinAndSelect('ticket.department', 'department')
      .leftJoinAndSelect('ticket.tags', 'tags')
      .where('ticket.isMerged = :isMerged', { isMerged: false });

    if (filters.search) {
      qb.andWhere(
        '(ticket.subject LIKE :search OR ticket.referenceNumber LIKE :search OR ticket.description LIKE :search)',
        { search: `%${filters.search}%` },
      );
    }

    if (filters.statusId) {
      qb.andWhere('ticket.statusId = :statusId', { statusId: filters.statusId });
    }

    if (filters.priority) {
      qb.andWhere('ticket.priority = :priority', { priority: filters.priority });
    }

    if (filters.departmentId) {
      qb.andWhere('ticket.departmentId = :departmentId', { departmentId: filters.departmentId });
    }

    if (filters.ticketType)
      qb.andWhere('ticket.ticketType = :ticketType', { ticketType: filters.ticketType });
    if (
      this.access?.options.accounts?.enabled &&
      (filters.accountType !== undefined || filters.accountId !== undefined)
    ) {
      const identity = accountIdentity({ type: filters.accountType, id: filters.accountId });
      if (!identity)
        throw new BadRequestException('Account filters require accountType and accountId');
      qb.andWhere(
        caseSensitiveEquals(this.access.source, 'ticket.accountType', ':filterAccountType'),
        { filterAccountType: identity.type },
      );
      qb.andWhere(caseSensitiveEquals(this.access.source, 'ticket.accountId', ':filterAccountId'), {
        filterAccountId: identity.id,
      });
    }

    if (filters.assigneeId) {
      qb.andWhere('ticket.assigneeId = :assigneeId', { assigneeId: filters.assigneeId });
    }

    if (filters.requesterId) {
      qb.andWhere('ticket.requesterId = :requesterId', {
        requesterId: comparableUserId(filters.requesterId),
      });
    }

    const sortBy = filters.sortBy || 'createdAt';
    const sortDir = (filters.sortDirection?.toUpperCase() as 'ASC' | 'DESC') || 'DESC';
    qb.orderBy(`ticket.${sortBy}`, sortDir);

    const page = pageNumber(filters.page);
    const perPage = positiveInt(filters.perPage, 25);
    qb.skip((page - 1) * perPage).take(perPage);

    const [data, total] = await qb.getManyAndCount();
    await this.enrichTickets(data);
    return { data, total };
  }

  /**
   * Whether the ticket may be assigned to the user: staff, by
   * `ticketAccess.resolveUser` or else their agent profile, who can see the
   * ticket. `actorId`, already admitted as staff, may take it themselves.
   * A user without a profile is refused only while roles & permissions are on,
   * when they hold no permission: hosts need not give every agent a profile.
   * An inactive profile always refuses. For a ticket about to move, pass the
   * department it moves to. A failing `resolveUser` also refuses, or with
   * `strict` throws.
   */
  async canTake(
    ticket: Pick<Ticket, 'id'>,
    agentId: UserId,
    actorId?: UserId,
    departmentId?: number | null,
    strict = false,
  ): Promise<boolean> {
    const [profile] = await this.agentProfileRepo.find({
      where: { userId: comparableUserId(agentId) },
      take: 1,
    });
    if (profile?.isActive === false) return false;
    if (this.access?.enabled() && !(await this.access.allowsAgent(agentId, ticket, departmentId))) {
      return false;
    }
    if (actorId != null && String(actorId) === String(agentId)) return true;
    if (this.access?.options.ticketAccess?.resolveUser) {
      const user = await this.access.resolveUser(agentId).catch((error) => {
        if (strict && !(error instanceof UnknownUserError)) throw error;
        return null;
      });
      return !!user && (user.isAgent || user.isAdmin);
    }
    return !!profile || !accessFeatureEnabled(this.access?.options, 'roles_permissions');
  }

  /**
   * Gives a ticket to an agent for an automation or a workflow, which announce it
   * themselves. Checked and written against the same assignee and department, and again
   * when either changed in between. Nothing is written when the agent already has it.
   * Returns the ticket as it was, or null when the agent may not have it.
   */
  async assignChecked(id: number, agentId: UserId): Promise<Ticket | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ticket = await this.unscoped(() => this.ticketRepo.findOne({ where: { id } }));
      if (!ticket) return null;
      await this.withExactAssignee(ticket);
      if (!(await this.canTake(ticket, agentId, undefined, undefined, true))) return null;
      if (ticket.assigneeId != null && isStoredUserId(agentId, String(ticket.assigneeId))) {
        return ticket;
      }
      const checked = {
        id,
        assigneeId: ticket.assigneeId ?? IsNull(),
        departmentId: ticket.departmentId ?? IsNull(),
      };
      const { affected } = await this.unscoped(() =>
        this.ticketRepo.update(checked, { updatedAt: new Date(), assigneeId: agentId }),
      );
      if (affected !== 0) return ticket;
    }
    throw new ConflictException('This ticket was changed in the meantime. Try again.');
  }

  /**
   * The ticket with its assignee exactly as stored: better-sqlite3 rounds a bigint that a
   * number cannot hold.
   */
  private async withExactAssignee(ticket: Ticket): Promise<Ticket> {
    // Other databases return such a bigint as text.
    if (typeof ticket.assigneeId !== 'number' || Number.isSafeInteger(ticket.assigneeId)) {
      return ticket;
    }
    const row = await this.unscoped(() =>
      this.ticketRepo
        .createQueryBuilder('ticket')
        .select('CAST(ticket.assigneeId AS TEXT)', 'assignee')
        .where('ticket.id = :id', { id: ticket.id })
        .getRawOne<{ assignee: string | null }>(),
    );
    if (row?.assignee) ticket.assigneeId = row.assignee;
    return ticket;
  }

  /**
   * Changes a ticket in one transaction, before the ticket's own row with what
   * `alongside` writes (it gets the assignee that will be set); events go out once it is committed. The checks read the
   * ticket first, so the write is only for the assignee and department they saw.
   */
  async update(
    id: number,
    dto: UpdateTicketDto,
    userId: UserId,
    alongside?: (manager: EntityManager, assigneeId?: UserId | null) => Promise<unknown>,
  ): Promise<Ticket> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.tryUpdate(id, { ...dto } as UpdateTicketDto, userId, alongside);
      } catch (error) {
        if (!(error instanceof TicketChangedError)) throw error;
      }
    }
    throw new ConflictException('This ticket was changed in the meantime. Try again.');
  }

  private async tryUpdate(
    id: number,
    dto: UpdateTicketDto,
    userId: UserId,
    alongside?: (manager: EntityManager, assigneeId?: UserId | null) => Promise<unknown>,
  ): Promise<Ticket> {
    const ticket = await this.withExactAssignee(await this.findById(id));
    const present = String(ticket.assigneeId ?? '');
    const wanted = dto.assigneeId === undefined ? present : String(dto.assigneeId ?? '');
    const moves =
      dto.departmentId !== undefined &&
      (dto.departmentId ?? null) !== (ticket.departmentId ?? null);
    if (
      wanted !== '' &&
      (wanted !== present || moves) &&
      !(await this.canTake(
        ticket,
        dto.assigneeId ?? ticket.assigneeId,
        userId,
        dto.departmentId,
        true,
      ))
    ) {
      if (wanted !== present) {
        throw new BadRequestException('That user cannot be assigned this ticket.');
      }
      // The move stands; an assignee who may not have the ticket there loses it.
      dto = { ...dto, assigneeId: null } as unknown as UpdateTicketDto;
    }
    // Checked before anything is written; omitting them changes nothing.
    const customValues = await this.checkCustomFields(dto, false);
    const changes: Record<string, any> = {};
    // Written with the ticket's own row.
    const activities: Array<Partial<TicketActivity>> = [];
    // Events announced once the update is written, with the updated ticket.
    const pending: Array<(fresh: Ticket) => [string, object] | null> = [];

    if (dto.subject !== undefined && dto.subject !== ticket.subject) {
      changes.subject = { old: ticket.subject, new: dto.subject };
    }
    if (dto.description !== undefined && dto.description !== ticket.description) {
      changes.description = { old: ticket.description, new: dto.description };
    }
    if (dto.ticketType !== undefined && dto.ticketType !== ticket.ticketType) {
      changes.ticketType = { old: ticket.ticketType, new: dto.ticketType };
    }

    if (dto.priority !== undefined && dto.priority !== ticket.priority) {
      changes.priority = { old: ticket.priority, new: dto.priority };
      activities.push({
        ticketId: id,
        userId,
        action: 'priority_changed',
        oldValue: { priority: ticket.priority },
        newValue: { priority: dto.priority },
        description: `Priority changed from ${ticket.priority} to ${dto.priority}`,
      });
      const previousPriority = ticket.priority;
      const newPriority = dto.priority;
      pending.push((fresh) => [
        ESCALATED_EVENTS.TICKET_PRIORITY_CHANGED,
        new TicketPriorityChangedEvent(fresh, previousPriority, newPriority, userId),
      ]);
    }

    if (moves) {
      const previousDepartmentId = ticket.departmentId ?? null;
      const newDepartmentId = dto.departmentId ?? null;
      changes.departmentId = { old: previousDepartmentId, new: newDepartmentId };
      activities.push({
        ticketId: id,
        userId,
        action: 'department_changed',
        oldValue: { departmentId: previousDepartmentId },
        newValue: { departmentId: newDepartmentId },
        description: 'Department changed',
      });
      pending.push((fresh) => [
        ESCALATED_EVENTS.TICKET_DEPARTMENT_CHANGED,
        new TicketDepartmentChangedEvent(fresh, previousDepartmentId, newDepartmentId, userId),
      ]);
    }

    // Handle status change
    let stamps: SolvedTimestamps = {};
    if (dto.statusId !== undefined && dto.statusId !== ticket.statusId) {
      const previousStatusId = ticket.statusId;
      changes.statusId = { old: previousStatusId, new: dto.statusId };

      const newStatus = await this.statusRepo.findOne({ where: { id: dto.statusId } });
      const previousStatus = ticket.status ?? null;
      pending.push((fresh) => lifecycleEvent(previousStatus, newStatus, fresh, userId));
      // A `solved` status closes the ticket: this stamps resolvedAt, which stops
      // SLA. Leaving it for an open status (a reopen) clears both stamps.
      stamps = solvedTimestamps(ticket, newStatus);

      activities.push({
        ticketId: id,
        userId,
        action: 'status_changed',
        oldValue: { statusId: previousStatusId },
        newValue: { statusId: dto.statusId },
        description: 'Status changed',
      });

      const followerUserIds = await resolveFollowerUserIds(
        this.followerRepo,
        id,
        userId,
        this.access,
        ticket,
      );
      const newStatusId = dto.statusId;
      pending.unshift((fresh) => [
        ESCALATED_EVENTS.TICKET_STATUS_CHANGED,
        new TicketStatusChangedEvent(fresh, previousStatusId, newStatusId, userId, followerUserIds),
      ]);
    }

    // Handle assignment change
    if (dto.assigneeId === '') (dto as any).assigneeId = null;
    if (dto.assigneeId !== undefined && String(dto.assigneeId ?? '') !== present) {
      const previousAssigneeId = ticket.assigneeId;
      const unassigning = dto.assigneeId === null;
      changes.assigneeId = { old: previousAssigneeId, new: dto.assigneeId };

      activities.push({
        ticketId: id,
        userId,
        action: unassigning ? 'unassigned' : 'assigned',
        oldValue: { assigneeId: previousAssigneeId },
        newValue: { assigneeId: dto.assigneeId },
        description: unassigning ? 'Ticket unassigned' : `Ticket assigned`,
      });

      if (unassigning) {
        // Unassigning is `ticket.unassigned`, never `ticket.assigned` with a null assignee.
        if (previousAssigneeId != null && previousAssigneeId !== '') {
          pending.push((fresh) => [
            ESCALATED_EVENTS.TICKET_UNASSIGNED,
            new TicketUnassignedEvent(fresh, previousAssigneeId, userId),
          ]);
        }
      } else {
        const newAssigneeId = dto.assigneeId;
        pending.push((fresh) => [
          ESCALATED_EVENTS.TICKET_ASSIGNED,
          new TicketAssignedEvent(fresh, previousAssigneeId, newAssigneeId, userId),
        ]);
      }
    }

    // Handle snooze
    if (dto.snoozedUntil) {
      const snoozedUntil = new Date(dto.snoozedUntil);
      if (snoozedUntil <= new Date()) {
        throw new BadRequestException('Snooze date must be in the future');
      }
      (dto as any).snoozedUntil = snoozedUntil;

      activities.push({
        ticketId: id,
        userId,
        action: 'snoozed',
        newValue: { snoozedUntil: dto.snoozedUntil },
        description: `Ticket snoozed until ${dto.snoozedUntil}`,
      });
    }

    // Handle tags
    let tags: Tag[] | undefined;
    if (dto.tagIds) {
      tags = await this.tagRepo.findBy({ id: In(dto.tagIds) });
      const before = ticket.tags ?? [];
      const added = tags.filter((tag) => !before.some((old) => old.id === tag.id));
      const removed = before.filter((old) => !tags!.some((tag) => tag.id === old.id));
      if (added.length || removed.length) {
        changes.tags = { added: added.map((t) => t.id), removed: removed.map((t) => t.id) };
      }
      for (const tag of added) {
        pending.push((fresh) => [
          ESCALATED_EVENTS.TICKET_TAG_ADDED,
          new TicketTagAddedEvent(fresh, { id: tag.id, name: tag.name, slug: tag.slug }, userId),
        ]);
      }
      for (const tag of removed) {
        pending.push((fresh) => [
          ESCALATED_EVENTS.TICKET_TAG_REMOVED,
          new TicketTagRemovedEvent(fresh, { id: tag.id, name: tag.name, slug: tag.slug }, userId),
        ]);
      }
    }

    // Apply basic field updates
    const updateData: any = {};
    for (const key of [
      'subject',
      'description',
      'priority',
      'departmentId',
      'assigneeId',
      'ticketType',
      'statusId',
    ]) {
      if (dto[key] !== undefined) {
        updateData[key] = dto[key];
      }
    }
    if (stamps.closedAt !== undefined) updateData.closedAt = stamps.closedAt;
    if (stamps.resolvedAt !== undefined) updateData.resolvedAt = stamps.resolvedAt;
    if ((dto as any).snoozedUntil !== undefined)
      updateData.snoozedUntil = (dto as any).snoozedUntil;

    const checked = {
      id,
      assigneeId: ticket.assigneeId ?? IsNull(),
      departmentId: ticket.departmentId ?? IsNull(),
      statusId: ticket.statusId ?? IsNull(),
    };
    const custom = this.customFields ? customValues?.length : dto.customFields;
    if (alongside || tags || custom || Object.keys(updateData).length) {
      await inTransaction(this.ticketRepo.manager, async (manager) => {
        const tickets = manager.withRepository(this.ticketRepo);
        await alongside?.(manager, dto.assigneeId);
        // Also when only tags or custom fields change: this locks the row.
        const { affected } = await tickets.update(checked, {
          updatedAt: new Date(),
          ...updateData,
        });
        if (affected === 0) throw new TicketChangedError();
        // This may have taken the ticket out of the caller's sight.
        await this.unscoped(async () => {
          if (tags) await tickets.save({ id, tags });
          await this.writeCustomFields(id, dto, customValues, manager);
          const activity = manager.withRepository(this.activityRepo);
          for (const entry of activities) await activity.save(entry);
        });
      });
    }

    // Every event carries the ticket as written, not the copy read before the change.
    const fresh = await this.withExactAssignee(await this.unscoped(() => this.findById(id)));
    for (const build of pending) {
      const event = build(fresh);
      if (event) this.eventEmitter.emit(event[0], event[1]);
    }
    if (Object.keys(changes).length > 0) {
      this.eventEmitter.emit(
        ESCALATED_EVENTS.TICKET_UPDATED,
        new TicketUpdatedEvent(fresh, changes, userId),
      );
    }
    // Someone else may have moved the ticket out of the caller's sight since.
    if (!moves && this.access && !(await this.access.allows(this.access.currentActor(), fresh))) {
      throw new NotFoundException(`Ticket #${id} not found`);
    }
    return fresh;
  }

  /** Runs without the caller's ticket scope. */
  private unscoped<T>(work: () => Promise<T>): Promise<T> {
    return this.access ? this.access.withActor(null, work) : work();
  }

  async merge(sourceId: number, targetId: number, userId: UserId): Promise<Ticket> {
    if (sourceId === targetId) {
      throw new BadRequestException('Cannot merge a ticket into itself');
    }

    const source = await this.findById(sourceId);
    const target = await this.findById(targetId);

    await inTransaction(this.ticketRepo.manager, async (manager) => {
      await manager.withRepository(this.ticketRepo).update(sourceId, {
        isMerged: true,
        mergedIntoTicketId: targetId,
      });

      const activity = manager.withRepository(this.activityRepo);
      await activity.save({
        ticketId: sourceId,
        userId,
        action: 'merged',
        newValue: { mergedIntoTicketId: targetId },
        description: `Merged into ticket #${target.referenceNumber}`,
      });

      await activity.save({
        ticketId: targetId,
        userId,
        action: 'merge_received',
        newValue: { mergedFromTicketId: sourceId },
        description: `Received merge from ticket #${source.referenceNumber}`,
      });
    });

    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_MERGED,
      new TicketMergedEvent(source, target, userId),
    );

    return this.findById(targetId);
  }

  async split(ticketId: number, replyIds: number[], userId: UserId): Promise<Ticket> {
    const original = await this.findById(ticketId);

    const newTicket = await this.create(
      {
        subject: `Split from: ${original.subject}`,
        description: `This ticket was split from ${original.referenceNumber}`,
        priority: original.priority,
        departmentId: original.departmentId,
        ticketType: original.ticketType,
      },
      userId,
      { account: accountIdentity({ type: original.accountType, id: original.accountId }) },
    );

    await inTransaction(this.ticketRepo.manager, (manager) =>
      manager.withRepository(this.activityRepo).save({
        ticketId: original.id,
        userId,
        action: 'split',
        newValue: { newTicketId: newTicket.id },
        description: `Ticket split, new ticket #${newTicket.referenceNumber} created`,
      }),
    );

    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_SPLIT,
      new TicketSplitEvent(original, newTicket, userId),
    );

    return newTicket;
  }

  async unsnooze(ticketId: number): Promise<void> {
    await this.ticketRepo.update(ticketId, { snoozedUntil: null });

    await this.activityRepo.save({
      ticketId,
      action: 'unsnoozed',
      description: 'Ticket automatically unsnoozed',
    });
  }

  async getActivities(ticketId: number): Promise<TicketActivity[]> {
    return this.activityRepo.find({
      where: { ticketId },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Return activities with a human-readable `created_at_human` field appended.
   */
  async getActivitiesWithHumanDates(
    ticketId: number,
  ): Promise<(TicketActivity & { created_at_human: string })[]> {
    const activities = await this.getActivities(ticketId);
    return activities.map((a) => ({
      ...a,
      created_at_human: this.humanReadableDate(a.createdAt),
    }));
  }

  /**
   * Fetch chat context for a ticket: session info and chat messages.
   * Returns null when the ticket has no associated chat session.
   */
  async getChatContext(ticketId: number): Promise<{
    chat_session_id: number;
    chat_started_at: Date;
    chat_messages: Reply[];
    chat_metadata: Record<string, any>;
  } | null> {
    const session = await this.chatSessionRepo.findOne({ where: { ticketId } });
    if (!session) return null;

    const messages = await this.replyRepo.find({
      where: { ticketId },
      order: { createdAt: 'ASC' },
    });

    return {
      chat_session_id: session.id,
      chat_started_at: session.createdAt,
      chat_messages: messages,
      chat_metadata: {
        visitor_name: session.visitorName,
        visitor_email: session.visitorEmail,
        status: session.status,
        agent_id: session.agentId,
        department_id: session.departmentId,
        accepted_at: session.acceptedAt,
        ended_at: session.endedAt,
        last_activity_at: session.lastActivityAt,
      },
    };
  }

  /**
   * Count how many tickets the given requester has submitted.
   */
  async getRequesterTicketCount(requesterId: UserId): Promise<number> {
    return this.ticketRepo.count({ where: { requesterId } });
  }

  /**
   * Fetch related (linked) tickets with their reference, subject, and status:
   * all of them, or only those of `requesterId`.
   */
  async getRelatedTickets(
    ticketId: number,
    requesterId?: UserId,
  ): Promise<{ id: number; referenceNumber: string; subject: string; status: string }[]> {
    const links = await this.ticketLinkRepo.find({
      where: [{ ticketId }, { linkedTicketId: ticketId }],
    });

    if (links.length === 0) return [];

    const relatedIds = links.map((l) => (l.ticketId === ticketId ? l.linkedTicketId : l.ticketId));

    const tickets = await this.ticketRepo.find({
      where: {
        id: In(relatedIds),
        ...(requesterId === undefined ? {} : { requesterId: comparableUserId(requesterId) }),
      },
      relations: { status: true },
      select: { id: true, referenceNumber: true, subject: true, statusId: true },
    });

    return tickets.map((t) => ({
      id: t.id,
      referenceNumber: t.referenceNumber,
      subject: t.subject,
      status: t.status?.slug || t.status?.name || 'unknown',
    }));
  }

  private humanReadableDate(date: Date): string {
    const now = new Date();
    const diffMs = now.getTime() - new Date(date).getTime();
    const diffSec = Math.floor(diffMs / 1000);
    const diffMin = Math.floor(diffSec / 60);
    const diffHr = Math.floor(diffMin / 60);
    const diffDay = Math.floor(diffHr / 24);

    if (diffSec < 60) return 'just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    if (diffHr < 24) return `${diffHr}h ago`;
    if (diffDay < 7) return `${diffDay}d ago`;
    return new Date(date).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }

  async delete(id: number): Promise<void> {
    const ticket = await this.findById(id);
    await this.ticketRepo.remove(ticket);
  }

  /** A ticket's `custom_fields`: active ticket field definitions with their decoded `value`. */
  async customFieldValues(ticketId: number) {
    return this.customFields ? this.customFields.ticketValues(ticketId) : [];
  }

  /** The `custom_fields` definitions a ticket create page offers. */
  async customFieldDefinitions() {
    return this.customFields ? this.customFields.ticketDefinitions() : [];
  }

  /**
   * The custom field values a create or update sends (`custom_fields` by slug,
   * or the older `customFields` by id), checked against the active ticket
   * fields. Null when none are sent and none are required.
   */
  private async checkCustomFields(
    dto: { custom_fields?: unknown; customFields?: unknown },
    required: boolean,
  ): Promise<PendingCustomFieldValues | null> {
    if (!this.customFields) return null;
    return this.customFields.resolveTicketInput(dto, { required });
  }

  private async writeCustomFields(
    ticketId: number,
    dto: { customFields?: Record<string, any> },
    values: PendingCustomFieldValues | null,
    manager?: EntityManager,
  ): Promise<void> {
    if (this.customFields) {
      if (values?.length) await this.customFields.saveTicketValues(ticketId, values, manager);
    } else if (dto.customFields) {
      // Without the service (a hand-built TicketService), as before.
      await this.saveCustomFields(ticketId, dto.customFields, manager);
    }
  }

  private async saveCustomFields(
    ticketId: number,
    customFields: Record<string, any>,
    manager?: EntityManager,
  ): Promise<void> {
    const stored = manager?.withRepository(this.customFieldValueRepo) ?? this.customFieldValueRepo;
    for (const [fieldId, value] of Object.entries(customFields)) {
      const existing = await stored.findOne({
        where: {
          customFieldId: parseInt(fieldId, 10),
          entityType: 'ticket',
          entityId: ticketId,
        },
      });

      if (existing) {
        existing.value = String(value);
        await stored.save(existing);
      } else {
        await stored.save({
          customFieldId: parseInt(fieldId, 10),
          entityType: 'ticket',
          entityId: ticketId,
          value: String(value),
        });
      }
    }
  }
}
