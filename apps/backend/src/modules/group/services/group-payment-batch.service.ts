import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { In, Repository } from 'typeorm';
import { GroupPaymentBatch } from '../entities/group-payment-batch.entity';
import { Group } from '../entities/group.entity';
import { Contact } from '../../contact/entities/contact.entity';
import { Form } from '../../form/entities/form.entity';
import { Submission } from '../../submission/entities/submission.entity';
import { Payment } from '../../payment/entities/payment.entity';
import { Organization } from '../../organization/entities/organization.entity';
import { PaymentLog } from '../../audit/entities/payment-log.entity';
import { PaymentService } from '../../payment/services/payment.service';
import { BillingService } from '../../billing/billing.service';
import { NotificationService } from '../../notification/notification.service';
import { DomainEventService } from '../../../common/events/domain-event.service';
import { CreateGroupPaymentBatchDto } from '../dto/group-payment-batch.dto';
import * as crypto from 'crypto';

const OPEN_PAYMENT_STATUSES = ['PENDING', 'PAID', 'PARTIAL'] as const;

@Injectable()
export class GroupPaymentBatchService {
  private readonly logger = new Logger(GroupPaymentBatchService.name);

  constructor(
    @InjectRepository(GroupPaymentBatch)
    private readonly batchRepository: Repository<GroupPaymentBatch>,
    @InjectRepository(Group)
    private readonly groupRepository: Repository<Group>,
    @InjectRepository(Contact)
    private readonly contactRepository: Repository<Contact>,
    @InjectRepository(Form)
    private readonly formRepository: Repository<Form>,
    @InjectRepository(Submission)
    private readonly submissionRepository: Repository<Submission>,
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    @InjectRepository(Organization)
    private readonly organizationRepository: Repository<Organization>,
    @InjectRepository(PaymentLog)
    private readonly paymentLogRepository: Repository<PaymentLog>,
    private readonly paymentService: PaymentService,
    private readonly billingService: BillingService,
    private readonly notificationService: NotificationService,
    private readonly domainEventService: DomainEventService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Create a payment batch for a group.
   *
   * PER_CONTACT: one submission + PENDING payment per eligible contact.
   * LUMP_SUM: a single submission + payment covering the whole batch.
   *
   * Contacts that already have an open (PENDING/PAID/PARTIAL) payment for the
   * same form are skipped so a contact can never be double-billed by two
   * batches or by a batch plus the public form.
   */
  async createBatch(
    organizationId: string,
    groupId: string,
    dto: CreateGroupPaymentBatchDto,
    actorUserId?: string,
  ) {
    const [group, form] = await Promise.all([
      this.groupRepository.findOne({
        where: { id: groupId, organization_id: organizationId },
      }),
      this.formRepository.findOne({
        where: { id: dto.form_id, organization_id: organizationId },
      }),
    ]);

    if (!group) {
      throw new NotFoundException('Group not found');
    }
    if (!form) {
      throw new NotFoundException('Form not found');
    }
    if (!form.is_active) {
      throw new BadRequestException('Cannot collect payments on an inactive form');
    }

    const mode = dto.mode ?? 'PER_CONTACT';
    const amount = this.resolveBatchAmount(form, mode, dto.amount);

    const batch = await this.batchRepository.save(
      this.batchRepository.create({
        organization_id: organizationId,
        group_id: group.id,
        form_id: form.id,
        mode,
        status: 'OPEN',
        amount,
        note: dto.note?.trim() || null,
        due_date: dto.due_date ? new Date(dto.due_date) : null,
        payer_contact_id: mode === 'LUMP_SUM' ? dto.payer_contact_id ?? null : null,
        payer_email: mode === 'LUMP_SUM' ? this.normalizeEmail(dto.payer_email) : null,
        created_by_user_id: actorUserId ?? null,
      }),
    );

    try {
      const result =
        mode === 'LUMP_SUM'
          ? await this.createLumpSumItems(organizationId, batch, form, dto)
          : await this.createPerContactItems(organizationId, batch, group, form, dto);

      await this.domainEventService.emit('group_payment_batch.created', organizationId, {
        batch_id: batch.id,
        group_id: group.id,
        form_id: form.id,
        mode,
        item_count: result.item_count,
        skipped_count: result.skipped_count,
        total_amount: result.total_amount,
        created_at: batch.created_at,
      });

      return {
        batch: await this.getBatch(organizationId, batch.id),
        summary: {
          item_count: result.item_count,
          skipped_count: result.skipped_count,
          skipped_contact_ids: result.skipped_contact_ids,
          total_amount: result.total_amount,
        },
      };
    } catch (error) {
      // A failed batch must not leave a half-created set of payments behind.
      await this.batchRepository.delete({ id: batch.id });
      throw error;
    }
  }

  async listBatches(
    organizationId: string,
    filters: { group_id?: string; page?: number; limit?: number } = {},
  ) {
    const page = filters.page && filters.page > 0 ? filters.page : 1;
    const limit = filters.limit && filters.limit > 0 ? Math.min(filters.limit, 100) : 20;

    const qb = this.batchRepository
      .createQueryBuilder('batch')
      .leftJoinAndSelect('batch.group', 'group')
      .leftJoinAndSelect('batch.form', 'form')
      .where('batch.organization_id = :organizationId', { organizationId })
      .orderBy('batch.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    if (filters.group_id) {
      qb.andWhere('batch.group_id = :groupId', { groupId: filters.group_id });
    }

    const [batches, total] = await qb.getManyAndCount();
    const progressByBatch = await this.progressByBatchIds(
      organizationId,
      batches.map((b) => b.id),
    );

    return {
      data: batches.map((batch) => ({
        ...batch,
        progress: progressByBatch.get(batch.id) ?? this.emptyProgress(),
      })),
      total,
      page,
      limit,
    };
  }

  async getBatch(organizationId: string, batchId: string) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId, organization_id: organizationId },
      relations: ['group', 'form'],
    });
    if (!batch) {
      throw new NotFoundException('Payment batch not found');
    }

    const payments = await this.paymentRepository
      .createQueryBuilder('payment')
      .leftJoinAndSelect('payment.submission', 'submission')
      .leftJoin(Contact, 'contact', 'contact.id = submission.contact_id')
      .addSelect([
        'contact.id AS contact_id',
        'contact.first_name AS contact_first_name',
        'contact.middle_name AS contact_middle_name',
        'contact.last_name AS contact_last_name',
        'contact.email AS contact_email',
      ])
      .where('payment.group_payment_batch_id = :batchId', { batchId })
      .andWhere('payment.organization_id = :organizationId', { organizationId })
      .orderBy('payment.created_at', 'ASC')
      .getRawAndEntities();

    const { entities, raw } = payments;
    const contactByPaymentId = new Map<
      string,
      {
        id: string | null;
        name: string | null;
        email: string | null;
      }
    >();

    for (const row of raw || []) {
      const paymentId = String(row?.payment_id || '');
      if (!paymentId || contactByPaymentId.has(paymentId)) {
        continue;
      }
      contactByPaymentId.set(paymentId, {
        id: row?.contact_id ?? null,
        name:
          [row?.contact_first_name, row?.contact_middle_name, row?.contact_last_name]
            .map((v) => String(v ?? '').trim())
            .filter(Boolean)
            .join(' ') || null,
        email: row?.contact_email ?? null,
      });
    }

    const items = entities.map((payment) => {
      const contact = contactByPaymentId.get(payment.id);
      const payerEmail =
        contact?.email ??
        (batch.mode === 'LUMP_SUM' ? this.extractPayerEmail(payment, batch) : null);
      return {
        payment_id: payment.id,
        reference: payment.reference,
        amount: Number(payment.amount),
        total_amount: payment.total_amount !== null ? Number(payment.total_amount) : null,
        amount_paid: Number(payment.amount_paid ?? 0),
        balance_due: Number(payment.balance_due ?? 0),
        status: payment.status,
        paid_at: payment.paid_at,
        created_at: payment.created_at,
        contact_id: contact?.id ?? null,
        contact_name: contact?.name ?? null,
        contact_email: payerEmail,
        pay_url: this.buildPayUrl(payment.reference),
      };
    });

    const progress = this.summarizeItems(items);

    return {
      ...batch,
      progress,
      items,
    };
  }

  /**
   * Email every unpaid item's pay link to its contact (or the lump-sum payer).
   * Items without an email are reported as skipped so the admin can share
   * those links manually.
   */
  async notifyBatch(organizationId: string, batchId: string) {
    const batch = await this.getBatch(organizationId, batchId);
    if (batch.status !== 'OPEN') {
      throw new BadRequestException('Only open batches can send payment requests');
    }

    const organization = await this.organizationRepository.findOne({
      where: { id: organizationId },
      select: ['id', 'name'],
    });

    const orgName = organization?.name || 'your organization';
    const formTitle = batch.form?.title || 'payment';

    const recipients = new Map<string, { name: string | null; reference: string; payUrl: string; itemAmount: number }>();
    let skippedNoEmail = 0;

    for (const item of batch.items) {
      if (item.status === 'PAID' || item.status === 'PARTIAL' || item.status === 'FAILED') {
        continue;
      }
      if (!item.contact_email) {
        skippedNoEmail += 1;
        continue;
      }
      const email = item.contact_email.toLowerCase();
      recipients.set(email, {
        name: item.contact_name,
        reference: item.reference,
        payUrl: item.pay_url,
        itemAmount: item.amount,
      });
    }

    let sent = 0;
    let failed = 0;
    const errors: string[] = [];

    for (const [email, info] of recipients) {
      try {
        await this.notificationService.sendEmail(
          [email],
          `Payment request from ${orgName}`,
          this.buildPaymentRequestHtml({
            orgName,
            formTitle,
            contactName: info.name,
            amount: info.itemAmount,
            dueDate: batch.due_date,
            payUrl: info.payUrl,
            reference: info.reference,
          }),
          undefined,
          { organizationId },
        );
        sent += 1;
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.message : 'send failed';
        errors.push(`${email}: ${message}`);
        this.logger.warn(`Group payment batch ${batchId}: failed to email ${email} — ${message}`);
      }
    }

    return {
      batch_id: batchId,
      attempted: recipients.size,
      sent,
      failed,
      skipped_no_email: skippedNoEmail,
      errors: errors.slice(0, 20),
    };
  }

  /**
   * Cancel an open batch. Pending payments are marked FAILED so they can never
   * be paid, and a payment log entry records why. Already-paid payments are
   * untouched — money already collected is not rewritten.
   */
  async cancelBatch(organizationId: string, batchId: string, actorUserId?: string) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId, organization_id: organizationId },
    });
    if (!batch) {
      throw new NotFoundException('Payment batch not found');
    }
    if (batch.status !== 'OPEN') {
      throw new BadRequestException('Batch is already cancelled');
    }

    const pendingPayments = await this.paymentRepository.find({
      where: {
        group_payment_batch_id: batchId,
        organization_id: organizationId,
        status: 'PENDING',
      },
    });

    for (const payment of pendingPayments) {
      await this.paymentRepository.update(
        { id: payment.id, organization_id: organizationId },
        { status: 'FAILED' },
      );
      await this.paymentLogRepository.save(
        this.paymentLogRepository.create({
          organization_id: organizationId,
          payment_id: payment.id,
          event_id: `payment.batch_cancelled:${payment.id}:${crypto.randomUUID()}`,
          event: 'payment.batch_cancelled',
          payload: {
            batch_id: batchId,
            actor_user_id: actorUserId ?? null,
          },
        }),
      );
    }

    batch.status = 'CANCELLED';
    batch.cancelled_at = new Date();
    await this.batchRepository.save(batch);

    return this.getBatch(organizationId, batchId);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async createPerContactItems(
    organizationId: string,
    batch: GroupPaymentBatch,
    group: Group,
    form: Form,
    dto: CreateGroupPaymentBatchDto,
  ) {
    let contactIds = await this.resolveGroupContactIds(
      organizationId,
      group.id,
      dto.include_subgroups !== false,
    );

    if (dto.contact_ids?.length) {
      const requested = new Set(dto.contact_ids);
      contactIds = contactIds.filter((id) => requested.has(id));
    }

    if (!contactIds.length) {
      throw new BadRequestException('The group has no eligible contacts');
    }

    const contacts = await this.contactRepository.find({
      where: { id: In(contactIds), organization_id: organizationId },
      select: ['id', 'email'],
    });

    const skipped = await this.findContactsWithOpenPayments(
      organizationId,
      form.id,
      contacts.map((c) => c.id),
    );

    const eligible = contacts.filter((c) => !skipped.has(c.id));
    if (!eligible.length) {
      throw new BadRequestException(
        'Every contact in this group already has an open payment for this form',
      );
    }

    // One quota check for the whole batch instead of one per submission.
    await this.billingService.assertWithinHardLimit(
      organizationId,
      'monthly_submissions',
      eligible.length,
    );

    const amount = Number(batch.amount);
    let created = 0;

    for (const contact of eligible) {
      const submission = await this.submissionRepository.save(
        this.submissionRepository.create({
          organization_id: organizationId,
          form_id: form.id,
          contact_id: contact.id,
          data: {
            source: 'GROUP_PAYMENT_BATCH',
            group_payment_batch_id: batch.id,
            group_id: group.id,
          },
        }),
      );

      const payment = await this.paymentService.create(organizationId, {
        submission_id: submission.id,
        amount,
        total_amount: amount,
        payment_method: 'ONLINE',
        reference: this.buildReference(batch.id, contact.id),
      });

      await this.paymentRepository.update(
        { id: payment.id, organization_id: organizationId },
        { group_payment_batch_id: batch.id },
      );
      created += 1;
    }

    return {
      item_count: created,
      skipped_count: skipped.size,
      skipped_contact_ids: Array.from(skipped.keys()),
      total_amount: created * amount,
    };
  }

  private async createLumpSumItems(
    organizationId: string,
    batch: GroupPaymentBatch,
    form: Form,
    dto: CreateGroupPaymentBatchDto,
  ) {
    if (batch.payer_contact_id) {
      const payer = await this.contactRepository.findOne({
        where: { id: batch.payer_contact_id, organization_id: organizationId },
        select: ['id'],
      });
      if (!payer) {
        throw new BadRequestException('Payer contact not found in this organization');
      }
    }

    if (!batch.payer_contact_id && !batch.payer_email) {
      throw new BadRequestException(
        'LUMP_SUM batches require a payer_contact_id or payer_email',
      );
    }

    const amount = Number(batch.amount);

    await this.billingService.assertWithinHardLimit(
      organizationId,
      'monthly_submissions',
      1,
    );

    const submission = await this.submissionRepository.save(
      this.submissionRepository.create({
        organization_id: organizationId,
        form_id: form.id,
        contact_id: batch.payer_contact_id ?? undefined,
        data: {
          source: 'GROUP_PAYMENT_BATCH',
          group_payment_batch_id: batch.id,
          group_id: batch.group_id,
          payer_email: batch.payer_email,
        },
      }),
    );

    const payment = await this.paymentService.create(organizationId, {
      submission_id: submission.id,
      amount,
      total_amount: amount,
      payment_method: 'ONLINE',
      reference: this.buildReference(batch.id, 'lump-sum'),
    });

    await this.paymentRepository.update(
      { id: payment.id, organization_id: organizationId },
      { group_payment_batch_id: batch.id },
    );

    return {
      item_count: 1,
      skipped_count: 0,
      skipped_contact_ids: [],
      total_amount: amount,
    };
  }

  /**
   * Contacts belonging to the group, optionally including nested subgroups.
   * Mirrors GroupService.getGroupContacts but returns every id at once —
   * batches are inherently bulk operations.
   */
  private async resolveGroupContactIds(
    organizationId: string,
    groupId: string,
    includeSubgroups: boolean,
  ): Promise<string[]> {
    const groupIds = [groupId];
    if (includeSubgroups) {
      groupIds.push(...(await this.getAllSubgroupIds(organizationId, groupId)));
    }

    const rows = await this.contactRepository
      .createQueryBuilder('contact')
      .innerJoin('contact.groups', 'group', 'group.id IN (:...groupIds)', { groupIds })
      .select('DISTINCT contact.id', 'id')
      .where('contact.organization_id = :organizationId', { organizationId })
      .getRawMany<{ id: string }>();

    return rows.map((row) => row.id);
  }

  private async getAllSubgroupIds(
    organizationId: string,
    parentGroupId: string,
  ): Promise<string[]> {
    const subgroups = await this.groupRepository.find({
      where: { parent_group_id: parentGroupId, organization_id: organizationId },
      select: ['id'],
    });

    const ids: string[] = [];
    for (const subgroup of subgroups) {
      ids.push(subgroup.id);
      ids.push(...(await this.getAllSubgroupIds(organizationId, subgroup.id)));
    }
    return ids;
  }

  /**
   * Contacts that already have an open payment for this form — either from a
   * previous batch or from paying through the public form directly.
   */
  private async findContactsWithOpenPayments(
    organizationId: string,
    formId: string,
    contactIds: string[],
  ): Promise<Map<string, true>> {
    if (!contactIds.length) {
      return new Map();
    }

    const rows = await this.paymentRepository
      .createQueryBuilder('payment')
      .innerJoin('payment.submission', 'submission')
      .select('DISTINCT submission.contact_id', 'contact_id')
      .where('payment.organization_id = :organizationId', { organizationId })
      .andWhere('submission.form_id = :formId', { formId })
      .andWhere('submission.contact_id IN (:...contactIds)', { contactIds })
      .andWhere('payment.status IN (:...statuses)', {
        statuses: [...OPEN_PAYMENT_STATUSES],
      })
      .getRawMany<{ contact_id: string }>();

    return new Map(rows.filter((r) => r.contact_id).map((r) => [r.contact_id, true]));
  }

  private resolveBatchAmount(
    form: Form,
    mode: 'PER_CONTACT' | 'LUMP_SUM',
    override?: number,
  ): number {
    const formAmount = form.amount !== null && form.amount !== undefined
      ? Number(form.amount)
      : null;

    const amount = override ?? formAmount;

    if (amount === null || !Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException(
        form.payment_type === 'VARIABLE' || formAmount === null
          ? 'An amount is required for this form'
          : 'Form amount is not configured',
      );
    }

    return amount;
  }

  private buildPaymentRequestHtml(input: {
    orgName: string;
    formTitle: string;
    contactName: string | null;
    amount: number;
    dueDate: Date | null;
    payUrl: string;
    reference: string;
  }): string {
    const greeting = input.contactName ? `Hi ${input.contactName},` : 'Hello,';
    const due = input.dueDate
      ? `<tr><td style="padding: 12px 16px; border-top: 1px solid #edf2f7; color: #718096;"><strong>Due date</strong></td>
           <td style="padding: 12px 16px; border-top: 1px solid #edf2f7; color: #2d3748;">${input.dueDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</td></tr>`
      : '';
    return `
      <div style="font-family: Arial, sans-serif; color: #2d3748; background: #f7fafc; padding: 24px;">
        <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0;">
          <div style="padding: 24px; background: #1a202c; color: #ffffff;">
            <h1 style="margin: 0; font-size: 20px;">Payment Request</h1>
          </div>
          <div style="padding: 24px;">
            <p style="margin: 0 0 16px 0; font-size: 16px; color: #4a5568;">${greeting}</p>
            <p style="margin: 0 0 16px 0; font-size: 16px; color: #4a5568;"><strong>${input.orgName}</strong> has requested a payment for <strong>${input.formTitle}</strong>.</p>
            <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
              <tbody>
                <tr>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #edf2f7; color: #718096; width: 45%;"><strong>Amount due</strong></td>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #edf2f7; color: #2d3748; font-weight: 600;">${input.amount.toLocaleString('en-NG', { style: 'currency', currency: 'NGN' })}</td>
                </tr>
                ${due}
                <tr>
                  <td style="padding: 12px 16px; border-top: 1px solid #edf2f7; color: #718096;"><strong>Reference</strong></td>
                  <td style="padding: 12px 16px; border-top: 1px solid #edf2f7; color: #2d3748;">${input.reference}</td>
                </tr>
              </tbody>
            </table>
            <p style="margin: 0 0 20px 0;">
              <a href="${input.payUrl}" style="display: inline-block; background: #2b6cb0; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-weight: 600;">Pay now</a>
            </p>
            <p style="margin: 0; font-size: 13px; color: #718096;">If the button doesn't work, copy this link into your browser:<br>${input.payUrl}</p>
          </div>
        </div>
      </div>
    `;
  }

  private buildReference(batchId: string, suffix: string): string {
    const batchShort = batchId.replace(/-/g, '').slice(0, 8).toUpperCase();
    const unique = crypto.randomBytes(4).toString('hex').toUpperCase();
    return `GPB-${batchShort}-${suffix === 'lump-sum' ? 'LS' : suffix.slice(0, 8).toUpperCase()}-${unique}`;
  }

  private buildPayUrl(reference: string): string {
    const frontendUrl = (this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000').replace(/\/$/, '');
    // Dedicated public route (frontend: GroupPayCheckoutPage) that calls
    // GET /public/payments/:reference/checkout and redirects to Paystack.
    return `${frontendUrl}/group-pay/${encodeURIComponent(reference)}`;
  }

  private extractPayerEmail(payment: Payment, batch: GroupPaymentBatch): string | null {
    const data = (payment.submission as any)?.data;
    const fromSubmission = typeof data?.payer_email === 'string' ? data.payer_email : null;
    return fromSubmission || batch.payer_email || null;
  }

  private normalizeEmail(email?: string): string | null {
    const trimmed = email?.trim().toLowerCase();
    return trimmed || null;
  }

  private emptyProgress() {
    return { total: 0, paid: 0, partial: 0, pending: 0, failed: 0, collected: 0, expected: 0 };
  }

  private summarizeItems(items: Array<{ status: string; amount: number; amount_paid: number }>) {
    const progress = this.emptyProgress();
    for (const item of items) {
      progress.total += 1;
      progress.expected += item.amount;
      if (item.status === 'PAID') {
        progress.paid += 1;
        progress.collected += item.amount_paid || item.amount;
      } else if (item.status === 'PARTIAL') {
        progress.partial += 1;
        progress.collected += item.amount_paid || 0;
      } else if (item.status === 'FAILED') {
        progress.failed += 1;
      } else {
        progress.pending += 1;
      }
    }
    return progress;
  }

  private async progressByBatchIds(
    organizationId: string,
    batchIds: string[],
  ): Promise<Map<string, ReturnType<GroupPaymentBatchService['emptyProgress']>>> {
    const result = new Map<string, ReturnType<GroupPaymentBatchService['emptyProgress']>>();
    if (!batchIds.length) {
      return result;
    }

    const rows = await this.paymentRepository
      .createQueryBuilder('payment')
      .select('payment.group_payment_batch_id', 'batch_id')
      .addSelect('payment.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(payment.amount), 0)', 'expected')
      .addSelect('COALESCE(SUM(CASE WHEN payment.status IN (:...paidStatuses) THEN payment.amount_paid ELSE 0 END), 0)', 'collected')
      .where('payment.organization_id = :organizationId', { organizationId })
      .andWhere('payment.group_payment_batch_id IN (:...batchIds)', { batchIds })
      .setParameter('paidStatuses', ['PAID', 'PARTIAL'])
      .groupBy('payment.group_payment_batch_id')
      .addGroupBy('payment.status')
      .getRawMany<{
        batch_id: string;
        status: string;
        count: string;
        expected: string;
        collected: string;
      }>();

    for (const batchId of batchIds) {
      result.set(batchId, this.emptyProgress());
    }

    for (const row of rows) {
      const progress = result.get(row.batch_id);
      if (!progress) {
        continue;
      }
      const count = Number(row.count || 0);
      progress.total += count;
      progress.expected += Number(row.expected || 0);
      progress.collected += Number(row.collected || 0);
      if (row.status === 'PAID') {
        progress.paid += count;
      } else if (row.status === 'PARTIAL') {
        progress.partial += count;
      } else if (row.status === 'FAILED') {
        progress.failed += count;
      } else {
        progress.pending += count;
      }
    }

    return result;
  }
}
