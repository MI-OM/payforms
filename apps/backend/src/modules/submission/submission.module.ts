import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Submission } from './entities/submission.entity';
import { GroupPaymentBatch } from '../group/entities/group-payment-batch.entity';
import { SubmissionService } from './services/submission.service';
import { PublicController } from './controllers/public.controller';
import { SubmissionController } from './controllers/submission.controller';
import { FormModule } from '../form/form.module';
import { PaymentModule } from '../payment/payment.module';
import { ContactModule } from '../contact/contact.module';
import { ContactAuthModule } from '../contact-auth/contact-auth.module';
import { NotificationModule } from '../notification/notification.module';
import { Contact } from '../contact/entities/contact.entity';
import { OrganizationStatusModule } from '../organization/organization-status.module';
import { BillingModule } from '../billing/billing.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Submission, Contact, GroupPaymentBatch]),
    FormModule,
    PaymentModule,
    ContactModule,
    ContactAuthModule,
    NotificationModule,
    OrganizationStatusModule,
    // Enforces the plan's `monthly_submissions` hard limit.
    BillingModule,
  ],
  controllers: [PublicController, SubmissionController],
  providers: [SubmissionService],
  exports: [SubmissionService],
})
export class SubmissionModule {}
