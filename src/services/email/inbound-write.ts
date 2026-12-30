import { AsyncLocalStorage } from 'node:async_hooks';
import type { Repository } from 'typeorm';
import { inTransaction } from '../transaction';
import { InboundEmail } from '../../entities/inbound-email.entity';
import type { Reply } from '../../entities/reply.entity';
import type { Ticket } from '../../entities/ticket.entity';
import type { InboundRouteResult } from './inbound-router.service';

interface Delivery {
  claim?: InboundEmail;
  committed?: InboundRouteResult;
}

export const delivery = new AsyncLocalStorage<Delivery>();

/** Record the first ticket or reply before listeners run on separate connections. */
export async function saveInboundWrite<T extends Ticket | Reply>(
  repo: Repository<T>,
  entity: T,
  outcome: (saved: T) => InboundRouteResult,
): Promise<T> {
  const current = delivery.getStore();
  const claim = current?.claim;
  if (!current || current.committed || !claim?.deliveryKey) {
    return inTransaction(repo.manager, (manager) => manager.withRepository(repo).save(entity));
  }
  const key = claim.deliveryKey;
  const saved = await inTransaction(repo.manager, async (manager) => {
    const inserted = await manager.getRepository(repo.target).save(entity);
    const receipt = await manager.update(
      InboundEmail,
      { id: claim.id, deliveryKey: key, outcome: 'processing' },
      outcome(inserted),
    );
    if (receipt.affected !== 1) throw new Error('Inbound delivery claim expired');
    return inserted;
  });
  current.committed = outcome(saved);
  return saved;
}
