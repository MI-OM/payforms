import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import axios from 'axios';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Organization } from '../entities/organization.entity';
import { CreateOrganizationDto, UpdateOrganizationDto, UpdateOrganizationKeysDto } from '../dto/organization.dto';
import { StorageService } from '../../../modules/storage/storage.service';
import { PAYMENT_METHODS, PaymentMethod } from '../../payment/entities/payment.entity';
import { User } from '../../auth/entities/user.entity';
import { Contact } from '../../contact/entities/contact.entity';
import { Form } from '../../form/entities/form.entity';
import { Payment } from '../../payment/entities/payment.entity';
import { BillingService } from '../../billing/billing.service';
import { PaystackKeyEncryptionService } from '../../../common/security/paystack-key-encryption.service';

const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const DEFAULT_ENABLED_PAYMENT_METHODS: PaymentMethod[] = ['ONLINE'];

@Injectable()
export class OrganizationService {
  constructor(
    @InjectRepository(Organization)
    private organizationRepository: Repository<Organization>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(Contact)
    private contactRepository: Repository<Contact>,
    @InjectRepository(Form)
    private formRepository: Repository<Form>,
    @InjectRepository(Payment)
    private paymentRepository: Repository<Payment>,
    private storageService: StorageService,
    private billingService: BillingService,
    private encryptionService: PaystackKeyEncryptionService,
  ) {}

  async create(dto: CreateOrganizationDto) {
    const org = this.organizationRepository.create({
      ...dto,
      enabled_payment_methods: DEFAULT_ENABLED_PAYMENT_METHODS,
    });
    return this.organizationRepository.save(org);
  }

  async findById(id: string) {
    return this.organizationRepository.findOne({
      where: { id },
      select: [
        'id',
        'name',
        'email',
        'email_verified',
        // Needed by GET /organization/entitlements to resolve the plan tier;
        // omitting it silently downgraded every tenant limit view to 'free'.
        'billing_plan_tier',
        'logo_url',
        'subdomain',
        'custom_domain',
        'require_contact_login',
        'notify_submission_confirmation',
        'notify_payment_confirmation',
        'notify_payment_failure',
        'enabled_payment_methods',
        'created_at',
      ],
    });
  }

  async update(id: string, dto: UpdateOrganizationDto) {
    const updatePayload: Partial<Organization> = { ...dto };

    const existing = await this.organizationRepository.findOne({
      where: { id },
      select: ['id', 'email'],
    });

    if (!existing) {
      throw new NotFoundException('Organization not found');
    }

    if (dto.email) {
      const normalizedEmail = dto.email.trim().toLowerCase();
      updatePayload.email = normalizedEmail;

      if (existing.email !== normalizedEmail) {
        updatePayload.email_verified = false;
        updatePayload.email_verification_token = null;
        updatePayload.email_verification_expires_at = null;
      }
    }

    if (dto.subdomain !== undefined) {
      updatePayload.subdomain = this.normalizeSubdomain(dto.subdomain);
    }
    if (dto.custom_domain !== undefined) {
      updatePayload.custom_domain = this.normalizeCustomDomain(dto.custom_domain);
    }
    if (dto.enabled_payment_methods !== undefined) {
      updatePayload.enabled_payment_methods = this.normalizeEnabledPaymentMethods(dto.enabled_payment_methods);
    }

    await this.ensureTenantIdentifiersAreUnique(
      id,
      updatePayload.subdomain,
      updatePayload.custom_domain,
    );

    await this.organizationRepository.update(id, updatePayload);
    return this.findById(id);
  }

  async updatePaystackKeys(id: string, dto: UpdateOrganizationKeysDto) {
    const updatePayload: Partial<Organization> = {};

    // Blank fields must not overwrite stored values — the settings form sends
    // empty strings for inputs the admin didn't touch, and an empty secret
    // would previously wipe the encrypted key.
    for (const key of ['paystack_public_key', 'paystack_secret_key', 'paystack_webhook_url'] as const) {
      const value = dto[key];
      if (typeof value === 'string' && value.trim()) {
        (updatePayload as any)[key] = value.trim();
      }
    }

    // Encrypt the secret key before persisting. The public key is not a secret
    // (it is safe to expose to the browser) so it is stored as plaintext.
    if (updatePayload.paystack_secret_key) {
      updatePayload.paystack_secret_key = this.encryptionService.encrypt(
        updatePayload.paystack_secret_key,
      );
    }

    if (Object.keys(updatePayload).length === 0) {
      return this.findById(id);
    }

    await this.organizationRepository.update(id, updatePayload);
    return this.findById(id);
  }

