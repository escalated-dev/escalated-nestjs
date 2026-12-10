import { Injectable, Logger, Optional } from '@nestjs/common';
import { TicketAccess, type TicketActor } from '../../config/ticket-access';
import type { UserId } from '../../config/user-id-column';
import { InboundEmailSettings } from './inbound-email-settings';
import { buildAgentReplyTo } from './message-id';
import { isHostUser, sameUser, type MailRecipient } from './ticket-mail-recipients.service';

/**
 * Who gets an agent Reply-To, and who counts as staff for agent replies by
 * email.
 *
 * Staff are the users `ticketAccess.resolveUser` reports as agents or admins.
 * Escalated owns no users and email arrives without a session, so without
 * that hook nobody is staff (as for the websocket gateway) and agent replies
 * stay off.
 */
@Injectable()
export class AgentReplyAddresses {
  private readonly logger = new Logger(AgentReplyAddresses.name);

  constructor(
    private readonly settings: InboundEmailSettings,
    @Optional() private readonly access?: TicketAccess,
  ) {}

  /** The user as an agent or admin, or null when they are neither (or unknown). */
  async staffActor(userId: UserId): Promise<TicketActor | null> {
    if (!isHostUser(userId) || !this.access?.options?.ticketAccess?.resolveUser) return null;
    try {
      const actor = await this.access.resolveUser(userId);
      return actor && (actor.isAgent || actor.isAdmin) ? actor : null;
    } catch (error) {
      this.logger.warn(`Could not resolve user ${String(userId)}: ${(error as Error)?.message}`);
      return null;
    }
  }

  async isStaff(userId: UserId): Promise<boolean> {
    return (await this.staffActor(userId)) !== null;
  }

  /**
   * The Reply-To bound to this recipient, for a staff member who is not the
   * ticket's requester while agent replies are on; null for anyone else, and
   * for everyone while the option is off (they keep the ticket's address).
   */
  async addressFor(
    ticket: { id: number; requesterId?: UserId | null },
    recipient: MailRecipient | null | undefined,
  ): Promise<string | null> {
    if (!recipient || !isHostUser(recipient.userId)) return null;
    if (sameUser(recipient.userId, ticket.requesterId)) return null;
    if (!(await this.settings.agentRepliesEnabled())) return null;
    if (!(await this.isStaff(recipient.userId))) return null;
    return buildAgentReplyTo(
      ticket.id,
      String(recipient.userId),
      this.settings.replySecret(),
      this.settings.replyDomain(),
    );
  }

  /** Whether notifications start with the "reply above this line" marker. */
  async markerEnabled(): Promise<boolean> {
    return this.settings.replyMarkerEnabled();
  }
}
