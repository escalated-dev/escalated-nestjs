import { DataSource, Table } from 'typeorm';
import * as entities from '../../src/entities';
import { ExtensionConsent1794009600000 } from '../../src/migrations/1794009600000-ExtensionConsent';

it('installs the consent table and reverses it without replacing existing API tokens', async () => {
  const source = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entityPrefix: 'auth_',
    entities: Object.values(entities).filter((value) => typeof value === 'function'),
  }).initialize();
  const runner = source.createQueryRunner();
  try {
    const tokens = source.getMetadata('ApiToken').tablePath;
    await runner.createTable(
      new Table({ name: tokens, columns: [{ name: 'id', type: 'integer', isPrimary: true }] }),
    );
    await runner.query('INSERT INTO ' + tokens + ' (id) VALUES (12)');
    const migration = new ExtensionConsent1794009600000();
    await migration.up(runner);
    const codes = 'auth_escalated_extension_codes';
    expect(await runner.hasTable(codes)).toBe(true);
    expect(await runner.hasColumn(tokens, 'extensionId')).toBe(true);
    expect((await runner.getTable(codes))?.primaryColumns.map((c) => c.name)).toEqual(['digest']);
    await migration.down(runner);
    expect(await runner.hasTable(codes)).toBe(false);
    expect(await runner.hasColumn(tokens, 'extensionId')).toBe(false);
    expect(await runner.query('SELECT id FROM ' + tokens)).toEqual([{ id: 12 }]);
  } finally {
    await runner.release();
    await source.destroy();
  }
});
