import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Group } from './entities/group.entity';
import { GroupPaymentBatch } from './entities/group-payment-batch.entity';
import { Contact } from '../contact/entities/contact.entity';
import { Form } from '../form/entities/form.entity';
import { Submission } from '../submission/entities/submission.entity';
import { Payment } from '../payment/entities/payment.entity';
import { Organization } from '../organization/entities/organization.entity';
import { PaymentLog } from '../audit/entities/payment-log.entity';
import { GroupService } from './services/group.service';
import { GroupPaymentBatchService } from './services/group-payment-batch.service';
import { GroupController } from './controllers/group.controller';
import {
  GroupPaymentBatchController,
  GroupPaymentBatchItemController,
} from './controllers/group-payment-batch.controller';
import { PaymentModule } from '../payment/payment.module';
import { NotificationModule } from '../notification/notification.module';
import { BillingModule } from '../billing/billing.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Group,
      GroupPaymentBatch,
      Contact,
      Form,
      Submission,
      Payment,
      Organization,
      PaymentLog,
    ]),
    PaymentModule,
    NotificationModule,
    // Enforces the plan's `monthly_submissions` hard limit on batch intake.
    BillingModule,
  ],
  controllers: [
    GroupController,
    GroupPaymentBatchController,
    GroupPaymentBatchItemController,
  ],
  providers: [GroupService, GroupPaymentBatchService],
  exports: [GroupService, GroupPaymentBatchService],
})
export class GroupModule {}
