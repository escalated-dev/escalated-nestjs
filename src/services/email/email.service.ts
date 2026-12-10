import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { MailerService } from '@nestjs-modules/mailer';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { buildMessageId, buildReplyTo } from './message-id';
import {
  renderTicketCreated,
  renderReplyPosted,
  renderSignupInvite,
  renderTicketNotification,
  type RenderedEmail,
  type TicketNotificationKind,
} from './email-templates';
import type { MailRecipient } from './ticket-mail-recipients.service';

interface SendTicketCreatedInput {
  to: string;
  ticket: { id: number; referenceNumber: string; subject: string; description: string };
  contact: { email: string; name: string | null };
  guestAccessToken: string;
}

interface SendReplyPostedInput {
  to: string;
  ticket: { id: number; referenceNumber: string; subject: string };
  reply: { id: number; body: string };
  contact: { email: string; name: string | null };
  guestAccessToken: string;
}

export interface SendTicketNotificationInput {
  kind: TicketNotificationKind;
  recipient: MailRecipient;
  ticket: {
    id: number;
    referenceNumber: string;
    subject: string;
    description?: string;
    priority?: string;
  };
  /** For `reply`. */
  reply?: {
    id: number;
    body: string;
    isInternal?: boolean;
    fromCustomer?: boolean;
    authorName?: string | null;
  };
  /** For `status_changed`. */
  status?: { from: string | null; to: string };
  url: string | null;
}

interface SendSignupInviteInput {
  to: string;
  ticket: { id: number; referenceNumber: string };
  contact: { email: string; name: string | null; id: number };
}

