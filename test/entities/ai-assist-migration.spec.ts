import { DataSource, DataSourceOptions } from 'typeorm';
import * as entities from '../../src/entities';
import { AiAssist1793750400000 } from '../../src/migrations/1793750400000-AiAssist';

jest.setTimeout(60000);

const databases: Array<[string, DataSourceOptions]> = [
  ['SQLite', { type: 'better-sqlite3', database: ':memory:' }],
];
if (process.env.ESCALATED_TEST_POSTGRES_URL)
  databases.push([
    'PostgreSQL',
    { type: 'postgres', url: process.env.ESCALATED_TEST_POSTGRES_URL },
  ]);
if (process.env.ESCALATED_TEST_MYSQL_URL)
  databases.push([
    'MySQL',
    {
      type: 'mysql',
      url: process.env.ESCALATED_TEST_MYSQL_URL,
      extra: { allowPublicKeyRetrieval: true },
    },
  ]);

describe.each(databases)('AI assist migration on %s', (_name, options) => {
  it('creates both tables under the prefix, matches the entities, and rolls back', async () => {
    const source = new DataSource({
      ...options,
      entities: Object.values(entities).filter((value) => typeof value === 'function'),
      entityPrefix: 'ai_mig_',
    } as DataSourceOptions);
    await source.initialize();
    const runner = source.createQueryRunner();
    const connections = source.getMetadata('AiConnection').tablePath;
    const requests = source.getMetadata('AiRequest').tablePath;
    const e = (value: string) => source.driver.escape(value);
    const migration = new AiAssist1793750400000();
    try {
      expect(connections).toBe('ai_mig_escalated_ai_connections');
      expect(requests).toBe('ai_mig_escalated_ai_requests');

      await migration.up(runner);
      expect(await runner.hasTable(connections)).toBe(true);
      expect(await runner.hasTable(requests)).toBe(true);

      // A new connection is active by default; a request row needs no ticket.
      await runner.query(
        `INSERT INTO ${e(connections)} (${e('name')}, ${e('driver')}, ${e('baseUrl')}, ${e('model')}) VALUES ('Local', 'openai_compatible', 'http://localhost:11434/v1', 'llama3.2')`,
      );
      const [row] = await source.getRepository('AiConnection').find();
      expect(row).toMatchObject({ name: 'Local', isActive: true, apiKey: null });
      await source.getRepository('AiRequest').save({
        userId: 21,
        aiConnectionId: row.id,
        feature: 'summarize',
        status: 'success',
      });
      expect(await source.getRepository('AiRequest').count()).toBe(1);

      // Every entity column exists, and the usage log is indexed by time.
      for (const [entity, table] of [
        ['AiConnection', connections],
        ['AiRequest', requests],
      ]) {
        for (const column of source.getMetadata(entity).columns) {
          expect(await runner.hasColumn(table, column.databaseName)).toBe(true);
        }
      }
      const indices = (await runner.getTable(requests))!.indices;
      expect(indices.some((index) => index.columnNames.includes('createdAt'))).toBe(true);

      await migration.down(runner);
      expect(await runner.hasTable(connections)).toBe(false);
      expect(await runner.hasTable(requests)).toBe(false);
    } finally {
      for (const table of [requests, connections]) {
        if (await runner.hasTable(table)) await runner.dropTable(table);
      }
      await runner.release();
      await source.destroy();
    }
  });
});
