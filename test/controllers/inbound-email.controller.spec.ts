import { ForbiddenException, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { InboundEmailController } from '../../src/controllers/inbound-email.controller';
import { InboundRouterService } from '../../src/services/email/inbound-router.service';
import { PostmarkInboundParser } from '../../src/services/email/postmark-parser.service';
import { MailgunInboundParser } from '../../src/services/email/mailgun-parser.service';
import { SESInboundParser } from '../../src/services/email/ses-parser.service';
import { SnsSignatureVerifier } from '../../src/services/email/sns-signature';
import { InboundEmail } from '../../src/entities/inbound-email.entity';
import { Attachment } from '../../src/entities/attachment.entity';
import { ESCALATED_OPTIONS } from '../../src/config/escalated.config';

describe('InboundEmailController', () => {
  let controller: InboundEmailController;
  let router: { route: jest.Mock };
  let parser: { parse: jest.Mock };
  let inboundRepo: { save: jest.Mock };

  beforeEach(async () => {
    router = {
      route: jest.fn().mockResolvedValue({
        outcome: 'ticket_created',
        createdTicketId: 42,
      }),
    };
    parser = {
      parse: jest.fn().mockReturnValue({
        from: 'alice@x.com',
        fromName: 'Alice',
        to: 'support@x.com',
        subject: 'hi',
        textBody: 'body',
        htmlBody: null,
        messageId: null,
        inReplyTo: null,
        references: [],
      }),
    };
    inboundRepo = {
      save: jest.fn(async (x) => ({ id: 1, ...x })),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [InboundEmailController],
      providers: [
        { provide: InboundRouterService, useValue: router },
        { provide: PostmarkInboundParser, useValue: parser },
        { provide: MailgunInboundParser, useValue: { parse: jest.fn() } },
        { provide: SESInboundParser, useValue: { parse: jest.fn() } },
        { provide: getRepositoryToken(InboundEmail), useValue: inboundRepo },
        {
          provide: ESCALATED_OPTIONS,
          useValue: {
            inbound: {
              provider: 'postmark',
              replyDomain: 'x',
              replySecret: 'y',
              webhookSecret: 'z',
            },
          },
        },
      ],
    }).compile();

    controller = module.get(InboundEmailController);
  });

  it('parses the body, routes it, and persists an audit row', async () => {
    const body = { From: 'alice@x.com', Subject: 'hi', TextBody: 'body' };
    const response = await controller.receive(body);

    expect(parser.parse).toHaveBeenCalledWith(body);
    expect(router.route).toHaveBeenCalled();
    expect(inboundRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'postmark',
        rawPayload: body,
        parsedFrom: 'alice@x.com',
        outcome: 'ticket_created',
        createdTicketId: 42,
      }),
    );
    expect(response).toEqual({ ok: true, outcome: 'ticket_created' });
  });

  describe('a redelivered message', () => {
    const withMessageId = () =>
      parser.parse.mockReturnValue({
        from: 'alice@x.com',
        fromName: 'Alice',
        to: 'support@x.com',
        subject: 'hi',
        textBody: 'body',
        htmlBody: null,
        messageId: '<retry-1@mail.example>',
        inReplyTo: null,
        references: [],
      });

    it.each(['reply_added', 'ticket_created', 'ignored', 'rejected'] as const)(
      'is answered 2xx without routing it again when the first copy was %s',
      async (outcome) => {
        withMessageId();
        (inboundRepo as any).findOne = jest.fn(async () => ({ id: 7, outcome }));

        const response = await controller.receive({});

        expect((inboundRepo as any).findOne).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ parsedMessageId: '<retry-1@mail.example>' }),
          }),
        );
        expect(router.route).not.toHaveBeenCalled();
        expect(inboundRepo.save).not.toHaveBeenCalled();
        expect(response).toEqual({ ok: true, outcome });
      },
    );

    it('is routed again when only failed attempts are on record', async () => {
      withMessageId();
      (inboundRepo as any).findOne = jest.fn(async () => null);

      const response = await controller.receive({});

      expect(router.route).toHaveBeenCalledTimes(1);
      expect(response).toEqual({ ok: true, outcome: 'ticket_created' });
    });
  });

  it('persists the error audit row when the router errors', async () => {
    router.route.mockResolvedValue({ outcome: 'error', error: 'boom' });

    const response = await controller.receive({});

    expect(inboundRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'error', error: 'boom' }),
    );
    expect(response).toEqual({ ok: false, outcome: 'error' });
  });

  it('persists an ignored audit row when the router ignores', async () => {
    router.route.mockResolvedValue({ outcome: 'ignored' });

    const response = await controller.receive({});

    expect(inboundRepo.save).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'ignored' }));
    expect(response).toEqual({ ok: true, outcome: 'ignored' });
  });

  describe('Postmark attachments', () => {
    const pdf = Buffer.from('%PDF-1.4 small');
    const payload = {
      From: 'alice@x.com',
      To: 'support@x.com',
      Subject: 'hi',
      TextBody: 'body',
      Attachments: [
        { Name: 'a.pdf', Content: pdf.toString('base64'), ContentType: 'application/pdf' },
        {
          Name: 'image001.png',
          Content: Buffer.from('PNG').toString('base64'),
          ContentType: 'image/png',
          ContentID: 'image001.png@01DA0000.00000000',
        },
        {
          Name: 'run.exe',
          Content: Buffer.from('MZ').toString('base64'),
          ContentType: 'application/x-msdownload',
        },
        {
          Name: 'big.pdf',
          Content: Buffer.alloc(2048, 1).toString('base64'),
          ContentType: 'application/pdf',
        },
      ],
    };

    const postmarkController = async (postmark?: Record<string, unknown>) => {
      const attachmentRepo = { save: jest.fn(async (x) => ({ id: 7, ...x })) };
      const module: TestingModule = await Test.createTestingModule({
        controllers: [InboundEmailController],
        providers: [
          { provide: InboundRouterService, useValue: router },
          { provide: PostmarkInboundParser, useValue: new PostmarkInboundParser() },
          { provide: MailgunInboundParser, useValue: { parse: jest.fn() } },
          { provide: SESInboundParser, useValue: { parse: jest.fn() } },
          { provide: getRepositoryToken(InboundEmail), useValue: inboundRepo },
          { provide: getRepositoryToken(Attachment), useValue: attachmentRepo },
          {
            provide: ESCALATED_OPTIONS,
            useValue: {
              maxFileSize: 1024,
              allowedFileTypes: ['application/pdf', 'image/*'],
              inbound: {
                provider: 'postmark',
                replyDomain: 'x',
                replySecret: 'y',
                webhookSecret: 'z',
                ...(postmark ? { postmark } : {}),
              },
            },
          },
        ],
      }).compile();
      return { controller: module.get(InboundEmailController), attachmentRepo };
    };

    it('saves the files of a new ticket under the upload rules, inline images included', async () => {
      const storage = { name: 'test', put: jest.fn(async (name: string) => 'stored/' + name) };
      const { controller, attachmentRepo } = await postmarkController({
        attachmentStorage: storage,
      });

      expect(await controller.receive(payload)).toEqual({ ok: true, outcome: 'ticket_created' });

      expect(storage.put).toHaveBeenCalledTimes(2);
      expect(storage.put).toHaveBeenCalledWith(expect.any(String), pdf, 'application/pdf');
      expect(storage.put).toHaveBeenCalledWith(expect.any(String), Buffer.from('PNG'), 'image/png');
      expect(attachmentRepo.save).toHaveBeenCalledTimes(2);
      expect(attachmentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: 42,
          fileName: 'a.pdf',
          mimeType: 'application/pdf',
          fileSize: pdf.length,
        }),
      );
      expect(attachmentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ ticketId: 42, fileName: 'image001.png', mimeType: 'image/png' }),
      );
    });

    it('saves the files of a reply on that reply', async () => {
      router.route.mockResolvedValue({
        outcome: 'reply_added',
        matchedTicketId: 42,
        createdReplyId: 9,
      });
      const storage = { name: 'test', put: jest.fn(async () => 'stored/file') };
      const { controller, attachmentRepo } = await postmarkController({
        attachmentStorage: storage,
      });

      await controller.receive(payload);

      expect(attachmentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ ticketId: 42, replyId: 9, fileName: 'a.pdf' }),
      );
    });

    it('saves nothing for a redelivered message', async () => {
      (inboundRepo as any).findOne = jest.fn(async () => ({ id: 7, outcome: 'ticket_created' }));
      const storage = { name: 'test', put: jest.fn(async () => 'stored/file') };
      const { controller, attachmentRepo } = await postmarkController({
        attachmentStorage: storage,
      });

      await controller.receive({
        ...payload,
        Headers: [{ Name: 'Message-ID', Value: '<retry-1@mail.example>' }],
      });

      expect(router.route).not.toHaveBeenCalled();
      expect(storage.put).not.toHaveBeenCalled();
      expect(attachmentRepo.save).not.toHaveBeenCalled();
    });

    it('still delivers the message when no storage is configured', async () => {
      const { controller, attachmentRepo } = await postmarkController();

      expect(await controller.receive(payload)).toEqual({ ok: true, outcome: 'ticket_created' });
      expect(attachmentRepo.save).not.toHaveBeenCalled();
    });

    it('still delivers the message when the storage fails', async () => {
      const storage = {
        name: 'test',
        put: jest.fn(async () => {
          throw new Error('disk full');
        }),
      };
      const { controller, attachmentRepo } = await postmarkController({
        attachmentStorage: storage,
      });

      expect(await controller.receive(payload)).toEqual({ ok: true, outcome: 'ticket_created' });
      expect(attachmentRepo.save).not.toHaveBeenCalled();
    });

    it('keeps the audit copy of the payload without the file contents', async () => {
      const { controller } = await postmarkController();

      await controller.receive(payload);

      const stored =
        inboundRepo.save.mock.calls[inboundRepo.save.mock.calls.length - 1][0].rawPayload;
      expect(stored.Attachments).toEqual([
        { Name: 'a.pdf', ContentType: 'application/pdf' },
        {
          Name: 'image001.png',
          ContentType: 'image/png',
          ContentID: 'image001.png@01DA0000.00000000',
        },
        { Name: 'run.exe', ContentType: 'application/x-msdownload' },
        { Name: 'big.pdf', ContentType: 'application/pdf' },
      ]);
      expect(stored.Subject).toBe('hi');
      expect(payload.Attachments[0].Content).toBe(pdf.toString('base64'));
    });
  });

  describe('Mailgun attachments', () => {
    const pdf = Buffer.from('%PDF-1.4 small');
    const fields = {
      sender: 'alice@x.com',
      from: 'Alice <alice@x.com>',
      recipient: 'support@x.com',
      subject: 'hi',
      'body-plain': 'body',
      'attachment-count': '3',
    };
    const files = [
      {
        fieldname: 'attachment-2',
        originalname: 'logo.png',
        mimetype: 'image/png',
        buffer: Buffer.from('PNG'),
      },
      {
        fieldname: 'attachment-1',
        originalname: 'a.pdf',
        mimetype: 'application/pdf',
        buffer: pdf,
      },
      {
        fieldname: 'attachment-3',
        originalname: 'big.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.alloc(2048, 1),
      },
    ];

    const mailgunController = async (mailgun?: Record<string, unknown>) => {
      const attachmentRepo = { save: jest.fn(async (x) => ({ id: 7, ...x })) };
      const module: TestingModule = await Test.createTestingModule({
        controllers: [InboundEmailController],
        providers: [
          { provide: InboundRouterService, useValue: router },
          { provide: PostmarkInboundParser, useValue: parser },
          { provide: MailgunInboundParser, useValue: new MailgunInboundParser() },
          { provide: SESInboundParser, useValue: { parse: jest.fn() } },
          { provide: getRepositoryToken(InboundEmail), useValue: inboundRepo },
          { provide: getRepositoryToken(Attachment), useValue: attachmentRepo },
          {
            provide: ESCALATED_OPTIONS,
            useValue: {
              maxFileSize: 1024,
              allowedFileTypes: ['application/pdf', 'image/*'],
              inbound: {
                provider: 'mailgun',
                replyDomain: 'x',
                replySecret: 'y',
                webhookSecret: 'z',
                ...(mailgun ? { mailgun } : {}),
              },
            },
          },
        ],
      }).compile();
      return { controller: module.get(InboundEmailController), attachmentRepo };
    };

    it('saves the posted files of a new ticket in order under the upload rules', async () => {
      const storage = { name: 'test', put: jest.fn(async (name: string) => 'stored/' + name) };
      const { controller, attachmentRepo } = await mailgunController({
        attachmentStorage: storage,
      });

      expect(await controller.receive(fields, files)).toEqual({
        ok: true,
        outcome: 'ticket_created',
      });

      expect(storage.put).toHaveBeenCalledTimes(2);
      expect(attachmentRepo.save.mock.calls.map(([row]) => row.fileName)).toEqual([
        'a.pdf',
        'logo.png',
      ]);
      expect(attachmentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: 42,
          fileName: 'a.pdf',
          mimeType: 'application/pdf',
          fileSize: pdf.length,
        }),
      );
    });

    it('cleans the file name', async () => {
      const storage = { name: 'test', put: jest.fn(async () => 'stored/file') };
      const { controller, attachmentRepo } = await mailgunController({
        attachmentStorage: storage,
      });

      await controller.receive(fields, [{ ...files[1], originalname: '../../etc/pa<ss>.pdf' }]);

      expect(attachmentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ fileName: '.._.._etc_pa_ss_.pdf' }),
      );
    });

    it('saves the files of a reply on that reply', async () => {
      router.route.mockResolvedValue({
        outcome: 'reply_added',
        matchedTicketId: 42,
        createdReplyId: 9,
      });
      const storage = { name: 'test', put: jest.fn(async () => 'stored/file') };
      const { controller, attachmentRepo } = await mailgunController({
        attachmentStorage: storage,
      });

      await controller.receive(fields, files);

      expect(attachmentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ ticketId: 42, replyId: 9, fileName: 'a.pdf' }),
      );
    });

    it('saves nothing for a redelivered message', async () => {
      (inboundRepo as any).findOne = jest.fn(async () => ({ id: 7, outcome: 'ticket_created' }));
      const storage = { name: 'test', put: jest.fn(async () => 'stored/file') };
      const { controller, attachmentRepo } = await mailgunController({
        attachmentStorage: storage,
      });

      await controller.receive({ ...fields, 'Message-Id': '<retry-1@mail.example>' }, files);

      expect(router.route).not.toHaveBeenCalled();
      expect(storage.put).not.toHaveBeenCalled();
      expect(attachmentRepo.save).not.toHaveBeenCalled();
    });

    it('still delivers the message when no storage is configured', async () => {
      const { controller, attachmentRepo } = await mailgunController();

      expect(await controller.receive(fields, files)).toEqual({
        ok: true,
        outcome: 'ticket_created',
      });
      expect(attachmentRepo.save).not.toHaveBeenCalled();
    });

    it('still delivers the message when the storage fails', async () => {
      const storage = {
        name: 'test',
        put: jest.fn(async () => {
          throw new Error('disk full');
        }),
      };
      const { controller, attachmentRepo } = await mailgunController({
        attachmentStorage: storage,
      });

      expect(await controller.receive(fields, files)).toEqual({
        ok: true,
        outcome: 'ticket_created',
      });
      expect(attachmentRepo.save).not.toHaveBeenCalled();
    });

    it('does not fetch the attachments of a stored message, which need a Mailgun API key', async () => {
      const storage = { name: 'test', put: jest.fn(async () => 'stored/file') };
      const { controller, attachmentRepo } = await mailgunController({
        attachmentStorage: storage,
      });
      const get = jest.spyOn(globalThis, 'fetch');
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const stored = {
          ...fields,
          'message-url': 'https://storage.eu.mailgun.net/v3/domains/x/messages/abc',
          attachments: JSON.stringify([
            {
              url: 'https://storage.eu.mailgun.net/v3/domains/x/messages/abc/attachments/0',
              'content-type': 'application/pdf',
              name: 'a.pdf',
              size: 14,
            },
          ]),
        };

        expect(await controller.receive(stored)).toEqual({ ok: true, outcome: 'ticket_created' });

        expect(get).not.toHaveBeenCalled();
        expect(storage.put).not.toHaveBeenCalled();
        expect(attachmentRepo.save).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 attachment(s)'));
      } finally {
        get.mockRestore();
        warn.mockRestore();
      }
    });
  });

  it('picks the Mailgun parser when options.inbound.provider is mailgun', async () => {
    const mailgunParser = {
      parse: jest.fn().mockReturnValue({
        from: 'alice@x.com',
        fromName: 'Alice',
        to: 'support@x.com',
        subject: 'hi',
        textBody: 'body',
        htmlBody: null,
        messageId: null,
        inReplyTo: null,
        references: [],
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [InboundEmailController],
      providers: [
        { provide: InboundRouterService, useValue: router },
        { provide: PostmarkInboundParser, useValue: parser },
        { provide: MailgunInboundParser, useValue: mailgunParser },
        { provide: SESInboundParser, useValue: { parse: jest.fn() } },
        { provide: getRepositoryToken(InboundEmail), useValue: inboundRepo },
        {
          provide: ESCALATED_OPTIONS,
          useValue: {
            inbound: {
              provider: 'mailgun',
              replyDomain: 'x',
              replySecret: 'y',
              webhookSecret: 'z',
            },
          },
        },
      ],
    }).compile();
    const mailgunController = module.get(InboundEmailController);

    await mailgunController.receive({ sender: 'alice@x.com' });

    expect(mailgunParser.parse).toHaveBeenCalled();
    expect(parser.parse).not.toHaveBeenCalled();
    expect(inboundRepo.save).toHaveBeenCalledWith(expect.objectContaining({ provider: 'mailgun' }));
  });

  describe('with provider ses', () => {
    let sesParser: { parse: jest.Mock };
    let verifier: { verify: jest.Mock };

    const sesController = async (ses?: { verifySignature?: boolean }, withVerifier = true) => {
      sesParser = { parse: jest.fn().mockReturnValue(parser.parse()) };
      verifier = { verify: jest.fn().mockResolvedValue(false) };
      const module: TestingModule = await Test.createTestingModule({
        controllers: [InboundEmailController],
        providers: [
          { provide: InboundRouterService, useValue: router },
          { provide: PostmarkInboundParser, useValue: parser },
          { provide: MailgunInboundParser, useValue: { parse: jest.fn() } },
          { provide: SESInboundParser, useValue: sesParser },
          ...(withVerifier ? [{ provide: SnsSignatureVerifier, useValue: verifier }] : []),
          { provide: getRepositoryToken(InboundEmail), useValue: inboundRepo },
          {
            provide: ESCALATED_OPTIONS,
            useValue: {
              inbound: {
                provider: 'ses',
                replyDomain: 'x',
                replySecret: 'y',
                webhookSecret: 'z',
                ...(ses ? { ses } : {}),
              },
            },
          },
        ],
      }).compile();
      return module.get(InboundEmailController);
    };

    const envelope = {
      Type: 'Notification',
      Message: '{}',
      Signature: 'forged',
      SigningCertURL: 'https://sns.us-east-1.amazonaws.com/cert.pem',
    };

    it('loads S3 content only after verifying the configured topic and signature', async () => {
      const controller = await sesController();
      verifier.verify.mockResolvedValue(true);
      const action = { type: 'S3', bucketName: 'mail.example.org', objectKey: 'mail/a +b' };
      const stored = {
        ...envelope,
        TopicArn: 'topic',
        Message: JSON.stringify({ receipt: { action } }),
      };
      const raw = 'Content-Type: text/plain\r\n\r\nHello';
      const saved = process.env;
      process.env = {
        ...saved,
        ESCALATED_SES_TOPIC_ARN: 'topic',
        ESCALATED_SES_S3_BUCKET: 'mail.example.org',
        ESCALATED_SES_S3_KEY: 'testkey',
        ESCALATED_SES_S3_SECRET: 'testsecret',
        ESCALATED_SES_S3_REGION: 'us-east-1',
      };
      const get = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(raw));
      try {
        await expect(controller.receive({ ...stored, TopicArn: 'other' })).rejects.toThrow();
        expect(get).not.toHaveBeenCalled();
        await controller.receive(stored);
        expect(get).toHaveBeenCalledWith(
          'https://s3.us-east-1.amazonaws.com/mail.example.org/mail/a%20%2Bb',
          expect.objectContaining({ redirect: 'error' }),
        );
        expect(sesParser.parse).toHaveBeenCalledWith(stored, Buffer.from(raw));
        const parsed = new SESInboundParser().parse(stored, Buffer.from(raw));
        expect(parsed.textBody).toBe('Hello');
        get.mockResolvedValue(new Response('partial', { status: 206 }));
        await expect(controller.receive(stored)).rejects.toThrow();
        expect(sesParser.parse).toHaveBeenCalledTimes(1);
      } finally {
        process.env = saved;
        get.mockRestore();
      }
    });

    it('saves the attachments of a stored message under the upload rules', async () => {
      const storage = { put: jest.fn(async (name: string) => 'stored/' + name) };
      const attachmentRepo = { save: jest.fn(async (x) => ({ id: 7, ...x })) };
      const module: TestingModule = await Test.createTestingModule({
        controllers: [InboundEmailController],
        providers: [
          { provide: InboundRouterService, useValue: router },
          { provide: PostmarkInboundParser, useValue: parser },
          { provide: MailgunInboundParser, useValue: { parse: jest.fn() } },
          { provide: SESInboundParser, useValue: new SESInboundParser() },
          {
            provide: SnsSignatureVerifier,
            useValue: { verify: jest.fn().mockResolvedValue(true) },
          },
          { provide: getRepositoryToken(InboundEmail), useValue: inboundRepo },
          { provide: getRepositoryToken(Attachment), useValue: attachmentRepo },
          {
            provide: ESCALATED_OPTIONS,
            useValue: {
              maxFileSize: 1024,
              allowedFileTypes: ['application/pdf'],
              inbound: {
                provider: 'ses',
                replyDomain: 'x',
                replySecret: 'y',
                webhookSecret: 'z',
                ses: { attachmentStorage: storage },
              },
            },
          },
        ],
      }).compile();
      const controller = module.get(InboundEmailController);
      const action = { type: 'S3', bucketName: 'mail-bucket', objectKey: 'mail/1' };
      const stored = {
        Type: 'Notification',
        TopicArn: 'topic',
        Message: JSON.stringify({
          mail: { commonHeaders: { from: ['alice@x.com'], to: ['support@x.com'], subject: 'hi' } },
          receipt: { action },
        }),
      };
      const part = (headers: string, body: string) =>
        '--b1\r\n' + headers + '\r\n\r\n' + body + '\r\n';
      const raw =
        'Content-Type: multipart/mixed; boundary="b1"\r\n\r\n' +
        part('Content-Type: text/plain', 'Hello') +
        part(
          'Content-Type: application/pdf; name="a.pdf"\r\nContent-Disposition: attachment; filename="a.pdf"\r\nContent-Transfer-Encoding: base64',
          Buffer.from('%PDF-1.4 small').toString('base64'),
        ) +
        part(
          'Content-Type: application/x-msdownload\r\nContent-Disposition: attachment; filename="run.exe"\r\nContent-Transfer-Encoding: base64',
          Buffer.from('MZ').toString('base64'),
        ) +
        part(
          'Content-Type: application/pdf\r\nContent-Disposition: attachment; filename="big.pdf"\r\nContent-Transfer-Encoding: base64',
          Buffer.alloc(2048, 1).toString('base64'),
        ) +
        '--b1--\r\n';
      const saved = process.env;
      process.env = {
        ...saved,
        ESCALATED_SES_TOPIC_ARN: 'topic',
        ESCALATED_SES_S3_BUCKET: 'mail-bucket',
        ESCALATED_SES_S3_KEY: 'testkey',
        ESCALATED_SES_S3_SECRET: 'testsecret',
      };
      const get = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(raw));
      try {
        expect(await controller.receive(stored)).toEqual({ ok: true, outcome: 'ticket_created' });
      } finally {
        process.env = saved;
        get.mockRestore();
      }
      expect(storage.put).toHaveBeenCalledTimes(1);
      expect(storage.put).toHaveBeenCalledWith(
        expect.any(String),
        Buffer.from('%PDF-1.4 small'),
        'application/pdf',
      );
      expect(attachmentRepo.save).toHaveBeenCalledTimes(1);
      expect(attachmentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: 42,
          fileName: 'a.pdf',
          mimeType: 'application/pdf',
          fileSize: 14,
        }),
      );
    });

    it('refuses an SNS envelope whose signature does not verify, before parsing it', async () => {
      const controller = await sesController();
      await expect(controller.receive(envelope)).rejects.toBeInstanceOf(ForbiddenException);
      expect(verifier.verify).toHaveBeenCalledWith(envelope);
      expect(sesParser.parse).not.toHaveBeenCalled();
      expect(router.route).not.toHaveBeenCalled();
      expect(inboundRepo.save).not.toHaveBeenCalled();
    });

    it('routes an SNS envelope whose signature verifies', async () => {
      const controller = await sesController();
      verifier.verify.mockResolvedValue(true);
      expect(await controller.receive(envelope)).toEqual({ ok: true, outcome: 'ticket_created' });
      expect(sesParser.parse).toHaveBeenCalledWith(envelope);
    });

    it('reads the JSON text SNS posts as text/plain', async () => {
      const controller = await sesController();
      verifier.verify.mockResolvedValue(true);
      await controller.receive(JSON.stringify(envelope));
      expect(sesParser.parse).toHaveBeenCalledWith(envelope);
    });

    it('verifies with its own verifier when none is registered', async () => {
      const controller = await sesController(undefined, false);
      await expect(controller.receive(envelope)).rejects.toBeInstanceOf(ForbiddenException);
      expect(sesParser.parse).not.toHaveBeenCalled();
    });

    it('skips the check when inbound.ses.verifySignature is false', async () => {
      const controller = await sesController({ verifySignature: false });
      await controller.receive(envelope);
      expect(verifier.verify).not.toHaveBeenCalled();
      expect(sesParser.parse).toHaveBeenCalledWith(envelope);
    });
  });
});
