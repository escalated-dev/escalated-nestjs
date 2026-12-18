import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';
import { TicketAccess } from '../config/ticket-access';
import type { UserId } from '../config/user-id-column';
import { TicketStatus } from '../entities/ticket-status.entity';
import {
  ESCALATED_EVENTS,
  isLiveChatReply,
  TicketAssignedEvent,
  TicketCreatedEvent,
  TicketReplyCreatedEvent,
  TicketStatusChangedEvent,
} from '../events/escalated.events';
import { EmailService, type SendTicketNotificationInput } from '../services/email/email.service';
import type { TicketNotificationKind } from '../services/email/email-templates';
import {
  isHostUser,
  sameUser,
  TicketMailRecipients,
  type MailRecipient,
} from '../services/email/ticket-mail-recipients.service';
import {
  ticketMailSwitches,
  type TicketMailSwitches,
} from '../services/email/ticket-mail-settings';
import { ImportContext } from '../services/import-adapter';
import { SettingsService } from '../services/settings.service';
import { isCustomerSideReply } from '../services/ticket-reads.service';
import { routeUrl } from '../ui/routes';
import { uiEnabled } from '../ui/ui-options';

type EventTicket = {
  id: number;
  referenceNumber: string;
  subject: string;
  description?: string;
  priority?: string;
  channel?: string;
  status?: { slug?: string } | null;
  requesterId?: UserId | null;
  contactId?: number | null;
  assigneeId?: UserId | null;
  guestAccessToken?: string | null;
};

/**
 * Ticket notification email, as escalated-laravel's Send*Notification(s)
 * listeners: agents behind `notify_agents_by_email`, requesters behind
 * `notify_requesters_by_email` (both off by default). The confirmation and
 * agent-reply emails a ticket's contact has always had stay with
 * EmailListener and are not gated.
 *
 * Every recipient gets their own message. Nobody is mailed about their own
 * action, internal notes are mailed to nobody (as in Laravel, where a note
 * raises InternalNoteAdded, which no mail listener hears), and a mail failure
 * never fails the action that raised the event.
 */
@Injectable()
export class TicketMailListener {
  private readonly logger = new Logger(TicketMailListener.name);

