import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Not, Repository } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Reply } from '../entities/reply.entity';
import { saveInboundWrite } from './email/inbound-write';
import type { InboundRouteResult } from './email/inbound-router.service';
import { Ticket } from '../entities/ticket.entity';
import { ChatSession } from '../entities/chat-session.entity';
import { TicketActivity } from '../entities/ticket-activity.entity';
import { AgentProfile } from '../entities/agent-profile.entity';
import { TicketFollower } from '../entities/ticket-follower.entity';
import { resolveFollowerUserIds } from './follower-recipients';
import { CreateReplyDto } from '../dto/create-reply.dto';
import { TicketAccess } from '../config/ticket-access';
import { comparableUserId, type UserId } from '../config/user-id-column';
import { isCustomerSideReply } from './ticket-reads.service';
import {
  ESCALATED_EVENTS,
  TicketReplyCreatedEvent,
  NoteCreatedEvent,
} from '../events/escalated.events';

@Injectable()
export class ReplyService {
  constructor(
    @InjectRepository(Reply)
    private readonly replyRepo: Repository<Reply>,
    @InjectRepository(Ticket)
    private readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(TicketActivity)
    private readonly activityRepo: Repository<TicketActivity>,
    @InjectRepository(AgentProfile)
    private readonly agentProfileRepo: Repository<AgentProfile>,
    @InjectRepository(TicketFollower)
    private readonly followerRepo: Repository<TicketFollower>,
    private readonly eventEmitter: EventEmitter2,
    @Optional() private readonly access?: TicketAccess,
  ) {}

  /**
   * Resolve a human display name for a reply author, mirroring the
   * AgentProfile.displayName lookup used by TicketService.enrichTickets so the
   * real-time payload renders the same name the HTTP response would.
   */
  private async resolveAuthorName(userId: UserId): Promise<string> {
    if (userId === null || userId === undefined) {
      return null;
    }
    const profile = await this.agentProfileRepo.findOne({
      where: { userId: comparableUserId(userId) },
      select: { userId: true, displayName: true },
    });
    return profile?.displayName ?? `User #${userId}`;
  }

  /**
   * `options.metadata` is stored on the reply (`{ source: 'mcp' }` from the
   * MCP server); it is never read from a request body.
   */
  async create(
    ticketId: number,
    dto: CreateReplyDto,
    userId: UserId,
    options: { metadata?: Record<string, unknown> | null } = {},
  ): Promise<Reply> {
    const ticket = await this.ticketRepo.findOne({ where: { id: ticketId } });
    if (!ticket) {
      throw new NotFoundException(`Ticket #${ticketId} not found`);
    }

    const chat =
      ticket.channel === 'chat'
        ? await this.ticketRepo.manager.findOne(ChatSession, {
            where: { ticketId },
            order: { id: 'DESC' },
            select: { status: true },
          })
        : null;

    // A note is internal, also when the flag is left out.
    const internal = dto.isInternal || dto.type === 'note';
    const reply = this.replyRepo.create({
      ticketId,
      userId,
      body: dto.body,
      type: dto.type || 'reply',
      isInternal: internal,
      metadata: options.metadata ?? null,
    });

    const receipt = (record: Reply): InboundRouteResult => ({
      outcome: 'reply_added',
      matchedTicketId: ticketId,
      createdReplyId: record.id,
    });
    const saved = await saveInboundWrite(
      this.replyRepo,
      reply,
      receipt,
      async (manager, record) => {
        const tickets = manager.withRepository(this.ticketRepo);
        // A customer-side public reply or chat message is unread activity for
        // agents (ADR 2026-11-05-agent-panel-data); agents' own work is not.
        if (isCustomerSideReply(record, ticket)) {
          await tickets.update(ticketId, { lastCustomerActivityAt: new Date() });
        }

        // Track first response for SLA
        if (!ticket.firstRespondedAt && !internal && ticket.requesterId !== userId) {
          await tickets.update(ticketId, { firstRespondedAt: new Date() });
        }

        // Activity log
        await manager.withRepository(this.activityRepo).save({
          ticketId,
          userId,
          action: internal ? 'internal_note_added' : 'reply_added',
          description: internal ? 'Internal note added' : 'Reply added',
        });
      },
    );

    // Attach a resolved author so the broadcast payload carries a display name
    // (the Reply entity only stores the scalar userId). Without this, real-time
    // consumers render "Unknown" until a full refetch enriches the reply.
    const authorName = await this.resolveAuthorName(userId);
    (saved as Reply & { author?: { id: UserId; name: string }; authorName?: string }).author =
      userId === null || userId === undefined ? null : { id: userId, name: authorName };
    (saved as Reply & { authorName?: string }).authorName = authorName;

    const followerUserIds = await resolveFollowerUserIds(
      this.followerRepo,
      ticketId,
      userId,
      this.access,
      ticket,
    );

    this.eventEmitter.emit(
      ESCALATED_EVENTS.TICKET_REPLY_CREATED,
      new TicketReplyCreatedEvent(
        saved,
        ticket,
        userId,
        followerUserIds,
        chat ? chat.status === 'waiting' || chat.status === 'active' : undefined,
      ),
    );

    if (saved.isInternal) {
      this.eventEmitter.emit(
        ESCALATED_EVENTS.NOTE_CREATED,
        new NoteCreatedEvent(saved, ticket, userId),
      );
    }

    return saved;
  }

  async findByTicketId(ticketId: number, includeInternal: boolean = true): Promise<Reply[]> {
    const where: any = { ticketId };
    if (!includeInternal) {
      where.isInternal = false;
      where.type = Not('note');
    }

    return this.replyRepo.find({
      where,
      relations: { attachments: true },
      order: { createdAt: 'ASC' },
    });
  }

  async findById(id: number): Promise<Reply> {
    const reply = await this.replyRepo.findOne({ where: { id } });
    if (!reply) {
      throw new NotFoundException(`Reply #${id} not found`);
    }
    return reply;
  }

  async delete(id: number): Promise<void> {
    const reply = await this.findById(id);
    await this.replyRepo.remove(reply);
  }
}
