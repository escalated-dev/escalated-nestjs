import { DataSource } from 'typeorm';
import { inTransaction } from '../../src/services/transaction';

describe('inTransaction on SQLite', () => {
  let source: DataSource;

  beforeEach(async () => {
    source = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    await source.initialize();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await source.destroy();
  });

  it('does not join a transaction of someone else that stays open', async () => {
    const work = jest.fn(async () => 'done');
    await source.transaction(async () => {
      const start = Date.now();
      let calls = 0;
      jest.spyOn(Date, 'now').mockImplementation(() => start + 3000 * calls++);
      await expect(inTransaction(source.manager, work)).rejects.toThrow('Another transaction');
    });
    expect(work).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    await expect(inTransaction(source.manager, work)).resolves.toBe('done');
  });

  it('refuses a nested call without the manager instead of waiting for itself', async () => {
    let later: Promise<string> | undefined;
    await inTransaction(source.manager, async () => {
      await expect(inTransaction(source.manager, async () => 'inner')).rejects.toThrow('Already');
      // Work that outlives the transaction is not nested in it.
      later = new Promise<void>((resolve) => setTimeout(resolve, 20)).then(() =>
        inTransaction(source.manager, async () => 'later'),
      );
    });
    await expect(later).resolves.toBe('later');
  });

  it('joins the transaction of the manager it is given', async () => {
    const work = jest.fn(async () => 'done');
    await expect(source.transaction((manager) => inTransaction(manager, work))).resolves.toBe(
      'done',
    );
  });
});
