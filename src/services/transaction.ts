import { AsyncLocalStorage } from 'node:async_hooks';
import type { DataSource, EntityManager, QueryRunner } from 'typeorm';

const MAX_WAIT_MS = 5000;
const queues = new WeakMap<DataSource, Promise<unknown>>();
/** The queued transaction the current code runs in, until it ends. */
const running = new AsyncLocalStorage<{ source: DataSource | null }>();

/**
 * `manager.transaction(work)`, one after another where everything shares one
 * connection: two transactions at once would mix there. With a manager that is
 * already in a transaction, the work joins it.
 *
 * TypeORM gives a plain `save()` a transaction of its own, outside the queue, so
 * this also waits for that. One that stays open is somebody else's: joining it
 * would tie this work to their rollback, so it fails instead. So does a call from
 * inside queued work without its manager, which would wait for itself.
 */
export function inTransaction<T>(
  manager: EntityManager,
  work: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  const source = manager.connection;
  if (manager.queryRunner || !/sqlite|sqljs/.test(source?.options.type ?? '')) {
    return manager.transaction(work);
  }
  if (running.getStore()?.source === source) {
    return Promise.reject(
      new Error('Already in a transaction on this SQLite connection. Pass its manager on.'),
    );
  }
  const turn = (queues.get(source) ?? Promise.resolve()).then(async () => {
    const driver = source.driver as { queryRunner?: QueryRunner };
    const deadline = Date.now() + MAX_WAIT_MS;
    while (driver.queryRunner?.isTransactionActive) {
      if (Date.now() > deadline) {
        throw new Error(
          'Another transaction is open on the shared SQLite connection. Finish it first, or call Escalated outside of it.',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const current: { source: DataSource | null } = { source };
    try {
      return await running.run(current, () => manager.transaction(work));
    } finally {
      // Work it started and did not wait for may still go on.
      current.source = null;
    }
  });
  queues.set(
    source,
    turn.catch(() => undefined),
  );
  return turn;
}
