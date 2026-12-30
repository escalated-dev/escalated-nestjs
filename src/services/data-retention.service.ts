import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, IsNull, LessThan, LessThanOrEqual, Not, Repository } from 'typeorm';
import { inTransaction } from './transaction';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';
import { Attachment } from '../entities/attachment.entity';
import { AuditLog } from '../entities/audit-log.entity';
import { ChatSession } from '../entities/chat-session.entity';
import { CustomFieldValue } from '../entities/custom-field-value.entity';
import { EscalatedSettings } from '../entities/escalated-settings.entity';
import { GuestVerification } from '../entities/guest-verification.entity';
import { InboundEmail } from '../entities/inbound-email.entity';
import { Reply } from '../entities/reply.entity';
import { RuleExecution } from '../entities/rule-execution.entity';
import { SatisfactionRating } from '../entities/satisfaction-rating.entity';
import { SideConversationReply } from '../entities/side-conversation-reply.entity';
import { SideConversation } from '../entities/side-conversation.entity';
import { TicketActivity } from '../entities/ticket-activity.entity';
import { TicketFollower } from '../entities/ticket-follower.entity';
import { TicketLink } from '../entities/ticket-link.entity';
import { TicketStatus } from '../entities/ticket-status.entity';
import { TicketSubjectLink } from '../entities/ticket-subject-link.entity';
import { Ticket } from '../entities/ticket.entity';
import { WorkflowLog } from '../entities/workflow-log.entity';
import { ATTACHMENT_STORAGE, type AttachmentStorage } from './email/attachment-downloader.service';
import { HANDLED_OUTCOMES, inboundDeliveryKey } from './email/deliver-inbound';
import { SettingsService } from './settings.service';

/** What one purge run deleted, or on a dry run would delete. */
export interface RetentionReport {
  dryRun: boolean;
  closedTickets: number;
  attachments: number;
  auditLogs: number;
  guestVerifications: number;
}

/** What the periods would purge now: the Data retention page's `purgePreview`. */
export interface RetentionPreview {
  tickets: number;
  attachments: number;
  audit_logs: number;
}

/** escalated-laravel's retention day map; `never` (and anything unknown) is no period. */
const DAYS: Record<string, number> = {
  '90_days': 90,
  '180_days': 180,
  '365_days': 365,
  '1_year': 365,
  '2_years': 730,
  '3_years': 1095,
  '5_years': 1825,
};

const BATCH = 200;

export function retentionDays(setting: string | null | undefined): number | null {
  return setting != null && Object.prototype.hasOwnProperty.call(DAYS, setting)
    ? DAYS[setting]
    : null;
}

/**
 * Applies the data retention settings the admin Data retention page saves
 * (`retention_closed_tickets`, `retention_attachments`, `retention_audit_logs`),
 * as escalated-laravel's `escalated:purge-expired`. Every period defaults to
 * `never`, which purges nothing.
 *
 * Tickets have no soft delete here, so a closed ticket (status `closed`) past
 * its period is deleted outright, with every row that points at it; Laravel's
 * 30-day grace period and `--force` do not apply. Attachment rows past their
 * period are deleted. The files of deleted attachments go too, through each
 * configured storage that has a `delete`; other files are the host's. Expired guest verification codes are deleted. The scheduler runs it
 * daily.
 */
@Injectable()
export class DataRetentionService {
  private readonly logger = new Logger(DataRetentionService.name);

  constructor(
    private readonly settings: SettingsService,
    @InjectRepository(Ticket) private readonly tickets: Repository<Ticket>,
    @Optional()
    @Inject(ESCALATED_OPTIONS)
    private readonly options?: EscalatedModuleOptions,
    @Optional() @Inject(ATTACHMENT_STORAGE) private readonly storage?: AttachmentStorage,
  ) {}

  private get manager(): EntityManager {
    return this.tickets.manager;
  }

  private async cutoff(key: string, now: Date, manager?: EntityManager): Promise<Date | null> {
    const settings = manager
      ? new SettingsService(manager.getRepository(EscalatedSettings))
      : this.settings;
    const days = retentionDays(await settings.get(key, 'never'));
    return days === null ? null : new Date(now.getTime() - days * 86_400_000);
  }

  private async closedStatusIds(manager: EntityManager): Promise<number[]> {
    const rows = await manager.getRepository(TicketStatus).find({ where: { slug: 'closed' } });
    return rows.map((row) => row.id);
  }

  private async expiredTicketIds(
    manager: EntityManager,
    cutoff: Date,
    take?: number,
  ): Promise<number[]> {
    const closed = await this.closedStatusIds(manager);
    if (!closed.length) return [];
    const rows = await manager.getRepository(Ticket).find({
      select: { id: true },
      where: { statusId: In(closed), closedAt: LessThan(cutoff) },
      order: { id: 'ASC' },
      ...(take ? { take } : {}),
    });
    return rows.map((row) => row.id);
  }