  constructor(
    private readonly email: EmailService,
    private readonly recipients: TicketMailRecipients,
    private readonly access: TicketAccess,
    private readonly settings: SettingsService,
    @InjectRepository(TicketStatus) private readonly statuses: Repository<TicketStatus>,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  /**
   * A new ticket: its assignee (when it was created assigned), and a requester
   * who is a host user. A contact's confirmation is EmailListener's.
   */
  @OnEvent(ESCALATED_EVENTS.TICKET_CREATED)
  async onTicketCreated(event: TicketCreatedEvent): Promise<void> {
    const ticket = event.ticket as EventTicket;
    if (ticket?.channel === 'chat') return;
    await this.safely('ticket.created', ticket, async (on) => {
      const to: MailRecipient[] = [];
      if (on.requesters && !ticket.contactId) {
        const requester = await this.recipients.requester(ticket);
        if (requester) to.push(requester);
      }
      if (on.agents && !sameUser(ticket.assigneeId, event.userId)) {
        to.push(...(await this.recipients.agents([ticket.assigneeId])));
      }
      await this.deliver('new_ticket', ticket, to);
    });
  }

  /**
   * A public reply: the assignee and the followers (not the author), and for
   * a reply by someone else a requester who is a host user. A contact
   * requester's copy is EmailListener's. Internal notes send nothing.
   */
  @OnEvent(ESCALATED_EVENTS.TICKET_REPLY_CREATED)
  async onReplyCreated(event: TicketReplyCreatedEvent): Promise<void> {
    const ticket = event.ticket as EventTicket;
    const reply = (event.reply ?? {}) as {
      id: number;
      body: string;
      type?: string;
      isInternal?: boolean;
      userId?: UserId | null;
      authorName?: string | null;
    };
    const type = reply.type ?? 'reply';
    // Notes and system lines are not mail, and a live chat is answered in the chat.
    if (type !== 'reply' || reply.isInternal) return;
    if (isLiveChatReply(event)) return;
    const author = event.userId ?? reply.userId ?? null;

    await this.safely('reply.created', ticket, async (on) => {
      const to: MailRecipient[] = [];
      if (on.requesters && !ticket.contactId && !sameUser(author, ticket.requesterId)) {
        const requester = await this.recipients.requester(ticket);
        if (requester) to.push(requester);
      }
      if (on.agents) {
        const staff: UserId[] = [];
        if (isHostUser(ticket.assigneeId) && !sameUser(author, ticket.assigneeId)) {
          staff.push(ticket.assigneeId);
        }
        for (const follower of event.followerUserIds ?? []) {
          if (
            !sameUser(follower, author) &&
            !sameUser(follower, ticket.requesterId) &&
            !sameUser(follower, ticket.assigneeId)
          ) {
            staff.push(follower);
          }
        }
        to.push(...(await this.recipients.agents(staff)));
      }
      const fromCustomer = isCustomerSideReply({ ...reply, type, userId: author }, ticket);
      await this.deliver('reply', ticket, to, {
        reply: {
          id: reply.id,
          body: reply.body ?? '',
          fromCustomer,
          authorName: fromCustomer ? null : (reply.authorName ?? null),
        },
      });
    });
  }

  /** The newly assigned agent, unless they assigned the ticket to themselves. */
  @OnEvent(ESCALATED_EVENTS.TICKET_ASSIGNED)
  async onTicketAssigned(event: TicketAssignedEvent): Promise<void> {
    const ticket = event.ticket as EventTicket;
    if (sameUser(event.userId, event.newAssigneeId)) return;
    await this.safely('ticket.assigned', ticket, async (on) => {
      if (!on.agents) return;
      await this.deliver('assigned', ticket, await this.recipients.agents([event.newAssigneeId]));
    });
  }

  /**
   * The requester (unless they changed it themselves) and the followers (not
   * the requester, and never the person who changed it). Resolving is a
   * status change, so it is covered here.
   */
  @OnEvent(ESCALATED_EVENTS.TICKET_STATUS_CHANGED)
  async onStatusChanged(event: TicketStatusChangedEvent): Promise<void> {
    const ticket = event.ticket as EventTicket;
    await this.safely('ticket.status_changed', ticket, async (on) => {
      const to: MailRecipient[] = [];
      if (on.requesters) {
        const requester = await this.recipients.requester(ticket);
        if (requester && !sameUser(event.userId, requester.userId)) to.push(requester);
      }
      if (on.agents) {
        const followers = (event.followerUserIds ?? []).filter(
          (follower) =>
            !sameUser(follower, ticket.requesterId) && !sameUser(follower, event.userId),
        );
        to.push(...(await this.recipients.agents(followers)));
      }
      if (!to.length) return;
      await this.deliver('status_changed', ticket, to, {
        status: await this.statusNames(event.previousStatusId, event.newStatusId),
      });
    });
  }

  private async statusNames(
    previousId: number | null | undefined,
    newId: number,
  ): Promise<{ from: string | null; to: string }> {
    const ids = [previousId, newId].filter((id): id is number => id != null);
    const rows = ids.length ? await this.statuses.find({ where: { id: In(ids) } }) : [];
    const name = (id: number | null | undefined) =>
      id == null ? null : (rows.find((row) => row.id === id)?.name ?? null);
    return { from: name(previousId), to: name(newId) ?? 'Updated' };
  }

  /** One message per recipient; an address is mailed once per event. */
  private async deliver(
    kind: TicketNotificationKind,
    ticket: EventTicket,
    to: MailRecipient[],
    extra: Pick<SendTicketNotificationInput, 'reply' | 'status'> = {},
  ): Promise<void> {
    const seen = new Set<string>();
    for (const recipient of to) {
      const address = recipient.email.toLowerCase();
      if (seen.has(address)) continue;
      try {
        if (
          recipient.isAgent &&
          (recipient.userId === null || !(await this.access.allowsAgent(recipient.userId, ticket)))
        )
          continue;
        seen.add(address);
        await this.email.sendTicketNotification({
          kind,
          recipient,
          ticket: {
            id: ticket.id,
            referenceNumber: ticket.referenceNumber,
            subject: ticket.subject,
            description: ticket.description,
            priority: ticket.priority,
            requesterId: ticket.requesterId ?? null,
          },
          url: await this.ticketUrl(ticket, recipient),
          ...extra,
        });
      } catch (err) {
        this.logger.warn(
          `${kind} email to a recipient of ticket #${ticket.id} failed: ${this.message(err)}`,
        );
      }
    }
  }

  /**
   * The host's `notifications.ticketUrl`, else the agent or customer screen
   * under `appUrl` (UI on), else for a contact the guest link EmailListener
   * already sends.
   */
  private async ticketUrl(ticket: EventTicket, recipient: MailRecipient): Promise<string | null> {
    const hook = this.options?.notifications?.ticketUrl;
    if (hook) {
      return (
        (await hook(
          { id: ticket.id, referenceNumber: ticket.referenceNumber },
          { userId: recipient.userId, isAgent: recipient.isAgent, email: recipient.email },
        )) ?? null
      );
    }
    const base = this.options?.appUrl?.replace(/\/+$/, '');
    if (!base) return null;
    if (recipient.userId === null) {
      return ticket.guestAccessToken
        ? `${base}/tickets/${ticket.id}?guest_token=${ticket.guestAccessToken}`
        : null;
    }
    if (!uiEnabled(this.options)) return null;
    const route = recipient.isAgent
      ? 'escalated.agent.tickets.show'
      : 'escalated.customer.tickets.show';
    return base + routeUrl(route, { ticket: ticket.referenceNumber });
  }

  /**
   * Runs `work` with the switches when mail can go out and something is on.
   * Imported history sends nothing.
   */
  private async safely(
    name: string,
    ticket: EventTicket | undefined,
    work: (on: TicketMailSwitches) => Promise<void>,
  ): Promise<void> {
    if (!ticket?.id || !this.email.canSend() || ImportContext.isImporting()) return;
    try {
      const on = await ticketMailSwitches(this.settings, this.options);
      if (!on.agents && !on.requesters) return;
      await work(on);
    } catch (err) {
      this.logger.warn(
        `${name} notification email failed for ticket #${ticket.id}: ${this.message(err)}`,
      );
    }
  }

  private message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
