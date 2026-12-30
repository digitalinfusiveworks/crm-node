import { getEmailProvider } from './emailProvider';
import { escapeHtml } from './emailTemplateRenderer';
import { renderEmailLayout, paragraphHtml, productName } from './emailLayout';

/**
 * Sends sign-in details to a new (or password-reset) admin-panel staff member.
 *
 * Deliberately NOT written to the EmailOutbox / workspace email log and not registered as an email
 * type: this is a platform-staff email, it is not a customer-facing notification, and the message
 * contains a password, so nothing about its body is stored anywhere.
 */
export interface StaffAccessEmail {
  to: string;
  name: string;
  loginUrl: string;
  password: string;
  reset: boolean;
  invitedBy?: string;
}

/** Only plain http(s) URLs are allowed into the email. */
export function safeLoginUrl(candidate: unknown): string | null {
  const configured = process.env.ADMIN_PANEL_URL?.trim();
  const raw = configured || (typeof candidate === 'string' ? candidate.trim() : '');
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    // Always point at the sign-in page, whatever page the super admin was on.
    u.pathname = '/login'; u.search = ''; u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

export function buildStaffAccessEmail(p: StaffAccessEmail): { subject: string; html: string } {
  const subject = p.reset ? 'Your admin panel password was reset' : 'Your admin panel login details';
  const intro = p.reset
    ? 'Your password for the admin panel was reset. Use the details below to sign in.'
    : `${p.invitedBy ? escapeHtml(p.invitedBy) + ' has' : 'You have been'} given you access to the admin panel. Use the details below to sign in.`;
  const row = (label: string, value: string) =>
    `<tr><td style="padding:8px 0;color:#6b7280;font-size:13px;width:90px;">${label}</td>` +
    `<td style="padding:8px 0;font-family:ui-monospace,Menlo,monospace;font-size:14px;color:#111827;word-break:break-all;">${value}</td></tr>`;
  const html = renderEmailLayout({
    brandName: `${productName()} Admin`,
    title: subject,
    signOff: '',
    reason: 'You received this email because an administrator created or reset your admin panel access.',
    bodyHtml:
      paragraphHtml(`Hi ${escapeHtml(p.name)},`) +
      paragraphHtml(intro) +
      `<table style="border-collapse:collapse;width:100%;margin:8px 0 20px;border-top:1px solid #e5e7eb;border-bottom:1px solid #e5e7eb;">
          ${row('Sign in', `<a href="${escapeHtml(p.loginUrl)}" style="color:#2563eb;">${escapeHtml(p.loginUrl)}</a>`)}
          ${row('Email', escapeHtml(p.to))}
          ${row('Password', escapeHtml(p.password))}
        </table>` +
      paragraphHtml('For your security, change this password after your first sign-in (My Profile → Change password) and delete this email.'),
  });
  return { subject, html };
}

/** Never throws: returns whether it was sent, so account creation is not blocked by an email problem. */
export async function sendStaffAccessEmail(p: StaffAccessEmail): Promise<{ sent: boolean; error?: string }> {
  try {
    const { subject, html } = buildStaffAccessEmail(p);
    await getEmailProvider().send({ to: p.to, subject, html });
    return { sent: true };
  } catch (err: any) {
    console.error('[adminStaff/email]', err?.message || err);
    return { sent: false, error: String(err?.message || 'Email could not be sent').slice(0, 200) };
  }
}
