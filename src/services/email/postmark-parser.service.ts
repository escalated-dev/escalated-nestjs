import { Injectable } from '@nestjs/common';
import type { InboundEmailParser, ParsedInboundEmail } from './inbound-parser.interface';
import type { InboundFile } from './inbound-attachments';
import { fromOrderedHeaders } from './sender-authentication';

interface PostmarkHeader {
  Name: string;
  Value: string;
}
interface PostmarkFromFull {
  Email?: string;
  Name?: string;
}
interface PostmarkAttachment {
  Name?: string;
  Content?: string;
  ContentType?: string;
  ContentLength?: number;
  ContentID?: string;
}
interface PostmarkPayload {
  From?: string;
  FromName?: string;
  FromFull?: PostmarkFromFull;
  To?: string;
  Subject?: string;
  TextBody?: string;
  HtmlBody?: string;
  Headers?: PostmarkHeader[];
  Attachments?: PostmarkAttachment[];
}

@Injectable()
export class PostmarkInboundParser implements InboundEmailParser {
  parse(payload: unknown): ParsedInboundEmail {
    const p = (payload ?? {}) as PostmarkPayload;
    const headers = Array.isArray(p.Headers) ? p.Headers : [];

    const findHeader = (name: string): string | null => {
      const lower = name.toLowerCase();
      const hit = headers.find((h) => h?.Name?.toLowerCase() === lower);
      return hit ? hit.Value : null;
    };

    const references = (findHeader('References') ?? '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    return {
      from: p.From ?? p.FromFull?.Email ?? '',
      fromName: p.FromName ?? p.FromFull?.Name ?? null,
      to: p.To ?? '',
      subject: p.Subject ?? '',
      textBody: p.TextBody ?? '',
      htmlBody: p.HtmlBody ?? null,
      messageId: findHeader('Message-ID'),
      inReplyTo: findHeader('In-Reply-To'),
      references,
      headers: headers
        .filter((h) => typeof h?.Name === 'string' && h.Name !== '')
        .map((h) => ({ name: h.Name, value: String(h.Value ?? '') })),
      // The first Authentication-Results in Postmark's Headers list, which is
      // in message order, top first. It is trusted only once its authserv-id
      // is listed (agent_replies_trusted_authserv_ids).
      authentication: fromOrderedHeaders(
        headers.map((h) => ({ name: String(h?.Name ?? ''), value: String(h?.Value ?? '') })),
      ),
      attachments: attachments(p.Attachments),
    };
  }
}

/**
 * The files Postmark sends base64-encoded in `Attachments`. Inline images
 * (those with a `ContentID`) are files too and are kept. An entry without
 * content is left out.
 */
function attachments(list: unknown): InboundFile[] {
  if (!Array.isArray(list)) return [];
  const files: InboundFile[] = [];
  for (const entry of list as PostmarkAttachment[]) {
    if (!entry || typeof entry !== 'object' || typeof entry.Content !== 'string') continue;
    files.push({
      filename: typeof entry.Name === 'string' ? entry.Name : null,
      mimeType:
        typeof entry.ContentType === 'string' && entry.ContentType !== ''
          ? entry.ContentType
          : 'application/octet-stream',
      content: Buffer.from(entry.Content, 'base64'),
    });
  }
  return files;
}
