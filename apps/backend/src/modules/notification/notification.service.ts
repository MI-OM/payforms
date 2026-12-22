import { Injectable, BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import axios from 'axios';
import { In, Repository } from 'typeorm';
import { Organization } from '../organization/entities/organization.entity';
import { Contact } from '../contact/entities/contact.entity';
import { User } from '../auth/entities/user.entity';
import { InternalNotification } from './entities/internal-notification.entity';
import { ContactNotification } from './entities/contact-notification.entity';
import { BillingService } from '../billing/billing.service';

type EmailProvider = 'sendgrid' | 'mailgun' | 'brevo' | 'resend';

/**
 * Billing context for an email send. `organizationId` opts the send into the
 * plan's `monthly_email_sends` meter; omit it for platform/control-plane email
 * that is not billed to a tenant.
 *
 * `enforceQuota: false` records the send but never blocks it — used for
 * account-critical email (password reset, email verification) where hitting a
 * quota must not lock a user out of their own account.
 */
export type EmailBillingContext = {
  organizationId?: string | null;
  enforceQuota?: boolean;
};

type EmailAttachment = {
  filename: string;
  content: Buffer | string;
  type?: string;
};

type ContactEmailRecipient = {
  id: string;
  email: string;
};

@Injectable()
export class NotificationService {
  constructor(
    private configService: ConfigService,
    @InjectRepository(Contact)
    private contactRepository: Repository<Contact>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(InternalNotification)
    private internalNotificationRepository: Repository<InternalNotification>,
    @InjectRepository(ContactNotification)
    private contactNotificationRepository: Repository<ContactNotification>,
    @InjectRepository(Organization)
    private organizationRepository: Repository<Organization>,
    private billingService: BillingService,
  ) {}

  private trimOptionalValue(value?: string | null) {
    if (!value) {
      return null;
    }

    const normalized = value.trim();
    return normalized.length ? normalized : null;
  }

  private formatAmount(amount: number | string) {
    const value = typeof amount === 'string' ? Number(amount) : amount;
    if (Number.isNaN(value) || typeof value !== 'number') {
      return `₦${amount}`;
    }
    return `₦${value.toFixed(2)}`;
  }

  async getContactEmail(organizationId: string, contactId: string) {
    const contact = await this.contactRepository.findOne({
      where: { id: contactId, organization_id: organizationId },
      select: ['email'],
    });
    return contact?.email;
  }

  async getContactsByIds(organizationId: string, contactIds: string[]): Promise<ContactEmailRecipient[]> {
    const normalizedContactIds = Array.from(new Set(
      (contactIds || [])
        .map(contactId => this.trimOptionalValue(contactId))
        .filter((contactId): contactId is string => !!contactId),
    ));

    if (!normalizedContactIds.length) {
      return [];
    }

    const contacts = await this.contactRepository.find({
      where: { organization_id: organizationId, id: In(normalizedContactIds) },
      select: ['id', 'email'],
    });

    return contacts
      .map(contact => ({
        id: contact.id,
        email: contact.email?.trim().toLowerCase() || '',
      }))
      .filter(contact => !!contact.email);
  }

  async getGroupContacts(organizationId: string, groupIds: string[]): Promise<ContactEmailRecipient[]> {
    const normalizedGroupIds = Array.from(new Set(
      (groupIds || [])
        .map(groupId => this.trimOptionalValue(groupId))
        .filter((groupId): groupId is string => !!groupId),
    ));

    if (!normalizedGroupIds.length) {
      return [];
    }

    const contacts = await this.contactRepository
      .createQueryBuilder('contact')
      .innerJoin('contact.groups', 'group')
      .where('contact.organization_id = :organizationId', { organizationId })
      .andWhere('group.id IN (:...groupIds)', { groupIds: normalizedGroupIds })
      .andWhere('contact.email IS NOT NULL')
      .andWhere("TRIM(contact.email) <> ''")
      .select(['contact.id', 'contact.email'])
      .distinct(true)
      .getMany();

    return contacts
      .map(contact => ({
        id: contact.id,
        email: contact.email?.trim().toLowerCase() || '',
      }))
      .filter(contact => !!contact.email);
  }

  async getGroupContactEmails(organizationId: string, groupIds: string[]) {
    const contacts = await this.getGroupContacts(organizationId, groupIds);
    return Array.from(new Set(contacts.map(contact => contact.email)));
  }

  /**
   * Resolves the subset of the requested email addresses that belong to the
   * given organization. Used to prevent authenticated users from using the
   * notification endpoints as an open relay to arbitrary recipients.
   */
  async getContactEmailsInOrganization(
    organizationId: string,
    emails: string[],
  ): Promise<string[]> {
    const normalizedEmails = Array.from(new Set(
      (emails || [])
        .map(email => this.trimOptionalValue(email)?.toLowerCase())
        .filter((email): email is string => !!email),
    ));

    if (!normalizedEmails.length) {
      return [];
    }

    const contacts = await this.contactRepository
      .createQueryBuilder('contact')
      .where('contact.organization_id = :organizationId', { organizationId })
      .andWhere('LOWER(contact.email) IN (:...emails)', { emails: normalizedEmails })
      .select(['contact.email'])
      .getMany();

    return Array.from(new Set(
      contacts
        .map(contact => contact.email?.trim().toLowerCase() || '')
        .filter(Boolean),
    ));
  }

  private getEmailProvider(): EmailProvider {
    const configuredProvider = this.trimOptionalValue(this.configService.get<string>('EMAIL_PROVIDER'));
    if (configuredProvider) {
      const provider = configuredProvider.toLowerCase();
      if (provider !== 'sendgrid' && provider !== 'mailgun' && provider !== 'brevo' && provider !== 'resend') {
        throw new BadRequestException('Invalid EMAIL_PROVIDER. Supported values: sendgrid, mailgun, brevo, resend');
      }

      return provider as EmailProvider;
    }

    // Fallback auto-detection allows deployments to work when EMAIL_PROVIDER is omitted.
    const hasMailgun = !!this.trimOptionalValue(this.configService.get<string>('MAILGUN_API_KEY'))
      && !!this.trimOptionalValue(this.configService.get<string>('MAILGUN_DOMAIN'));
    if (hasMailgun) {
      return 'mailgun';
    }

    const hasBrevo = !!this.trimOptionalValue(this.configService.get<string>('BREVO_API_KEY'));
    if (hasBrevo) {
      return 'brevo';
    }

    const hasResend = !!this.trimOptionalValue(this.configService.get<string>('RESEND_API_KEY'));
    if (hasResend) {
      return 'resend';
    }

    return 'sendgrid';
  }

  private getProviderApiKey(provider: EmailProvider) {
    const envKeyByProvider: Record<EmailProvider, string> = {
      sendgrid: 'SENDGRID_API_KEY',
      mailgun: 'MAILGUN_API_KEY',
      brevo: 'BREVO_API_KEY',
      resend: 'RESEND_API_KEY',
    };

    const envKey = envKeyByProvider[provider];
    const apiKey = this.configService.get<string>(envKey);
    if (!apiKey) {
      throw new BadRequestException(`${envKey} is not configured`);
    }

    return apiKey;
  }

  private getFromAddress() {
    const fromAddress =
      this.configService.get<string>('EMAIL_FROM') ||
      this.configService.get<string>('SENDGRID_FROM_EMAIL');

    if (!fromAddress) {
      throw new BadRequestException('Email from address is not configured (set EMAIL_FROM)');
    }

    return fromAddress;
  }

  private async sendViaSendGrid(
    apiKey: string,
    recipients: string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
  ) {
    const fromAddress = this.getFromAddress();
    const payload: any = {
      personalizations: [
        {
          to: recipients.map(email => ({ email })),
          subject,
        },
      ],
      from: { email: fromAddress },
      content: [
        {
          type: 'text/html',
          value: html,
        },
      ],
    };

    if (attachments?.length) {
      payload.attachments = attachments.map(att => ({
        content: typeof att.content === 'string'
          ? Buffer.from(att.content, 'utf-8').toString('base64')
          : att.content.toString('base64'),
        filename: att.filename,
        type: att.type || 'application/pdf',
        disposition: 'attachment',
      }));
    }

    await axios.post(
      'https://api.sendgrid.com/v3/mail/send',
      payload,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
      },
    );
  }

  private async sendViaMailgun(
    apiKey: string,
    recipients: string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
  ) {
    const domain = this.configService.get<string>('MAILGUN_DOMAIN');
    if (!domain) {
      throw new BadRequestException('MAILGUN_DOMAIN is not configured');
    }

    const fromAddress =
      this.configService.get<string>('MAILGUN_FROM') || this.getFromAddress();
    const baseUrl = (this.configService.get<string>('MAILGUN_BASE_URL') || 'https://api.mailgun.net/v3').replace(/\/$/, '');
    const endpoint = `${baseUrl}/${domain}/messages`;

    if (!attachments?.length) {
      const form = new URLSearchParams();
      form.append('from', fromAddress);
      for (const recipient of recipients) {
        form.append('to', recipient);
      }
      form.append('subject', subject);
      form.append('html', html);

      await axios.post(endpoint, form.toString(), {
        auth: {
          username: 'api',
          password: apiKey,
        },
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      });
      return;
    }

    const FormData = require('form-data');
    const form = new FormData();
    form.append('from', fromAddress);
    for (const recipient of recipients) {
      form.append('to', recipient);
    }
    form.append('subject', subject);
    form.append('html', html);

    for (const attachment of attachments) {
      form.append('attachment', attachment.content, {
        filename: attachment.filename,
        contentType: attachment.type || 'application/pdf',
      });
    }

    await axios.post(endpoint, form, {
      auth: {
        username: 'api',
        password: apiKey,
      },
      headers: {
        ...form.getHeaders(),
      },
    });
  }

  private async sendViaBrevo(
    apiKey: string,
    recipients: string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
  ) {
    const fromAddress =
      this.configService.get<string>('BREVO_FROM') || this.getFromAddress();
    const fromName = this.configService.get<string>('EMAIL_FROM_NAME') || 'Payforms';
    const baseUrl = (this.configService.get<string>('BREVO_API_BASE_URL') || 'https://api.brevo.com/v3').replace(/\/$/, '');
    const endpoint = `${baseUrl}/smtp/email`;

    const payload: any = {
      sender: {
        email: fromAddress,
        name: fromName,
      },
      to: recipients.map(email => ({ email })),
      subject,
      htmlContent: html,
    };

    if (attachments?.length) {
      payload.attachment = attachments.map(att => ({
        content: typeof att.content === 'string'
          ? Buffer.from(att.content, 'utf-8').toString('base64')
          : att.content.toString('base64'),
        name: att.filename,
        type: att.type || 'application/pdf',
      }));
    }

    await axios.post(
      endpoint,
      payload,
      {
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
        },
      },
    );
  }

  private async sendViaResend(
    apiKey: string,
    recipients: string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
  ) {
    const fromAddress =
      this.configService.get<string>('RESEND_FROM') || this.getFromAddress();

    const payload: any = {
      from: fromAddress,
      to: recipients,
      subject,
      html,
    };

    if (attachments?.length) {
      payload.attachments = attachments.map(att => ({
        filename: att.filename,
        content: typeof att.content === 'string'
          ? Buffer.from(att.content, 'utf-8').toString('base64')
          : att.content.toString('base64'),
      }));
    }

    await axios.post(
      'https://api.resend.com/emails',
      payload,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
      },
    );
  }

  async sendEmail(
    recipients: string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
    billing?: EmailBillingContext,
  ) {
      const normalizedRecipients = Array.from(new Set(
        recipients
          .map(recipient => this.trimOptionalValue(recipient)?.toLowerCase())
          .filter((recipient): recipient is string => !!recipient),
      ));

      if (!normalizedRecipients.length) {
      throw new BadRequestException('At least one email recipient is required');
    }

    const billingOrganizationId = billing?.organizationId || null;

    // Check the quota BEFORE sending anything, so a broadcast that would breach
    // the plan limit fails cleanly instead of sending part of the batch.
    if (billingOrganizationId && billing?.enforceQuota !== false) {
      await this.billingService.assertWithinHardLimit(
        billingOrganizationId,
        'monthly_email_sends',
        normalizedRecipients.length,
      );
    }

    const provider = this.getEmailProvider();
    const apiKey = this.getProviderApiKey(provider);

    let sentCount = 0;

    try {
        for (const recipient of normalizedRecipients) {
          if (provider === 'mailgun') {
            await this.sendViaMailgun(apiKey, [recipient], subject, html, attachments);
            sentCount += 1;
            continue;
          }

          if (provider === 'brevo') {
            await this.sendViaBrevo(apiKey, [recipient], subject, html, attachments);
            sentCount += 1;
            continue;
          }

          if (provider === 'resend') {
            await this.sendViaResend(apiKey, [recipient], subject, html, attachments);
            sentCount += 1;
            continue;
          }

          await this.sendViaSendGrid(apiKey, [recipient], subject, html, attachments);
          sentCount += 1;
        }
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error(`Email send error (${provider}):`, {
        message: (error as any)?.message,
        status: (error as any)?.response?.status,
        data: (error as any)?.response?.data,
      });
      throw new InternalServerErrorException('Failed to send email');
    } finally {
      // Meter what actually went out — on a partial failure only the delivered
      // recipients are counted.
      if (billingOrganizationId && sentCount > 0) {
        await this.billingService.recordUsage(
          billingOrganizationId,
          'EMAIL_SEND',
          sentCount,
          subject,
        );
      }
    }
  }

  async sendPaymentConfirmation(
    organization: Organization,
    recipientEmail: string,
    amount: number | string,
    reference: string,
    attachments?: EmailAttachment[],
  ) {
    const subject = `${organization.name} Payment Receipt`;
    const transactionDate = new Date().toUTCString();
    const gateway = 'Paystack';

    const organizationContact = organization.email ? `<p style="margin: 0; color: #4a5568;">If you need help, please contact <strong>${organization.name}</strong> at <a href="mailto:${organization.email}" style="color: #2b6cb0; text-decoration: none;">${organization.email}</a>.</p>` : '<p style="margin: 0; color: #4a5568;">If you need help, please contact the recipient organization directly or reply to this email.</p>';

    const html = `
      <div style="font-family: Arial, sans-serif; color: #2d3748; background: #f7fafc; padding: 24px;">
        <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 16px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 8px 24px rgba(45, 55, 72, 0.08);">
          <div style="padding: 24px; background: #1a202c; color: #ffffff; display: flex; justify-content: space-between; align-items: center; gap: 16px;">
            <div>
              <h1 style="margin: 0; font-size: 22px; letter-spacing: 0.4px;">Payment Receipt</h1>
              <p style="margin: 6px 0 0 0; font-size: 14px; color: #cbd5e0;">Reference: ${reference}</p>
            </div>
            ${organization.logo_url ? `<img src="${organization.logo_url}" alt="${organization.name}" style="max-height: 48px; object-fit: contain;"/>` : ''}
          </div>

          <div style="padding: 24px;">
            <p style="margin: 0 0 24px 0; font-size: 16px; color: #4a5568;">Your payment has been successfully processed. Below is a summary of the transaction.</p>

            <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">
              <tbody>
                <tr style="background: #f7fafc;">
                  <td style="padding: 14px 16px; color: #718096; width: 45%;"><strong>Transaction Date</strong></td>
                  <td style="padding: 14px 16px; color: #2d3748;">${transactionDate}</td>
                </tr>
                <tr>
                  <td style="padding: 14px 16px; border-top: 1px solid #edf2f7; color: #718096;"><strong>Payment Gateway</strong></td>
                  <td style="padding: 14px 16px; border-top: 1px solid #edf2f7; color: #2d3748;">${gateway}</td>
                </tr>
                <tr style="background: #f7fafc;">
                  <td style="padding: 14px 16px; border-top: 1px solid #edf2f7; color: #718096;"><strong>Organization</strong></td>
                  <td style="padding: 14px 16px; border-top: 1px solid #edf2f7; color: #2d3748;">${organization.name}</td>
                </tr>
                <tr>
                  <td style="padding: 14px 16px; border-top: 1px solid #edf2f7; color: #718096;"><strong>Amount Paid</strong></td>
                  <td style="padding: 14px 16px; border-top: 1px solid #edf2f7; color: #2d3748; font-weight: 600;">${this.formatAmount(amount)}</td>
                </tr>
              </tbody>
            </table>

            ${organizationContact}
          </div>
        </div>
      </div>
    `;

    // Receipt for money that has already been taken: recorded against the
    // email meter but never blocked, so a quota breach cannot fail a payment
    // that already succeeded.
    return this.sendEmail([recipientEmail], subject, html, attachments, {
      organizationId: organization.id,
      enforceQuota: false,
    });
  }

  async sendSubmissionConfirmation(
    organization: Organization,
    recipientEmail: string,
    formTitle: string,
    amount: number | string,
    reference: string,
    billing?: EmailBillingContext,
  ) {
    const subject = `${organization.name} Submission Received`;
    const html = `
      <div style="font-family: Arial, sans-serif; color: #2d3748; background: #f7fafc; padding: 24px;">
        <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0;">
          <div style="padding: 24px; background: #1a202c; color: #ffffff;">
            <h1 style="margin: 0; font-size: 20px;">Submission Confirmed</h1>
          </div>
          <div style="padding: 24px;">
            <p style="margin: 0 0 16px 0; font-size: 16px; color: #4a5568;">Your submission for <strong>${formTitle}</strong> has been received successfully.</p>
            <table style="width: 100%; border-collapse: collapse;">
              <tbody>
                <tr>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #edf2f7; color: #718096; width: 45%;"><strong>Amount due</strong></td>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #edf2f7; color: #2d3748;">${this.formatAmount(amount)}</td>
                </tr>
                <tr>
                  <td style="padding: 12px 16px; color: #718096;"><strong>Reference</strong></td>
                  <td style="padding: 12px 16px; color: #2d3748;">${reference}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
    return this.sendEmail([recipientEmail], subject, html, undefined, {
      organizationId: organization.id,
      enforceQuota: false,
      ...billing,
    });
  }

  async sendFailedPaymentReminder(
    organization: Organization,
    recipientEmail: string,
    amount: number | string,
    reference: string,
  ) {
    const subject = `${organization.name} Payment Attempt Failed`;
    const html = `
      <div style="font-family: Arial, sans-serif; color: #2d3748; background: #f7fafc; padding: 24px;">
        <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0;">
          <div style="padding: 24px; background: #c53030; color: #ffffff;">
            <h1 style="margin: 0; font-size: 20px;">Payment Failed</h1>
          </div>
          <div style="padding: 24px;">
            <p style="margin: 0 0 16px 0; font-size: 16px; color: #4a5568;">We were unable to process your payment.</p>
            <table style="width: 100%; border-collapse: collapse;">
              <tbody>
                <tr>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #edf2f7; color: #718096; width: 45%;"><strong>Amount</strong></td>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #edf2f7; color: #2d3748;">${this.formatAmount(amount)}</td>
                </tr>
                <tr>
                  <td style="padding: 12px 16px; color: #718096;"><strong>Reference</strong></td>
                  <td style="padding: 12px 16px; color: #2d3748;">${reference}</td>
                </tr>
              </tbody>
            </table>
            <p style="margin: 16px 0 0 0; color: #4a5568">Please retry your payment or contact the form owner for assistance.</p>
          </div>
        </div>
      </div>
    `;
    return this.sendEmail([recipientEmail], subject, html, undefined, {
      organizationId: organization.id,
      enforceQuota: false,
    });
  }

  async sendReminder(
    recipients: string[],
    message: string,
    attachment?: EmailAttachment,
    billing?: EmailBillingContext,
  ) {
    const organization = billing?.organizationId
      ? await this.organizationRepository.findOne({ where: { id: billing.organizationId } })
      : null;
    const organizationName = organization?.name?.trim() || 'Your organization';
    const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character] || character);
    const safeOrganizationName = escapeHtml(organizationName);
    const safeMessage = escapeHtml(message);
    const subject = `${organizationName} | Outstanding Balance Notice`;
    const html = `
      <div style="font-family: Arial, sans-serif; color: #111827; background: #f3f6f9; padding: 32px 16px;">
        <div style="max-width: 560px; margin: 0 auto;">
          <div style="display:flex; align-items:center; justify-content:space-between; padding: 0 12px 18px;">
            <div style="font-size:14px; font-weight:700; letter-spacing:.08em; color:#071b2b;">${organization?.logo_url ? `<img src="${escapeHtml(organization.logo_url)}" alt="${safeOrganizationName}" style="max-height:32px; max-width:150px; object-fit:contain;"/>` : safeOrganizationName}</div>
            <span style="font-size:9px; letter-spacing:.12em; color:#64748b;">PAYMENT NOTICE</span>
          </div>
          <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:8px; padding:28px 24px;">
            <h1 style="margin:0 0 10px; font-size:28px; line-height:1.08; letter-spacing:-.04em; color:#071b2b;">Outstanding<br/>Balance.</h1>
            <p style="margin:0 0 22px; color:#475569; font-size:13px; line-height:1.6;">A payment notice from ${safeOrganizationName} regarding an amount currently due.</p>
            <div style="border-radius:6px; background:#071b2b; color:#ffffff; padding:18px 20px; margin-bottom:20px;">
              <div style="font-size:9px; letter-spacing:.14em; text-transform:uppercase; color:#a5c1d2;">Payment information</div>
              <div style="margin-top:12px; font-size:14px; line-height:1.7; white-space:pre-wrap;">${safeMessage}</div>
            </div>
            <p style="margin:0; font-size:12px; line-height:1.6; color:#64748b;">Please contact ${safeOrganizationName}${organization?.email ? ` at <a href="mailto:${escapeHtml(organization.email)}" style="color:#087caf; text-decoration:none;">${escapeHtml(organization.email)}</a>` : ''} if you have already paid or need assistance.</p>
          </div>
          <div style="padding:16px 12px; text-align:center; color:#94a3b8; font-size:9px; letter-spacing:.08em;">${safeOrganizationName} · SECURE PAYMENT NOTICE</div>
        </div>
      </div>
    `;
    const attachmentList = attachment ? [attachment] : undefined;
    return this.sendEmail(recipients, subject, html, attachmentList, billing);
  }

  async createContactNotification(
    organizationId: string,
    createdByUserId: string | null,
    input: {
      title: string;
      body: string;
      type?: string;
      contact_ids?: string[];
      metadata?: Record<string, unknown> | null;
    },
  ) {
    const title = this.trimOptionalValue(input.title);
    const body = this.trimOptionalValue(input.body);
    if (!title || !body) {
      throw new BadRequestException('title and body are required');
    }

    const explicitContactIds = Array.from(new Set(
      (input.contact_ids || [])
        .map(contactId => this.trimOptionalValue(contactId))
        .filter((contactId): contactId is string => !!contactId),
    ));
    const hasExplicitAudience = explicitContactIds.length > 0;

    const recipients = await this.getContactsByIds(organizationId, explicitContactIds);
    const recipientIds = Array.from(new Set(recipients.map(recipient => recipient.id)));
    if (hasExplicitAudience && !recipientIds.length) {
      return null;
    }

    const audienceType = hasExplicitAudience ? 'SELECTED_CONTACTS' : 'ALL_CONTACTS';

    const notification = await this.contactNotificationRepository.save(
      this.contactNotificationRepository.create({
        organization_id: organizationId,
        created_by_user_id: createdByUserId,
        title,
        body,
        type: input.type || 'GENERAL',
        audience_type: audienceType,
        target_contact_ids: hasExplicitAudience ? recipientIds : null,
        read_by_contact_ids: [],
        metadata: input.metadata || null,
      }),
    );

    return this.mapContactNotification(notification, recipientIds[0] || '');
  }

  async createContactPaymentStatusNotification(
    organizationId: string,
    contactId: string,
    input: {
      payment_id: string;
      form_id?: string | null;
      form_title?: string | null;
      reference: string;
      status: string;
      previous_status?: string | null;
      amount?: number | string;
    },
  ) {
    if (!contactId) {
      return null;
    }

    const normalizedStatus = String(input.status || '').toUpperCase();
    const normalizedPreviousStatus = String(input.previous_status || '').toUpperCase() || null;

    let title = 'Payment Update';
    if (normalizedStatus === 'PAID') {
      title = 'Payment Confirmed';
    } else if (normalizedStatus === 'FAILED') {
      title = 'Payment Failed';
    } else if (normalizedStatus === 'PARTIAL') {
      title = 'Partial Payment Received';
    }

    const formPrefix = input.form_title ? `for ${input.form_title} ` : '';
    const amountText = input.amount !== undefined && input.amount !== null
      ? ` Amount: ${this.formatAmount(input.amount)}.`
      : '';
    const body = `Your payment ${formPrefix}(ref: ${input.reference}) is now ${normalizedStatus}.${amountText}`;

    return this.createContactNotification(organizationId, null, {
      title,
      body,
      type: 'PAYMENT_STATUS',
      contact_ids: [contactId],
      metadata: {
        payment_id: input.payment_id,
        form_id: input.form_id || null,
        form_title: input.form_title || null,
        reference: input.reference,
        status: normalizedStatus,
        previous_status: normalizedPreviousStatus,
      },
    });
  }

  async listContactNotifications(
    organizationId: string,
    contactId: string,
    page: number,
    limit: number,
    unreadOnly = false,
  ) {
    const safePage = Number.isFinite(page) && page > 0 ? page : 1;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : 20;

    const query = this.contactNotificationRepository
      .createQueryBuilder('notification')
      .where('notification.organization_id = :organizationId', { organizationId })
      .andWhere(`(
        notification.audience_type = 'ALL_CONTACTS'
        OR :contactId = ANY(COALESCE(notification.target_contact_ids, ARRAY[]::uuid[]))
      )`, { contactId });

    if (unreadOnly) {
      query.andWhere('NOT (:contactId = ANY(COALESCE(notification.read_by_contact_ids, ARRAY[]::uuid[])))', { contactId });
    }

    const [notifications, total] = await query
      .orderBy('notification.created_at', 'DESC')
      .skip((safePage - 1) * safeLimit)
      .take(safeLimit)
      .getManyAndCount();

    return {
      data: notifications.map(notification => this.mapContactNotification(notification, contactId)),
      total,
      page: safePage,
      limit: safeLimit,
    };
  }

  async markContactNotificationRead(organizationId: string, contactId: string, notificationId: string) {
    const notification = await this.contactNotificationRepository
      .createQueryBuilder('notification')
      .where('notification.id = :notificationId', { notificationId })
      .andWhere('notification.organization_id = :organizationId', { organizationId })
      .andWhere(`(
        notification.audience_type = 'ALL_CONTACTS'
        OR :contactId = ANY(COALESCE(notification.target_contact_ids, ARRAY[]::uuid[]))
      )`, { contactId })
      .getOne();

    if (!notification) {
      throw new BadRequestException('Contact notification not found');
    }

    notification.read_by_contact_ids = Array.from(new Set([...(notification.read_by_contact_ids || []), contactId]));
    const saved = await this.contactNotificationRepository.save(notification);
    return this.mapContactNotification(saved, contactId);
  }

  async createInternalNotification(
    organizationId: string,
    createdByUserId: string,
    input: { title: string; body: string; user_ids?: string[] },
  ) {
    const title = this.trimOptionalValue(input.title);
    const body = this.trimOptionalValue(input.body);
    const userIds = Array.from(new Set(
      (input.user_ids || [])
        .map(userId => this.trimOptionalValue(userId))
        .filter((userId): userId is string => !!userId),
    ));

    if (!title || !body) {
      throw new BadRequestException('title and body are required');
    }

    if (userIds.length) {
      const users = await this.userRepository.find({
        where: { organization_id: organizationId, id: In(userIds) },
        select: ['id'],
      });
      if (users.length !== userIds.length) {
        throw new BadRequestException('One or more user_ids are invalid for this organization');
      }
    }

    const notification = await this.internalNotificationRepository.save(
      this.internalNotificationRepository.create({
        organization_id: organizationId,
        created_by_user_id: createdByUserId,
        title,
        body,
        audience_type: userIds.length ? 'SELECTED_USERS' : 'ALL_USERS',
        target_user_ids: userIds.length ? userIds : null,
        read_by_user_ids: [createdByUserId],
        metadata: null,
      }),
    );

    return this.mapInternalNotification(notification, createdByUserId);
  }

  async listInternalNotifications(
    organizationId: string,
    userId: string,
    page: number,
    limit: number,
    unreadOnly = false,
  ) {
    const safePage = Number.isFinite(page) && page > 0 ? page : 1;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : 20;

    const query = this.internalNotificationRepository
      .createQueryBuilder('notification')
      .where('notification.organization_id = :organizationId', { organizationId })
      .andWhere(`(
        notification.audience_type = 'ALL_USERS'
        OR :userId = ANY(COALESCE(notification.target_user_ids, ARRAY[]::uuid[]))
      )`, { userId });

    if (unreadOnly) {
      query.andWhere('NOT (:userId = ANY(COALESCE(notification.read_by_user_ids, ARRAY[]::uuid[])))', { userId });
    }

    const [notifications, total] = await query
      .orderBy('notification.created_at', 'DESC')
      .skip((safePage - 1) * safeLimit)
      .take(safeLimit)
      .getManyAndCount();

    return {
      data: notifications.map(notification => this.mapInternalNotification(notification, userId)),
      total,
      page: safePage,
      limit: safeLimit,
    };
  }

  async markInternalNotificationRead(organizationId: string, userId: string, notificationId: string) {
    const notification = await this.internalNotificationRepository
      .createQueryBuilder('notification')
      .where('notification.id = :notificationId', { notificationId })
      .andWhere('notification.organization_id = :organizationId', { organizationId })
      .andWhere(`(
        notification.audience_type = 'ALL_USERS'
        OR :userId = ANY(COALESCE(notification.target_user_ids, ARRAY[]::uuid[]))
      )`, { userId })
      .getOne();

    if (!notification) {
      throw new BadRequestException('Internal notification not found');
    }

    notification.read_by_user_ids = Array.from(new Set([...(notification.read_by_user_ids || []), userId]));
    const saved = await this.internalNotificationRepository.save(notification);
    return this.mapInternalNotification(saved, userId);
  }

  async sendPasswordResetEmail(
    organization: Organization | null,
    recipientEmail: string,
    resetLink: string,
    options?: {
      heading?: string;
      intro?: string;
      expiresInText?: string;
      actionLabel?: string;
    },
  ) {
    const subject = `${organization?.name || 'Payforms'} Password Reset Request`;
    const heading = options?.heading || 'Password Reset Request';
    const intro = options?.intro || 'You have requested to reset your password.';
    const actionLabel = options?.actionLabel || 'Reset password';
    const html = `
      <p>${intro}</p>
      <p>Please use the link below to continue:</p>
      <p><a href="${resetLink}">${actionLabel}</a></p>
      <p>${resetLink}</p>
      ${options?.expiresInText ? `<p>This link expires in ${options.expiresInText}.</p>` : ''}
      <p>If you did not request this, you can ignore this email.</p>
    `;
    // Account-critical email: always sent, always metered, never blocked by a
    // quota breach — a billing problem must not lock a user out.
    return this.sendEmail([recipientEmail], `${organization?.name || 'Payforms'} ${heading}`, html, undefined, {
      organizationId: organization?.id ?? null,
      enforceQuota: false,
    });
  }

  async sendOrganizationEmailVerificationEmail(organization: Organization, recipientEmail: string, verificationLink: string) {
    const subject = `${organization.name} Email Verification`;
    const html = `
      <p>Please verify your organization email address for ${organization.name}.</p>
      <p>Use the link below to complete verification:</p>
      <p><a href="${verificationLink}">${verificationLink}</a></p>
      <p>If you did not request this, ignore this email.</p>
    `;
    return this.sendEmail([recipientEmail], subject, html, undefined, {
      organizationId: organization.id,
      enforceQuota: false,
    });
  }

  private mapInternalNotification(notification: InternalNotification, userId: string) {
    return {
      id: notification.id,
      title: notification.title,
      body: notification.body,
      audience_type: notification.audience_type,
      target_user_ids: notification.target_user_ids || [],
      is_read: (notification.read_by_user_ids || []).includes(userId),
      created_by_user_id: notification.created_by_user_id,
      created_at: notification.created_at,
      metadata: notification.metadata,
    };
  }

  private mapContactNotification(notification: ContactNotification, contactId: string) {
    return {
      id: notification.id,
      title: notification.title,
      body: notification.body,
      type: notification.type,
      audience_type: notification.audience_type,
      target_contact_ids: notification.target_contact_ids || [],
      is_read: contactId
        ? (notification.read_by_contact_ids || []).includes(contactId)
        : false,
      created_by_user_id: notification.created_by_user_id,
      created_at: notification.created_at,
      metadata: notification.metadata,
    };
  }
}
