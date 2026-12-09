import { BadRequestException, NotFoundException } from '@nestjs/common';
import { GroupPaymentBatchService } from './group-payment-batch.service';

describe('GroupPaymentBatchService', () => {
  let service: GroupPaymentBatchService;

  const batchRepository = {
    create: jest.fn((payload) => ({ id: 'batch-1', created_at: new Date(), ...payload })),
    save: jest.fn(async (entity) => entity),
    findOne: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
  };

  const groupRepository = {
    findOne: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
  };

  const contactRepository = {
    find: jest.fn(),
    findOne: jest.fn(),
    createQueryBuilder: jest.fn(),
  };

  const formRepository = {
    findOne: jest.fn(),
  };

  const submissionRepository = {
    create: jest.fn((payload) => payload),
    save: jest.fn(async (entity) => ({ id: `sub-${entity.contact_id ?? 'x'}`, ...entity })),
  };

  const paymentRepository = {
    update: jest.fn().mockResolvedValue({}),
    find: jest.fn().mockResolvedValue([]),
    createQueryBuilder: jest.fn(),
  };

  const organizationRepository = {
    findOne: jest.fn().mockResolvedValue({ id: 'org-1', name: 'Test Org' }),
  };

  const paymentLogRepository = {
    create: jest.fn((payload) => payload),
    save: jest.fn(async (entity) => entity),
  };

  const paymentService = {
    create: jest.fn(),
  };

  const billingService = {
    assertWithinHardLimit: jest.fn().mockResolvedValue(undefined),
  };

  const notificationService = {
    sendEmail: jest.fn().mockResolvedValue(undefined),
  };

  const domainEventService = {
    emit: jest.fn().mockResolvedValue(undefined),
  };

  const configService = {
    get: jest.fn((key: string) => (key === 'FRONTEND_URL' ? 'https://app.test' : undefined)),
  };

  const group = { id: 'group-1', organization_id: 'org-1' };
  const fixedForm = {
    id: 'form-1',
    organization_id: 'org-1',
    is_active: true,
    payment_type: 'FIXED',
    amount: 5000,
    title: 'School Fees',
  };

  const contactQb = (ids: string[]) => ({
    innerJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(ids.map((id) => ({ id }))),
  });

  const openPaymentsQb = (contactIds: string[]) => ({
    innerJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(contactIds.map((contact_id) => ({ contact_id }))),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    batchRepository.create.mockImplementation((payload) => ({ id: 'batch-1', created_at: new Date(), ...payload }));
    batchRepository.save.mockImplementation(async (entity) => entity);
    submissionRepository.save.mockImplementation(async (entity) => ({ id: `sub-${entity.contact_id ?? 'x'}`, ...entity }));
    paymentService.create.mockImplementation(async (_org, dto) => ({
      id: `pay-${dto.submission_id}`,
      reference: dto.reference ?? 'REF',
      ...dto,
    }));
    groupRepository.findOne.mockResolvedValue(group);
    formRepository.findOne.mockResolvedValue(fixedForm);
    groupRepository.find.mockResolvedValue([]);

    service = new GroupPaymentBatchService(
      batchRepository as any,
      groupRepository as any,
      contactRepository as any,
      formRepository as any,
      submissionRepository as any,
      paymentRepository as any,
      organizationRepository as any,
      paymentLogRepository as any,
      paymentService as any,
      billingService as any,
      notificationService as any,
      domainEventService as any,
      configService as any,
    );

    jest.spyOn(service, 'getBatch').mockResolvedValue({ id: 'batch-1' } as any);
  });

  describe('createBatch — PER_CONTACT', () => {
    it('creates a submission and payment per eligible contact and links the batch', async () => {
      contactRepository.createQueryBuilder.mockReturnValue(contactQb(['c1', 'c2', 'c3']));
      contactRepository.find.mockResolvedValue([
        { id: 'c1', email: 'a@x.com' },
        { id: 'c2', email: 'b@x.com' },
        { id: 'c3', email: 'c@x.com' },
      ]);
      paymentRepository.createQueryBuilder.mockReturnValue(openPaymentsQb([]));

      const result = await service.createBatch('org-1', 'group-1', { form_id: 'form-1' });

      expect(paymentService.create).toHaveBeenCalledTimes(3);
      expect(paymentRepository.update).toHaveBeenCalledTimes(3);
      expect(paymentRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ organization_id: 'org-1' }),
        { group_payment_batch_id: 'batch-1' },
      );
      expect(billingService.assertWithinHardLimit).toHaveBeenCalledWith('org-1', 'monthly_submissions', 3);
      expect(result.summary).toEqual(
        expect.objectContaining({ item_count: 3, skipped_count: 0, total_amount: 15000 }),
      );
      expect(domainEventService.emit).toHaveBeenCalledWith(
        'group_payment_batch.created',
        'org-1',
        expect.objectContaining({ batch_id: 'batch-1', mode: 'PER_CONTACT', item_count: 3 }),
      );
    });

    it('skips contacts that already have an open payment for the form', async () => {
      contactRepository.createQueryBuilder.mockReturnValue(contactQb(['c1', 'c2']));
      contactRepository.find.mockResolvedValue([
        { id: 'c1', email: 'a@x.com' },
        { id: 'c2', email: 'b@x.com' },
      ]);
      paymentRepository.createQueryBuilder.mockReturnValue(openPaymentsQb(['c2']));

      const result = await service.createBatch('org-1', 'group-1', { form_id: 'form-1' });

      expect(paymentService.create).toHaveBeenCalledTimes(1);
      expect(result.summary).toEqual(
        expect.objectContaining({ item_count: 1, skipped_count: 1, skipped_contact_ids: ['c2'] }),
      );
    });

    it('honours contact_ids filtering within the group', async () => {
      contactRepository.createQueryBuilder.mockReturnValue(contactQb(['c1', 'c2', 'c3']));
      contactRepository.find.mockResolvedValue([{ id: 'c2', email: 'b@x.com' }]);
      paymentRepository.createQueryBuilder.mockReturnValue(openPaymentsQb([]));

      await service.createBatch('org-1', 'group-1', {
        form_id: 'form-1',
        contact_ids: ['c2'],
      });

      expect(paymentService.create).toHaveBeenCalledTimes(1);
    });

    it('uses the batch amount override instead of the form amount', async () => {
      contactRepository.createQueryBuilder.mockReturnValue(contactQb(['c1']));
      contactRepository.find.mockResolvedValue([{ id: 'c1', email: 'a@x.com' }]);
      paymentRepository.createQueryBuilder.mockReturnValue(openPaymentsQb([]));

      const result = await service.createBatch('org-1', 'group-1', {
        form_id: 'form-1',
        amount: 7500,
      });

      expect(paymentService.create).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ amount: 7500, total_amount: 7500 }),
      );
      expect(result.summary.total_amount).toBe(7500);
    });
  });

  describe('createBatch — validation', () => {
    it('throws NotFound when the group does not exist', async () => {
      groupRepository.findOne.mockResolvedValue(null);
      await expect(
        service.createBatch('org-1', 'missing', { form_id: 'form-1' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFound when the form does not exist', async () => {
      formRepository.findOne.mockResolvedValue(null);
      await expect(
        service.createBatch('org-1', 'group-1', { form_id: 'missing' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects inactive forms', async () => {
      formRepository.findOne.mockResolvedValue({ ...fixedForm, is_active: false });
      await expect(
        service.createBatch('org-1', 'group-1', { form_id: 'form-1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('requires an amount for VARIABLE forms without one configured', async () => {
      formRepository.findOne.mockResolvedValue({
        ...fixedForm,
        payment_type: 'VARIABLE',
        amount: null,
      });
      await expect(
        service.createBatch('org-1', 'group-1', { form_id: 'form-1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts an override amount for VARIABLE forms', async () => {
      formRepository.findOne.mockResolvedValue({
        ...fixedForm,
        payment_type: 'VARIABLE',
        amount: null,
      });
      contactRepository.createQueryBuilder.mockReturnValue(contactQb(['c1']));
      contactRepository.find.mockResolvedValue([{ id: 'c1', email: 'a@x.com' }]);
      paymentRepository.createQueryBuilder.mockReturnValue(openPaymentsQb([]));

      const result = await service.createBatch('org-1', 'group-1', {
        form_id: 'form-1',
        amount: 3000,
      });

      expect(result.summary.item_count).toBe(1);
    });

    it('fails the whole batch when every contact already has an open payment', async () => {
      contactRepository.createQueryBuilder.mockReturnValue(contactQb(['c1']));
      contactRepository.find.mockResolvedValue([{ id: 'c1', email: 'a@x.com' }]);
      paymentRepository.createQueryBuilder.mockReturnValue(openPaymentsQb(['c1']));

      await expect(
        service.createBatch('org-1', 'group-1', { form_id: 'form-1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(batchRepository.delete).toHaveBeenCalledWith({ id: 'batch-1' });
    });
  });

  describe('createBatch — LUMP_SUM', () => {
    it('creates a single payment for the whole batch', async () => {
      contactRepository.findOne.mockResolvedValue({ id: 'c1' });
      const result = await service.createBatch('org-1', 'group-1', {
        form_id: 'form-1',
        mode: 'LUMP_SUM',
        amount: 15000,
        payer_contact_id: 'c1',
      });

      expect(paymentService.create).toHaveBeenCalledTimes(1);
      expect(paymentService.create).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ amount: 15000, total_amount: 15000 }),
      );
      expect(result.summary).toEqual(
        expect.objectContaining({ item_count: 1, total_amount: 15000 }),
      );
    });

    it('requires a payer contact or email', async () => {
      await expect(
        service.createBatch('org-1', 'group-1', {
          form_id: 'form-1',
          mode: 'LUMP_SUM',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a payer contact outside the organization', async () => {
      contactRepository.findOne.mockResolvedValue(null);
      await expect(
        service.createBatch('org-1', 'group-1', {
          form_id: 'form-1',
          mode: 'LUMP_SUM',
          payer_contact_id: 'ghost',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('notifyBatch', () => {
    const batchWithItems = (items: any[]) => ({
      id: 'batch-1',
      status: 'OPEN',
      organization_id: 'org-1',
      mode: 'PER_CONTACT',
      amount: 5000,
      due_date: null,
      form: { title: 'School Fees' },
      items,
    });

    it('emails pay links only to unpaid items that have an email', async () => {
      jest.spyOn(service, 'getBatch').mockResolvedValue(
        batchWithItems([
          { status: 'PENDING', contact_email: 'a@x.com', contact_name: 'A', reference: 'R1', pay_url: 'https://app.test/group-pay/R1', amount: 5000 },
          { status: 'PAID', contact_email: 'b@x.com', contact_name: 'B', reference: 'R2', pay_url: 'https://app.test/group-pay/R2', amount: 5000 },
          { status: 'PENDING', contact_email: null, contact_name: 'C', reference: 'R3', pay_url: 'https://app.test/group-pay/R3', amount: 5000 },
        ]) as any,
      );

      const result = await service.notifyBatch('org-1', 'batch-1');

      expect(notificationService.sendEmail).toHaveBeenCalledTimes(1);
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        ['a@x.com'],
        expect.stringContaining('Test Org'),
        expect.stringContaining('https://app.test/group-pay/R1'),
        undefined,
        { organizationId: 'org-1' },
      );
      expect(result).toEqual(
        expect.objectContaining({ attempted: 1, sent: 1, skipped_no_email: 1 }),
      );
    });

    it('dedupes recipients who appear on multiple items', async () => {
      jest.spyOn(service, 'getBatch').mockResolvedValue(
        batchWithItems([
          { status: 'PENDING', contact_email: 'a@x.com', contact_name: 'A', reference: 'R1', pay_url: 'u1', amount: 5000 },
          { status: 'PENDING', contact_email: 'A@X.COM', contact_name: 'A', reference: 'R2', pay_url: 'u2', amount: 5000 },
        ]) as any,
      );

      const result = await service.notifyBatch('org-1', 'batch-1');

      expect(notificationService.sendEmail).toHaveBeenCalledTimes(1);
      expect(result.attempted).toBe(1);
    });

    it('rejects cancelled batches', async () => {
      jest.spyOn(service, 'getBatch').mockResolvedValue(
        batchWithItems([]) as any,
      );
      (service.getBatch as jest.Mock).mockResolvedValue({ ...batchWithItems([]), status: 'CANCELLED' });

      await expect(service.notifyBatch('org-1', 'batch-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('cancelBatch', () => {
    it('marks pending payments FAILED and cancels the batch', async () => {
      batchRepository.findOne.mockResolvedValue({
        id: 'batch-1',
        organization_id: 'org-1',
        status: 'OPEN',
      });
      paymentRepository.find.mockResolvedValue([{ id: 'pay-1' }, { id: 'pay-2' }]);
      jest.spyOn(service, 'getBatch').mockResolvedValue({ id: 'batch-1', status: 'CANCELLED' } as any);

      await service.cancelBatch('org-1', 'batch-1', 'user-1');

      expect(paymentRepository.update).toHaveBeenCalledTimes(2);
      expect(paymentRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'pay-1' }),
        { status: 'FAILED' },
      );
      expect(paymentLogRepository.save).toHaveBeenCalledTimes(2);
      expect(paymentLogRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'payment.batch_cancelled' }),
      );
      expect(batchRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'CANCELLED' }),
      );
    });

    it('rejects an already-cancelled batch', async () => {
      batchRepository.findOne.mockResolvedValue({
        id: 'batch-1',
        organization_id: 'org-1',
        status: 'CANCELLED',
      });

      await expect(service.cancelBatch('org-1', 'batch-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });
});
