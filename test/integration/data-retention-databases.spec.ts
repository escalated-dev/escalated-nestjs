import { existsSync } from 'fs';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource, DataSourceOptions, Repository } from 'typeorm';
import * as entities from '../../src/entities';
import {
  Attachment,
  AuditLog,
  ChatSession,
  CustomField,
  CustomFieldValue,
  EscalatedSettings,
  GuestVerification,
  InboundEmail,
  Reply,
  SatisfactionRating,
  SideConversation,
  SideConversationReply,
  Ticket,
  TicketFollower,
  TicketLink,
  TicketStatus,
  Workflow,
  WorkflowLog,
} from '../../src/entities';
import { DataRetentionService, retentionDays } from '../../src/services/data-retention.service';
import { inTransaction } from '../../src/services/transaction';
import { deliverInbound, inboundDeliveryKey } from '../../src/services/email/deliver-inbound';
import { LocalFileAttachmentStorage } from '../../src/services/email/local-file-attachment-storage.service';
import { SettingsService } from '../../src/services/settings.service';

jest.setTimeout(120000);

/**
 * The data retention purge (escalated-laravel's `escalated:purge-expired`) on
 * every database the README promises: SQLite always, PostgreSQL and MySQL when
 * ESCALATED_TEST_POSTGRES_URL / ESCALATED_TEST_MYSQL_URL point at throwaway
 * databases (their schema is dropped).
 */
const databases: Array<[string, DataSourceOptions]> = [
  ['SQLite', { type: 'better-sqlite3', database: ':memory:' }],
];
if (process.env.ESCALATED_TEST_POSTGRES_URL)
  databases.push([
    'PostgreSQL',
    { type: 'postgres', url: process.env.ESCALATED_TEST_POSTGRES_URL, dropSchema: true },
  ]);
if (process.env.ESCALATED_TEST_MYSQL_URL)
  databases.push([
    'MySQL',
    {
      type: 'mysql',
      url: process.env.ESCALATED_TEST_MYSQL_URL,
      extra: { allowPublicKeyRetrieval: true },
      dropSchema: true,
    },
  ]);

const DAY = 86_400_000;

describe('retention day map', () => {
  it("maps Laravel's values, and never or anything else to none", () => {
    expect(retentionDays('never')).toBeNull();
    expect(retentionDays('bogus')).toBeNull();
    expect(retentionDays(undefined)).toBeNull();
    expect(retentionDays('90_days')).toBe(90);
    expect(retentionDays('1_year')).toBe(365);
    expect(retentionDays('3_years')).toBe(1095);
    expect(retentionDays('5_years')).toBe(1825);
  });
});

