import { readStoredSes } from '../services/email/ses-storage';
import {
  Body,
  Controller,
  ForbiddenException,
  Inject,
  Logger,
  Optional,
  Post,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InboundRouterService } from '../services/email/inbound-router.service';
import { PostmarkInboundParser } from '../services/email/postmark-parser.service';
import { MailgunInboundParser } from '../services/email/mailgun-parser.service';
import { SESInboundParser } from '../services/email/ses-parser.service';
import { SnsSignatureVerifier } from '../services/email/sns-signature';
import type { InboundEmailParser } from '../services/email/inbound-parser.interface';
import { InboundEmail } from '../entities/inbound-email.entity';
import { Attachment } from '../entities/attachment.entity';
import {
  acceptsAttachments,
  saveInboundAttachments,
  type DeliveredInbound,
  type InboundFile,
} from '../services/email/inbound-attachments';
import type { AttachmentStorage } from '../services/email/attachment-downloader.service';
import { InboundWebhookSignatureGuard } from '../guards/inbound-webhook-signature.guard';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';

import { deliverInbound } from '../services/email/deliver-inbound';

@Controller('escalated/webhook/email')
@UseGuards(InboundWebhookSignatureGuard)
export class InboundEmailController {
  constructor(
    private readonly router: InboundRouterService,
    private readonly postmarkParser: PostmarkInboundParser,
    private readonly mailgunParser: MailgunInboundParser,
    private readonly sesParser: SESInboundParser,
    @InjectRepository(InboundEmail)
    private readonly inboundRepo: Repository<InboundEmail>,
    @Inject(ESCALATED_OPTIONS)
    private readonly options: EscalatedModuleOptions,
    @Optional() sns?: SnsSignatureVerifier,
    @Optional()
    @InjectRepository(Attachment)
    private readonly attachments?: Repository<Attachment>,
  ) {
    this.sns = sns ?? new SnsSignatureVerifier();
  }

  private readonly logger = new Logger(InboundEmailController.name);
  private readonly sns: SnsSignatureVerifier;

  @Post('inbound')
  async receive(@Body() body: unknown): Promise<{ ok: boolean; outcome: string }> {
    const provider = this.options.inbound?.provider ?? 'postmark';
    if (provider === 'ses') body = await this.verifiedSnsEnvelope(body);
    const parser = this.pickParser(provider);
    // Only the signed envelope is persisted, never a second copy of the stored MIME.
    const raw = provider === 'ses' ? await this.loadStoredMessage(body) : undefined;
    const parsed = raw ? this.sesParser.parse(body, raw) : parser.parse(body);

    const receipt = await deliverInbound(
      this.inboundRepo,
      this.router,
      provider,
      parsed,
      (body ?? {}) as Record<string, unknown>,
    );
    if (raw && acceptsAttachments(receipt)) await this.saveStoredAttachments(raw, receipt);
    if (!raw && provider !== 'ses' && parsed.attachments?.length && acceptsAttachments(receipt))
      await this.saveAttachments(
        parsed.attachments,
        receipt,
        this.options.inbound?.postmark?.attachmentStorage,
        'a Postmark message',
        'inbound.postmark.attachmentStorage',
      );
    return { ok: receipt.outcome !== 'error', outcome: receipt.outcome };
  }

  /**
   * The attachments of a message SES stored in S3, saved through
   * `inbound.ses.attachmentStorage` under the upload rules, as IMAP saves
   * them. The message is already delivered, so a failure here is logged and
   * not retried.
   */
  private async saveStoredAttachments(raw: Buffer, receipt: DeliveredInbound): Promise<void> {
    let files: InboundFile[];
    try {
      const { default: PostalMime } = await import('postal-mime');
      files = (await PostalMime.parse(raw)).attachments;
    } catch {
      this.logger.warn(
        'Attachments of an SES message stored in S3 were not saved: install postal-mime to read them.',
      );
      return;
    }
    if (files.length === 0) return;
    await this.saveAttachments(
      files,
      receipt,
      this.options.inbound?.ses?.attachmentStorage,
      'an SES message stored in S3',
      'inbound.ses.attachmentStorage',
    );
  }

  /**
   * Saves files a delivered message carried through the configured storage,
   * under the upload rules. The message is already delivered, so a missing
   * storage or a failure is logged and not retried.
   */
  private async saveAttachments(
    files: InboundFile[],
    receipt: DeliveredInbound,
    storage: AttachmentStorage | undefined,
    source: string,
    option: string,
  ): Promise<void> {
    if (!storage || !this.attachments) {
      this.logger.warn(
        `Dropped ${files.length} attachment(s) of ${source}: set ${option} to save them.`,
      );
      return;
    }
    try {
      const { skipped } = await saveInboundAttachments(
        this.attachments,
        storage,
        this.options,
        receipt,
        files,
      );
      if (skipped > 0)
        this.logger.warn(
          `Skipped ${skipped} attachment(s) of ${source}: over maxFileSize or not in allowedFileTypes.`,
        );
    } catch (error) {
      this.logger.warn(`Could not save the attachments of ${source}: ${(error as Error).message}`);
    }
  }

  private async loadStoredMessage(body: unknown): Promise<Buffer | undefined> {
    const envelope = body as { Type?: string; Message?: string; TopicArn?: string } | null;
    if (
      envelope?.Type !== 'Notification' ||
      !envelope.Message ||
      !process.env.ESCALATED_SES_S3_BUCKET
    )
      return undefined;
    const message = JSON.parse(envelope.Message);
    if (message.content) return undefined;
    const topic = process.env.ESCALATED_SES_TOPIC_ARN;
    const verified =
      this.options.inbound?.ses?.verifySignature !== false &&
      !!topic &&
      envelope.TopicArn === topic;
    return readStoredSes(message.receipt?.action, verified);
  }

  /**
   * An SES delivery is an SNS envelope. Its signature is checked against the
   * certificate AWS publishes (SignatureVersion 1 or 2), so the SES receipt
   * verdicts agent replies by email rely on really came from AWS. SNS posts
   * the envelope as text/plain JSON, which is read too. A host that cannot
   * reach sns.<region>.amazonaws.com can turn the check off with
   * `inbound.ses.verifySignature: false`.
   */
  private async verifiedSnsEnvelope(body: unknown): Promise<unknown> {
    if (this.options.inbound?.ses?.verifySignature !== false) {
      if (!(await this.sns.verify(body))) {
        this.logger.warn('Rejected an SES inbound request: the SNS signature did not verify.');
        throw new ForbiddenException('Invalid SNS signature');
      }
    }
    if (typeof body === 'string') {
      try {
        return JSON.parse(body);
      } catch {
        return body;
      }
    }
    return body;
  }

  /**
   * Pick the inbound parser keyed by the provider string on
   * EscalatedModuleOptions.inbound.provider. Falls back to Postmark
   * for backwards compatibility if the provider value isn't
   * recognized — matches the previous behavior when only Postmark
   * was supported.
   */
  private pickParser(provider: string): InboundEmailParser {
    switch (provider) {
      case 'mailgun':
        return this.mailgunParser;
      case 'ses':
        return this.sesParser;
      case 'postmark':
      default:
        return this.postmarkParser;
    }
  }
}
