import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { In, LessThan, type Repository } from 'typeorm';
import { type InboundEmail, type InboundEmailOutcome } from '../../entities/inbound-email.entity';
import type { InboundRouterService, InboundRouteResult } from './inbound-router.service';
import type { ParsedInboundEmail } from './inbound-parser.interface';
import { delivery } from './inbound-write';

/** Outcomes after which a redelivery of the same Message-ID is not routed again. */
export const HANDLED_OUTCOMES: InboundEmailOutcome[] = [
  'reply_added',
  'ticket_created',
  'ignored',
  'rejected',
];

/** The unique key a message is recognized by when it is delivered again. */
export function inboundDeliveryKey(sender: string | null, messageId: string): string {
  return createHash('sha256')
    .update((sender ?? '').trim().toLowerCase() + '\0' + messageId.trim())
    .digest('hex');
}

export async function deliverInbound(
  repo: Repository<InboundEmail>,
  router: InboundRouterService,
  provider: string,
  parsed: ParsedInboundEmail,
  rawPayload: Record<string, unknown>,
): Promise<InboundRouteResult> {
  // Providers retry a delivery they think failed. A Message-ID already
  // handled (a reply, a ticket, or on purpose ignored or rejected) is
  // answered as before and not routed again, so a retry cannot post a second
  // reply, open a second ticket or send a second rejection notice. Only
  // attempts that ended in an error are tried again.
  const id = parsed.messageId?.trim();
  const sender = parsed.from?.trim().toLowerCase() || null;
  const deliveryKey = id ? inboundDeliveryKey(sender, id) : null;
  // Also recognize completed rows from before the unique key migration.
  const earlier = id
    ? await repo.findOne({
        where: { parsedMessageId: id, parsedFrom: sender ?? '', outcome: In(HANDLED_OUTCOMES) },
        order: { id: 'DESC' },
      })
    : null;
  if (earlier && earlier.outcome !== 'processing') {
    Logger.log(
      `Skipped a redelivered inbound email: inbound #${earlier.id} already handled it (${earlier.outcome}).`,
      'InboundEmail',
    );
    return { outcome: earlier.outcome };
  }
  const fields = {
    provider,
    rawPayload,
    parsedFrom: sender,
    parsedSubject: parsed.subject || null,
    parsedMessageId: id || null,
    parsedInReplyTo: parsed.inReplyTo,
  };
  let claim: InboundEmail | undefined;
  if (deliveryKey) {
    try {
      claim = await repo.save({ ...fields, deliveryKey, outcome: 'processing' });
    } catch (error) {
      const owner = await repo.findOneBy({ deliveryKey });
      if (!owner) throw error;
      if (owner.outcome !== 'processing') return { outcome: owner.outcome };
      // A crashed worker cannot release its key. Only one replacement may
      // reclaim a stale attempt. A busy IMAP delivery must stay unread.
      const cutoff = new Date(Date.now() - 10 * 60_000);
      const released = await repo.update(
        { id: owner.id, deliveryKey, outcome: 'processing', createdAt: LessThan(cutoff) },
        { deliveryKey: null, outcome: 'error', error: 'Delivery timed out' },
      );
      if (!released.affected) return { outcome: provider === 'imap' ? 'error' : 'ignored' };
      return deliverInbound(repo, router, provider, parsed, rawPayload);
    }
  }
  let result: InboundRouteResult;
  const attempt: { claim?: InboundEmail; committed?: InboundRouteResult } = { claim };
  try {
    result = await delivery.run(attempt, () => router.route(parsed));
  } catch (error) {
    if (claim && !attempt.committed) {
      await repo.update(
        { id: claim.id, deliveryKey: claim.deliveryKey! },
        {
          deliveryKey: null,
          outcome: 'error',
          error: 'Routing failed',
        },
      );
    }
    throw error;
  }
  if (attempt.committed) return attempt.committed;
  await repo.save({
    ...fields,
    id: claim?.id,
    deliveryKey: result.outcome === 'error' ? null : deliveryKey,
    matchedTicketId: result.matchedTicketId ?? null,
    createdTicketId: result.createdTicketId ?? null,
    createdReplyId: result.createdReplyId ?? null,
    outcome: result.outcome,
    error: result.error ?? null,
  });
  return result;
}
