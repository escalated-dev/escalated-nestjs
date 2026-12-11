import { TestingModule } from '@nestjs/testing';
import { MailerService } from '@nestjs-modules/mailer';
import { DataSource } from 'typeorm';
import type { UserId } from '../../src/config/user-id-column';
import { EscalatedSettings, Ticket, TicketFollower, TicketStatus } from '../../src/entities';
import { ContactService } from '../../src/services/contact.service';
import { ReplyService } from '../../src/services/reply.service';
import { TicketService } from '../../src/services/ticket.service';
import { bootEscalatedModule } from './boot-escalated-module';

jest.setTimeout(60000);

/**
 * Ticket notification email through the real module: the services raise the
 * events, the listeners pick the recipients, and each message reaches the
 * mailer on its own. SQLite, with the mailer replaced by a recorder.
 */

const CUSTOMER = 300;
const AGENT = 21;
const OTHER_AGENT = 22;
const FOLLOWER = 23;

const EMAILS: Record<string, string> = {
  [CUSTOMER]: 'customer@example.test',
  [AGENT]: 'agent@example.test',
  [OTHER_AGENT]: 'other@example.test',
  [FOLLOWER]: 'follower@example.test',
};

interface Sent {
  to: string;
  subject: string;
  text: string;
  headers: Record<string, string>;
  replyTo?: string;
}

