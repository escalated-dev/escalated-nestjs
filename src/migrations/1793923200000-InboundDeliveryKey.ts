import { MigrationInterface, QueryRunner, TableColumn, TableIndex } from 'typeorm';

export class InboundDeliveryKey1793923200000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    const { table, column, index } = this.names(runner);
    await runner.addColumn(
      table,
      new TableColumn({
        name: column,
        type: 'varchar',
        length: '64',
        isNullable: true,
      }),
    );
    await runner.createIndex(
      table,
      new TableIndex({
        name: index,
        columnNames: [column],
        isUnique: true,
      }),
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    const { table, column, index } = this.names(runner);
    await runner.dropIndex(table, index);
    await runner.dropColumn(table, column);
  }

  private names({ connection }: QueryRunner) {
    const meta = connection.hasMetadata('InboundEmail')
      ? connection.getMetadata('InboundEmail')
      : null;
    const table =
      meta?.tablePath ?? (connection.options.entityPrefix ?? '') + 'escalated_inbound_emails';
    const column = meta?.findColumnWithPropertyName('deliveryKey')?.databaseName ?? 'deliveryKey';
    return { table, column, index: connection.namingStrategy.indexName(table, [column]) };
  }
}
