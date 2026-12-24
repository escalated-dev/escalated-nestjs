import { Injectable } from '@nestjs/common';
import type {
  InboundEmailParser,
  InboundHeader,
  ParsedInboundEmail,
} from './inbound-parser.interface';
import type { InboundFile } from './inbound-attachments';
import { fromOrderedHeaders } from './sender-authentication';

/**
 * A file of Mailgun's multipart post, in the shape the multipart parser
 * gives it (multer's memory storage).
 */
export interface MailgunPostedFile {
  fieldname: string;
  originalname?: string;
  mimetype?: string;
  buffer: Buffer;
}

interface MailgunPayload {
  sender?: string;
  from?: string;
  recipient?: string;
  To?: string;
  subject?: string;
  'body-plain'?: string;
  'body-html'?: string;
  'Message-Id'?: string;
  'In-Reply-To'?: string;
  References?: string;
  /** JSON list of [name, value] pairs, in message order. */
  'message-headers'?: string | unknown[];
  /** A stored message's notification: JSON list of its files, each behind a URL. */
  attachments?: string | unknown[];
}

/**
 * Parses Mailgun's inbound webhook payload into a
 * {@link ParsedInboundEmail}. Mailgun posts a flat form body (multipart
 * when the message has files) with lower-cased field names plus a few
 * canonical-cased headers: {@code sender} / {@code from} /
 * {@code recipient} / {@code subject} / {@code body-plain} /
 * {@code body-html} / {@code Message-Id} / {@code In-Reply-To} /
 * {@code References}. The files come as {@code attachment-1..N}, inline
 * images included, and are passed in as `files`.
 *
 * Selected by `options.inbound.provider: 'mailgun'` in the host app's
 * module config. The controller picks this parser or
 * {@link PostmarkInboundParser} based on the configured value.
 */
@Injectable()
export class MailgunInboundParser implements InboundEmailParser {
  parse(payload: unknown, files?: MailgunPostedFile[]): ParsedInboundEmail {
    const p = (payload ?? {}) as MailgunPayload;

    const references = (p.References ?? '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const headers = messageHeaders(p['message-headers']);
    const fromRaw = p.from ?? '';
    const fromEmail = p.sender ?? extractEmail(fromRaw) ?? fromRaw;
    const fromName = extractDisplayName(fromRaw);

    return {
      from: fromEmail,
      fromName,
      to: p.recipient ?? p.To ?? '',
      subject: p.subject ?? '',
      textBody: p['body-plain'] ?? '',
      htmlBody: p['body-html'] ?? null,
      messageId: p['Message-Id'] ?? null,
      inReplyTo: p['In-Reply-To'] ?? null,
      references,
      headers,
      // The first Authentication-Results in message-headers (message order,
      // top first). Trusted only once its authserv-id is listed.
      authentication: fromOrderedHeaders(headers),
      attachments: [...postedAttachments(files), ...jsonAttachments(p.attachments)],
    };
  }
}

/**
 * The `attachment-N` files of a multipart post, in number order (so
 * attachment-10 comes after attachment-9). Files under other field names
 * are left out.
 */
function postedAttachments(files: MailgunPostedFile[] | undefined): InboundFile[] {
  if (!Array.isArray(files)) return [];
  return files
    .map((file) => ({ file, n: /^attachment-(\d+)$/.exec(file?.fieldname ?? '') }))
    .filter(
      (entry): entry is { file: MailgunPostedFile; n: RegExpExecArray } =>
        !!entry.n && Buffer.isBuffer(entry.file.buffer),
    )
    .sort((a, b) => Number(a.n[1]) - Number(b.n[1]))
    .map(({ file }) => ({
      filename: file.originalname || null,
      mimeType: file.mimetype || 'application/octet-stream',
      content: file.buffer,
    }));
}

interface MailgunAttachmentEntry {
  filename?: unknown;
  name?: unknown;
  'content-type'?: unknown;
  content?: unknown;
  url?: unknown;
}

/** The `attachments` field: a list, or the JSON text of one. */
function attachmentEntries(raw: unknown): MailgunAttachmentEntry[] {
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.filter(
    (entry): entry is MailgunAttachmentEntry => !!entry && typeof entry === 'object',
  );
}

/**
 * The files of a JSON post (a route forwarding to a URL ending in `json`):
 * `attachments` entries with base64 `content`.
 */
function jsonAttachments(raw: unknown): InboundFile[] {
  return attachmentEntries(raw)
    .filter((entry) => typeof entry.content === 'string')
    .map((entry) => ({
      filename: typeof entry.filename === 'string' && entry.filename ? entry.filename : null,
      mimeType:
        typeof entry['content-type'] === 'string' && entry['content-type']
          ? entry['content-type']
          : 'application/octet-stream',
      content: Buffer.from(entry.content as string, 'base64'),
    }));
}

/**
 * How many files a stored message's notification lists only by URL. Mailgun
 * serves them only with the account's API key, which this package does not
 * hold, so they are not fetched.
 */
export function mailgunStoredAttachmentCount(payload: unknown): number {
  return attachmentEntries((payload as MailgunPayload | null)?.attachments).filter(
    (entry) => typeof entry.url === 'string' && typeof entry.content !== 'string',
  ).length;
}

/** Mailgun's `message-headers`: a JSON list of [name, value] pairs. */
function messageHeaders(raw: string | unknown[] | undefined): InboundHeader[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const headers: InboundHeader[] = [];
  for (const entry of list) {
    if (
      Array.isArray(entry) &&
      entry.length === 2 &&
      typeof entry[0] === 'string' &&
      entry[0] !== '' &&
      ['string', 'number'].includes(typeof entry[1])
    ) {
      headers.push({ name: entry[0], value: String(entry[1]) });
    }
  }
  return headers;
}

/**
 * Mailgun's `from` is typically `"Display Name <email@host>"`; strip
 * the display name and return just the email portion. Falls back to
 * null when the value has no angle-bracketed email.
 */
function extractEmail(raw: string): string | null {
  if (!raw) return null;
  const match = raw.match(/<([^>]+)>/);
  return match ? match[1].trim() : null;
}

/**
 * Extract the display name from `"Display Name <email@host>"`.
 * Returns null when there's no display name or no angle-bracketed
 * email.
 */
function extractDisplayName(raw: string): string | null {
  if (!raw || !raw.includes('<')) return null;
  const name = raw.substring(0, raw.indexOf('<')).trim().replace(/^"|"$/g, '');
  return name.length > 0 ? name : null;
}
