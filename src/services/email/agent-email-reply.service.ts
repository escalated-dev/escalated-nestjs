import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { Repository } from 'typeorm';
import { AccessControlService } from '../../access/access-control.service';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { TicketAccess } from '../../config/ticket-access';
import { userKeyType, type UserId } from '../../config/user-id-column';
import { Ticket } from '../../entities/ticket.entity';
import { routeUrl } from '../../ui/routes';
import { uiEnabled } from '../../ui/ui-options';
import { ReplyService } from '../reply.service';
import { AgentReplyAddresses } from './agent-reply-addresses.service';
import { EmailService } from './email.service';
import { InboundEmailSettings } from './inbound-email-settings';
import {
  fromDomain,
  isAutoReply,
  recipientAddresses,
  type ParsedInboundEmail,
} from './inbound-parser.interface';
import { InboundReplyReopener } from './inbound-reply-reopener.service';
import { isAgentReplyTo, verifyAgentReplyTo } from './message-id';
import { htmlToText, stripQuotedHtml, stripQuotedText } from './quoted-reply';
import {
  RESULT_NOT_CONFIGURED,
  RESULT_PASS,
  evaluateSenderAuthentication,
} from './sender-authentication';
import { TicketMailRecipients } from './ticket-mail-recipients.service';

/*
 * Why an agent's emailed reply was refused. Stored on the inbound email
 * (outcome "rejected", the code in `error`). The first two never send a
 * notice: the address was forged or names nobody, so there is no one
 * trustworthy to tell. Same codes as every Escalated backend.
 */
export const REJECT_INVALID_ADDRESS = 'invalid_address';
export const REJECT_UNKNOWN_USER = 'unknown_user';
export const REJECT_TICKET_NOT_FOUND = 'ticket_not_found';
export const REJECT_SENDER_MISMATCH = 'sender_mismatch';
export const REJECT_NO_ACCESS = 'no_access';
export const REJECT_DOMAIN_NOT_ALLOWED = 'domain_not_allowed';
export const REJECT_NOT_AUTHENTICATED = 'not_authenticated';
/** Header-based sender results, but no trusted authserv-id configured. */
export const REJECT_AUTHENTICATION_NOT_CONFIGURED = 'authentication_not_configured';
export const REJECT_EMPTY_BODY = 'empty_body';

const SILENT_REJECTIONS = [REJECT_INVALID_ADDRESS, REJECT_UNKNOWN_USER];

/** Rejection notices one staff member can receive per hour. */
export const REJECTION_NOTICES_PER_HOUR = 3;
const HOUR_MS = 60 * 60 * 1000;

/** First line that turns an agent's emailed reply into an internal note. */
export const NOTE_COMMAND = '#note';

export interface AgentReplyResult {
  outcome: 'reply_added' | 'rejected' | 'ignored' | 'error';
  matchedTicketId?: number;
  createdReplyId?: number;
  /** For `rejected`: one of the REJECT_* codes. */
  reason?: string;
  error?: string;
}

/**
 * The text of an agent's emailed reply, with a leading "#note" line taken off.
 * The first non-empty line must be exactly "#note" (any case).
 */
export function extractNoteCommand(text: string): { body: string; isNote: boolean } {
  const lines = text.split(/\r\n|\r|\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (line === '') continue;
    if (line.toLowerCase() !== NOTE_COMMAND) return { body: text, isNote: false };
    lines.splice(index, 1);
    return { body: lines.join('\n').trim(), isNote: true };
  }
  return { body: text, isNote: false };
}

/**
 * Agent reply by email: a message sent to a staff member's own Reply-To
 * (reply+{ticket}.a{user}.{mac}@domain) posts on the ticket as them, or is
 * rejected. It never opens a ticket. A port of escalated-laravel's
 * InboundEmailService::processAgentReply; docs/agent-email-replies.md.
 *
 * Identity comes from the signed address alone. Every one of these must hold,
 * in this order, or the message is rejected with the reason shown:
 *
 *   1. the address MAC verifies                  invalid_address (no notice)
 *   2. the user it names exists                  unknown_user (no notice)
 *   3. the ticket it names exists                ticket_not_found
 *   4. From equals the user's stored email       sender_mismatch
 *   5. the user is staff and may reply to the
 *      ticket (department / account scoping,
 *      role permissions)                         no_access
 *   6. From's domain is allowed, when a list is
 *      set (agent_replies_allowed_domains)       domain_not_allowed
 *   7. sender authentication passes, when
 *      agent_replies_require_authentication      not_authenticated, or
 *      (header results with no trusted
 *      authserv-id configured)                   authentication_not_configured
 *   8. text is left after cutting quoted history empty_body
 *
 * A first line of exactly "#note" makes it an internal note.
 */
