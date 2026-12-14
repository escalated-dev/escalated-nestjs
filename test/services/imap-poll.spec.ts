import { EscalatedModule } from '../../src/escalated.module';
import { ImapPollService } from '../../src/scheduling/imap-poll.service';
import { ImapFlow } from 'imapflow';

jest.mock('imapflow', () => ({ ImapFlow: jest.fn() }));

const mailbox = {
  enabled: true,
  host: 'mail.example.org',
  username: 'support',
  password: 'example',
};

it('only schedules a mailbox poll when the host opts in', () => {
  const registered = (enabled: boolean) => {
    const inbound = {
      replyDomain: 'example.org',
      replySecret: 'test',
      webhookSecret: 'test',
      imap: { ...mailbox, enabled },
    };
    const module = EscalatedModule.forRoot({ inbound });
    return module.providers?.some(
      (item) => typeof item === 'function' && item.name === 'ImapPollService',
    );
  };
  expect(registered(false)).toBe(false);
  expect(registered(true)).toBe(true);
});

it('only acknowledges completed mail and keeps authenticated headers in order', async () => {
  const source = Buffer.from(
    [
      'From: bob@example.org',
      'To: support@example.org',
      'Subject: =?UTF-8?Q?Hello_=C3=A9?=',
      'Authentication-Results: mx.example.org; dmarc=fail header.from=example.org',
      'Authentication-Results: mx.example.org; dmarc=pass header.from=example.org',
      'Delivered-To: inbox@example.org',
      'In-Reply-To: <parent@example.org>',
      'Content-Type: multipart/mixed; boundary=test',
      '',
      '--test',
      'Content-Type: text/plain',
      '',
      'Body',
      '--test',
      'Content-Type: application/pdf',
      'Content-Disposition: attachment; filename=file.pdf',
      'Content-Transfer-Encoding: base64',
      '',
      'YWJj',
      '--test--',
      '',
    ].join('\r\n'),
  );
  const client = {
    on: jest.fn(),
    connect: jest.fn(),
    close: jest.fn(),
    logout: jest.fn(),
    mailboxOpen: jest.fn().mockResolvedValue({ uidValidity: 11n }),
    search: jest.fn().mockResolvedValue([10, 11, 12, 13, 14]),
    fetchOne: jest
      .fn()
      .mockResolvedValueOnce({ source, size: 99_000_000 })
      .mockResolvedValue({ source, size: source.length }),
    messageFlagsAdd: jest.fn().mockResolvedValue(true),
  };
  (ImapFlow as unknown as jest.Mock).mockImplementation(() => client);
  const receipts = {
    findOne: jest
      .fn()
      .mockResolvedValueOnce({ outcome: 'ticket_created', id: 1 })
      .mockResolvedValue(null),
    save: jest.fn(),
  };
  const router = {
    route: jest
      .fn()
      .mockResolvedValueOnce({ outcome: 'error' })
      .mockResolvedValueOnce({ outcome: 'rejected', matchedTicketId: 7 })
      .mockResolvedValueOnce({ outcome: 'reply_added', matchedTicketId: 7, createdReplyId: 8 }),
  };
  const attachmentStorage = { name: 'test', put: jest.fn().mockResolvedValue('private/path') };
  const attachments = { save: jest.fn() };
  const inbound = {
    replyDomain: 'example.org',
    replySecret: 'test',
    webhookSecret: 'test',
    imap: { ...mailbox, attachmentStorage },
  };
  const poll = new ImapPollService(
    { inbound, allowedFileTypes: ['application/pdf'] },
    receipts as never,
    attachments as never,
    router as never,
  );
  await Promise.all([poll.poll(), poll.poll()]);
  expect(client.connect).toHaveBeenCalledTimes(1);
  expect(client.search).toHaveBeenCalledWith({ seen: false, deleted: false }, { uid: true });
  expect(client.messageFlagsAdd.mock.calls).toEqual(
    ['11', '13', '14'].map((uid) => [uid, ['\\Seen'], { uid: true }]),
  );
  expect(client.close).toHaveBeenCalled();
  expect(router.route).toHaveBeenCalledTimes(3);
  const first = router.route.mock.calls[0][0];
  expect(first).toMatchObject({
    from: 'bob@example.org',
    subject: 'Hello é',
    inReplyTo: '<parent@example.org>',
    authentication: { dmarc: 'fail' },
  });
  expect(first.messageId).toBeTruthy();
  expect(first.messageId).not.toEqual(router.route.mock.calls[1][0].messageId);
  expect(attachmentStorage.put).toHaveBeenCalledTimes(1);
  expect(attachments.save).toHaveBeenCalledWith(
    expect.objectContaining({ ticketId: 7, replyId: 8, fileSize: 3, fileName: 'file.pdf' }),
  );
});
