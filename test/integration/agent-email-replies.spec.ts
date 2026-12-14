import { readFileSync } from 'fs';
import { join } from 'path';
import { TestingModule } from '@nestjs/testing';
import { MailerService } from '@nestjs-modules/mailer';
import { DataSource } from 'typeorm';
import type { EscalatedModuleOptions } from '../../src/config/escalated.config';
import type { UserId } from '../../src/config/user-id-column';
import { InboundEmailController } from '../../src/controllers/inbound-email.controller';
import {
  AgentProfile,
  Department,
  EscalatedSettings,
  InboundEmail,
  Reply,
  Ticket,
  TicketFollower,
  TicketStatus,
} from '../../src/entities';
import { ContactService } from '../../src/services/contact.service';
import { AgentEmailReplyService } from '../../src/services/email/agent-email-reply.service';
import { buildAgentReplyTo, buildReplyTo } from '../../src/services/email/message-id';
import { ReplyService } from '../../src/services/reply.service';
import { TicketService } from '../../src/services/ticket.service';
import { bootEscalatedModule } from './boot-escalated-module';

jest.setTimeout(60000);

/**
 * Agent replies by email through the real module (SQLite, the mailer replaced
 * by a recorder, Postmark payloads posted to the inbound controller): the
 * Reply-To each notification gets, and what an emailed reply does. Mirrors
 * escalated-laravel's AgentEmailReplyTest, AgentReplyAddressNotificationTest
 * and ReopenOnEmailReplyTest.
 */

const SECRET = 'fixture-signing-secret';
const DOMAIN = 'reply.example.test';
const AGENT = 21;
const OTHER_AGENT = 22;
const FOLLOWER = 23; // a host user who is not staff
const STAFF_REQUESTER = 24;
const FORMER_AGENT = 25; // still has an email address, no longer staff
const CUSTOMER = 300;

const EMAILS: Record<string, string> = {
  [AGENT]: 'dana@example.test',
  [OTHER_AGENT]: 'other@example.test',
  [FOLLOWER]: 'follower@example.test',
  [STAFF_REQUESTER]: 'sam@example.test',
  [FORMER_AGENT]: 'former@example.test',
  [CUSTOMER]: 'customer@example.test',
};
const STAFF = new Set([String(AGENT), String(OTHER_AGENT), String(STAFF_REQUESTER)]);

const fixture = (name: string) =>
  readFileSync(join(__dirname, '../fixtures/email-replies', name), 'utf8');

const TRUSTED_PASS = {
  Name: 'Authentication-Results',
  Value: 'mx.test; dmarc=pass header.from=example.test',
};

interface Sent {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
  replyTo?: string;
}

function options(extra: Partial<EscalatedModuleOptions> = {}): EscalatedModuleOptions {
  return {
    mail: { from: 'support@example.test', transport: { host: 'x', port: 25, auth: {} as any } },
    inbound: { replyDomain: DOMAIN, replySecret: SECRET, webhookSecret: 'webhook-secret' },
    appUrl: 'https://app.example.test',
    notifications: {
      resolveUsers: (ids: UserId[]) =>
        ids.filter((id) => EMAILS[String(id)]).map((id) => ({ id, email: EMAILS[String(id)] })),
      ticketUrl: (ticket) => `https://app.example.test/t/${ticket.referenceNumber}`,
    },
    ticketAccess: {
      resolveUser: (id: UserId) => ({
        id,
        isAgent: STAFF.has(String(id)),
        isAdmin: false,
      }),
    },
    ...extra,
  };
}

async function boot(escalated: EscalatedModuleOptions, sent: () => Sent[]) {
  const moduleRef = await bootEscalatedModule({
    escalated,
    configure: (builder) =>
      builder.overrideProvider(MailerService).useValue({
        sendMail: async (mail: Sent) => {
          sent().push(mail);
        },
      }),
  });
  const source = moduleRef.get(DataSource);
  await source.initialize();
  await source.synchronize();
  await moduleRef.init();
  return { moduleRef, source };
}

