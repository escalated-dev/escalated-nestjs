import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MailerService } from '@nestjs-modules/mailer';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../src/config/escalated.config';
import { TicketAccess } from '../../src/config/ticket-access';
import type { UserId } from '../../src/config/user-id-column';
import { TicketStatus } from '../../src/entities/ticket-status.entity';
import {
  TicketAssignedEvent,
  TicketCreatedEvent,
  TicketReplyCreatedEvent,
  TicketStatusChangedEvent,
} from '../../src/events/escalated.events';
import { TicketMailListener } from '../../src/listeners/ticket-mail.listener';
import { ContactService } from '../../src/services/contact.service';
import { EmailService } from '../../src/services/email/email.service';
import { verifyReplyTo } from '../../src/services/email/message-id';
import { TicketMailRecipients } from '../../src/services/email/ticket-mail-recipients.service';
import { ImportContext } from '../../src/services/import-adapter';
import { SettingsService } from '../../src/services/settings.service';

const REQUESTER = 300;
const ASSIGNEE = 21;
const OTHER_AGENT = 22;
const FOLLOWER = 23;

const USERS: Record<string, { name: string; email: string }> = {
  [REQUESTER]: { name: 'Rita Requester', email: 'rita@customer.test' },
  [ASSIGNEE]: { name: 'Ann Assignee', email: 'ann@support.test' },
  [OTHER_AGENT]: { name: 'Otto Other', email: 'otto@support.test' },
  [FOLLOWER]: { name: 'Fay Follower', email: 'fay@support.test' },
};

const SECRET = 'fixture-signing-secret';

interface Sent {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
  replyTo?: string;
}

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    referenceNumber: 'TK-7',
    subject: 'Printer on fire',
    description: 'It is smoking.',
    priority: 'high',
    channel: 'web',
    status: { slug: 'open' },
    requesterId: REQUESTER,
    contactId: null,
    assigneeId: ASSIGNEE,
    guestAccessToken: 'guest-token',
    ...overrides,
  };
}