  /**
   * Non-secret view of the org's Paystack configuration for the settings UI.
   * The secret key is never returned — only whether one is configured.
   */
  async getIntegrationStatus(organizationId: string) {
    const org = await this.organizationRepository.findOne({
      where: { id: organizationId },
      select: ['id', 'paystack_public_key', 'paystack_secret_key', 'paystack_webhook_url'],
    });

    const secret = org?.paystack_secret_key
      ? this.encryptionService.decrypt(org.paystack_secret_key)
      : null;
    const publicKey = org?.paystack_public_key?.trim() || null;

    const mode = secret?.startsWith('sk_test') || publicKey?.startsWith('pk_test')
      ? 'test'
      : secret || publicKey
        ? 'live'
        : null;

    return {
      paystack: {
        configured: Boolean(secret),
        public_key: publicKey,
        webhook_url: org?.paystack_webhook_url?.trim() || null,
        mode,
      },
    };
  }

  /** Verifies the stored Paystack secret key against the Paystack API. */
  async testPaystackConnection(organizationId: string) {
    const secret = await this.getDecryptedPaystackSecretKey(organizationId);
    if (!secret) {
      return { success: false, message: 'No Paystack secret key configured' };
    }

    try {
      const response = await axios.get('https://api.paystack.co/bank?perPage=1', {
        headers: { Authorization: `Bearer ${secret}` },
        timeout: 10000,
      });
      if (response.data?.status === true) {
        return { success: true, message: 'Connected to Paystack successfully' };
      }
      return { success: false, message: response.data?.message || 'Paystack rejected the request' };
    } catch (error: any) {
      const status = error?.response?.status;
      const message = error?.response?.data?.message || error?.message || 'Unknown error';
      return {
        success: false,
        message: status === 401 ? 'Invalid Paystack secret key' : `Connection failed: ${message}`,
      };
    }
  }

  /**
   * Retrieves and decrypts the Paystack secret key for an organization.
   * For internal backend use only — never return this value to any API response.
   */
  async getDecryptedPaystackSecretKey(organizationId: string): Promise<string | null> {
    const org = await this.organizationRepository.findOne({
      where: { id: organizationId },
      select: ['id', 'paystack_secret_key'],
    });
    if (!org?.paystack_secret_key) {
      return null;
    }
    return this.encryptionService.decrypt(org.paystack_secret_key);
  }

  async uploadLogo(id: string, logoUrl: string) {
    if (!logoUrl) {
      throw new BadRequestException('Logo URL is required');
    }

    if (logoUrl.startsWith('supabase://')) {
      const path = logoUrl.replace('supabase://', '');
      const publicUrl = this.storageService.getPublicUrl(path);
      await this.organizationRepository.update(id, { logo_url: publicUrl });
      return this.findById(id);
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const response = await fetch(logoUrl, { method: 'HEAD', signal: controller.signal });
      clearTimeout(timeout);

      const contentLength = response.headers.get('content-length');
      if (contentLength) {
        const fileSizeInBytes = parseInt(contentLength, 10);
        const fileSizeInMB = fileSizeInBytes / (1024 * 1024);
        if (fileSizeInMB > 2) {
          throw new BadRequestException(`Logo file size exceeds 2 MB limit. Received: ${fileSizeInMB.toFixed(2)} MB`);
        }
      }
    } catch (error: any) {
      if (error.message?.includes('2 MB')) {
        throw error;
      }
    }

    await this.organizationRepository.update(id, { logo_url: logoUrl });
    return this.findById(id);
  }

  async uploadLogoFromSupabase(id: string, filePath: string, base64Data: string, contentType: string = 'image/png') {
    const buffer = Buffer.from(base64Data, 'base64');

    // Storage is metered in bytes: the guard is checked before the object is
    // written so a tenant at its `storage_gb` hard limit cannot upload more.
    // NOTE: replacing a logo records the replacement's size too — the ledger is
    // append-only and does not subtract the previous object, so usage is
    // conservative (never under-reported).
    await this.billingService.assertWithinHardLimit(id, 'storage_gb', buffer.length);

    const publicUrl = await this.storageService.uploadFile(filePath, buffer, contentType);
    await this.organizationRepository.update(id, { logo_url: publicUrl });

    await this.billingService.recordUsage(id, 'STORAGE_BYTES', buffer.length, filePath);

    return this.findById(id);
  }