describe.each(databases)('data retention purge on %s', (_name, options) => {
  let source: DataSource;
  let settings: SettingsService;
  let retention: DataRetentionService;
  let closed: TicketStatus;
  let open: TicketStatus;
  let resolved: TicketStatus;
  let n = 0;
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const ago = (days: number) => new Date(now.getTime() - days * DAY);

  beforeAll(async () => {
    source = new DataSource({
      ...options,
      entities: Object.values(entities).filter((value) => typeof value === 'function'),
      synchronize: true,
    } as DataSourceOptions);
    await source.initialize();
    settings = new SettingsService(source.getRepository(EscalatedSettings));
    retention = new DataRetentionService(settings, source.getRepository(Ticket));
    const statuses = source.getRepository(TicketStatus);
    open = await statuses.save({ name: 'Open', slug: 'open', isDefault: true });
    resolved = await statuses.save({ name: 'Resolved', slug: 'resolved', isClosed: true });
    closed = await statuses.save({ name: 'Closed', slug: 'closed', isClosed: true });
  });

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    for (const key of ['retention_closed_tickets', 'retention_attachments', 'retention_audit_logs'])
      await settings.set(key, 'never');
  });

  const ticket = async (status: TicketStatus, closedAt: Date | null) =>
    source.getRepository(Ticket).save({
      referenceNumber: `RET-${++n}`,
      subject: `Retention ${n}`,
      description: 'x',
      requesterId: 300,
      statusId: status.id,
      closedAt,
    } as Partial<Ticket>);

  const exists = (id: number) => source.getRepository(Ticket).existsBy({ id });

  it('leaves everything alone while every period is never', async () => {
    const old = await ticket(closed, ago(10 * 365));
    const report = await retention.purgeExpired({ now });
    expect(report.closedTickets).toBe(0);
    expect(await exists(old.id)).toBe(true);
    expect(await retention.preview(now)).toEqual({ tickets: 0, attachments: 0, audit_logs: 0 });
    await source.getRepository(Ticket).delete(old.id);
  });

  it('deletes a closed ticket past its period with every row pointing at it', async () => {
    await settings.set('retention_closed_tickets', '5_years');
    const expired = await ticket(closed, ago(6 * 365));
    const recent = await ticket(closed, ago(30));
    const stillOpen = await ticket(open, ago(6 * 365));
    const wasResolved = await ticket(resolved, ago(6 * 365));
    await source.getRepository(Ticket).update(stillOpen.id, { mergedIntoTicketId: expired.id });

    const reply = await source
      .getRepository(Reply)
      .save({ ticketId: expired.id, body: 'hello', userId: 1 } as Partial<Reply>);
    await source.getRepository(Attachment).save({
      ticketId: expired.id,
      replyId: reply.id,
      fileName: 'a.txt',
      filePath: 'a',
      mimeType: 'text/plain',
      fileSize: 1,
    } as Partial<Attachment>);
    await source
      .getRepository(SatisfactionRating)
      .save({ ticketId: expired.id, customerId: 300, rating: 5 } as Partial<SatisfactionRating>);
    await source
      .getRepository(TicketFollower)
      .save({ ticketId: expired.id, userId: 7 } as Partial<TicketFollower>);
    await source
      .getRepository(TicketLink)
      .save({ ticketId: recent.id, linkedTicketId: expired.id } as Partial<TicketLink>);
    await source
      .getRepository(ChatSession)
      .save({ ticketId: expired.id, lastActivityAt: now } as Partial<ChatSession>);
    const aside = await source
      .getRepository(SideConversation)
      .save({ ticketId: expired.id, subject: 'aside', createdBy: 1 } as Partial<SideConversation>);
    await source.getRepository(SideConversationReply).save({
      sideConversationId: aside.id,
      body: 'r',
      userId: 1,
    } as Partial<SideConversationReply>);
    const field = await source
      .getRepository(CustomField)
      .save({ name: `Order ${n}`, slug: `order-${n}`, fieldType: 'text' } as Partial<CustomField>);
    await source.getRepository(CustomFieldValue).save({
      customFieldId: field.id,
      entityType: 'ticket',
      entityId: expired.id,
      value: 'v',
    } as Partial<CustomFieldValue>);
    const workflow = await source.getRepository(Workflow).save({
      name: 'wf',
      triggerEvent: 'ticket.created',
      conditions: {},
      actions: [],
    } as Partial<Workflow>);
    await source.getRepository(WorkflowLog).save({
      workflow,
      ticket: expired,
      triggerEvent: 'ticket.created',
    } as Partial<WorkflowLog>);
    await source.getRepository(InboundEmail).save({
      provider: 'postmark',
      matchedTicketId: expired.id,
      createdReplyId: reply.id,
      deliveryKey: inboundDeliveryKey('a@example.com', '<keyed@x>'),
      parsedMessageId: '<keyed@x>',
      parsedFrom: 'a@example.com',
      parsedSubject: 'Private',
      parsedInReplyTo: '<before@x>',
      rawPayload: { body: 'Private' },
      outcome: 'reply_added',
    } as Partial<InboundEmail>);
    await source.getRepository(InboundEmail).save({
      // From before the delivery key.
      provider: 'ses',
      createdTicketId: expired.id,
      parsedMessageId: ' <unkeyed@x>',
      parsedFrom: 'A@Example.com ',
      outcome: 'ticket_created',
    } as Partial<InboundEmail>);
    await source
      .getRepository(InboundEmail)
      .save({ provider: 'mailgun', outcome: 'ignored' } as Partial<InboundEmail>);

    expect((await retention.preview(now)).tickets).toBe(1);
    const dry = await retention.purgeExpired({ dryRun: true, now });
    expect(dry.closedTickets).toBe(1);
    expect(await exists(expired.id)).toBe(true);

    const report = await retention.purgeExpired({ now });
    expect(report.closedTickets).toBe(1);
    expect(await exists(expired.id)).toBe(false);
    for (const kept of [recent, stillOpen, wasResolved]) expect(await exists(kept.id)).toBe(true);
    expect(await source.getRepository(Reply).countBy({ ticketId: expired.id })).toBe(0);
    expect(await source.getRepository(Attachment).countBy({ ticketId: expired.id })).toBe(0);
    expect(await source.getRepository(SatisfactionRating).countBy({ ticketId: expired.id })).toBe(
      0,
    );
    expect(await source.getRepository(TicketFollower).countBy({ ticketId: expired.id })).toBe(0);
    expect(await source.getRepository(TicketLink).countBy({ linkedTicketId: expired.id })).toBe(0);
    expect(await source.getRepository(ChatSession).countBy({ ticketId: expired.id })).toBe(0);
    expect(await source.getRepository(SideConversation).countBy({ ticketId: expired.id })).toBe(0);
    expect(
      await source.getRepository(SideConversationReply).countBy({ sideConversationId: aside.id }),
    ).toBe(0);
    expect(
      await source
        .getRepository(CustomFieldValue)
        .countBy({ entityType: 'ticket', entityId: expired.id }),
    ).toBe(0);
    expect(await source.getRepository(WorkflowLog).count()).toBe(0);
    // Of its mail only what recognizes a redelivery stays.
    const mail = await source.getRepository(InboundEmail).find({ order: { id: 'ASC' } });
    expect(mail.map((row) => [row.provider, row.outcome])).toEqual([
      ['postmark', 'reply_added'],
      ['ses', 'ticket_created'],
      ['mailgun', 'ignored'],
    ]);
    for (const row of mail.slice(0, 2)) {
      expect(row).toMatchObject({
        rawPayload: {},
        parsedFrom: null,
        parsedSubject: null,
        parsedInReplyTo: null,
        matchedTicketId: null,
        createdTicketId: null,
        createdReplyId: null,
        deliveryKey: expect.any(String),
      });
    }
    const route = jest.fn();
    for (const messageId of ['<keyed@x>', '<unkeyed@x>']) {
      const parsed = { from: 'a@example.com', messageId, subject: 'Private' } as any;
      await deliverInbound(source.getRepository(InboundEmail), { route } as any, 'x', parsed, {});
    }
    expect(route).not.toHaveBeenCalled();
    expect(
      (await source.getRepository(Ticket).findOneByOrFail({ id: stillOpen.id })).mergedIntoTicketId,
    ).toBeNull();
  });

  it('deletes the files of purged attachments through the storages that can', async () => {
    const root = await mkdtemp(join(tmpdir(), 'escalated-retention-'));
    try {
      const local = new LocalFileAttachmentStorage(join(root, 'files'));
      // A host storage without delete, and one that fails: neither stops the purge.
      const older = { name: 'older', put: async () => 'x' };
      const failing = {
        name: 'failing',
        put: async () => 'x',
        delete: jest.fn(async () => {
          throw new Error('offline');
        }),
      };
      const purge = new DataRetentionService(settings, source.getRepository(Ticket), {
        inbound: {
          imap: { attachmentStorage: older },
          ses: { attachmentStorage: failing },
        },
        importAttachmentStorage: local,
      } as any);
      const attach = (ticketId: number, filePath: string) =>
        source.getRepository(Attachment).save({
          ticketId,
          fileName: 'a.txt',
          filePath,
          mimeType: 'text/plain',
          fileSize: 1,
        } as Partial<Attachment>);
      const store = (name: string) => local.put(name, Buffer.from('x'), 'text/plain');
      const outside = join(root, 'outside.txt');
      await writeFile(outside, 'x');

      await settings.set('retention_closed_tickets', '5_years');
      await settings.set('retention_attachments', '1_year');
      const expired = await ticket(closed, ago(6 * 365));
      const kept = await ticket(open, null);
      const [ofTicket, shared, old, fresh] = [
        await store('ticket.txt'),
        await store('shared.txt'),
        await store('old.txt'),
        await store('fresh.txt'),
      ];
      await attach(expired.id, ofTicket);
      await attach(expired.id, shared);
      await attach(expired.id, outside);
      await attach(kept.id, shared);
      await attach(kept.id, fresh);
      const { id } = await attach(kept.id, old);
      await source.getRepository(Attachment).update(id, { createdAt: ago(2 * 365) });

      await purge.purgeExpired({ now, dryRun: true });
      expect(existsSync(ofTicket)).toBe(true);
      const find = jest.spyOn(Repository.prototype, 'find');
      const existsBy = jest.spyOn(Repository.prototype, 'existsBy');
      await purge.purgeExpired({ now });
      // One lookup for the ticket's three files, one for the old attachment.
      const byPath = find.mock.calls.filter(([options]) => (options?.where as any)?.filePath);
      expect(byPath).toHaveLength(2);
      expect(existsBy).not.toHaveBeenCalled();
      find.mockRestore();
      existsBy.mockRestore();

      expect([ofTicket, shared, old, fresh, outside].map((path) => existsSync(path))).toEqual([
        false,
        true,
        false,
        true,
        true,
      ]);
      expect(failing.delete).toHaveBeenCalledWith(old);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the purge apart from a transaction that is rolled back', async () => {
    const remove = jest.fn(async () => undefined);
    const purge = new DataRetentionService(settings, source.getRepository(Ticket), {
      importAttachmentStorage: { name: 'spy', put: async () => 'x', delete: remove },
    } as any);
    await settings.set('retention_attachments', '1_year');
    const attachments = source.getRepository(Attachment);
    const { id } = await attachments.save({
      ticketId: (await ticket(open, null)).id,
      fileName: 'a.txt',
      filePath: 'rolled-back.txt',
      mimeType: 'text/plain',
      fileSize: 1,
    } as Partial<Attachment>);
    await attachments.update(id, { createdAt: ago(2 * 365) });

    const other = inTransaction(source.manager, async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      throw new Error('rolled back');
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await purge.purgeExpired({ now });
    await other;
    expect(remove).toHaveBeenCalledWith('rolled-back.txt');
    expect(await attachments.existsBy({ id })).toBe(false);
  });

  it('purges by what is committed, not by a change that is rolled back', async () => {
    const remove = jest.fn(async () => undefined);
    const purge = new DataRetentionService(settings, source.getRepository(Ticket), {
      importAttachmentStorage: { name: 'spy', put: async () => 'x', delete: remove },
    } as any);
    await settings.set('retention_attachments', '1_year');
    const { id } = await source.getRepository(Attachment).save({
      ticketId: (await ticket(open, null)).id,
      fileName: 'b.txt',
      filePath: 'fresh.txt',
      mimeType: 'text/plain',
      fileSize: 1,
    } as Partial<Attachment>);
    const other = inTransaction(source.manager, async (manager) => {
      await manager.update(Attachment, id, { createdAt: ago(2 * 365) });
      await new Promise((resolve) => setTimeout(resolve, 100));
      throw new Error('rolled back');
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await purge.purgeExpired({ now });
    await other;
    expect(remove).not.toHaveBeenCalledWith('fresh.txt');
    expect(await source.getRepository(Attachment).existsBy({ id })).toBe(true);
  });

  it.each(['retention_attachments', 'retention_closed_tickets'])(
    'does not purge by a %s that is rolled back',
    async (key) => {
      const purge = new DataRetentionService(settings, source.getRepository(Ticket));
      await settings.set('retention_attachments', 'never');
      await settings.set('retention_closed_tickets', 'never');
      const owner = await ticket(closed, ago(2 * 365));
      const attachments = source.getRepository(Attachment);
      const { id } = await attachments.save({
        ticketId: owner.id,
        fileName: 'c.txt',
        filePath: 'kept.txt',
        mimeType: 'text/plain',
        fileSize: 1,
      } as Partial<Attachment>);
      await attachments.update(id, { createdAt: ago(2 * 365) });
      const other = inTransaction(source.manager, async (manager) => {
        await manager.update(EscalatedSettings, { key }, { value: '1_year' });
        await new Promise((resolve) => setTimeout(resolve, 100));
        throw new Error('rolled back');
      }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await purge.purgeExpired({ now });
      await other;
      expect(await attachments.existsBy({ id })).toBe(true);
      expect(await source.getRepository(Ticket).existsBy({ id: owner.id })).toBe(true);
      await attachments.delete(id);
      await source.getRepository(Ticket).delete(owner.id);
    },
  );

  it('deletes attachments, audit logs and expired guest codes past their cutoffs', async () => {
    await settings.set('retention_attachments', '1_year');
    await settings.set('retention_audit_logs', '90_days');
    const owner = await ticket(open, null);
    const attachments = source.getRepository(Attachment);
    const old = await attachments.save({
      ticketId: owner.id,
      fileName: 'old.txt',
      filePath: 'old',
      mimeType: 'text/plain',
      fileSize: 1,
    } as Partial<Attachment>);
    const fresh = await attachments.save({
      ticketId: owner.id,
      fileName: 'new.txt',
      filePath: 'new',
      mimeType: 'text/plain',
      fileSize: 1,
    } as Partial<Attachment>);
    await attachments.update(old.id, { createdAt: ago(2 * 365) });
    const logs = source.getRepository(AuditLog);
    const oldLog = await logs.save({
      action: 'updated',
      entityType: 'ticket',
      entityId: 1,
    } as Partial<AuditLog>);
    const freshLog = await logs.save({
      action: 'updated',
      entityType: 'ticket',
      entityId: 1,
    } as Partial<AuditLog>);
    await logs.update(oldLog.id, { createdAt: ago(100) });
    const codes = source.getRepository(GuestVerification);
    const code = (expiresAt: Date) =>
      codes.save({
        id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
        emailDigest: `e${n}`,
        purpose: 'ticket',
        codeHash: 'h',
        expiresAt,
      } as Partial<GuestVerification>);
    const expiredCode = await code(new Date(now.getTime() - 60_000));
    const liveCode = await code(new Date(now.getTime() + 600_000));

    expect(await retention.preview(now)).toEqual({ tickets: 0, attachments: 1, audit_logs: 1 });
    const dry = await retention.purgeExpired({ dryRun: true, now });
    expect([dry.attachments, dry.auditLogs, dry.guestVerifications]).toEqual([1, 1, 1]);
    expect(await attachments.existsBy({ id: old.id })).toBe(true);
    expect(await codes.existsBy({ id: expiredCode.id })).toBe(true);

    const report = await retention.purgeExpired({ now });
    expect([report.attachments, report.auditLogs, report.guestVerifications]).toEqual([1, 1, 1]);
    expect(await attachments.existsBy({ id: old.id })).toBe(false);
    expect(await attachments.existsBy({ id: fresh.id })).toBe(true);
    expect(await logs.existsBy({ id: oldLog.id })).toBe(false);
    expect(await logs.existsBy({ id: freshLog.id })).toBe(true);
    expect(await codes.existsBy({ id: expiredCode.id })).toBe(false);
    expect(await codes.existsBy({ id: liveCode.id })).toBe(true);
    expect(await exists(owner.id)).toBe(true);
  });
});
