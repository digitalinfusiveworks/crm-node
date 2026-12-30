// Account / security emails (OTP codes, welcome). These are platform emails:
// always on (the "Account and its security" row is locked), never charged to
// the workspace's email credits, and sent immediately rather than queued —
// someone is waiting on a verification code.
//
// Every send is still written to EmailOutbox as a log row so it shows up in
// the owner's email log, but OTP rows are stored with the body redacted (the
// code must never sit in the database in plain text).
//
// Delivery goes through services/emailProvider.ts (Brevo or SES, see EMAIL_DELIVERY_MODE).
// Workspace notification emails do NOT go through this file — they're queued
// by services/emailNotificationService.ts and sent by jobs/emailOutboxWorker.ts.
import User from '../models/User';
import EmailOutbox from '../models/EmailOutbox';
import { getEmailProvider } from './emailProvider';
import { escapeHtml, defaultBrandName } from './emailTemplateRenderer';
import { renderEmailLayout } from './emailLayout';
import { EMAIL_TYPE_BY_KEY } from '../config/emailNotifications';

interface SystemSendParams {
  to: string;
  subject: string;
  html: string;
  emailType: 'system.verifyEmail' | 'system.resetPassword' | 'system.welcome';
  redact: boolean;
}

async function sendSystemEmail({ to, subject, html, emailType, redact }: SystemSendParams): Promise<boolean> {
  const provider = getEmailProvider();
  const category = EMAIL_TYPE_BY_KEY[emailType].category;
  let status: 'sent' | 'failed' = 'sent';
  let messageId: string | null = null;
  let sentBy = provider.name;
  let error: string | null = null;

  try {
    // Codes (the redacted emails) are urgent: someone is waiting, so any SES trouble goes straight to the backup.
    const res = await provider.send({ to, subject, html, urgent: redact });
    messageId = res.messageId;
    sentBy = res.provider ?? provider.name;
  } catch (err: any) {
    status = 'failed';
    error = String(err?.message || err).slice(0, 500);
  }
  const fromName = process.env.EMAIL_FROM_NAME || 'Cubigent CRM';

  // Best-effort log — never let logging break the auth flow.
  try {
    const owner = await User.findOne({ email: to.toLowerCase() }).select('_id name').lean();
    await EmailOutbox.create({
      workspaceId: owner?._id ?? null,
      category,
      emailType,
      recipientId: owner?._id ?? null,
      recipientModel: owner ? 'User' : null,
      toEmail: to,
      toName: owner?.name ?? null,
      subject,
      html: redact ? null : html,
      text: null,
      bodyRedacted: redact,
      status,
      attempts: 1,
      lastError: error,
      provider: sentBy,
      providerMessageId: messageId,
      sentAt: status === 'sent' ? new Date() : null,
      creditStatus: 'free',
    });
  } catch (logErr) {
    console.error('[emailService] failed to write email log', logErr);
  }
  return status === 'sent';
}

// ─── Shared layout ──────────────────────────────────────────────────────────
// Built with services/emailLayout.ts, the same layout every other email uses.

function emailShell(bodyHtml: string, preheader?: string): string {
  return renderEmailLayout({
    brandName: defaultBrandName(),
    bodyHtml,
    preheader,
    reason: `You're receiving this email because it's tied to an account on ${defaultBrandName()}.`,
  });
}

// ─── OTP email — used by both verify-email (register step 2) and ──────────
// forgot-password (see controllers/auth.ts for how the code is generated,
// stored, and validated).
export type OtpPurpose = 'verify-email' | 'reset-password';

export async function sendOtpEmail(
  to: string,
  otp: string,
  purpose: OtpPurpose,
  minutesValid: number
): Promise<void> {
  const subject =
    purpose === 'verify-email'
      ? 'Verify your email — Cubigent CRM'
      : 'Reset your password — Cubigent CRM';

  const intro =
    purpose === 'verify-email'
      ? 'Use the code below to verify your email address and finish setting up your account.'
      : 'Use the code below to reset your password.';

  const html = emailShell(`
    <p style="margin:0 0 16px">${intro}</p>
    <p style="margin:0 0 20px;font-size:28px;font-weight:bold;letter-spacing:6px;color:#303238">${escapeHtml(otp)}</p>
    <p style="margin:0 0 16px">This code expires in ${minutesValid} minutes. If you didn't request this, you can safely ignore this email.</p>
  `, 'Your Cubigent verification code');

  await sendSystemEmail({
    to, subject, html,
    emailType: purpose === 'verify-email' ? 'system.verifyEmail' : 'system.resetPassword',
    redact: true,
  });
}

// ─── Welcome email — sent once, right after verify-otp succeeds (see ───────
// controllers/auth.ts) — the first moment the account is actually confirmed.
export async function sendWelcomeEmail(to: string, name: string): Promise<boolean> {
  const subject = 'Welcome to Cubigent CRM';

  const html = emailShell(`
    <p style="margin:0 0 16px">Hi ${escapeHtml(name)},</p>
    <p style="margin:0 0 16px">
      Your email is verified and your Cubigent CRM account is ready to go. You can now finish setting up
      your company profile and start inviting your team.
    </p>
    <p style="margin:0 0 16px">Glad to have you on board.</p>
  `);

  return sendSystemEmail({ to, subject, html, emailType: 'system.welcome', redact: false });
}
