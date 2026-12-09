import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

/**
 * Cache the Paystack checkout session on the payment row.
 *
 * Paystack rejects a second `transaction/initialize` call for the same
 * reference ("Duplicate Transaction Reference"), so payment links that can
 * be opened more than once — e.g. group batch pay links — must reuse the
 * authorization_url returned by the first initialization.
 */
export class AddPaystackCheckoutToPayments1778208000000 implements MigrationInterface {
  name = 'AddPaystackCheckoutToPayments1778208000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const paymentsTable = await queryRunner.getTable('payments');
    if (!paymentsTable) {
      return;
    }

    if (!paymentsTable.columns.some((c) => c.name === 'paystack_authorization_url')) {
      await queryRunner.addColumn(
        'payments',
        new TableColumn({
          name: 'paystack_authorization_url',
          type: 'text',
          isNullable: true,
        }),
      );
    }

    if (!paymentsTable.columns.some((c) => c.name === 'paystack_access_code')) {
      await queryRunner.addColumn(
        'payments',
        new TableColumn({
          name: 'paystack_access_code',
          type: 'varchar',
          isNullable: true,
        }),
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const paymentsTable = await queryRunner.getTable('payments');
    if (!paymentsTable) {
      return;
    }
    if (paymentsTable.columns.some((c) => c.name === 'paystack_access_code')) {
      await queryRunner.dropColumn('payments', 'paystack_access_code');
    }
    if (paymentsTable.columns.some((c) => c.name === 'paystack_authorization_url')) {
      await queryRunner.dropColumn('payments', 'paystack_authorization_url');
    }
  }
}