  private async countExpiredTickets(manager: EntityManager, cutoff: Date): Promise<number> {
    const closed = await this.closedStatusIds(manager);
    if (!closed.length) return 0;
    return manager.getRepository(Ticket).count({
      where: { statusId: In(closed), closedAt: LessThan(cutoff) },
    });
  }

  /** Never throws: a count it cannot make is 0, as Laravel's page does. */
  async preview(now: Date = new Date()): Promise<RetentionPreview> {
    const preview: RetentionPreview = { tickets: 0, attachments: 0, audit_logs: 0 };
    try {
      const ticketCutoff = await this.cutoff('retention_closed_tickets', now);
      if (ticketCutoff)
        preview.tickets = await this.countExpiredTickets(this.manager, ticketCutoff);
      const attachmentCutoff = await this.cutoff('retention_attachments', now);
      if (attachmentCutoff) {
        preview.attachments = await this.manager
          .getRepository(Attachment)
          .count({ where: { createdAt: LessThan(attachmentCutoff) } });
      }
      const auditCutoff = await this.cutoff('retention_audit_logs', now);
      if (auditCutoff) {
        preview.audit_logs = await this.manager
          .getRepository(AuditLog)
          .count({ where: { createdAt: LessThan(auditCutoff) } });
      }
    } catch {
      return { tickets: 0, attachments: 0, audit_logs: 0 };
    }
    return preview;
  }

  /** Runs the purge as of `now`. With `dryRun` it only counts. */
  async purgeExpired(options: { dryRun?: boolean; now?: Date } = {}): Promise<RetentionReport> {
    const dryRun = options.dryRun ?? false;
    const now = options.now ?? new Date();

    let closedTickets = 0;
    const ticketCutoff = await this.cutoff('retention_closed_tickets', now);
    if (ticketCutoff) {
      closedTickets = await this.countExpiredTickets(this.manager, ticketCutoff);
      if (!dryRun && closedTickets > 0) {
        for (;;) {
          const paths = await inTransaction(this.manager, async (manager) => {
            // Read again: the one above may have been part of a change that was undone.
            const cutoff = await this.cutoff('retention_closed_tickets', now, manager);
            const ids = cutoff ? await this.expiredTicketIds(manager, cutoff, BATCH) : [];
            return ids.length ? this.deleteTickets(manager, ids) : null;
          });
          if (!paths) break;
          await this.deleteFiles(paths);
        }
      }
    }

    const attachments = await this.purgeAttachments(now, dryRun);
    const auditLogs = await this.purgeAuditLogs(now, dryRun);

    const codes = this.manager.getRepository(GuestVerification);
    const expired = { expiresAt: LessThanOrEqual(now) };
    const guestVerifications = await codes.count({ where: expired });
    if (!dryRun && guestVerifications > 0) await codes.delete(expired);

    return { dryRun, closedTickets, attachments, auditLogs, guestVerifications };
  }

  private async purgeAttachments(now: Date, dryRun: boolean): Promise<number> {
    const cutoff = await this.cutoff('retention_attachments', now);
    if (!cutoff) return 0;
    const repo = this.manager.getRepository(Attachment);
    const count = await repo.count({ where: { createdAt: LessThan(cutoff) } });
    while (!dryRun) {
      const rows = await inTransaction(this.manager, async (manager) => {
        const current = await this.cutoff('retention_attachments', now, manager);
        if (!current) return [];
        const attachments = manager.getRepository(Attachment);
        const expired = await attachments.find({
          select: { id: true, filePath: true },
          where: { createdAt: LessThan(current) },
          order: { id: 'ASC' },
          take: BATCH,
        });
        if (expired.length) await attachments.delete({ id: In(expired.map((row) => row.id)) });
        return expired;
      });
      if (!rows.length) break;
      await this.deleteFiles(rows.map((row) => row.filePath));
    }
    return count;
  }

  /**
   * Removes stored files no attachment names any more. The rows are already
   * gone, so a file that cannot be removed is logged with its path.
   */
  private async deleteFiles(paths: string[]): Promise<void> {
    const inbound = this.options?.inbound;
    const storages = new Set(
      [
        inbound?.imap?.attachmentStorage,
        inbound?.postmark?.attachmentStorage,
        inbound?.mailgun?.attachmentStorage,
        inbound?.ses?.attachmentStorage,
        this.options?.importAttachmentStorage,
        this.storage,
      ].filter((storage) => storage?.delete),
    );
    if (!storages.size) return;
    const unused = new Set(paths.filter(Boolean));
    const candidates = [...unused];
    for (let i = 0; i < candidates.length; i += BATCH) {
      const kept = await this.manager.getRepository(Attachment).find({
        select: { id: true, filePath: true },
        where: { filePath: In(candidates.slice(i, i + BATCH)) },
      });
      for (const row of kept) unused.delete(row.filePath);
    }
    for (const path of unused) {
      for (const storage of storages) {
        try {
          await storage!.delete!(path);
        } catch (error) {
          this.logger.warn(
            `Could not delete the attachment file ${path} (${storage!.name}): ${(error as Error)?.message}`,
          );
        }
      }
    }
  }

