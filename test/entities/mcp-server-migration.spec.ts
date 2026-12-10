import { DataSource, DataSourceOptions, Table } from 'typeorm';
import * as entities from '../../src/entities';
import { McpServer1793836800000 } from '../../src/migrations/1793836800000-McpServer';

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

describe.each(databases)('MCP server migration on %s', (_name, options) => {
  it('adds the two nullable columns under the prefix, keeps existing rows, and rolls back', async () => {
    const source = new DataSource({
      ...options,
      entities: Object.values(entities).filter((value) => typeof value === 'function'),
      entityPrefix: 'mcp_mig_',
    } as DataSourceOptions);
    await source.initialize();
    const runner = source.createQueryRunner();
    const tokens = source.getMetadata('ApiToken').tablePath;
    const replies = source.getMetadata('Reply').tablePath;
    const e = (value: string) => source.driver.escape(value);
    try {
      expect(tokens).toBe('mcp_mig_escalated_api_tokens');
      expect(replies).toBe('mcp_mig_escalated_replies');
      await runner.createTable(
        new Table({
          name: tokens,
          columns: [
            { name: 'id', type: 'integer', isPrimary: true },
            { name: 'name', type: 'varchar', length: '255' },
          ],
        }),
      );
      await runner.createTable(
        new Table({
          name: replies,
          columns: [
            { name: 'id', type: 'integer', isPrimary: true },
            { name: 'body', type: 'text' },
          ],
        }),
      );
      await runner.query(`INSERT INTO ${e(tokens)} (${e('id')}, ${e('name')}) VALUES (1, 'CI')`);
      await runner.query(`INSERT INTO ${e(replies)} (${e('id')}, ${e('body')}) VALUES (1, 'Hi')`);
      const migration = new McpServer1793836800000();

      await migration.up(runner);

      const [token] = await runner.query(`SELECT ${e('kind')} AS kind FROM ${e(tokens)}`);
      expect(token.kind).toBeNull();
      const [reply] = await runner.query(`SELECT ${e('metadata')} AS m FROM ${e(replies)}`);
      expect(reply.m).toBeNull();
      await runner.query(`UPDATE ${e(tokens)} SET ${e('kind')} = 'mcp'`);
      await runner.query(`UPDATE ${e(replies)} SET ${e('metadata')} = '{"source":"mcp"}'`);

      await migration.down(runner);
      expect(await runner.hasColumn(tokens, 'kind')).toBe(false);
      expect(await runner.hasColumn(replies, 'metadata')).toBe(false);
      const rows = await runner.query(`SELECT ${e('name')} AS name FROM ${e(tokens)}`);
      expect(rows.map((row: any) => row.name)).toEqual(['CI']);
    } finally {
      for (const table of [tokens, replies]) {
        if (await runner.hasTable(table)) await runner.dropTable(table);
      }
      await runner.release();
      await source.destroy();
    }
  });
});