describe('TicketMailListener', () => {
  let listener: TicketMailListener;
  let sent: Sent[];
  let stored: Map<string, string>;
  const allowsAgent = jest.fn(async (_id: UserId, _ticket: { id: number }) => true);

  async function build(
    options: EscalatedModuleOptions = {},
    { switches = { agents: true, requesters: true } } = {},
  ) {
    sent = [];
    stored = new Map();
    if (switches.agents) stored.set('notify_agents_by_email', 'true');
    if (switches.requesters) stored.set('notify_requesters_by_email', 'true');
    const merged: EscalatedModuleOptions = {
      mail: { from: 'support@example.test', transport: { host: 'x', port: 25, auth: {} as any } },
      inbound: { replyDomain: 'reply.example.test', replySecret: SECRET, webhookSecret: 'w' },
      appName: 'Helpdesk',
      appUrl: 'https://app.example.test/',
      ui: {
        enabled: true,
        resolveUsers: (ids: UserId[]) =>
          ids.filter((id) => USERS[String(id)]).map((id) => ({ id, ...USERS[String(id)] })),
      },
      ...options,
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        TicketMailListener,
        TicketMailRecipients,
        EmailService,
        { provide: ESCALATED_OPTIONS, useValue: merged },
        {
          provide: TicketAccess,
          useValue: {
            allowsAgent: (id: UserId, ticket: { id: number }) =>
              merged.visibility !== 'department' || allowsAgent(id, ticket),
          },
        },
        {
          provide: MailerService,
          useValue: { sendMail: jest.fn(async (mail: Sent) => void sent.push(mail)) },
        },
        {
          provide: SettingsService,
          useValue: {
            get: jest.fn(async (key: string) => stored.get(key) ?? null),
            getTyped: jest.fn(async (_key: string, fallback: unknown) => fallback),
          },
        },
        {
          provide: ContactService,
          useValue: {
            findById: jest.fn(async (id: number) =>
              id === 42 ? { id: 42, email: 'guest@customer.test', name: 'Gus Guest' } : null,
            ),
          },
        },
        {
          provide: getRepositoryToken(TicketStatus),
          useValue: {
            find: jest.fn(async () => [
              { id: 1, name: 'Open' },
              { id: 2, name: 'Resolved' },
            ]),
          },
        },
      ],
    }).compile();
    listener = moduleRef.get(TicketMailListener);
  }

  const recipients = () => sent.map((mail) => mail.to);

  /** Every message goes to one address, threads into the ticket, and carries the signed Reply-To. */
  function expectThreaded(mail: Sent, ticketId = 7) {
    expect(typeof mail.to).toBe('string');
    expect(mail.to).not.toContain(',');
    expect(mail.headers['X-Escalated-Ticket-Id']).toBe(String(ticketId));
    expect(mail.replyTo).toMatch(
      new RegExp(`^reply\\+${ticketId}\\.[a-f0-9]{8}@reply\\.example\\.test$`),
    );
    expect(verifyReplyTo(mail.replyTo!, SECRET)).toEqual({ ok: true, ticketId });
  }

  it('applies staff visibility to every ticket email and keeps requester mail', async () => {
    await build({ visibility: 'department' });
    allowsAgent.mockImplementation(async (id) => id === OTHER_AGENT);
    const record = ticket();
    await listener.onTicketCreated(new TicketCreatedEvent(record, REQUESTER));
    await listener.onReplyCreated(
      new TicketReplyCreatedEvent(
        { id: 1, body: 'Update', type: 'reply', userId: REQUESTER },
        record,
        REQUESTER,
        [FOLLOWER, OTHER_AGENT],
      ),
    );
    await listener.onTicketAssigned(new TicketAssignedEvent(record, null, ASSIGNEE, REQUESTER));
    await listener.onStatusChanged(
      new TicketStatusChangedEvent(record, 1, 2, ASSIGNEE, [FOLLOWER]),
    );
    expect(recipients()).toEqual([
      USERS[REQUESTER].email,
      USERS[OTHER_AGENT].email,
      USERS[REQUESTER].email,
    ]);
    expect(allowsAgent).toHaveBeenCalledWith(ASSIGNEE, record);
    expect(allowsAgent).toHaveBeenCalledWith(FOLLOWER, record);
  });

  describe('switched off (the default)', () => {
    beforeEach(() => build({}, { switches: { agents: false, requesters: false } }));

    it('sends nothing new for any event', async () => {
      await listener.onTicketCreated(new TicketCreatedEvent(ticket(), REQUESTER));
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(
          { id: 1, body: 'hi', type: 'reply', userId: REQUESTER },
          ticket(),
          REQUESTER,
          [FOLLOWER],
        ),
      );
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, 1));
      await listener.onStatusChanged(
        new TicketStatusChangedEvent(ticket(), 1, 2, ASSIGNEE, [FOLLOWER]),
      );
      expect(sent).toEqual([]);
    });

    it('follows the module option when no admin setting is stored', async () => {
      await build(
        { notifications: { agentsByEmail: true } },
        { switches: { agents: false, requesters: false } },
      );
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, 1));
      expect(recipients()).toEqual(['ann@support.test']);
    });

    it('lets a stored admin setting turn off what the module option turned on', async () => {
      await build(
        { notifications: { agentsByEmail: true, requestersByEmail: true } },
        { switches: { agents: false, requesters: false } },
      );
      stored.set('notify_agents_by_email', 'false');
      stored.set('notify_requesters_by_email', '0');
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, 1));
      await listener.onStatusChanged(new TicketStatusChangedEvent(ticket(), 1, 2, ASSIGNEE));
      expect(sent).toEqual([]);
    });
  });

  describe('new ticket', () => {
    beforeEach(() => build());

    it('mails the assignee and a host-user requester, one message each, as the thread root', async () => {
      await listener.onTicketCreated(new TicketCreatedEvent(ticket(), REQUESTER));

      expect(recipients()).toEqual(['rita@customer.test', 'ann@support.test']);
      for (const mail of sent) {
        expectThreaded(mail);
        expect(mail.headers['Message-ID']).toBe('<ticket-7@reply.example.test>');
        expect(mail.headers['In-Reply-To']).toBeUndefined();
        expect(mail.headers['Auto-Submitted']).toBe('auto-generated');
        expect(mail.subject).toBe('[TK-7] New ticket: Printer on fire');
        expect(mail.text).toContain('It is smoking.');
      }
      const [requester, agent] = sent;
      expect(agent.text).toContain('A new support ticket has been created.');
      expect(agent.text).toContain('https://app.example.test/escalated/agent/tickets/TK-7');
      expect(requester.text).toContain('https://app.example.test/escalated/customer/tickets/TK-7');
      expect(requester.text).not.toContain('/agent/');
    });

    it("leaves a contact's confirmation to EmailListener", async () => {
      await listener.onTicketCreated(
        new TicketCreatedEvent(ticket({ contactId: 42, requesterId: 0 }), 0),
      );
      expect(recipients()).toEqual(['ann@support.test']);
    });

    it('does not mail an agent who created the ticket assigned to themselves', async () => {
      await listener.onTicketCreated(new TicketCreatedEvent(ticket(), ASSIGNEE));
      expect(recipients()).toEqual(['rita@customer.test']);
    });

    it('mails nobody while an import runs', async () => {
      await ImportContext.suppress(() =>
        listener.onTicketCreated(new TicketCreatedEvent(ticket(), REQUESTER)),
      );
      expect(sent).toEqual([]);
    });

    it('never mails the shared guest user of the guest_user policy', async () => {
      await build({ guestPolicy: { mode: 'guest_user', guestUserId: REQUESTER } });
      await listener.onTicketCreated(new TicketCreatedEvent(ticket({ assigneeId: null }), 0));
      expect(sent).toEqual([]);
    });
  });

  describe('reply', () => {
    beforeEach(() => build());

    const reply = (overrides: Record<string, unknown> = {}) => ({
      id: 9,
      body: 'Still burning, please help',
      type: 'reply',
      isInternal: false,
      ...overrides,
    });

    it("mails the customer's reply to the assignee and followers, not back to the customer", async () => {
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(reply({ userId: REQUESTER }), ticket(), REQUESTER, [
          FOLLOWER,
          ASSIGNEE,
        ]),
      );

      expect(recipients()).toEqual(['ann@support.test', 'fay@support.test']);
      for (const mail of sent) {
        expectThreaded(mail);
        expect(mail.headers['Message-ID']).toBe('<ticket-7-reply-9@reply.example.test>');
        expect(mail.headers['In-Reply-To']).toBe('<ticket-7@reply.example.test>');
        expect(mail.headers['References']).toBe('<ticket-7@reply.example.test>');
        expect(mail.headers['Auto-Submitted']).toBeUndefined();
        expect(mail.subject).toBe('[TK-7] Re: Printer on fire');
        expect(mail.text).toContain('The customer replied to the ticket.');
        expect(mail.text).toContain('Still burning, please help');
        expect(mail.html).toContain('Still burning, please help');
        expect(mail.text).toContain('https://app.example.test/escalated/agent/tickets/TK-7');
      }
    });

    it('mails a customer reply on an unassigned ticket to the followers only', async () => {
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(reply(), ticket({ assigneeId: null }), REQUESTER, [FOLLOWER]),
      );
      expect(recipients()).toEqual(['fay@support.test']);
    });

    it("mails another agent's public reply to the requester and assignee, not its author", async () => {
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(
          reply({ userId: OTHER_AGENT, authorName: 'Otto' }),
          ticket(),
          OTHER_AGENT,
          [FOLLOWER],
        ),
      );
      expect(recipients()).toEqual(['rita@customer.test', 'ann@support.test', 'fay@support.test']);
      expect(sent[0].text).toContain("We've posted a reply on your ticket.");
      expect(sent[1].text).toContain('Otto replied to the ticket.');
    });

    it("does not mail a contact requester here (EmailListener's existing mail)", async () => {
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(
          reply(),
          ticket({ contactId: 42, requesterId: 0, assigneeId: null }),
          OTHER_AGENT,
        ),
      );
      expect(sent).toEqual([]);
    });

    it.each([
      ['type note', { type: 'note', isInternal: true }],
      ['isInternal only', { type: 'reply', isInternal: true }],
    ])('emails an internal note (%s) to nobody', async (_how, overrides) => {
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(
          reply({ ...overrides, body: 'Do not tell them', authorName: 'Otto' }),
          ticket(),
          OTHER_AGENT,
          [FOLLOWER, REQUESTER],
        ),
      );
      expect(sent).toEqual([]);
    });

    it('does not mail the requester or assignee for a live chat opening', async () => {
      await listener.onTicketCreated(
        new TicketCreatedEvent(ticket({ channel: 'chat', status: { slug: 'live' } }), REQUESTER),
      );
      expect(sent).toEqual([]);
    });

    it('sends nothing for live chat lines or system lines', async () => {
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(
          reply(),
          ticket({ channel: 'chat', status: { slug: 'live' } }),
          REQUESTER,
          [FOLLOWER],
        ),
      );
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(reply({ type: 'system' }), ticket(), 0, [FOLLOWER]),
      );
      expect(sent).toEqual([]);
    });

    it('mails one address once, even when two users share it', async () => {
      USERS['99'] = { name: 'Ann again', email: 'ANN@support.test' };
      try {
        await listener.onReplyCreated(
          new TicketReplyCreatedEvent(reply(), ticket(), REQUESTER, [99]),
        );
      } finally {
        delete USERS['99'];
      }
      expect(recipients()).toEqual(['ann@support.test']);
    });

    it('keeps going when one recipient fails', async () => {
      const mailer = (listener as any).email.mailer.sendMail as jest.Mock;
      mailer.mockImplementationOnce(async () => {
        throw new Error('mailbox full');
      });
      await listener.onReplyCreated(
        new TicketReplyCreatedEvent(reply(), ticket(), REQUESTER, [FOLLOWER]),
      );
      expect(recipients()).toEqual(['fay@support.test']);
    });
  });

  describe('assignment', () => {
    beforeEach(() => build());

    it('mails the new assignee', async () => {
      await listener.onTicketAssigned(
        new TicketAssignedEvent(ticket({ assigneeId: OTHER_AGENT }), ASSIGNEE, OTHER_AGENT, 1),
      );
      expect(recipients()).toEqual(['otto@support.test']);
      const [mail] = sent;
      expectThreaded(mail);
      expect(mail.subject).toBe('[TK-7] Ticket assigned to you: Printer on fire');
      expect(mail.headers['Message-ID']).toBeUndefined();
      expect(mail.headers['In-Reply-To']).toBe('<ticket-7@reply.example.test>');
      expect(mail.headers['Auto-Submitted']).toBe('auto-generated');
      expect(mail.text).toContain('Priority: high');
    });

    it('does not mail an agent who assigned the ticket to themselves', async () => {
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, ASSIGNEE));
      expect(sent).toEqual([]);
    });

    it('is off with the agent switch, whatever the requester switch says', async () => {
      await build({}, { switches: { agents: false, requesters: true } });
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, 1));
      expect(sent).toEqual([]);
    });
  });

  describe('status change', () => {
    beforeEach(() => build());

    it('mails the requester and the followers with the old and new status', async () => {
      await listener.onStatusChanged(
        new TicketStatusChangedEvent(ticket(), 1, 2, ASSIGNEE, [FOLLOWER, REQUESTER]),
      );
      expect(recipients()).toEqual(['rita@customer.test', 'fay@support.test']);
      for (const mail of sent) {
        expectThreaded(mail);
        expect(mail.subject).toBe('[TK-7] Status updated: Resolved');
        expect(mail.text).toContain('From: Open');
        expect(mail.text).toContain('To: Resolved');
        expect(mail.headers['In-Reply-To']).toBe('<ticket-7@reply.example.test>');
      }
      expect(sent[0].text).toContain('The status of your ticket has been updated.');
    });

    it("mails a guest ticket's contact, with the guest link", async () => {
      await listener.onStatusChanged(
        new TicketStatusChangedEvent(ticket({ contactId: 42, requesterId: 0 }), 1, 2, ASSIGNEE),
      );
      expect(recipients()).toEqual(['guest@customer.test']);
      expect(sent[0].text).toContain('Hi Gus Guest,');
      expect(sent[0].text).toContain('https://app.example.test/tickets/7?guest_token=guest-token');
    });

    it('does not mail a requester who changed the status themselves', async () => {
      await listener.onStatusChanged(new TicketStatusChangedEvent(ticket(), 1, 2, REQUESTER));
      expect(sent).toEqual([]);
    });

    it('mails only followers with the requester switch off', async () => {
      await build({}, { switches: { agents: true, requesters: false } });
      await listener.onStatusChanged(
        new TicketStatusChangedEvent(ticket(), 1, 2, ASSIGNEE, [FOLLOWER]),
      );
      expect(recipients()).toEqual(['fay@support.test']);
    });
  });

  describe('host users and links', () => {
    it('mails contacts only when the host gives no way to find user addresses', async () => {
      await build({ ui: { enabled: true } });
      await listener.onStatusChanged(
        new TicketStatusChangedEvent(ticket({ contactId: 42 }), 1, 2, ASSIGNEE, [FOLLOWER]),
      );
      expect(recipients()).toEqual(['guest@customer.test']);
    });

    it('prefers notifications.resolveUsers and notifications.ticketUrl', async () => {
      const ticketUrl = jest.fn(
        (t: { referenceNumber: string }, r: { isAgent: boolean; userId: UserId | null }) =>
          `https://host.test/${r.isAgent ? 'desk' : 'my'}/${t.referenceNumber}/${r.userId}`,
      );
      await build({
        notifications: {
          resolveUsers: (ids) => ids.map((id) => ({ id, email: `user${id}@host.test` })),
          ticketUrl,
        },
      });
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, 1));
      expect(recipients()).toEqual([`user${ASSIGNEE}@host.test`]);
      expect(sent[0].text).toContain(`https://host.test/desk/TK-7/${ASSIGNEE}`);
      expect(sent[0].text).toContain('Hi,');
    });

    it('sends no link without appUrl, and none to host users without the UI', async () => {
      await build({ appUrl: undefined });
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, 1));
      expect(sent).toHaveLength(1);
      expect(sent[0].text).not.toContain('View the ticket');

      await build({
        ui: {
          enabled: false,
          resolveUsers: (ids: UserId[]) => ids.map((id) => ({ id, email: `u${id}@x.test` })),
        },
      });
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, 1));
      expect(sent).toHaveLength(1);
      expect(sent[0].text).not.toContain('View the ticket');
    });

    it('sends nothing when no mail transport is configured', async () => {
      await build({ mail: undefined });
      await listener.onTicketAssigned(new TicketAssignedEvent(ticket(), null, ASSIGNEE, 1));
      expect(sent).toEqual([]);
    });
  });
});
