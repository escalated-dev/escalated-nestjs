import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import type { UserId } from '../../config/user-id-column';
import { ContactService } from '../contact.service';
import { SettingsService } from '../settings.service';
import { requesterIdForPolicy, resolveGuestPolicy } from '../guest-policy';

/**
 * One person a ticket notification is sent to. Each recipient gets their own
 * message, so the Reply-To can later be bound to who received it.
 */
export interface MailRecipient {
  email: string;
  name: string | null;
  /** The host user, or null for a contact (a guest, known only by email). */
  userId: UserId | null;
  /** Mailed as staff (assignee, follower) rather than as the requester. */
  isAgent: boolean;
}

/** A host user id that names a person: not empty, not the guest placeholder 0. */
export function isHostUser(id: UserId | null | undefined): id is UserId {
  return id != null && String(id) !== '' && String(id) !== '0';
}

export function sameUser(a: UserId | null | undefined, b: UserId | null | undefined): boolean {
  return isHostUser(a) && isHostUser(b) && String(a) === String(b);
}

/**
 * Finds the people a ticket notification goes to. Contacts come from the
 * contacts table; host users from the host's `notifications.resolveUsers`
 * hook, else `ui.resolveUsers`, because Escalated owns no user table.
 */
@Injectable()
export class TicketMailRecipients {
  private readonly logger = new Logger(TicketMailRecipients.name);
  private warnedNoDirectory = false;

  constructor(
    private readonly contacts: ContactService,
    private readonly settings: SettingsService,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  /**
   * Host users as staff recipients, in the order given. Ids without an email
   * address, and repeats, are skipped.
   */
  async agents(ids: Array<UserId | null | undefined>): Promise<MailRecipient[]> {
    const wanted: UserId[] = [];
    for (const id of ids) {
      if (isHostUser(id) && !wanted.some((w) => String(w) === String(id))) wanted.push(id);
    }
    const found = await this.lookup(wanted);
    const recipients: MailRecipient[] = [];
    for (const id of wanted) {
      const user = found.get(String(id));
      if (user) recipients.push({ ...user, userId: id, isAgent: true });
    }
    return recipients;
  }

  /**
   * The ticket's requester: its contact when it has one, else the host user
   * who filed it. The shared guest user of the `guest_user` policy is nobody
   * in particular, so it is never mailed.
   */
  async requester(ticket: {
    contactId?: number | null;
    requesterId?: UserId | null;
  }): Promise<MailRecipient | null> {
    if (ticket.contactId) {
      const contact = await this.contacts.findById(ticket.contactId);
      if (!contact?.email) return null;
      return { email: contact.email, name: contact.name ?? null, userId: null, isAgent: false };
    }
    if (!isHostUser(ticket.requesterId)) return null;
    const policy = await resolveGuestPolicy(this.settings, this.options ?? {});
    if (sameUser(ticket.requesterId, requesterIdForPolicy(policy))) return null;
    const user = (await this.lookup([ticket.requesterId])).get(String(ticket.requesterId));
    return user ? { ...user, userId: ticket.requesterId, isAgent: false } : null;
  }

  private async lookup(
    ids: UserId[],
  ): Promise<Map<string, { email: string; name: string | null }>> {
    const result = new Map<string, { email: string; name: string | null }>();
    if (!ids.length) return result;
    const resolve = this.options?.notifications?.resolveUsers ?? this.options?.ui?.resolveUsers;
    if (!resolve) {
      if (!this.warnedNoDirectory) {
        this.warnedNoDirectory = true;
        this.logger.warn(
          'Ticket notification email skips host users: set notifications.resolveUsers (or ui.resolveUsers) so Escalated can find their email addresses.',
        );
      }
      return result;
    }
    const wanted = new Set(ids.map(String));
    for (const user of (await resolve(ids)) ?? []) {
      if (user?.id == null || !wanted.has(String(user.id))) continue;
      const email = typeof user.email === 'string' ? user.email.trim() : '';
      if (!email) continue;
      result.set(String(user.id), { email, name: user.name || null });
    }
    return result;
  }
}
