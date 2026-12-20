import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { Organization } from '../../organization/entities/organization.entity';
import { User } from '../../auth/entities/user.entity';

/**
 * A time-boxed window during which staff QR scans are enabled.
 *
 * Purpose: QR tokens are static per contact, so a shared screenshot could be
 * scanned forever. Scanning is gated behind an admin-enabled session; each QR
 * code can be scanned once per session, which makes screenshot sharing useless
 * after the first legitimate scan.
 */
@Entity('qr_scan_sessions')
@Index(['organization_id', 'status'])
export class QrScanSession {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('uuid')
  organization_id: string;

  @Column('uuid')
  created_by_user_id: string;

  @Column({ type: 'varchar', enum: ['ACTIVE', 'ENDED'], default: 'ACTIVE' })
  status: 'ACTIVE' | 'ENDED';

  @CreateDateColumn()
  starts_at: Date;

  @Column({ type: 'timestamp', nullable: true })
  expires_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  ended_at: Date | null;

  // Relations
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organization_id' })
  organization: Organization;

  @ManyToOne(() => User, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'created_by_user_id' })
  created_by: User | null;
}
