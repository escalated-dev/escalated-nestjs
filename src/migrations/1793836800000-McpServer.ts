import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

/**
 * The MCP server (docs/mcp.md), two nullable columns and nothing else:
 *
 * - `escalated_api_tokens.kind`: `mcp` for the tokens agents make on the
 *   "AI assistants" page, which work only on the MCP endpoint. Existing tokens
 *   keep null and work as before.
 * - `escalated_replies.metadata`: `{"source":"mcp"}` on replies and notes an
 *   AI assistant wrote. Existing replies keep null.
 *
 * Register with the host DataSource and run before upgrading. Table and
 * column names follow the DataSource's `entityPrefix` and naming strategy.
 */
export class McpServer1793836800000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    const n = this.names(runner);
    await runner.addColumn(
      n.tokens,
      new TableColumn({ name: n.kind, type: 'varchar', length: '32', isNullable: true }),
    );
    await runner.addColumn(
      n.replies,
      new TableColumn({ name: n.metadata, type: 'text', isNullable: true }),
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    const n = this.names(runner);
    await runner.dropColumn(n.replies, n.metadata);
    await runner.dropColumn(n.tokens, n.kind);
  }

  private names(runner: QueryRunner) {
    const connection = runner.connection;
    const prefix = connection.options.entityPrefix ?? '';
    const col = (entity: string, property: string) =>
      (connection.hasMetadata(entity)
        ? connection.getMetadata(entity).findColumnWithPropertyName(property)?.databaseName
        : undefined) ?? property;
    const table = (entity: string, fallback: string) =>
      connection.hasMetadata(entity)
        ? connection.getMetadata(entity).tablePath
        : `${prefix}${fallback}`;
    return {
      tokens: table('ApiToken', 'escalated_api_tokens'),
      replies: table('Reply', 'escalated_replies'),
      kind: col('ApiToken', 'kind'),
      metadata: col('Reply', 'metadata'),
    };
  }
}