  async getSettings(id: string) {
    const org = await this.findById(id);
    if (!org) {
      throw new NotFoundException('Organization not found');
    }
    return {
      id: org.id,
      name: org.name,
      email: org.email,
      email_verified: org.email_verified,
      logo_url: org.logo_url,
      subdomain: org.subdomain,
      custom_domain: org.custom_domain,
      require_contact_login: org.require_contact_login,
      notify_submission_confirmation: org.notify_submission_confirmation,
      notify_payment_confirmation: org.notify_payment_confirmation,
      notify_payment_failure: org.notify_payment_failure,
      enabled_payment_methods: this.normalizeEnabledPaymentMethods(org.enabled_payment_methods),
    };
  }

  normalizeEnabledPaymentMethods(methods?: PaymentMethod[] | null): PaymentMethod[] {
    const candidates = Array.isArray(methods) ? methods : [];
    const normalized = candidates
      .map(method => String(method || '').trim().toUpperCase())
      .filter((method): method is PaymentMethod => PAYMENT_METHODS.includes(method as PaymentMethod));

    const unique = Array.from(new Set<PaymentMethod>(normalized));
    return unique.length > 0 ? unique : [...DEFAULT_ENABLED_PAYMENT_METHODS];
  }

  private normalizeSubdomain(value: string | null) {
    if (value === null) {
      return null;
    }

    const normalized = value.trim().toLowerCase();
    if (!normalized) {
      return null;
    }

    if (!SUBDOMAIN_PATTERN.test(normalized)) {
      throw new BadRequestException(
        'Invalid subdomain format. Use lowercase letters, numbers, and hyphens only.',
      );
    }

    return normalized;
  }

  private normalizeCustomDomain(value: string | null) {
    if (value === null) {
      return null;
    }

    const withoutProtocol = value.trim().toLowerCase().replace(/^https?:\/\//, '');
    const withoutPath = withoutProtocol.split('/')[0].trim();
    const withoutPort = withoutPath.replace(/:\d+$/, '');
    const normalized = withoutPort.replace(/\.$/, '');

    if (!normalized) {
      return null;
    }

    if (!DOMAIN_PATTERN.test(normalized)) {
      throw new BadRequestException('Invalid custom domain format');
    }

    return normalized;
  }

  private async ensureTenantIdentifiersAreUnique(
    organizationId: string,
    subdomain?: string | null,
    customDomain?: string | null,
  ) {
    if (subdomain !== undefined && subdomain !== null) {
      const existingSubdomain = await this.organizationRepository.findOne({
        where: { subdomain },
        select: ['id'],
      });
      if (existingSubdomain && existingSubdomain.id !== organizationId) {
        throw new BadRequestException('Subdomain is already in use');
      }
    }

    if (customDomain !== undefined && customDomain !== null) {
      const existingCustomDomain = await this.organizationRepository.findOne({
        where: { custom_domain: customDomain },
        select: ['id'],
      });
      if (existingCustomDomain && existingCustomDomain.id !== organizationId) {
        throw new BadRequestException('Custom domain is already in use');
      }
    }
  }

  async delete(organizationId: string, requestingUser: User): Promise<{ success: boolean }> {
    if (requestingUser.organization_id !== organizationId || requestingUser.role !== 'ADMIN') {
      throw new ForbiddenException('Only organization admin can delete organization');
    }

    const [
      contactCount,
      formCount,
      paymentCount,
      userCount,
    ] = await Promise.all([
      this.contactRepository.count({ where: { organization_id: organizationId } }),
      this.formRepository.count({ where: { organization_id: organizationId } }),
      this.paymentRepository.count({ where: { organization_id: organizationId } }),
      this.userRepository.count({ where: { organization_id: organizationId } }),
    ]);

    const blockers: string[] = [];
    if (contactCount > 0) blockers.push(`${contactCount} contact(s)`);
    if (formCount > 0) blockers.push(`${formCount} form(s)`);
    if (paymentCount > 0) blockers.push(`${paymentCount} payment(s)`);
    if (userCount > 1) blockers.push(`${userCount - 1} other user(s)`);

    if (blockers.length > 0) {
      throw new BadRequestException(
        `Cannot delete organization with active resources: ${blockers.join(', ')}. Remove these first.`,
      );
    }

    await this.userRepository.delete({ organization_id: organizationId });
    await this.organizationRepository.delete(organizationId);

    return { success: true };
  }
}
