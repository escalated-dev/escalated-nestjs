import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';
import { Attachment } from '../entities/attachment.entity';
import { InboundEmail } from '../entities/inbound-email.entity';
import { deliverInbound } from '../services/email/deliver-inbound';
import { InboundRouterService } from '../services/email/inbound-router.service';
import { htmlToText } from '../services/email/quoted-reply';
import { fromOrderedHeaders } from '../services/email/sender-authentication';

type Mailbox = NonNullable<NonNullable<EscalatedModuleOptions['inbound']>['imap']>;
const MAX_BYTES = 10 * 1024 * 1024;

@Injectable()
export class ImapPollService {
  private running = false;
  private offset = 0;
  private readonly logger = new Logger(ImapPollService.name);

  constructor(
    @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions,
    @InjectRepository(InboundEmail) private readonly receipts: Repository<InboundEmail>,
    @InjectRepository(Attachment) private readonly attachments: Repository<Attachment>,
    private readonly router: InboundRouterService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async poll(): Promise<void> {
    const config = this.options.inbound?.imap;
    if (!config?.enabled || this.running) return;
    this.running = true;
    try {
      const { ImapFlow } = await import('imapflow');
      const startTLS = config.encryption === 'tls';
      const client = new ImapFlow({
        host: config.host,
        port: config.port ?? (startTLS ? 143 : 993),
        secure: !startTLS,
        doSTARTTLS: startTLS,
        auth: { user: config.username, pass: config.password },
        logger: false,
      });
      client.on('error', () => client.close());
      try {
        await client.connect();
        const box = await client.mailboxOpen(config.mailbox ?? 'INBOX');
        const byUid = { uid: true };
        const unread = await client.search({ seen: false, deleted: false }, byUid);
        if (!unread || !box.uidValidity) throw new Error('Cannot read mailbox');
        // Rotate past persistent failures without advancing past messages removed from UNSEEN.
        if (this.offset >= unread.length) this.offset = 0;
        for (const uid of unread.slice(this.offset, this.offset + 20)) {
          try {
            const mail = await client.fetchOne(
              String(uid),
              {
                size: true,
                source: { maxLength: MAX_BYTES + 1 },
              },
              byUid,
            );
            if (
              !mail ||
              !mail.source?.length ||
              mail.source.length > MAX_BYTES ||
              (mail.size && mail.size !== mail.source.length)
            )
              throw new Error('Invalid message size');
            if (
              (await this.deliver(config, mail.source, uid, box.uidValidity)) &&
              (await client.messageFlagsAdd(String(uid), ['\\Seen'], byUid))
            )
              continue;
          } catch {
            // Neither server diagnostics nor message content belongs in the application log.
          }
          this.offset++;
          this.logger.warn('Left an unprocessed IMAP message unread. UID ' + uid);
        }
        await client.logout();
      } finally {
        client.close();
      }
    } catch {
      this.logger.error(
        'Unable to poll IMAP. Check mailbox settings and install imapflow and postal-mime.',
      );
    } finally {
      this.running = false;
    }
  }

  private async deliver(config: Mailbox, source: Buffer, uid: number, validity: bigint) {
    const { default: PostalMime } = await import('postal-mime');
    const mail = await PostalMime.parse(source);
    if (!mail.from?.address || mail.headers.filter((h) => h.key === 'from').length !== 1)
      return false;
    const headers = mail.headers.map(({ originalKey, value }) => ({ name: originalKey, value }));
    const key = createHash('sha256')
      .update([config.host, config.username, config.mailbox ?? 'INBOX', validity, uid].join('\0'))
      .digest('hex');
    const result = await deliverInbound(
      this.receipts,
      this.router,
      'imap',
      {
        from: mail.from.address,
        fromName: mail.from.name || null,
        to: mail.to?.[0]?.address || mail.deliveredTo || '',
        subject: mail.subject ?? '',
        textBody: mail.text || htmlToText(mail.html ?? ''),
        htmlBody: mail.html ?? null,
        messageId: mail.messageId?.trim() || '<imap-' + key + '@escalated.local>',
        inReplyTo: mail.inReplyTo ?? null,
        references: mail.references?.trim().split(/\s+/) ?? [],
        headers,
        authentication: fromOrderedHeaders(headers),
      },
      { uid, uidValidity: String(validity) },
    );
    const ticketId = result.createdTicketId ?? result.matchedTicketId;
    if (
      config.attachmentStorage &&
      ticketId &&
      (result.outcome === 'ticket_created' ||
        (result.outcome === 'reply_added' && result.createdReplyId))
    ) {
      for (const file of mail.attachments) {
        const fileName = (file.filename || 'attachment')
          .replace(/[^\p{L}\p{N}_. -]/gu, '_')
          .slice(-255);
        const mimeType = file.mimeType.toLowerCase();
        const content =
          typeof file.content === 'string'
            ? Buffer.from(file.content)
            : Buffer.from(new Uint8Array(file.content));
        if (content.length > (this.options.maxFileSize ?? MAX_BYTES)) continue;
        if (
          !this.options.allowedFileTypes?.some((rule) =>
            rule.startsWith('.')
              ? fileName.toLowerCase().endsWith(rule)
              : rule.endsWith('/*')
                ? mimeType.startsWith(rule.slice(0, -1))
                : rule === mimeType,
          )
        )
          continue;
        const filePath = await config.attachmentStorage.put(randomUUID(), content, mimeType);
        await this.attachments.save({
          ticketId,
          replyId: result.createdReplyId,
          fileName,
          filePath,
          mimeType,
          fileSize: content.length,
        });
      }
    }
    return result.outcome !== 'error';
  }
}
