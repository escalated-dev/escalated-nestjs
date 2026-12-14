import { Logger } from '@nestjs/common';
import { In, type Repository } from 'typeorm';
import { type InboundEmail, type InboundEmailOutcome } from '../../entities/inbound-email.entity';
import type { InboundRouterService, InboundRouteResult } from './inbound-router.service';
import type { ParsedInboundEmail } from './inbound-parser.interface';

/** Outcomes after which a redelivery of the same Message-ID is not routed again. */
const HANDLED_OUTCOMES: InboundEmailOutcome[] = [
  'reply_added',
  'ticket_created',
  'ignored',
  'rejected',
];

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
  const earlier =
    typeof parsed.messageId === 'string' && parsed.messageId.trim()
      ? await repo.findOne({
          where: { parsedMessageId: parsed.messageId, outcome: In(HANDLED_OUTCOMES) },
          order: { id: 'DESC' },
        })
      : null;
  if (earlier) {
    Logger.log(
      `Skipped a redelivered inbound email: inbound #${earlier.id} already handled it (${earlier.outcome}).`,
      'InboundEmail',
    );
    return { outcome: earlier.outcome };
  }
  const result = await router.route(parsed);
  await repo.save({
    provider,
    rawPayload,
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
  return result;
}
