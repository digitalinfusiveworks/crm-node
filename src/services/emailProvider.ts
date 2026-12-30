// Email provider abstraction — the ONLY place that talks to an email provider.
// Everything else (OTP/welcome emails, the outbox worker) calls
// getEmailProvider().send(...), so swapping Brevo for another provider (or
// adding failover) never touches a module.
//
// EMAIL_DELIVERY_MODE:
//   'smtp' — send through Brevo's SMTP relay (default in production)
//   'ses'  — send through Amazon SES only
//   'ses-brevo' — Amazon SES, switching to Brevo when SES is down
//   'log'  — don't send; print to the console and report success (default in
//            development, so the full queue + credit flow can be exercised
//            locally without Brevo credentials)
//
// The Brevo transporter is created lazily on first send so the server still
// boots without BREVO_SMTP_* / EMAIL_FROM_ADDRESS set — only the send fails.
import nodemailer, { Transporter } from 'nodemailer';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import crypto from 'crypto';
import { findBlockedWordInEmail } from './emailContentFilter';
import { checkPaused, ensureTenant, forgetTenant, knownPaused, noteSent, tenantsOn } from './sesTenants';

export interface OutgoingEmail {
  to: string;
  toName?: string | null;
  fromName?: string | null;   // display name; the from ADDRESS is always EMAIL_FROM_ADDRESS
  replyTo?: string | null;
  subject: string;
  html: string;
  text?: string | null;
  attachments?: Array<{ filename: string; path: string; contentType: string }>;
  ref?: string | null;                    // EmailOutbox _id, comes back in SES events
  workspaceId?: string | null;            // the workspace that is sending; leave empty for our own platform mail
  platform?: boolean;                     // our own notice about this workspace (billing, service status): not part of its reputation
  toTeam?: boolean;                       // to the workspace's own staff, not an outside contact
  headers?: Record<string, string>;       // e.g. List-Unsubscribe
  urgent?: boolean;                       // someone is waiting (OTP): a duplicate beats a delay
}

export interface SendResult {
  messageId: string;
  provider?: string;                      // who really sent it (matters with failover)
}

export interface EmailProvider {
  readonly name: string;
  send(email: OutgoingEmail): Promise<SendResult>;
}

/** Error thrown by a provider that should NOT be retried (bad address, rejected, etc). */
export class PermanentEmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentEmailError';
  }
}

/** The email contains a word on the blocked list. It never reached a provider. */
export class BlockedContentError extends PermanentEmailError {
  readonly responseCode = 550; // callers read this as "definitely not sent"
  readonly status = 422;       // shown to the person who pressed Send
  constructor(readonly word: string) {
    super(`Not sent: the email contains the blocked word "${word}".`);
    this.name = 'BlockedContentError';
  }
}

/** The recipient's address bounced earlier, or they reported this workspace as spam. */
export class SuppressedRecipientError extends PermanentEmailError {
  readonly responseCode = 550;
  readonly status = 422;
  constructor(why: string) {
    super(`Not sent. ${why}`);
    this.name = 'SuppressedRecipientError';
  }
}

/** SES paused this workspace. The queue holds its mail; it must never go out through the backup. */
export class SendingPausedError extends Error {
  readonly responseCode = 450;
  readonly status = 503;
  constructor() {
    super('Email sending is paused for this workspace because too many emails bounced or were marked as spam.');
    this.name = 'SendingPausedException';
  }
}

/** The request may have been accepted, but we never got the answer. Do not resend blindly. */
export class UncertainEmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UncertainEmailError';
  }
}

