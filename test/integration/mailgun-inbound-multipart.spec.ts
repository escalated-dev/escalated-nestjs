import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { InboundEmailController } from '../../src/controllers/inbound-email.controller';
import { InboundRouterService } from '../../src/services/email/inbound-router.service';
import { PostmarkInboundParser } from '../../src/services/email/postmark-parser.service';
import { MailgunInboundParser } from '../../src/services/email/mailgun-parser.service';
import { SESInboundParser } from '../../src/services/email/ses-parser.service';
import { InboundEmail } from '../../src/entities/inbound-email.entity';
import { Attachment } from '../../src/entities/attachment.entity';
import { ESCALATED_OPTIONS } from '../../src/config/escalated.config';

/**
 * Mailgun forwards a message as multipart/form-data, its files as
 * attachment-1..N. The webhook reads that body itself, after the shared
 * secret is checked, so a host needs no multipart parser of its own.
 */
describe('Mailgun inbound webhook over HTTP', () => {
  let app: INestApplication;
  let base: string;
  const router = { route: jest.fn() };
  const inboundRepo = { save: jest.fn(async (x) => ({ id: 1, ...x })) };
  const attachmentRepo = { save: jest.fn(async (x) => ({ id: 7, ...x })) };
  const storage = { name: 'test', put: jest.fn(async (name: string) => 'stored/' + name) };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [InboundEmailController],
      providers: [
        { provide: InboundRouterService, useValue: router },
        { provide: PostmarkInboundParser, useValue: new PostmarkInboundParser() },
        { provide: MailgunInboundParser, useValue: new MailgunInboundParser() },
        { provide: SESInboundParser, useValue: { parse: jest.fn() } },
        { provide: getRepositoryToken(InboundEmail), useValue: inboundRepo },
        { provide: getRepositoryToken(Attachment), useValue: attachmentRepo },
        {
          provide: ESCALATED_OPTIONS,
          useValue: {
            allowedFileTypes: ['application/pdf', 'image/*'],
            inbound: {
              provider: 'mailgun',
              replyDomain: 'x',
              replySecret: 'y',
              webhookSecret: 'secret',
              mailgun: { attachmentStorage: storage },
            },
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    router.route.mockResolvedValue({ outcome: 'ticket_created', createdTicketId: 42 });
  });

  const form = (htmlBody = '<p>body</p>') => {
    const body = new FormData();
    body.set('sender', 'alice@x.com');
    body.set('from', 'Alice <alice@x.com>');
    body.set('recipient', 'support@x.com');
    body.set('subject', 'Printer on fire');
    body.set('body-plain', 'body');
    body.set('body-html', htmlBody);
    body.set('attachment-count', '2');
    body.set('attachment-2', new Blob(['PNG'], { type: 'image/png' }), 'logo.png');
    body.set('attachment-1', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'Résumé.pdf');
    return body;
  };

  it('reads the fields and saves the files of a multipart post', async () => {
    const res = await fetch(`${base}/escalated/webhook/email/inbound`, {
      method: 'POST',
      headers: { 'X-Escalated-Inbound-Secret': 'secret' },
      body: form(),
    });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true, outcome: 'ticket_created' });
    expect(router.route).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'alice@x.com', subject: 'Printer on fire' }),
    );
    expect(attachmentRepo.save.mock.calls.map(([row]) => row.fileName)).toEqual([
      'Résumé.pdf',
      'logo.png',
    ]);
    expect(storage.put).toHaveBeenCalledWith(
      expect.any(String),
      Buffer.from('%PDF-1.4'),
      'application/pdf',
    );
    const audit = inboundRepo.save.mock.calls[inboundRepo.save.mock.calls.length - 1][0];
    expect(audit.provider).toBe('mailgun');
    expect(audit.rawPayload.subject).toBe('Printer on fire');
  });

  it('accepts a message body larger than 1 MB', async () => {
    const res = await fetch(`${base}/escalated/webhook/email/inbound`, {
      method: 'POST',
      headers: { 'X-Escalated-Inbound-Secret': 'secret' },
      body: form('<p>' + 'x'.repeat(3 * 1024 * 1024) + '</p>'),
    });

    expect(res.status).toBe(201);
    expect(router.route).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Printer on fire' }),
    );
    expect(storage.put).toHaveBeenCalledTimes(2);
  });

  it('refuses a post without the secret before reading it', async () => {
    const res = await fetch(`${base}/escalated/webhook/email/inbound`, {
      method: 'POST',
      body: form(),
    });

    expect(res.status).toBe(401);
    expect(router.route).not.toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
  });
});
