import { MigrationInterface, QueryRunner, Table, TableColumn } from 'typeorm';

export class ExtensionConsent1794009600000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    const conn = runner.connection;
    const tokens = conn.getMetadata('ApiToken');
    await runner.addColumn(
      tokens.tablePath,
      new TableColumn({
        name: tokens.findColumnWithPropertyName('extensionId')!.databaseName,
        type: 'varchar',
        length: '32',
        isNullable: true,
      }),
    );
    await runner.createTable(Table.create(conn.getMetadata('ExtensionCode'), conn.driver));
  }
  async down(runner: QueryRunner): Promise<void> {
    const tokens = runner.connection.getMetadata('ApiToken');
    await runner.dropTable(runner.connection.getMetadata('ExtensionCode').tablePath);
    await runner.dropColumn(
      tokens.tablePath,
      tokens.findColumnWithPropertyName('extensionId')!.databaseName,
    );
  }
}