  private async purgeAuditLogs(now: Date, dryRun: boolean): Promise<number> {
    const cutoff = await this.cutoff('retention_audit_logs', now);
    if (!cutoff) return 0;
    const repo = this.manager.getRepository(AuditLog);
    const where = { createdAt: LessThan(cutoff) };
    const count = await repo.count({ where });
    if (!dryRun && count > 0) await repo.delete(where);
    return count;
  }

  /**
   * Deletes the tickets and every row that points at them, children first
   * (SQLite enforces the foreign keys, and some have no cascade). Tickets merged
   * into one of them are kept and unlinked; the stored emails they were made
   * from are emptied. Returns the paths of their attachments.
   */
  private async deleteTickets(manager: EntityManager, ids: number[]): Promise<string[]> {
    const replyIds = (
      await manager
        .getRepository(Reply)
        .find({ select: { id: true }, where: { ticketId: In(ids) } })
    ).map((reply) => reply.id);
    const sideConversationIds = (
      await manager
        .getRepository(SideConversation)
        .find({ select: { id: true }, where: { ticketId: In(ids) } })
    ).map((conversation) => conversation.id);

    const files = await manager.getRepository(Attachment).find({
      select: { id: true, filePath: true },
      where: [{ ticketId: In(ids) }, ...(replyIds.length ? [{ replyId: In(replyIds) }] : [])],
    });
    await manager.getRepository(Attachment).delete({ ticketId: In(ids) });
    if (replyIds.length) await manager.getRepository(Attachment).delete({ replyId: In(replyIds) });
    if (sideConversationIds.length) {
      await manager
        .getRepository(SideConversationReply)
        .delete({ sideConversationId: In(sideConversationIds) });
    }
    await manager.getRepository(SideConversation).delete({ ticketId: In(ids) });
    await manager.getRepository(ChatSession).delete({ ticketId: In(ids) });
    await manager.getRepository(RuleExecution).delete({ ticketId: In(ids) });
    await manager.getRepository(SatisfactionRating).delete({ ticketId: In(ids) });
    await manager.getRepository(TicketActivity).delete({ ticketId: In(ids) });
    await manager.getRepository(TicketFollower).delete({ ticketId: In(ids) });
    await manager.getRepository(TicketSubjectLink).delete({ ticketId: In(ids) });
    await manager.getRepository(TicketLink).delete({ ticketId: In(ids) });
    await manager.getRepository(TicketLink).delete({ linkedTicketId: In(ids) });
    await manager
      .getRepository(CustomFieldValue)
      .delete({ entityType: 'ticket', entityId: In(ids) });
    await manager
      .createQueryBuilder()
      .delete()
      .from(WorkflowLog)
      .where('ticket_id IN (:...ids)', { ids })
      .execute();
    await manager
      .createQueryBuilder()
      .delete()
      .from('escalated_ticket_tags')
      .where(`${manager.connection.driver.escape('ticketId')} IN (:...ids)`, { ids })
      .execute();
    await manager.getRepository(Reply).delete({ ticketId: In(ids) });
    await this.emptyInboundEmails(manager, ids);
    await manager.getRepository(Ticket).update({ mergedIntoTicketId: In(ids), id: Not(In(ids)) }, {
      mergedIntoTicketId: null,
    } as never);
    await manager.getRepository(Ticket).delete({ id: In(ids) });
    return files.map((file) => file.filePath);
  }

  /**
   * Leaves of an inbound email only the receipt that keeps a redelivery from
   * opening the ticket again: its delivery key, Message-ID and outcome.
   */
  private async emptyInboundEmails(manager: EntityManager, ticketIds: number[]): Promise<void> {
    const repo = manager.getRepository(InboundEmail);
    const where = [{ matchedTicketId: In(ticketIds) }, { createdTicketId: In(ticketIds) }];
    // Rows from before the delivery key are recognized by the sender, so they need one first.
    const unkeyed = await repo.find({
      select: { id: true, parsedFrom: true, parsedMessageId: true },
      where: where.map((ticket) => ({
        ...ticket,
        deliveryKey: IsNull(),
        parsedMessageId: Not(IsNull()),
        outcome: In(HANDLED_OUTCOMES),
      })),
    });
    for (const row of unkeyed) {
      const deliveryKey = inboundDeliveryKey(row.parsedFrom || null, row.parsedMessageId!);
      if (!(await repo.existsBy({ deliveryKey }))) await repo.update(row.id, { deliveryKey });
    }
    const empty = {
      rawPayload: {},
      parsedFrom: null,
      parsedSubject: null,
      parsedInReplyTo: null,
      createdReplyId: null,
      error: null,
      matchedTicketId: null,
      createdTicketId: null,
    };
    const rows = await repo.find({ select: { id: true }, where });
    for (let i = 0; i < rows.length; i += BATCH) {
      await repo.update({ id: In(rows.slice(i, i + BATCH).map((row) => row.id)) }, empty);
    }
  }
}