describe('ticket notification email (booted module)', () => {
  let moduleRef: TestingModule;
  let source: DataSource;
  let tickets: TicketService;
  let replies: ReplyService;
  let contacts: ContactService;
  let sent: Sent[];
  let open: TicketStatus;
  let resolved: TicketStatus;

  beforeAll(async () => {
    sent = [];
    moduleRef = await bootEscalatedModule({
      escalated: {
        mail: { from: 'support@example.test', transport: { host: 'x', port: 25, auth: {} as any } },
        inbound: {
          replyDomain: 'reply.example.test',
          replySecret: 'fixture-signing-secret',
          webhookSecret: 'fixture-webhook-secret',
        },
        appUrl: 'https://app.example.test',
        notifications: {
          resolveUsers: (ids: UserId[]) =>
            ids.filter((id) => EMAILS[String(id)]).map((id) => ({ id, email: EMAILS[String(id)] })),
        },
      },
      configure: (builder) =>
        builder.overrideProvider(MailerService).useValue({
          sendMail: async (mail: Sent) => {
            sent.push(mail);
          },
        }),
    });
    source = moduleRef.get(DataSource);
    await source.initialize();
    await source.synchronize();
    // Binds the @OnEvent listeners, as a host app's bootstrap does.
    await moduleRef.init();
    tickets = moduleRef.get(TicketService);
    replies = moduleRef.get(ReplyService);
    contacts = moduleRef.get(ContactService);
    const statuses = source.getRepository(TicketStatus);
    open = await statuses.save({ name: 'Open', slug: 'open', isDefault: true });
    resolved = await statuses.save({ name: 'Resolved', slug: 'resolved', isClosed: true });
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  beforeEach(async () => {
    sent = [];
    await source.getRepository(EscalatedSettings).clear();
  });

  const turnOn = async () => {
    const settings = source.getRepository(EscalatedSettings);
    await settings.save([
      { key: 'notify_agents_by_email', value: 'true', type: 'boolean', group: 'email' },
      { key: 'notify_requesters_by_email', value: 'true', type: 'boolean', group: 'email' },
    ]);
  };

  /** Listeners run after the service returns; wait for the mail to settle. */
  const settle = async (count: number) => {
    for (let i = 0; i < 50 && sent.length < count; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  };

  const to = () => sent.map((mail) => mail.to).sort();

  it('sends only the mail it always sent while the switches are off', async () => {
    const contact = await contacts.findOrCreateByEmail('guest@example.test', 'Gus');
    const ticket = await tickets.create(
      { subject: 'Broken', description: 'Help', contactId: contact.id, assigneeId: AGENT } as any,
      0,
    );
    await source.getRepository(TicketFollower).save({ ticketId: ticket.id, userId: FOLLOWER });
    await replies.create(ticket.id, { body: 'More detail', type: 'reply' } as any, 0);
    await replies.create(ticket.id, { body: 'On it', type: 'reply' } as any, AGENT);
    await tickets.update(ticket.id, { assigneeId: OTHER_AGENT } as any, AGENT);
    await tickets.update(ticket.id, { statusId: resolved.id } as any, OTHER_AGENT);
    await settle(2);

    // The contact's confirmation and the agent's reply, as before.
    expect(sent.map((mail) => [mail.to, mail.subject])).toEqual([
      ['guest@example.test', expect.stringContaining('We received your request')],
      ['guest@example.test', expect.stringContaining('Re: Broken')],
    ]);
  });

  it('emails agents and the requester about a ticket, one message each', async () => {
    await turnOn();
    const ticket = await tickets.create(
      { subject: 'Broken', description: 'Help', assigneeId: AGENT, statusId: open.id } as any,
      CUSTOMER,
    );
    await settle(2);
    expect(to()).toEqual(['agent@example.test', 'customer@example.test']);
    expect(
      sent.every((mail) => mail.subject === `[${ticket.referenceNumber}] New ticket: Broken`),
    ).toBe(true);

    await source.getRepository(TicketFollower).save({ ticketId: ticket.id, userId: FOLLOWER });

    sent = [];
    await replies.create(ticket.id, { body: 'Any news?', type: 'reply' } as any, CUSTOMER);
    await settle(2);
    expect(to()).toEqual(['agent@example.test', 'follower@example.test']);
    for (const mail of sent) {
      expect(mail.text).toContain('Any news?');
      expect(mail.replyTo).toMatch(
        new RegExp(`^reply\\+${ticket.id}\\.[a-f0-9]{8}@reply\\.example\\.test$`),
      );
      expect(mail.headers['In-Reply-To']).toBe(`<ticket-${ticket.id}@reply.example.test>`);
    }

    sent = [];
    await replies.create(
      ticket.id,
      { body: 'Internal only', type: 'note', isInternal: true } as any,
      AGENT,
    );
    await settle(1);
    // An internal note is emailed to nobody, as in escalated-laravel.
    expect(sent).toEqual([]);

    sent = [];
    await replies.create(ticket.id, { body: 'Fixed it', type: 'reply' } as any, AGENT);
    await settle(2);
    expect(to()).toEqual(['customer@example.test', 'follower@example.test']);

    sent = [];
    await tickets.update(ticket.id, { assigneeId: OTHER_AGENT } as any, AGENT);
    await settle(1);
    expect(to()).toEqual(['other@example.test']);
    expect(sent[0].subject).toContain('Ticket assigned to you');

    sent = [];
    await tickets.update(ticket.id, { statusId: resolved.id } as any, OTHER_AGENT);
    await settle(2);
    expect(to()).toEqual(['customer@example.test', 'follower@example.test']);
    expect(sent.every((mail) => mail.subject.endsWith('Status updated: Resolved'))).toBe(true);
  });

  it('does not change the mail a contact always got when the switches are on', async () => {
    await turnOn();
    const contact = await contacts.findOrCreateByEmail('guest2@example.test', null);
    const ticket = await tickets.create(
      { subject: 'Guest', description: 'Hello', contactId: contact.id } as any,
      0,
    );
    await settle(1);
    expect(to()).toEqual(['guest2@example.test']);
    expect(sent[0].subject).toContain('We received your request');

    sent = [];
    await replies.create(ticket.id, { body: 'Answer', type: 'reply' } as any, AGENT);
    await settle(1);
    expect(to()).toEqual(['guest2@example.test']);
    expect(sent[0].subject).toBe(`[${ticket.referenceNumber}] Re: Guest`);
    expect((await source.getRepository(Ticket).findOneBy({ id: ticket.id }))?.contactId).toBe(
      contact.id,
    );
  });
});