describe('agent replies by email (booted module)', () => {
  let moduleRef: TestingModule;
  let source: DataSource;
  let tickets: TicketService;
  let replies: ReplyService;
  let contacts: ContactService;
  let controller: InboundEmailController;
  let sent: Sent[] = [];
  let open: TicketStatus;
  let resolved: TicketStatus;
  let closed: TicketStatus;
  let seq = 0;

  beforeAll(async () => {
    ({ moduleRef, source } = await boot(options(), () => sent));
    tickets = moduleRef.get(TicketService);
    replies = moduleRef.get(ReplyService);
    contacts = moduleRef.get(ContactService);
    controller = moduleRef.get(InboundEmailController);
    const statuses = source.getRepository(TicketStatus);
    open = await statuses.save({ name: 'Open', slug: 'open', isDefault: true });
    resolved = await statuses.save({ name: 'Resolved', slug: 'resolved', isClosed: true });
    closed = await statuses.save({ name: 'Closed', slug: 'closed', isClosed: true });
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  beforeEach(async () => {
    await settle(0);
    sent = [];
    await source.getRepository(EscalatedSettings).clear();
    // The per-process notice limit, so each test starts with none sent.
    (moduleRef.get(AgentEmailReplyService) as any).notices.clear();
  });

  /** Listeners run after the service returns; wait for the mail to settle. */
  async function settle(count: number) {
    for (let i = 0; i < 50 && sent.length < count; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  async function set(values: Record<string, string>) {
    const repo = source.getRepository(EscalatedSettings);
    for (const [key, value] of Object.entries(values)) {
      await repo.upsert({ key, value, type: 'string', group: 'email' }, ['key']);
    }
  }

  /** Agent replies on, with Postmark's header trusted from mx.test. */
  const turnOn = (extra: Record<string, string> = {}) =>
    set({
      agent_replies_enabled: 'true',
      agent_replies_trusted_authserv_ids: 'mx.test',
      ...extra,
    });

  /** A guest's ticket (a contact), assigned to AGENT. */
  async function contactTicket(statusId?: number) {
    const contact = await contacts.findOrCreateByEmail(`guest${++seq}@example.test`, 'Gus');
    const ticket = await tickets.create(
      {
        subject: 'Printer on fire',
        description: 'It smokes.',
        contactId: contact.id,
        assigneeId: AGENT,
      } as any,
      0,
    );
    if (statusId) await source.getRepository(Ticket).update(ticket.id, { statusId });
    await settle(1);
    sent = [];
    return {
      ticket: (await source.getRepository(Ticket).findOneByOrFail({ id: ticket.id }))!,
      contact,
    };
  }

  const agentAddress = (ticketId: number, userId: UserId = AGENT) =>
    buildAgentReplyTo(ticketId, userId, SECRET, DOMAIN)!;

  async function receive(payload: Record<string, unknown>) {
    const result = await controller.receive({
      From: EMAILS[AGENT],
      Subject: 'Re: Printer on fire',
      TextBody: 'The replacement ships Monday.',
      Headers: [TRUSTED_PASS],
      ...payload,
    });
    const row = await source.getRepository(InboundEmail).find({ order: { id: 'DESC' }, take: 1 });
    await settle(0);
    return { result, row: row[0] };
  }

  const repliesOn = (ticketId: number) =>
    source.getRepository(Reply).find({ where: { ticketId }, order: { id: 'ASC' } });
  const ticketCount = () => source.getRepository(Ticket).count();

  describe('outgoing mail', () => {
    async function everyNotification() {
      await set({ notify_agents_by_email: 'true', notify_requesters_by_email: 'true' });
      const contact = await contacts.findOrCreateByEmail(`out${++seq}@example.test`, null);
      const guestTicket = await tickets.create(
        { subject: 'Guest', description: 'Hello', contactId: contact.id, assigneeId: AGENT } as any,
        0,
      );
      const ticket = await tickets.create(
        { subject: 'Broken', description: 'Help', assigneeId: AGENT, statusId: open.id } as any,
        CUSTOMER,
      );
      await source.getRepository(TicketFollower).save([
        { ticketId: ticket.id, userId: FOLLOWER },
        { ticketId: ticket.id, userId: OTHER_AGENT },
      ]);
      await replies.create(guestTicket.id, { body: 'Answer', type: 'reply' } as any, AGENT);
      await replies.create(ticket.id, { body: 'Any news?', type: 'reply' } as any, CUSTOMER);
      await replies.create(ticket.id, { body: 'On it', type: 'reply' } as any, AGENT);
      await tickets.update(ticket.id, { assigneeId: OTHER_AGENT } as any, AGENT);
      await tickets.update(ticket.id, { statusId: resolved.id } as any, CUSTOMER);
      await settle(12);
      return { ticket, guestTicket };
    }

    it('keeps the ticket Reply-To on every notification while the option is off', async () => {
      const { ticket, guestTicket } = await everyNotification();
      expect(sent.length).toBeGreaterThanOrEqual(9);
      for (const mail of sent) {
        const id = mail.subject.includes('Guest') ? guestTicket.id : ticket.id;
        expect(mail.replyTo).toBe(buildReplyTo(id, SECRET, DOMAIN));
        expect(mail.text).not.toContain('Reply above this line');
        expect(mail.text).not.toContain('#note');
      }
    });

    it('gives staff their own Reply-To and the hint while it is on, and nobody else', async () => {
      await turnOn();
      const { ticket, guestTicket } = await everyNotification();
      const staffMail = sent.filter(
        (mail) => mail.to === EMAILS[AGENT] || mail.to === EMAILS[OTHER_AGENT],
      );
      const otherMail = sent.filter((mail) => !staffMail.includes(mail));
      expect(staffMail.length).toBeGreaterThanOrEqual(4);
      expect(otherMail.map((mail) => mail.to)).toEqual(
        expect.arrayContaining([EMAILS[CUSTOMER], EMAILS[FOLLOWER]]),
      );

      for (const mail of staffMail) {
        const id = mail.subject.includes('Guest') ? guestTicket.id : ticket.id;
        const user = mail.to === EMAILS[AGENT] ? AGENT : OTHER_AGENT;
        expect(mail.replyTo).toBe(buildAgentReplyTo(id, user, SECRET, DOMAIN));
        expect(mail.text.startsWith('##- Reply above this line -##')).toBe(true);
        expect(mail.text).toContain('or start with #note for an internal note.');
      }
      for (const mail of otherMail) {
        const id = mail.subject.includes('Guest') ? guestTicket.id : ticket.id;
        expect(mail.replyTo).toBe(buildReplyTo(id, SECRET, DOMAIN));
        expect(mail.text.startsWith('##- Reply above this line -##')).toBe(true);
        expect(mail.text).not.toContain('#note');
      }
    });

    it('keeps the ticket Reply-To for a staff member who is the requester', async () => {
      await turnOn({ notify_requesters_by_email: 'true' });
      const ticket = await tickets.create(
        { subject: 'Mine', description: 'Own ticket', statusId: open.id } as any,
        STAFF_REQUESTER,
      );
      await replies.create(ticket.id, { body: 'Done', type: 'reply' } as any, AGENT);
      await settle(1);
      const mail = sent.find((item) => item.to === EMAILS[STAFF_REQUESTER]);
      expect(mail?.replyTo).toBe(buildReplyTo(ticket.id, SECRET, DOMAIN));
    });
  });

  describe('an emailed reply to the agent address', () => {
    it('posts on the ticket as the agent and emails the customer once, opening no ticket', async () => {
      await turnOn();
      const { ticket, contact } = await contactTicket();
      const before = await ticketCount();

      const { result, row } = await receive({ To: agentAddress(ticket.id) });
      await settle(1);

      expect(result).toEqual({ ok: true, outcome: 'reply_added' });
      expect(await ticketCount()).toBe(before);
      const posted = await repliesOn(ticket.id);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({
        userId: AGENT,
        body: 'The replacement ships Monday.',
        isInternal: false,
      });
      expect(row).toMatchObject({
        outcome: 'reply_added',
        createdReplyId: posted[0].id,
        error: null,
      });
      expect(sent.map((mail) => mail.to)).toEqual([contact.email]);
      expect(sent[0].text).toContain('The replacement ships Monday.');
    });

    it('reuses an ordinary delivery and keeps the same ID from a different sender independent', async () => {
      const before = await ticketCount();
      const payload = {
        To: 'support@example.test',
        From: 'first@example.test',
        Headers: [{ Name: 'Message-ID', Value: '<new-ticket@mail.example>' }],
      };
      const first = await receive(payload);
      expect(first.result.outcome).toBe('ticket_created');
      expect((await receive(payload)).result.outcome).toBe('ticket_created');
      expect(await ticketCount()).toBe(before + 1);
      await receive({ ...payload, From: 'second@example.test' });
      expect(await ticketCount()).toBe(before + 2);
    });

    it('keeps the receipt when a listener fails after the reply insert', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const payload = {
        To: agentAddress(ticket.id),
        Headers: [TRUSTED_PASS, { Name: 'Message-ID', Value: '<interrupted@mail.example>' }],
      };
      const create = replies.create.bind(replies);
      const failure = jest.spyOn(replies, 'create').mockImplementationOnce(async (...args) => {
        await create(...args);
        throw new Error('listener failed after insert');
      });
      try {
        await receive(payload);
      } finally {
        failure.mockRestore();
      }
      await receive(payload);
      expect(await repliesOn(ticket.id)).toHaveLength(1);
    });

    it('routes simultaneous deliveries of the same message only once', async () => {
      await turnOn();
      const { ticket, contact } = await contactTicket();
      const payload = {
        To: agentAddress(ticket.id),
        Headers: [TRUSTED_PASS, { Name: 'Message-ID', Value: '<simultaneous@mail.example>' }],
      };
      await Promise.all([receive(payload), receive(payload)]);
      await settle(1);
      expect(await repliesOn(ticket.id)).toHaveLength(1);
      expect(sent.map((mail) => mail.to)).toEqual([contact.email]);
    });

    it('answers a redelivery of the same message without a second reply or email', async () => {
      await turnOn();
      const { ticket, contact } = await contactTicket();
      const payload = {
        To: agentAddress(ticket.id),
        Headers: [TRUSTED_PASS, { Name: 'Message-ID', Value: '<redelivered-1@mail.example>' }],
      };

      const first = await receive(payload);
      await settle(1);
      const again = await receive(payload);
      await settle(0);

      expect(first.result).toEqual({ ok: true, outcome: 'reply_added' });
      expect(again.result).toEqual({ ok: true, outcome: 'reply_added' });
      expect(await repliesOn(ticket.id)).toHaveLength(1);
      expect(sent.map((mail) => mail.to)).toEqual([contact.email]);
    });

    it('answers a redelivery of a rejected message without a second notice', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const payload = {
        To: agentAddress(ticket.id),
        From: 'x@evil.test',
        Headers: [TRUSTED_PASS, { Name: 'Message-ID', Value: '<redelivered-2@mail.example>' }],
      };

      expect((await receive(payload)).result).toEqual({ ok: true, outcome: 'rejected' });
      expect((await receive(payload)).result).toEqual({ ok: true, outcome: 'rejected' });
      expect(sent.filter((mail) => mail.to === EMAILS[AGENT])).toHaveLength(1);
    });

    it('takes the agent address from Delivered-To or X-Original-To too', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const { result } = await receive({
        To: 'support@example.test',
        Headers: [TRUSTED_PASS, { Name: 'X-Original-To', Value: agentAddress(ticket.id) }],
      });
      expect(result.outcome).toBe('reply_added');
    });

    it("keeps today's behaviour for the same body sent to the ticket address", async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const before = await ticketCount();
      const { result } = await receive({ To: buildReplyTo(ticket.id, SECRET, DOMAIN) });
      expect(result.outcome).toBe('ticket_created');
      expect(await ticketCount()).toBe(before + 1);
      expect(await repliesOn(ticket.id)).toHaveLength(0);
    });

    it('rejects a wrong From and tells the agent at their stored address', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const before = await ticketCount();
      const { result, row } = await receive({
        To: agentAddress(ticket.id),
        From: 'attacker@evil.test',
      });

      expect(result).toEqual({ ok: true, outcome: 'rejected' });
      expect(row).toMatchObject({
        outcome: 'rejected',
        error: 'sender_mismatch',
        matchedTicketId: ticket.id,
      });
      expect(await ticketCount()).toBe(before);
      expect(await repliesOn(ticket.id)).toHaveLength(0);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        to: EMAILS[AGENT],
        subject: `Your reply to ${ticket.referenceNumber} did not post`,
        headers: { 'Auto-Submitted': 'auto-generated' },
      });
      expect(sent[0].replyTo).toBeUndefined();
      expect(sent[0].text).toContain('does not match your account');
      expect(sent[0].text).toContain(
        `View Ticket: https://app.example.test/t/${ticket.referenceNumber}`,
      );
    });

    it('rejects a reply whose DMARC fails', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const { row } = await receive({
        To: agentAddress(ticket.id),
        Headers: [
          { Name: 'Authentication-Results', Value: 'mx.test; dmarc=fail header.from=example.test' },
        ],
      });
      expect(row.error).toBe('not_authenticated');
      expect(sent.map((mail) => mail.to)).toEqual([EMAILS[AGENT]]);
    });

    it('rejects header results until a trusted mail server is set', async () => {
      await turnOn({ agent_replies_trusted_authserv_ids: '' });
      const { ticket } = await contactTicket();
      const { row } = await receive({ To: agentAddress(ticket.id) });
      expect(row.error).toBe('authentication_not_configured');
      expect(sent[0].text).toContain('An administrator needs to finish the setup');
    });

    it('rejects a header from a mail server that is not the trusted one', async () => {
      await turnOn({ agent_replies_trusted_authserv_ids: 'mx.other.test' });
      const { ticket } = await contactTicket();
      const { row } = await receive({ To: agentAddress(ticket.id) });
      expect(row.error).toBe('not_authenticated');
    });

    it('accepts any sender check result when authentication is not required', async () => {
      await turnOn({
        agent_replies_require_authentication: 'false',
        agent_replies_trusted_authserv_ids: '',
      });
      const { ticket } = await contactTicket();
      const { result } = await receive({ To: agentAddress(ticket.id), Headers: [] });
      expect(result.outcome).toBe('reply_added');
    });

    it("rejects a tampered MAC or another user's id with no notice", async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const address = agentAddress(ticket.id);
      const mac = address.split('@')[0].slice(-16);
      const before = await ticketCount();

      for (const to of [
        `reply+${ticket.id}.a${AGENT}.0000000000000000@${DOMAIN}`,
        `reply+${ticket.id}.a${OTHER_AGENT}.${mac}@${DOMAIN}`,
      ]) {
        const { row } = await receive({ To: to });
        expect(row.error).toBe('invalid_address');
      }
      expect(sent).toEqual([]);
      expect(await ticketCount()).toBe(before);
    });

    it('rejects a user it cannot find with no notice', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const { row } = await receive({ To: agentAddress(ticket.id, 999) });
      expect(row.error).toBe('unknown_user');
      expect(sent).toEqual([]);
    });

    it('rejects a ticket that no longer exists', async () => {
      await turnOn();
      const { row } = await receive({ To: agentAddress(987654) });
      expect(row.error).toBe('ticket_not_found');
      expect(sent).toHaveLength(1);
      expect(sent[0].subject).toBe('Your reply to #987654 did not post');
    });

    it('rejects someone who is no longer staff', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const { row } = await receive({
        To: agentAddress(ticket.id, FORMER_AGENT),
        From: EMAILS[FORMER_AGENT],
      });
      expect(row.error).toBe('no_access');
      expect(sent.map((mail) => mail.to)).toEqual([EMAILS[FORMER_AGENT]]);
      // No link to a ticket they cannot open.
      expect(sent[0].text).not.toContain('https://app.example.test/t/');
    });

    it('rejects a sender domain that is not allowed', async () => {
      await turnOn({ agent_replies_allowed_domains: 'example.com, example.org' });
      const { ticket } = await contactTicket();
      const { row } = await receive({ To: agentAddress(ticket.id) });
      expect(row.error).toBe('domain_not_allowed');

      await set({ agent_replies_allowed_domains: 'EXAMPLE.test' });
      const next = await receive({ To: agentAddress(ticket.id) });
      expect(next.row.outcome).toBe('reply_added');
    });

    it('saves only the new text of a reply with quoted history', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      await receive({ To: agentAddress(ticket.id), TextBody: fixture('gmail.txt') });
      await receive({
        To: agentAddress(ticket.id),
        TextBody: '',
        HtmlBody: fixture('outlook.html'),
      });
      const posted = await repliesOn(ticket.id);
      expect(posted.map((reply) => reply.body)).toEqual([
        "I've reset the printer queue. Can you try again and let me know?\n\nDana",
        'The replacement ships Monday.\nDana',
      ]);
    });

    it('rejects a reply with nothing above the quote', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const { row } = await receive({
        To: agentAddress(ticket.id),
        TextBody: '##- Reply above this line -##\n> old text',
      });
      expect(row.error).toBe('empty_body');
    });

    it('saves a reply starting with #note as an internal note and emails no customer', async () => {
      await turnOn();
      const { ticket } = await contactTicket(resolved.id);
      const { row } = await receive({
        To: agentAddress(ticket.id),
        TextBody: '#note\nChecked the logs, nothing there.',
      });
      await settle(1);
      expect(row.outcome).toBe('reply_added');
      const [note] = await repliesOn(ticket.id);
      expect(note).toMatchObject({
        body: 'Checked the logs, nothing there.',
        isInternal: true,
        userId: AGENT,
      });
      expect(sent).toEqual([]);
      // A note never reopens.
      await set({ reopen_on_agent_reply: 'always' });
      await receive({ To: agentAddress(ticket.id), TextBody: '#note\nAgain.' });
      expect((await source.getRepository(Ticket).findOneByOrFail({ id: ticket.id })).statusId).toBe(
        resolved.id,
      );
    });

    it('ignores an out-of-office reply with no notice', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      const before = await ticketCount();
      const { result } = await receive({
        To: agentAddress(ticket.id),
        From: 'someone@else.test',
        Headers: [TRUSTED_PASS, { Name: 'Auto-Submitted', Value: 'auto-replied' }],
      });
      expect(result.outcome).toBe('ignored');
      expect(sent).toEqual([]);
      expect(await ticketCount()).toBe(before);
      expect(await repliesOn(ticket.id)).toHaveLength(0);
    });

    it('sends at most three notices an hour, and none when notices are off', async () => {
      await turnOn();
      const { ticket } = await contactTicket();
      for (let i = 0; i < 4; i++) {
        await receive({ To: agentAddress(ticket.id, OTHER_AGENT), From: 'x@evil.test' });
      }
      expect(sent.filter((mail) => mail.to === EMAILS[OTHER_AGENT])).toHaveLength(3);

      sent = [];
      await set({ agent_replies_notify_on_rejection: 'false' });
      const { row } = await receive({ To: agentAddress(ticket.id), From: 'x@evil.test' });
      expect(row.error).toBe('sender_mismatch');
      expect(sent).toEqual([]);
    });

    it('reserves agent addresses while the option is off', async () => {
      const { ticket } = await contactTicket();
      const before = await ticketCount();
      const { result, row } = await receive({ To: agentAddress(ticket.id) });
      expect(result.outcome).toBe('rejected');
      expect(row.error).toBe('invalid_address');
      expect(await ticketCount()).toBe(before);
      expect(sent).toHaveLength(0);
    });
  });

  describe('reopening', () => {
    const statusAfter = async (
      kind: 'agent' | 'requester',
      mode: string | null,
      start: 'resolved' | 'closed',
    ) => {
      await turnOn(mode ? { [`reopen_on_${kind}_reply`]: mode } : {});
      const { ticket, contact } = await contactTicket(
        start === 'resolved' ? resolved.id : closed.id,
      );
      if (kind === 'agent') {
        await receive({ To: agentAddress(ticket.id) });
      } else {
        await receive({
          To: buildReplyTo(ticket.id, SECRET, DOMAIN),
          From: contact.email,
          TextBody: 'Still broken.',
        });
      }
      expect((await repliesOn(ticket.id)).length).toBe(1);
      const after = await source.getRepository(Ticket).findOneByOrFail({ id: ticket.id });
      return after.statusId === open.id ? 'reopened' : 'unchanged';
    };

    it.each([
      ['agent', 'always', 'resolved', 'reopened'],
      ['agent', 'always', 'closed', 'reopened'],
      ['agent', 'resolved_only', 'resolved', 'reopened'],
      ['agent', 'resolved_only', 'closed', 'unchanged'],
      ['agent', 'never', 'resolved', 'unchanged'],
      ['agent', 'never', 'closed', 'unchanged'],
      ['requester', 'always', 'resolved', 'reopened'],
      ['requester', 'always', 'closed', 'reopened'],
      ['requester', 'resolved_only', 'resolved', 'reopened'],
      ['requester', 'resolved_only', 'closed', 'unchanged'],
      ['requester', 'never', 'resolved', 'unchanged'],
      ['requester', 'never', 'closed', 'unchanged'],
    ] as const)('%s reply, %s, %s ticket: %s', async (kind, mode, start, expected) => {
      expect(await statusAfter(kind, mode, start)).toBe(expected);
    });

    it.each([['agent'], ['requester']] as const)(
      'leaves the status alone by default (%s reply), as before',
      async (kind) => {
        expect(await statusAfter(kind, null, 'resolved')).toBe('unchanged');
      },
    );
  });

  describe('quoted history in requester replies', () => {
    it('is kept by default and cut when the option is on', async () => {
      const { ticket, contact } = await contactTicket();
      const send = () =>
        receive({
          To: buildReplyTo(ticket.id, SECRET, DOMAIN),
          From: contact.email,
          TextBody: fixture('apple-macos.txt'),
        });
      await send();
      await set({ strip_quoted_requester_replies: 'true' });
      await send();
      const [whole, cut] = await repliesOn(ticket.id);
      expect(whole.body).toBe(fixture('apple-macos.txt'));
      expect(cut.body).toBe("Will do, I'll send the label today.");
    });
  });
});

