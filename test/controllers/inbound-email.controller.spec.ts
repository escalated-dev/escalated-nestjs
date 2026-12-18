import { ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { InboundEmailController } from '../../src/controllers/inbound-email.controller';
import { InboundRouterService } from '../../src/services/email/inbound-router.service';
import { PostmarkInboundParser } from '../../src/services/email/postmark-parser.service';
import { MailgunInboundParser } from '../../src/services/email/mailgun-parser.service';
import { SESInboundParser } from '../../src/services/email/ses-parser.service';
import { SnsSignatureVerifier } from '../../src/services/email/sns-signature';
import { InboundEmail } from '../../src/entities/inbound-email.entity';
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
