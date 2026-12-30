import { randomUUID } from 'node:crypto';
import type { Repository } from 'typeorm';
import type { Attachment } from '../../entities/attachment.entity';
import { extensionOf } from '../import-records';
import type { AttachmentStorage } from './attachment-downloader.service';

/** Per-file cap when `maxFileSize` is not configured. */
export const DEFAULT_INBOUND_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Types a browser runs or renders as markup. `image/*` and `text/*` do not include them. */
const ACTIVE_TYPES =
  /^(text\/(html|css|xml|xsl|vbscript|(x-)?(java|ecma)script)|[^/]+\/[^/]*\+xml)$/;

/** Files that run when opened, refused whatever their type claims, as in escalated-laravel. */
const BLOCKED_EXTENSIONS = new Set(
  (
    'exe bat cmd com msi scr pif vbs vbe js jse wsf wsh ps1 psm1 psd1 reg cpl hta inf lnk sct shb sys drv ' +
    'php phtml php3 php4 php5 phar sh bash csh ksh pl py rb dll so dylib'
  ).split(' '),
);

/** Whether `allowedFileTypes` lets an inbound file in. */
function allowedType(rules: string[] | undefined, fileName: string, mimeType: string): boolean {
  const name = fileName.toLowerCase();
  if (BLOCKED_EXTENSIONS.has(extensionOf(name.replace(/[. ]+$/, '')))) return false;
  const type = mimeType.split(';')[0].trim();
  return !!rules?.some((rule) => {
    if (rule.startsWith('.')) return name.endsWith(rule);
    if (rule.endsWith('/*')) return type.startsWith(rule.slice(0, -1)) && !ACTIVE_TYPES.test(type);
    return rule === mimeType || rule === type;
  });
}

/** An attachment as postal-mime returns it. */
export interface InboundFile {
  filename?: string | null;
  mimeType: string;
  content: string | ArrayBuffer | Uint8Array;
}

/** The part of a routing result that says where the message went. */
export interface DeliveredInbound {
  outcome: string;
  createdTicketId?: number | null;
  matchedTicketId?: number | null;
  createdReplyId?: number | null;
}

/** Whether a delivery created a ticket or a reply that attachments can belong to. */
export function acceptsAttachments(result: DeliveredInbound): boolean {
  const ticketId = result.createdTicketId ?? result.matchedTicketId;
  return (
    !!ticketId &&
    (result.outcome === 'ticket_created' ||
      (result.outcome === 'reply_added' && !!result.createdReplyId))
  );
}

/**
 * Saves the attachments of an inbound message that created a ticket or a
 * reply, under the same rules as uploads: each file at most `maxFileSize`
 * bytes (default 10 MiB) and of a type in `allowedFileTypes`, where `image/*`
 * and `text/*` leave out markup and scripts (HTML, SVG). Files that
 * break a rule are skipped. Returns how many were saved and skipped. A
 * storage or database error is thrown to the caller.
 */
export async function saveInboundAttachments(
  repo: Repository<Attachment>,
  storage: AttachmentStorage,
  limits: { maxFileSize?: number; allowedFileTypes?: string[] },
  result: DeliveredInbound,
  files: InboundFile[],
): Promise<{ saved: number; skipped: number }> {
  const ticketId = result.createdTicketId ?? result.matchedTicketId;
  if (!ticketId || !acceptsAttachments(result)) return { saved: 0, skipped: files.length };
  let saved = 0;
  for (const file of files) {
    const fileName = (file.filename || 'attachment')
      .replace(/[^\p{L}\p{N}_. -]/gu, '_')
      .slice(-255);
    const mimeType = file.mimeType.toLowerCase();
    const content =
      typeof file.content === 'string'
        ? Buffer.from(file.content)
        : Buffer.from(new Uint8Array(file.content));
    if (content.length > (limits.maxFileSize ?? DEFAULT_INBOUND_ATTACHMENT_BYTES)) continue;
    if (!allowedType(limits.allowedFileTypes, fileName, mimeType)) continue;
    const filePath = await storage.put(randomUUID(), content, mimeType);
    await repo.save({
      ticketId,
      replyId: result.createdReplyId ?? undefined,
      fileName,
      filePath,
      mimeType,
      fileSize: content.length,
    });
    saved++;
  }
  return { saved, skipped: files.length - saved };
}
