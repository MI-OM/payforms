import { IsString, IsUUID, IsOptional, IsNumber, IsDateString, IsIn, IsArray, Min } from 'class-validator';
import { GROUP_PAYMENT_BATCH_MODES, GroupPaymentBatchMode } from '../entities/group-payment-batch.entity';

export class CreateGroupPaymentBatchDto {
  @IsUUID()
  form_id: string;

  @IsOptional()
  @IsIn(GROUP_PAYMENT_BATCH_MODES)
  mode?: GroupPaymentBatchMode;

  /**
   * Amount applied to every item. Defaults to the form amount.
   * Required for VARIABLE forms and recommended for LUMP_SUM when the form
   * has no fixed amount.
   */
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  amount?: number;

  @IsOptional()
  @IsString()
  note?: string;

  @IsOptional()
  @IsDateString()
  due_date?: string;

  /** PER_CONTACT: restrict the batch to these contacts (must be group members). */
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  contact_ids?: string[];

  /** PER_CONTACT: include contacts of nested subgroups. Defaults to true. */
  @IsOptional()
  include_subgroups?: boolean;

  /** LUMP_SUM: attribute the single payment to this contact. */
  @IsOptional()
  @IsUUID()
  payer_contact_id?: string;

  /** LUMP_SUM: payer email when payer_contact_id is not a contact. */
  @IsOptional()
  @IsString()
  payer_email?: string;
}