@Injectable()
export class AgentEmailReplyService {
  private readonly logger = new Logger(AgentEmailReplyService.name);
  /** Per-process notice counters, when the host gives no shared store. */
  private readonly notices = new Map<string, number[]>();

  constructor(
    private readonly settings: InboundEmailSettings,
    private readonly addresses: AgentReplyAddresses,
    private readonly recipients: TicketMailRecipients,
    private readonly replies: ReplyService,
    private readonly reopener: InboundReplyReopener,
    private readonly email: EmailService,
    @InjectRepository(Ticket) private readonly tickets: Repository<Ticket>,
    @Optional() private readonly access?: TicketAccess,
    @Optional() private readonly accessControl?: AccessControlService,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  /**
   * The agent Reply-To this message was sent to, if any. Only looked for
   * while agent replies are on; otherwise such a message takes today's path.
   * The shape is enough to claim the message: whether the MAC is valid is
   * decided in process(), so a forged address is rejected rather than opening
   * a ticket.
   */
  async agentAddress(parsed: ParsedInboundEmail): Promise<string | null> {
    if (!(await this.settings.agentRepliesEnabled())) return null;
    return recipientAddresses(parsed).find((address) => isAgentReplyTo(address)) ?? null;
  }

  async process(parsed: ParsedInboundEmail, address: string): Promise<AgentReplyResult> {
    // An out-of-office from a staff member is dropped, with no notice loop.
    if (isAutoReply(parsed)) {
      this.logger.log('Ignored an automatic reply sent to an agent reply address.');
      return { outcome: 'ignored' };
    }

    const verified = verifyAgentReplyTo(address, this.settings.replySecret());
    if (!verified) return this.reject(REJECT_INVALID_ADDRESS);
    const { ticketId } = verified;
    // As the host stores it: a number for integer keys.
    const userId: UserId =
      userKeyType() === 'int' && /^\d{1,15}$/.test(verified.userId)
        ? Number(verified.userId)
        : verified.userId;

    const [agent] = await this.recipients.agents([userId]);
    if (!agent) return this.reject(REJECT_UNKNOWN_USER, { ticketId });

    const ticket = await this.findTicket(ticketId);
    if (!ticket) return this.reject(REJECT_TICKET_NOT_FOUND, { ticketId, agent });

    const storedEmail = agent.email.trim().toLowerCase();
    if (!storedEmail || (parsed.from ?? '').trim().toLowerCase() !== storedEmail) {
      return this.reject(REJECT_SENDER_MISMATCH, { ticketId, agent, ticket });
    }

    if (!(await this.mayReply(userId, ticket, 'reply.create'))) {
      return this.reject(REJECT_NO_ACCESS, { ticketId, agent, ticket });
    }

    const allowed = await this.settings.agentRepliesAllowedDomains();
    if (allowed.length && !allowed.includes(fromDomain(parsed))) {
      return this.reject(REJECT_DOMAIN_NOT_ALLOWED, { ticketId, agent, ticket });
    }

    if (await this.settings.agentRepliesRequireAuthentication()) {
      const verdict = evaluateSenderAuthentication(
        parsed.authentication,
        fromDomain(parsed),
        await this.settings.trustedAuthservIds(),
      );
      if (verdict !== RESULT_PASS) {
        return this.reject(
          verdict === RESULT_NOT_CONFIGURED
            ? REJECT_AUTHENTICATION_NOT_CONFIGURED
            : REJECT_NOT_AUTHENTICATED,
          { ticketId, agent, ticket },
        );
      }
    }

    const { body, isNote } = this.replyBody(parsed);
    if (body.trim() === '') return this.reject(REJECT_EMPTY_BODY, { ticketId, agent, ticket });
    if (isNote && !(await this.mayReply(userId, ticket, 'reply.create_internal'))) {
      return this.reject(REJECT_NO_ACCESS, { ticketId, agent, ticket });
    }

    try {
      // Through ReplyService, so the reply events fire and the customer is
      // mailed exactly as for a reply typed in the app. A note mails nobody.
      const reply = await this.replies.create(
        ticket.id,
        isNote ? { body, type: 'note', isInternal: true } : { body, type: 'reply' },
        userId,
      );
      if (!isNote) await this.reopener.afterReply(ticket, 'agent', userId);
      this.logger.log(
        `Agent email reply posted on ticket #${ticket.id} (reply #${reply.id}${isNote ? ', internal note' : ''}).`,
      );
      return { outcome: 'reply_added', matchedTicketId: ticket.id, createdReplyId: reply.id };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Agent email reply on ticket #${ticket.id} failed: ${message}`);
      return { outcome: 'error', matchedTicketId: ticket.id, error: message };
    }
  }

  /** The ticket, read without any request's visibility scope. */
  private async findTicket(id: number): Promise<Ticket | null> {
    const find = () => this.tickets.findOne({ where: { id } });
    return this.access ? this.access.withActor(null, find) : find();
  }

  /**
   * Staff (ticketAccess.resolveUser says agent or admin), allowed to see the
   * ticket under department and account scoping, and, with roles &
   * permissions on, granted `permission`.
   */
  private async mayReply(userId: UserId, ticket: Ticket, permission: string): Promise<boolean> {
    const actor = await this.addresses.staffActor(userId);
    if (!actor || !this.access) return false;
    try {
      if (!(await this.access.allows(actor, ticket))) return false;
      return this.accessControl ? await this.accessControl.allows(actor.id, permission) : true;
    } catch (error) {
      this.logger.warn(
        `Could not check access for user ${String(userId)}: ${(error as Error)?.message}`,
      );
      return false;
    }
  }

  /** The text to post, with quoted history cut, and whether it is a note. */
  private replyBody(parsed: ParsedInboundEmail): { body: string; isNote: boolean } {
    if (parsed.textBody && parsed.textBody.trim() !== '') {
      return extractNoteCommand(stripQuotedText(parsed.textBody, false));
    }
    if (parsed.htmlBody && parsed.htmlBody.trim() !== '') {
      // Inbound replies are stored as text, so an HTML-only reply is cut and
      // then turned into text.
      return extractNoteCommand(htmlToText(stripQuotedHtml(parsed.htmlBody, false)));
    }
    return { body: '', isNote: false };
  }

  /**
   * Log a rejection and tell the staff member at their stored address
   * (rate-limited), unless the reason is one that sends no notice or notices
   * are turned off.
   */
  private async reject(
    reason: string,
    context: {
      ticketId?: number;
      agent?: { email: string; userId: unknown };
      ticket?: Ticket;
    } = {},
  ): Promise<AgentReplyResult> {
    const { ticketId, agent, ticket } = context;
    this.logger.warn(
      `Agent email reply rejected (${reason})` +
        (ticketId ? ` for ticket #${ticketId}` : '') +
        (agent ? ` from user ${String(agent.userId)}` : '') +
        '.',
    );
    const result: AgentReplyResult = {
      outcome: 'rejected',
      reason,
      matchedTicketId: ticket?.id,
      error: reason,
    };

    if (!agent || SILENT_REJECTIONS.includes(reason)) return result;
    try {
      if (!(await this.settings.agentRepliesNotifyOnRejection())) return result;
      const to = agent.email.trim();
      if (!to) return result;
      // A loop of rejections (a misconfigured forwarder, say) sends at most a
      // few notices an hour per person.
      if (!(await this.noticeAllowed(String(agent.userId)))) {
        this.logger.log(`Rejection notice to user ${String(agent.userId)} rate-limited.`);
        return result;
      }
      await this.email.sendAgentReplyRejected({
        to,
        reference: ticket?.referenceNumber ?? `#${ticketId ?? '?'}`,
        reason,
        url: ticket && reason !== REJECT_NO_ACCESS ? await this.ticketUrl(ticket, agent) : null,
      });
    } catch (error) {
      this.logger.warn(`Rejection notice failed: ${(error as Error)?.message}`);
    }
    return result;
  }

  private async noticeAllowed(userId: string): Promise<boolean> {
    const key = `escalated:agent-reply-rejected:${userId}`;
    const storage: ThrottlerStorage | undefined = this.options?.guestRateLimit?.storage;
    if (storage) {
      const { isBlocked } = await storage.increment(
        key,
        HOUR_MS,
        REJECTION_NOTICES_PER_HOUR,
        HOUR_MS,
        'escalated-agent-reply-notice',
      );
      return !isBlocked;
    }
    const now = Date.now();
    const recent = (this.notices.get(key) ?? []).filter((at) => now - at < HOUR_MS);
    if (recent.length >= REJECTION_NOTICES_PER_HOUR) {
      this.notices.set(key, recent);
      return false;
    }
    recent.push(now);
    this.notices.set(key, recent);
    return true;
  }

  /** The agent ticket screen, as the notification mail links it. */
  private async ticketUrl(
    ticket: Ticket,
    agent: { email: string; userId: unknown },
  ): Promise<string | null> {
    const hook = this.options?.notifications?.ticketUrl;
    if (hook) {
      return (
        (await hook(
          { id: ticket.id, referenceNumber: ticket.referenceNumber },
          { userId: agent.userId as any, isAgent: true, email: agent.email },
        )) ?? null
      );
    }
    const base = this.options?.appUrl?.replace(/\/+$/, '');
    if (!base || !uiEnabled(this.options)) return null;
    return base + routeUrl('escalated.agent.tickets.show', { ticket: ticket.referenceNumber });
  }
}