/** The provider is down or misconfigured and definitely did not take the email. Safe to use the backup. */
export class ProviderUnavailableError extends Error {
  readonly responseCode = 450;
  /** outage = SES itself is down; false when only one workspace is affected. */
  constructor(message: string, readonly outage = true) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

function sanitizeDisplayName(name: string): string {
  // Strip characters that could break out of the quoted display-name.
  return name.replace(/[\r\n"<>]/g, '').trim().slice(0, 100);
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

// ─── Brevo (SMTP) ───────────────────────────────────────────────────────────

class BrevoSmtpProvider implements EmailProvider {
  readonly name = 'brevo-smtp';
  private transporter: Transporter | null = null;

  private getTransporter(): Transporter {
    if (this.transporter) return this.transporter;
    const host = process.env.BREVO_SMTP_HOST || 'smtp-relay.brevo.com';
    const port = Number(process.env.BREVO_SMTP_PORT) || 587;
    const login = process.env.BREVO_SMTP_LOGIN;
    const key = process.env.BREVO_SMTP_KEY;
    if (!login || !key) {
      throw new Error('BREVO_SMTP_LOGIN and BREVO_SMTP_KEY must be set to send email');
    }
    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465, // Brevo: STARTTLS on 587 (default), implicit TLS on 465
      auth: { user: login, pass: key },
    });
    return this.transporter;
  }

  async send(email: OutgoingEmail): Promise<SendResult> {
    const fromAddress = process.env.EMAIL_FROM_ADDRESS;
    if (!fromAddress) throw new Error('EMAIL_FROM_ADDRESS must be set to send email');
    const fromName = sanitizeDisplayName(email.fromName || process.env.EMAIL_FROM_NAME || process.env.PRODUCT_NAME || 'Cubigent');

    try {
      const info = await this.getTransporter().sendMail({
        from: `"${fromName}" <${fromAddress}>`,
        to: email.toName ? { name: sanitizeDisplayName(email.toName), address: email.to } : email.to,
        replyTo: email.replyTo || undefined,
        subject: email.subject.replace(/[\r\n]+/g, ' '),
        html: email.html,
        text: email.text || stripHtml(email.html),
        attachments: email.attachments,
        // Our ids come back in Brevo's webhook events (services/sesEvents.ts).
        headers: {
          ...email.headers,
          ...(email.ref ? { 'X-Mailin-custom': new URLSearchParams({ outboxId: email.ref, ...(email.workspaceId ? { workspaceId: email.workspaceId } : {}) }).toString() } : {}),
        },
      });
      if (Array.isArray(info.accepted) && info.accepted.length === 0) throw Object.assign(new Error('Recipient rejected.'), { responseCode: 550 });
      return { messageId: String(info.messageId || '') };
    } catch (err: any) {
      // SMTP 5xx = permanent failure for this message (e.g. 550 mailbox
      // unavailable). 4xx and network errors are transient → retry.
      const code = Number(err?.responseCode);
      if (code >= 500 && code < 600 && code !== 535) {
        throw Object.assign(new PermanentEmailError(`${code} ${err?.response || err?.message || 'rejected'}`), { responseCode: code });
      }
      throw err;
    }
  }
}

// ─── Amazon SES ─────────────────────────────────────────────────────────────

/** Turn an AWS SDK error into one of our four outcomes. Exported for tests. */
export function classifySesError(err: any): Error {
  const name = String(err?.name || '');
  const msg = String(err?.message || err);
  const http = Number(err?.$metadata?.httpStatusCode) || 0;
  const text = `SES ${name}: ${msg}`;

  // Our setup is wrong (identity, tenant, IAM, credentials). Nothing was sent.
  if (['MailFromDomainNotVerifiedException', 'NotFoundException', 'CredentialsProviderError'].includes(name)
    || http === 401 || http === 403 || /not verified/i.test(msg)) return new ProviderUnavailableError(text);
  // This email is refused. Retrying or switching provider would not help.
  if (name === 'MessageRejected' || name === 'BadRequestException') return Object.assign(new PermanentEmailError(text), { responseCode: 550 });
  // Outage, or we never reached AWS.
  if (http >= 500 || ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(err?.code)
    || /did not establish a connection/i.test(msg)) return new ProviderUnavailableError(text);
  // Connected, then silence: SES may have accepted it.
  if (name === 'TimeoutError' || ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(err?.code)) return new UncertainEmailError(text);
  // Throttled (429), quota used up, sending paused: plain error, the worker retries later.
  return Object.assign(new Error(text), { name, responseCode: 450 });
}

/**
 * SES Auto Validation is switched on per configuration set. Only workspace email goes through the checked set, so
 * sign-up, OTP, password reset and our own platform notices are never checked. Unset = one set for everything.
 */
function configurationSet(email: OutgoingEmail): string | undefined {
  const checked = !!email.workspaceId && !email.platform && !email.urgent;
  return (checked && process.env.SES_VALIDATION_CONFIGURATION_SET) || process.env.SES_CONFIGURATION_SET || undefined;
}

class SesProvider implements EmailProvider {
  readonly name = 'ses';
  private transporters: Record<string, Transporter> = {};

  /** Attachments (up to 15 MB) need longer to upload before silence means trouble. */
  private getTransporter(large: boolean): Transporter {
    const key = large ? 'large' : 'normal';
    if (this.transporters[key]) return this.transporters[key];
    const sesClient = new SESv2Client({
      region: process.env.SES_REGION || process.env.AWS_REGION || 'ap-south-1',
      maxAttempts: 1, // an SDK retry after a timeout could send the email twice
      requestHandler: { connectionTimeout: 5_000, requestTimeout: large ? 90_000 : 15_000, throwOnRequestTimeout: true },
    });
    this.transporters[key] = nodemailer.createTransport({ SES: { sesClient, SendEmailCommand } } as any) as Transporter;
    return this.transporters[key];
  }

  async send(email: OutgoingEmail): Promise<SendResult> {
    const fromAddress = process.env.EMAIL_FROM_ADDRESS;
    if (!fromAddress) throw new Error('EMAIL_FROM_ADDRESS must be set to send email');
    const fromName = sanitizeDisplayName(email.fromName || process.env.EMAIL_FROM_NAME || process.env.PRODUCT_NAME || 'Cubigent');
    const tags = [
      { Name: 'env', Value: process.env.SES_EVENT_ENV || 'prod' },
      ...(email.ref ? [{ Name: 'outboxId', Value: email.ref }] : []),
      ...(email.workspaceId ? [{ Name: 'workspaceId', Value: email.workspaceId }] : []),
    ];
    const workspace = tenantsOn() && !email.platform && email.workspaceId ? email.workspaceId : null;
    let tenant: string | null = null;
    if (workspace) {
      try { tenant = await ensureTenant(workspace); } catch (err: any) {
        // Never send without the tenant: that would put this workspace's mail on everyone's reputation.
        throw new ProviderUnavailableError(`SES tenant for workspace ${workspace} is not ready: ${err?.message || err}`, false);
      }
    }
    try {
      const info: any = await this.getTransporter(!!email.attachments?.length).sendMail({
        from: { name: fromName, address: fromAddress },
        to: email.toName ? { name: sanitizeDisplayName(email.toName), address: email.to } : email.to,
        replyTo: email.replyTo || undefined,
        subject: email.subject.replace(/[\r\n]+/g, ' '),
        html: email.html,
        text: email.text || stripHtml(email.html),
        attachments: email.attachments,
        headers: email.headers,
        ses: {
          ConfigurationSetName: configurationSet(email),
          EmailTags: tags,
          ...(tenant ? { TenantName: tenant } : {}),
        },
      } as any);
      if (workspace) await noteSent(workspace).catch((e) => console.error('[email] tenant update failed', e));
      return { messageId: String(info.response), provider: this.name }; // same id as mail.messageId in SES events
    } catch (err: any) {
      const known = classifySesError(err);
      // A refusal (4xx, not throttling) may mean this workspace is paused. AWS does not document which error that is, so ask.
      const http = Number(err?.$metadata?.httpStatusCode) || 0;
      if (workspace && http >= 400 && http < 500 && http !== 429) {
        if (await checkPaused(workspace)) throw new SendingPausedError();
        if (err?.name === 'NotFoundException') {
          await forgetTenant(workspace).catch((e) => console.error('[email] tenant reset failed', e));
          throw new ProviderUnavailableError(known.message, false);
        }
      }
      throw known;
    }
  }
}

// ─── SES first, Brevo when SES is down ──────────────────────────────────────

const TRIP_AFTER = 5;          // failures in a row before we stop trying SES
const COOL_DOWN_MS = 60_000;   // then try SES again after this long

export class FailoverProvider implements EmailProvider {
  readonly name = 'ses+brevo';
  private failures = 0;
  private openUntil = 0;
  constructor(private primary: EmailProvider, private backup: EmailProvider) {}

  private async viaBackup(email: OutgoingEmail, why: string): Promise<SendResult> {
    // A workspace SES has paused must not get around it through Brevo.
    if (tenantsOn() && email.workspaceId && !email.platform && await knownPaused(email.workspaceId)) throw new SendingPausedError();
    console.error(`[email] SES unavailable, using ${this.backup.name}: ${why}`);
    return { ...(await this.backup.send(email)), provider: this.backup.name };
  }

  async send(email: OutgoingEmail): Promise<SendResult> {
    if (Date.now() < this.openUntil) return this.viaBackup(email, 'circuit open');
    try {
      const res = await this.primary.send(email);
      this.failures = 0;
      return res;
    } catch (err: any) {
      if (err instanceof PermanentEmailError) throw err;
      const down = err instanceof ProviderUnavailableError;
      if (down && err.outage && ++this.failures >= TRIP_AFTER) this.openUntil = Date.now() + COOL_DOWN_MS;
      // Workspace mail switches only when SES surely did not send it. OTPs switch on any trouble.
      if (down || email.urgent) return this.viaBackup(email, err.message);
      throw err;
    }
  }
}

// ─── Log-only (development) ─────────────────────────────────────────────────

class LogProvider implements EmailProvider {
  readonly name = 'log';
  async send(email: OutgoingEmail): Promise<SendResult> {
    console.log(`[email:log] → ${email.to} | ${email.subject}`);
    return { messageId: `log-${crypto.randomUUID()}` };
  }
}

/** Every email passes through here, whichever provider sends it. Codes (urgent) hold only our own text. */
class ContentFilteredProvider implements EmailProvider {
  readonly name: string;
  constructor(private inner: EmailProvider) { this.name = inner.name; }
  async send(email: OutgoingEmail): Promise<SendResult> {
    const word = email.urgent ? null : findBlockedWordInEmail(email);
    if (word) {
      console.warn(`[email] blocked by the word filter: "${word}"`);
      throw new BlockedContentError(word);
    }
    // The queue checks its own rows (they carry a ref). Everything a module sends directly is checked here.
    if (email.workspaceId && !email.ref && !email.urgent) {
      const { suppressionFor } = await import('./emailFeedback'); // lazy: it imports the pipeline that imports this file
      const why = await suppressionFor({ toEmail: email.to.trim().toLowerCase(), workspaceId: email.workspaceId as any, recipientModel: email.toTeam ? 'TeamMember' : 'External', emailType: 'direct', platform: email.platform });
      if (why) throw new SuppressedRecipientError(why);
    }
    return this.inner.send(email);
  }
}

let provider: EmailProvider | null = null;

export function getEmailProvider(): EmailProvider {
  if (provider) return provider;
  const mode = process.env.EMAIL_DELIVERY_MODE
    || (process.env.NODE_ENV === 'production' ? 'smtp' : 'log');
  provider = new ContentFilteredProvider(mode === 'log' ? new LogProvider()
    : mode === 'ses' ? new SesProvider()
    : mode === 'ses-brevo' ? new FailoverProvider(new SesProvider(), new BrevoSmtpProvider())
    : new BrevoSmtpProvider());
  return provider;
}

// Explicit Brevo provider for document dispatch. Does not change OTP/outbox
// mode selection or require a new environment variable. Credentials are lazy.
let documentBrevoProvider: EmailProvider | null = null;
export function getBrevoEmailProvider(): EmailProvider {
  if (!documentBrevoProvider) documentBrevoProvider = new ContentFilteredProvider(new BrevoSmtpProvider());
  return documentBrevoProvider;
}
