import { MigrationInterface, QueryRunner, Table, TableColumn, TableIndex } from 'typeorm';

/**
 * QR scan sessions: staff QR verification is gated behind an admin-enabled,
 * time-boxed session, and each QR code may be scanned once per session.
 */
export class AddQrScanSessions1778300000000 implements MigrationInterface {
  name = 'AddQrScanSessions1778300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const hasSessions = await queryRunner.hasTable('qr_scan_sessions');
    if (!hasSessions) {
      await queryRunner.createTable(
        new Table({
          name: 'qr_scan_sessions',
          columns: [
            {
              name: 'id',
              type: 'uuid',
              isPrimary: true,
              generationStrategy: 'uuid',
              default: 'uuid_generate_v4()',
            },
            { name: 'organization_id', type: 'uuid' },
            { name: 'created_by_user_id', type: 'uuid' },
            {
              name: 'status',
              type: 'varchar',
              default: "'ACTIVE'",
            },
            { name: 'starts_at', type: 'timestamp', default: 'now()' },
            { name: 'expires_at', type: 'timestamp', isNullable: true },
            { name: 'ended_at', type: 'timestamp', isNullable: true },
          ],
          foreignKeys: [
            {
              columnNames: ['organization_id'],
              referencedTableName: 'organizations',
              referencedColumnNames: ['id'],
              onDelete: 'CASCADE',
            },
            {
              columnNames: ['created_by_user_id'],
              referencedTableName: 'users',
              referencedColumnNames: ['id'],
              onDelete: 'SET NULL',
            },
          ],
        }),
        true,
      );
    }

    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_qr_scan_sessions_org_status" ON "qr_scan_sessions" ("organization_id", "status")`,
    );

    // At most one ACTIVE session per organization.
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_qr_scan_sessions_one_active"
       ON "qr_scan_sessions" ("organization_id") WHERE "status" = 'ACTIVE'`,
    );

    const scansTable = await queryRunner.getTable('qr_code_scans');
    if (scansTable && !scansTable.columns.some((c) => c.name === 'scan_session_id')) {
      await queryRunner.addColumn(
        'qr_code_scans',
        new TableColumn({ name: 'scan_session_id', type: 'uuid', isNullable: true }),
      );
    }
    if (scansTable) {
      await queryRunner.createIndex(
        'qr_code_scans',
        new TableIndex({
          name: 'IDX_qr_code_scans_session_qr',
          columnNames: ['scan_session_id', 'qr_code_id'],
        }),
      ).catch(() => undefined);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const scansTable = await queryRunner.getTable('qr_code_scans');
    if (scansTable?.columns.some((c) => c.name === 'scan_session_id')) {
      await queryRunner.dropColumn('qr_code_scans', 'scan_session_id');
    }
    await queryRunner.dropTable('qr_scan_sessions', true).catch(() => undefined);
  }
}