/**
 * High-level email dispatcher. Renders one of a small set of transactional
 * templates and hands off to MailerService. Sets Message-ID / In-Reply-To /
 * References / X-Escalated-Ticket-Id / Reply-To headers for inbound
 * threading.
 *
 * When the host app has not configured outbound mail (no `options.mail`),
 * every method is a no-op. This keeps the module bootable without a mail
 * transport — a guest will still get a ticket, just no confirmation email.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(
    @Optional() private readonly mailer: MailerService | undefined,
    @Inject(ESCALATED_OPTIONS)
    private readonly options: EscalatedModuleOptions,
  ) {}

  private get mailConfigured(): boolean {
    return !!(this.mailer && this.options.mail);
  }

  /** A mail transport is configured. */
  canSend(): boolean {
    return this.mailConfigured;
  }

  /** The eight-digit code a guest enters to prove they can read `to`. */
  async sendGuestCode(to: string, code: string): Promise<void> {
    const text =
      `Your verification code is ${code}.\n\n` +
      'It expires in 10 minutes. If you did not ask for it, you can ignore this email.\n';
    await this.dispatch(
      to,
      {
        subject: `Your ${this.appName()} verification code`,
        text,
        html: `<p>Your verification code is <strong>${code}</strong>.</p><p>It expires in 10 minutes. If you did not ask for it, you can ignore this email.</p>`,
      } as RenderedEmail,
      {},
    );
  }

  private appName(): string {
    return this.options.appName ?? 'Support';
  }

  private inboundDomain(): string | null {
    return this.options.inbound?.replyDomain ?? null;
  }

  private inboundSecret(): string | null {
    return this.options.inbound?.replySecret ?? null;
  }

  private threadingHeaders(
    ticketId: number,
    replyId: number | null,
    inReplyToMessageId?: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'X-Escalated-Ticket-Id': String(ticketId),
    };
    const domain = this.inboundDomain();
    if (domain) {
      headers['Message-ID'] = buildMessageId(ticketId, replyId, domain);
    }
    if (inReplyToMessageId) {
      headers['In-Reply-To'] = inReplyToMessageId;
      headers['References'] = inReplyToMessageId;
    }
    return headers;
  }

  /**
   * The signed Reply-To for a message about `ticketId`. Every message goes to
   * one recipient, given here so the address can be bound to who received it
   * (an agent's reply by email); today it is the ticket's address for all.
   */
  private replyToFor(ticketId: number, _recipient?: MailRecipient): string | undefined {
    const domain = this.inboundDomain();
    const secret = this.inboundSecret();
    if (!domain || !secret) return undefined;
    return buildReplyTo(ticketId, secret, domain);
  }

  /** A ticket's contact as a recipient: a guest, known only by email. */
  private contactRecipient(to: string, contact: { name: string | null }): MailRecipient {
    return { email: to, name: contact.name, userId: null, isAgent: false };
  }

  private async dispatch(
    to: string,
    rendered: RenderedEmail,
    headers: Record<string, string>,
    replyTo?: string,
  ): Promise<void> {
    if (!this.mailConfigured || !this.mailer || !this.options.mail) return;
    await this.mailer.sendMail({
      to,
      from: this.options.mail.from,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      headers,
      replyTo,
    });
  }

  async sendTicketCreated(input: SendTicketCreatedInput): Promise<void> {
    if (!this.mailConfigured) return;
    const rendered = renderTicketCreated({
      ticket: input.ticket,
      contact: input.contact,
      appName: this.appName(),
      appUrl: this.options.appUrl,
      guestAccessToken: input.guestAccessToken,
    });
    const headers = this.threadingHeaders(input.ticket.id, null);
    const replyTo = this.replyToFor(
      input.ticket.id,
      this.contactRecipient(input.to, input.contact),
    );
    await this.dispatch(input.to, rendered, headers, replyTo);
  }

  async sendReplyPosted(input: SendReplyPostedInput): Promise<void> {
    if (!this.mailConfigured) return;
    const rendered = renderReplyPosted({
      ticket: input.ticket,
      reply: input.reply,
      contact: input.contact,
      appName: this.appName(),
      appUrl: this.options.appUrl,
      guestAccessToken: input.guestAccessToken,
    });
    const domain = this.inboundDomain();
    const inReplyTo = domain ? buildMessageId(input.ticket.id, null, domain) : undefined;
    const headers = this.threadingHeaders(input.ticket.id, input.reply.id, inReplyTo);
    const replyTo = this.replyToFor(
      input.ticket.id,
      this.contactRecipient(input.to, input.contact),
    );
    await this.dispatch(input.to, rendered, headers, replyTo);
  }

  /**
   * One ticket notification to one recipient, threaded into the ticket's
   * conversation. A new-ticket message is the thread's root (the ticket's
   * Message-ID); a reply carries its own Message-ID; the others only point at
   * the root. All but replies (a person's words) are marked
   * `Auto-Submitted`, as escalated-laravel does, so out-of-office replies do
   * not answer them.
   */
  async sendTicketNotification(input: SendTicketNotificationInput): Promise<void> {
    if (!this.mailConfigured) return;
    const rendered = renderTicketNotification({
      kind: input.kind,
      ticket: input.ticket,
      recipient: input.recipient,
      reply: input.reply,
      status: input.status,
      appName: this.appName(),
      url: input.url,
    });
    const domain = this.inboundDomain();
    const root = domain ? buildMessageId(input.ticket.id, null, domain) : undefined;
    const headers: Record<string, string> = {
      'X-Escalated-Ticket-Id': String(input.ticket.id),
    };
    if (input.kind === 'new_ticket') {
      if (root) headers['Message-ID'] = root;
    } else {
      if (input.kind === 'reply' && input.reply && domain) {
        headers['Message-ID'] = buildMessageId(input.ticket.id, input.reply.id, domain);
      }
      if (root) {
        headers['In-Reply-To'] = root;
        headers['References'] = root;
      }
    }
    if (input.kind !== 'reply') headers['Auto-Submitted'] = 'auto-generated';
    const replyTo = this.replyToFor(input.ticket.id, input.recipient);
    await this.dispatch(input.recipient.email, rendered, headers, replyTo);
  }

  async sendSignupInvite(input: SendSignupInviteInput): Promise<void> {
    if (!this.mailConfigured) return;
    const policy = this.options.guestPolicy;
    if (!policy || policy.mode !== 'prompt_signup' || !policy.signupUrlTemplate) {
      this.logger.debug(
        'signup invite skipped: policy not prompt_signup or no template configured',
      );
      return;
    }
    // Signup token = the ticket's guestAccessToken scoped to the contact's
    // HMAC. The host app verifies and links on account creation.
    const secret = this.inboundSecret() ?? 'escalated-signup';
    const token = buildReplyTo(input.contact.id, secret, 'signup').split('@')[0];
    const signupUrl = policy.signupUrlTemplate.replace('{token}', encodeURIComponent(token));

    const rendered = renderSignupInvite({
      ticket: input.ticket,
      contact: input.contact,
      appName: this.appName(),
      signupUrl,
    });
    const headers = this.threadingHeaders(input.ticket.id, null);
    await this.dispatch(input.to, rendered, headers);
  }
}
