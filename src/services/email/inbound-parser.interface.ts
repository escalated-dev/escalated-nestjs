import type { InboundFile } from './inbound-attachments';
import type { SenderAuthenticationResult } from './sender-authentication';

/** One header of an inbound message, as the provider gave it. */
export interface InboundHeader {
  name: string;
  value: string;
}

/**
 * Provider-agnostic shape of a parsed inbound email.
 */
export interface ParsedInboundEmail {
  from: string;
  fromName: string | null;
  to: string;
  subject: string;
  textBody: string;
  htmlBody: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  /**
   * The message's headers in message order (top first), repeats kept, as far
   * as the provider sends them. Optional so parsers written before it existed
   * keep compiling; agent replies by email read To, Delivered-To,
   * X-Original-To and the auto-reply headers from it.
   */
  headers?: InboundHeader[];
  /**
   * Sender-authentication results (SPF, DKIM, DMARC) from the receiving side,
   * or null when the provider gives none. See sender-authentication.ts for
   * which results are trusted.
   */
  authentication?: SenderAuthenticationResult | null;
  /**
   * Files the provider sent with the webhook request itself (Postmark's
   * base64 `Attachments`, Mailgun's multipart `attachment-N` files), inline
   * images included. Optional so parsers
   * written before it existed keep compiling.
   */
  attachments?: InboundFile[];
}

/**
 * Implemented per-provider (Postmark, Mailgun, SendGrid, ...).
 * Input type is `unknown` because each provider has a different schema;
 * the implementation is responsible for safely narrowing.
 */
export interface InboundEmailParser {
  parse(payload: unknown): ParsedInboundEmail;
}

/** Every value of a header (case-insensitive name), in message order. */
export function headerValues(parsed: ParsedInboundEmail, name: string): string[] {
  const wanted = name.toLowerCase();
  return (parsed.headers ?? [])
    .filter((header) => String(header?.name ?? '').toLowerCase() === wanted)
    .map((header) => String(header.value ?? ''));
}

/**
 * Every address this message was delivered to, as far as we can tell: the
 * provider's recipient, then the To, Delivered-To and X-Original-To headers,
 * in that order, without repeats (compared ignoring case; the first spelling
 * is kept, since a user id in the address may be case-sensitive).
 */
export function recipientAddresses(parsed: ParsedInboundEmail): string[] {
  const values = [parsed.to ?? ''];
  for (const header of parsed.headers ?? []) {
    const name = String(header?.name ?? '').toLowerCase();
    if (name === 'to' || name === 'delivered-to' || name === 'x-original-to') {
      values.push(String(header.value ?? ''));
    }
  }
  const seen = new Map<string, string>();
  for (const value of values) {
    for (const address of value.match(/[^\s<>,;:"'()]+@[^\s<>,;:"'()]+/g) ?? []) {
      const key = address.toLowerCase();
      if (!seen.has(key)) seen.set(key, address);
    }
  }
  return [...seen.values()];
}

/** The domain of the From address, lower-cased. */
export function fromDomain(parsed: ParsedInboundEmail): string {
  const at = (parsed.from ?? '').lastIndexOf('@');
  return at === -1
    ? ''
    : parsed.from
        .slice(at + 1)
        .trim()
        .toLowerCase();
}

/**
 * An out-of-office or other machine reply (RFC 3834 Auto-Submitted other than
 * "no", Precedence bulk/junk/auto_reply, X-Autoreply, X-Autorespond), as
 * escalated-laravel checks.
 */
export function isAutoReply(parsed: ParsedInboundEmail): boolean {
  const first = (name: string) => (headerValues(parsed, name)[0] ?? '').trim().toLowerCase();
  const autoSubmitted = first('auto-submitted').split(';')[0].trim();
  if (autoSubmitted !== '' && autoSubmitted !== 'no') return true;
  if (['bulk', 'junk', 'auto_reply'].includes(first('precedence'))) return true;
  return first('x-autoreply') !== '' || first('x-autorespond') !== '';
}
