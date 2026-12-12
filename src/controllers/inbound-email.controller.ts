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
import { InboundWebhookSignatureGuard } from '../guards/inbound-webhook-signature.guard';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';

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
    const parsed = parser.parse(body);
    const result = await this.router.route(parsed);

    await this.inboundRepo.save({
      provider,
      rawPayload: (body ?? {}) as Record<string, unknown>,
      parsedFrom: parsed.from || null,
      parsedSubject: parsed.subject || null,
      parsedMessageId: parsed.messageId,
      parsedInReplyTo: parsed.inReplyTo,
      matchedTicketId: result.matchedTicketId ?? null,
      createdTicketId: result.createdTicketId ?? null,
      createdReplyId: result.createdReplyId ?? null,
      outcome: result.outcome,
      error: result.error ?? null,
    });

    const ok = result.outcome !== 'error';
    return { ok, outcome: result.outcome };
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