describe('agent replies by email with options and department visibility', () => {
  let moduleRef: TestingModule;
  let source: DataSource;
  let controller: InboundEmailController;
  const sent: Sent[] = [];

  beforeAll(async () => {
    ({ moduleRef, source } = await boot(
      options({
        visibility: 'department',
        inbound: {
          replyDomain: DOMAIN,
          replySecret: SECRET,
          webhookSecret: 'webhook-secret',
          agentReplies: { enabled: true, requireAuthentication: false },
          reopenOnReply: { agent: 'always' },
        },
      }),
      () => sent,
    ));
    controller = moduleRef.get(InboundEmailController);
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('turns the option on from the module options, and a saved setting wins', async () => {
    const statuses = source.getRepository(TicketStatus);
    const open = await statuses.save({ name: 'Open', slug: 'open', isDefault: true });
    const resolved = await statuses.save({ name: 'Resolved', slug: 'resolved', isClosed: true });
    const departments = source.getRepository(Department);
    const mine = await departments.save({ name: 'Mine', slug: 'mine', isActive: true });
    const theirs = await departments.save({ name: 'Theirs', slug: 'theirs', isActive: true });
    await source.getRepository(AgentProfile).save({ userId: AGENT, departments: [mine] } as any);
    const repo = source.getRepository(Ticket);
    const visible = await repo.save({
      referenceNumber: 'DEP-1',
      subject: 'Visible',
      description: 'x',
      priority: 'low',
      channel: 'email',
      requesterId: CUSTOMER,
      departmentId: mine.id,
      statusId: resolved.id,
    } as Partial<Ticket>);
    const hidden = await repo.save({
      referenceNumber: 'DEP-2',
      subject: 'Hidden',
      description: 'x',
      priority: 'low',
      channel: 'email',
      requesterId: CUSTOMER,
      departmentId: theirs.id,
      statusId: open.id,
    } as Partial<Ticket>);

    const send = async (ticketId: number) => {
      await controller.receive({
        From: EMAILS[AGENT],
        To: buildAgentReplyTo(ticketId, AGENT, SECRET, DOMAIN),
        Subject: 'Re',
        TextBody: 'From my mailbox.',
      });
      const [row] = await source
        .getRepository(InboundEmail)
        .find({ order: { id: 'DESC' }, take: 1 });
      return row;
    };

    expect((await send(visible.id)).outcome).toBe('reply_added');
    // reopenOnReply.agent: 'always' from the module options.
    expect((await repo.findOneByOrFail({ id: visible.id })).statusId).toBe(open.id);
    expect((await send(hidden.id)).error).toBe('no_access');

    await source
      .getRepository(EscalatedSettings)
      .save({ key: 'agent_replies_enabled', value: 'false', type: 'boolean', group: 'email' });
    expect(await send(visible.id)).toMatchObject({ outcome: 'rejected', error: 'invalid_address' });
  });
});
