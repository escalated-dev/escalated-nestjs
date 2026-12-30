import type { DataSource, EntityManager, QueryRunner } from 'typeorm';

const queues = new WeakMap<DataSource, Promise<unknown>>();

/**
 * `manager.transaction(work)`, one after another where everything shares one
 * connection: two transactions at once would mix there. With a manager that is
 * already in a transaction, the work joins it.
 */
export function inTransaction<T>(
  manager: EntityManager,
  work: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  const source = manager.connection;
  if (manager.queryRunner || !/sqlite|sqljs/.test(source?.options.type ?? '')) {
    return manager.transaction(work);
  }
  const turn = (queues.get(source) ?? Promise.resolve()).then(async () => {
    await savesFinished(source);
    return manager.transaction(work);
  });
  queues.set(
    source,
    turn.catch(() => undefined),
  );
  return turn;
}

/**
 * TypeORM gives a plain `save()` a transaction of its own, outside the queue;
 * starting while one commits fails. Not for ever, as the host may call from
 * inside its own transaction.
 */
async function savesFinished(source: DataSource): Promise<void> {
  const driver = source.driver as { queryRunner?: QueryRunner };
  for (let turn = 0; turn < 1000 && driver.queryRunner?.isTransactionActive; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
