import { MigrationInterface, QueryRunner, Table } from 'typeorm';
import { userIdColumnType } from '../config/user-id-column';

/**
 * AI assist (docs/ai-assist.md): `escalated_ai_connections`, the provider
 * connections an admin adds (API keys sealed), and `escalated_ai_requests`,
 * the usage log. Two new tables and nothing else; AI assist stays off until
 * an admin adds a connection and turns it on.
 *
 * Register with the host DataSource and run before upgrading. Table and
 * column names follow the DataSource's `entityPrefix` and naming strategy.
 */
export class AiAssist1793750400000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    const n = this.names(runner);
    const userType = String(userIdColumnType());
    const userLength = userType === 'varchar' ? '255' : undefined;
    const connection = (p: string) => n.col('AiConnection', p);
    const request = (p: string) => n.col('AiRequest', p);

    await runner.createTable(
      new Table({
        name: n.connections,
        columns: [
          n.id(connection('id')),
          { name: connection('name'), type: 'varchar', length: '100' },
          { name: connection('driver'), type: 'varchar', length: '32' },
          { name: connection('baseUrl'), type: 'varchar', length: '500' },
          { name: connection('apiKey'), type: 'text', isNullable: true },
          { name: connection('model'), type: 'varchar', length: '200' },
          { name: connection('isActive'), type: 'boolean', default: n.true },
          ...n.timestamps(connection),
        ],
      }),
    );

    await runner.createTable(
      new Table({
        name: n.requests,
        columns: [
          n.id(request('id')),
          { name: request('userId'), type: userType, length: userLength, isNullable: true },
          { name: request('ticketId'), type: 'integer', isNullable: true },
          { name: request('aiConnectionId'), type: 'integer', isNullable: true },
          { name: request('feature'), type: 'varchar', length: '32' },
          { name: request('model'), type: 'varchar', length: '200', isNullable: true },
          { name: request('inputTokens'), type: 'integer', isNullable: true },
          { name: request('outputTokens'), type: 'integer', isNullable: true },
          { name: request('durationMs'), type: 'integer', isNullable: true },
          { name: request('status'), type: 'varchar', length: '16' },
          { name: request('error'), type: 'varchar', length: '500', isNullable: true },
          { name: request('prompt'), type: 'text', isNullable: true },
          { name: request('response'), type: 'text', isNullable: true },
          ...n.timestamps(request),
        ],
        indices: [
          { name: n.requestIndex(request('createdAt')), columnNames: [request('createdAt')] },
        ],
      }),
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    const n = this.names(runner);
    await runner.dropTable(n.requests, true);
    await runner.dropTable(n.connections, true);
  }

  private names(runner: QueryRunner) {
    const connection = runner.connection;
    const type = connection.options.type;
    const prefix = connection.options.entityPrefix ?? '';
    const col = (entity: string, property: string) =>
      (connection.hasMetadata(entity)
        ? connection.getMetadata(entity).findColumnWithPropertyName(property)?.databaseName
        : undefined) ?? property;
    const table = (entity: string, fallback: string) =>
      connection.hasMetadata(entity)
        ? connection.getMetadata(entity).tablePath
        : `${prefix}${fallback}`;
    const timestamp = type === 'postgres' ? 'timestamp' : 'datetime';
    const now =
      type === 'postgres'
        ? 'now()'
        : type === 'mysql' || type === 'mariadb'
          ? 'CURRENT_TIMESTAMP'
          : "datetime('now')";
    // The index name the entity's @Index() gets, so a later schema sync
    // finds it in place instead of creating a second one.
    const requestIndex = (column: string) => {
      if (connection.hasMetadata('AiRequest')) {
        const metadata = connection.getMetadata('AiRequest');
        const index = metadata.indices.find((candidate) =>
          candidate.columns.some((c) => c.databaseName === column),
        );
        if (index?.name) return index.name;
      }
      return `IDX_${prefix}esc_ai_requests_created`.slice(0, 63);
    };
    return {
      connections: table('AiConnection', 'escalated_ai_connections'),
      requests: table('AiRequest', 'escalated_ai_requests'),
      true: type === 'postgres' ? 'true' : '1',
      col,
      requestIndex,
      id: (name: string) => ({
        name,
        type: 'integer',
        isPrimary: true,
        isGenerated: true,
        generationStrategy: 'increment' as const,
      }),
      timestamps: (column: (property: string) => string) => [
        { name: column('createdAt'), type: timestamp, default: now },
        { name: column('updatedAt'), type: timestamp, default: now },
      ],
    };
  }
}
