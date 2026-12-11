import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Build an RFC 5322 Message-ID for outbound email. Format:
 *   <ticket-{ticketId}@{domain}>           — initial ticket email
 *   <ticket-{ticketId}-reply-{replyId}@{domain}> — agent reply
 *
 * Parsed back by parseTicketIdFromMessageId to resolve inbound replies.
 */
export function buildMessageId(
  ticketId: number,
  replyId: number | null | undefined,
  domain: string,
): string {
  const body =
    typeof replyId === 'number' && Number.isFinite(replyId)
      ? `ticket-${ticketId}-reply-${replyId}`
      : `ticket-${ticketId}`;
  return `<${body}@${domain}>`;
}

/**
 * Extract the ticket id from a message id we issued, or null if none.
 * Accepts the header value with or without the angle brackets.
 */
export function parseTicketIdFromMessageId(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = raw.match(/ticket-(\d+)(?:-reply-\d+)?@/i);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
}

function sign(ticketId: number, secret: string): string {
  return createHmac('sha256', secret).update(String(ticketId)).digest('hex').slice(0, 8);
}

/**
 * Build a signed Reply-To address of the form:
 *   reply+{ticketId}.{hmac8}@{domain}
 *
 * Inbound provider webhook verifies the signature before routing the reply
 * to the ticket. Surviving-through-threading concern: even when clients
 * strip our Message-ID / In-Reply-To headers, the Reply-To address still
 * carries the identity.
 */
export function buildReplyTo(ticketId: number, secret: string, domain: string): string {
  return `reply+${ticketId}.${sign(ticketId, secret)}@${domain}`;
}

/**
 * Verify a reply-to local part. Returns `{ ok: true, ticketId }` on match,
 * `{ ok: false }` otherwise.
 */
export function verifyReplyTo(
  address: string,
  secret: string,
): { ok: true; ticketId: number } | { ok: false } {
  const at = address.indexOf('@');
  if (at <= 0) return { ok: false };
  const local = address.slice(0, at);
  const match = local.match(/^reply\+(\d+)\.([a-f0-9]{8})$/i);
  if (!match) return { ok: false };
  const ticketId = Number(match[1]);
  if (!Number.isFinite(ticketId)) return { ok: false };
  const expected = sign(ticketId, secret);
  if (match[2].toLowerCase() !== expected.toLowerCase()) return { ok: false };
  return { ok: true, ticketId };
}

/*
 * Agent Reply-To (agent reply by email):
 *   reply+{ticketId}.a{userId}.{mac16}@{domain}
 *
 * Given only to a staff member's notifications. It names the ticket and the
 * recipient, and the MAC (the first 16 hex characters of HMAC-SHA256 over
 * "{ticketId}|{userId}|agent") binds the two, so it cannot be edited to point
 * at another ticket or another person. The requester format above is
 * unchanged. Same format and MAC as escalated-laravel's MessageIdUtil.
 */

/** Hex characters of HMAC-SHA256 kept in an agent Reply-To (64 bits). */
export const AGENT_MAC_LENGTH = 16;

/**
 * User ids that may appear in an agent Reply-To. Anything else would not be a
 * valid email local part, so such a user keeps the ticket's Reply-To.
 */
const AGENT_USER_ID = '[A-Za-z0-9-]{1,64}';
const AGENT_USER_ID_PATTERN = new RegExp(`^${AGENT_USER_ID}$`);
const AGENT_LOCAL_PART = new RegExp(
  `^reply\\+(\\d+)\\.a(${AGENT_USER_ID})\\.([a-f0-9]{${AGENT_MAC_LENGTH}})$`,
  'i',
);

function signAgent(ticketId: number, userId: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${ticketId}|${userId}|agent`)
    .digest('hex')
    .slice(0, AGENT_MAC_LENGTH);
}

/**
 * Build an agent Reply-To, or null when the user id cannot be written into an
 * address.
 */
export function buildAgentReplyTo(
  ticketId: number,
  userId: string | number,
  secret: string,
  domain: string,
): string | null {
  const id = String(userId);
  if (!AGENT_USER_ID_PATTERN.test(id) || !Number.isSafeInteger(ticketId)) return null;
  return `reply+${ticketId}.a${id}.${signAgent(ticketId, id, secret)}@${domain}`;
}

function parseAgentReplyTo(
  address: string | null | undefined,
): { ticketId: number; userId: string; mac: string } | null {
  if (!address) return null;
  const at = address.lastIndexOf('@');
  const local = at === -1 ? address : address.slice(0, at);
  const match = local.match(AGENT_LOCAL_PART);
  if (!match) return null;
  const ticketId = Number(match[1]);
  if (!Number.isSafeInteger(ticketId)) return null;
  return { ticketId, userId: match[2], mac: match[3] };
}

/**
 * Whether an address has the agent Reply-To shape. Says nothing about whether
 * its MAC is valid: use verifyAgentReplyTo for that.
 */
export function isAgentReplyTo(address: string | null | undefined): boolean {
  return parseAgentReplyTo(address) !== null;
}

/**
 * Verify an agent Reply-To (full address or local part). Returns the ticket id
 * and the user id, as written (a number, a UUID or a ULID), when the MAC
 * matches; null otherwise. The MAC is compared in constant time, ignoring case.
 */
export function verifyAgentReplyTo(
  address: string | null | undefined,
  secret: string,
): { ticketId: number; userId: string } | null {
  if (!secret) return null;
  const parsed = parseAgentReplyTo(address);
  if (!parsed) return null;
  const expected = Buffer.from(signAgent(parsed.ticketId, parsed.userId, secret));
  const given = Buffer.from(parsed.mac.toLowerCase());
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return { ticketId: parsed.ticketId, userId: parsed.userId };
}
