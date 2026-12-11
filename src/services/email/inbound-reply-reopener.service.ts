import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { UserId } from '../../config/user-id-column';
import { isSolvedStatus, pickDefaultStatus } from '../../entities/status-category';
import { TicketStatus } from '../../entities/ticket-status.entity';
import { TicketService } from '../ticket.service';
import {
  InboundEmailSettings,
  REOPEN_ALWAYS,
  REOPEN_RESOLVED_ONLY,
  type ReplyKind,
} from './inbound-email-settings';

/**
 * Reopens a resolved or closed ticket after an emailed reply, as
 * `reopen_on_requester_reply` / `reopen_on_agent_reply` say: `always`
 * (any solved status), `resolved_only` (a solved status other than `closed`),
 * or `never`. The ticket moves to the status the customer's reopen action
 * uses: `reopened`, else the default open status, else `open`.
 */
@Injectable()
export class InboundReplyReopener {
  private readonly logger = new Logger(InboundReplyReopener.name);

  constructor(
    private readonly settings: InboundEmailSettings,
    private readonly tickets: TicketService,
    @InjectRepository(TicketStatus) private readonly statuses: Repository<TicketStatus>,
  ) {}

  async afterReply(
    ticket: { id: number; statusId?: number | null },
    kind: ReplyKind,
    causerId: UserId,
  ): Promise<boolean> {
    const mode = await this.settings.reopenOnReply(kind);
    if (mode !== REOPEN_ALWAYS && mode !== REOPEN_RESOLVED_ONLY) return false;
    if (ticket.statusId == null) return false;

    try {
      const current = await this.statuses.findOne({ where: { id: ticket.statusId } });
      if (!isSolvedStatus(current)) return false;
      if (mode === REOPEN_RESOLVED_ONLY && current?.slug === 'closed') return false;

      const defaults = (await this.statuses.find({ where: { isDefault: true } })).filter(
        (status) => !isSolvedStatus(status),
      );
      const target =
        (await this.statuses.findOne({ where: { slug: 'reopened' } })) ??
        pickDefaultStatus(defaults) ??
        (await this.statuses.findOne({ where: { slug: 'open' } }));
      if (!target || isSolvedStatus(target)) return false;

      await this.tickets.update(ticket.id, { statusId: target.id } as any, causerId);
      return true;
    } catch (error) {
      this.logger.log(
        `Could not reopen ticket #${ticket.id} after an emailed reply: ${(error as Error)?.message}`,
      );
      return false;
    }
  }
}
