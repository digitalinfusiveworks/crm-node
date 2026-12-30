/**
 * Alerts to the platform SuperAdmin about billing problems that need a human
 * (dead-lettered webhooks, payments held for review, refund requests).
 * Email to BILLING_ALERT_EMAIL (or SUPERADMIN_EMAIL) through the transactional
 * provider; always logged. Never throws.
 */
import { getEmailProvider } from '../emailProvider';
import { productName } from '../../config/payments';
import { simpleEmailHtml } from '../emailLayout';

export async function sendBillingAlert(subject: string, text: string): Promise<void> {
  console.error(`[billing-alert] ${subject} — ${text}`);
  const to = process.env.BILLING_ALERT_EMAIL || process.env.SUPERADMIN_EMAIL;
  if (!to || process.env.EMAIL_DELIVERY_MODE === 'log') return;
  try {
    await getEmailProvider().send({ to, fromName: `${productName()} Billing`, subject: `[Billing] ${subject}`, text, html: simpleEmailHtml({ brandName: `${productName()} Billing`, title: subject, text, signOff: '', reason: 'Automated billing alert for platform administrators.' }) });
  } catch (err) {
    console.error('[billing-alert] email failed', (err as Error).message);
  }
}
