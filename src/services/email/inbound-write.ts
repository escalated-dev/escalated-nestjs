import { AsyncLocalStorage } from 'node:async_hooks';
import type { EntityManager, Repository } from 'typeorm';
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

/**
 * Record the first ticket or reply before listeners run on separate connections.
 * `alongside` writes what belongs to it in the same transaction.
 */
export async function saveInboundWrite<T extends Ticket | Reply>(
  repo: Repository<T>,
  entity: T,
  outcome: (saved: T) => InboundRouteResult,
  alongside?: (manager: EntityManager, saved: T) => Promise<void>,
): Promise<T> {
  const current = delivery.getStore();
  const claim = current?.claim;
  if (!current || current.committed || !claim?.deliveryKey) {
    return inTransaction(repo.manager, async (manager) => {
      const inserted = await manager.withRepository(repo).save(entity);
      await alongside?.(manager, inserted);
      return inserted;
    });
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
    await alongside?.(manager, inserted);
    return inserted;
  });
  current.committed = outcome(saved);
  return saved;
}
