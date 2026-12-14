import { DataSource, Table } from 'typeorm';
import { InboundEmail } from '../../src/entities/inbound-email.entity';
import { InboundDeliveryKey1793923200000 } from '../../src/migrations/1793923200000-InboundDeliveryKey';

it('adds a nullable delivery key without losing existing audit rows on upgrade or rollback', async () => {
  const db = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [InboundEmail],
    entityPrefix: 'receipt_',
  }).initialize();
  const runner = db.createQueryRunner();
  const table = db.getMetadata(InboundEmail).tablePath;
  const migration = new InboundDeliveryKey1793923200000();
  try {
    await runner.createTable(
      new Table({
        name: table,
        columns: [{ name: 'id', type: 'integer', isPrimary: true }],
      }),
    );
    await runner.query('INSERT INTO ' + table + ' (id) VALUES (1), (2)');
    await migration.up(runner);
    await runner.query('UPDATE ' + table + " SET deliveryKey = 'key' WHERE id = 1");
    await expect(
      runner.query('UPDATE ' + table + " SET deliveryKey = 'key' WHERE id = 2"),
    ).rejects.toThrow(/unique/i);
    await migration.down(runner);
    expect(await runner.hasColumn(table, 'deliveryKey')).toBe(false);
    expect(await runner.query('SELECT id FROM ' + table + ' ORDER BY id')).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
  } finally {
    await runner.release();
    await db.destroy();
  }
});
