import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { Organization } from '../../organization/entities/organization.entity';
import { Group } from './group.entity';
import { Form } from '../../form/entities/form.entity';
import { User } from '../../auth/entities/user.entity';

export const GROUP_PAYMENT_BATCH_MODES = ['PER_CONTACT', 'LUMP_SUM'] as const;
export type GroupPaymentBatchMode = typeof GROUP_PAYMENT_BATCH_MODES[number];

export const GROUP_PAYMENT_BATCH_STATUSES = ['OPEN', 'CANCELLED'] as const;
export type GroupPaymentBatchStatus = typeof GROUP_PAYMENT_BATCH_STATUSES[number];

@Entity('group_payment_batches')
@Index(['organization_id', 'group_id'])
@Index('IDX_group_payment_batches_org_created', ['organization_id', 'created_at'])
export class GroupPaymentBatch {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  organization_id: string;

  @Column({ type: 'uuid' })
  group_id: string;

  @Column({ type: 'uuid' })
  form_id: string;

  @Column({ type: 'varchar', enum: GROUP_PAYMENT_BATCH_MODES, default: 'PER_CONTACT' })
  mode: GroupPaymentBatchMode;

  @Column({ type: 'varchar', enum: GROUP_PAYMENT_BATCH_STATUSES, default: 'OPEN' })
  status: GroupPaymentBatchStatus;

  /**
   * Amount applied to every item in the batch.
   * PER_CONTACT: the amount each contact owes (defaults to the form amount).
   * LUMP_SUM: the single total the payer owes.
   */
  @Column({ type: 'decimal', precision: 12, scale: 2, nullable: true })
  amount: number | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({ type: 'timestamp', nullable: true })
  due_date: Date | null;

  /** LUMP_SUM only: the contact the single payment is attributed to, if any. */
  @Column({ type: 'uuid', nullable: true })
  payer_contact_id: string | null;

  /** LUMP_SUM only: fallback email when the payer is not a contact. */
  @Column({ type: 'varchar', nullable: true })
  payer_email: string | null;

  @Column({ type: 'uuid', nullable: true })
  created_by_user_id: string | null;

  @Column({ type: 'timestamp', nullable: true })
  cancelled_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  // Relations
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organization_id' })
  organization: Organization;

  @ManyToOne(() => Group, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'group_id' })
  group: Group;

  @ManyToOne(() => Form, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'form_id' })
  form: Form;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'created_by_user_id' })
  created_by: User;
}
