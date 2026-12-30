// Reads Amazon SES events that arrive through Amazon SNS. No database access here;
// see services/emailFeedback.ts for what is done with them.
import MessageValidator from 'sns-validator';

const validator = new MessageValidator();

/** Not a genuine message from our own SNS topic. */
export class InvalidSnsMessage extends Error {}

/** Checks the SNS signature AND that the message is from our own topic (SES_SNS_TOPIC_ARN). */
export function verifySns(raw: string): Promise<any> {
  return new Promise((resolve, reject) => {
    validator.validate(raw, (err: any, msg: any) => {
      // Not being able to download Amazon's certificate is our problem, not a forgery: let SNS retry.
      if (err && (err.code || /could not be retrieved/i.test(err.message))) return reject(err);
      if (err || !msg) return reject(new InvalidSnsMessage(err?.message || 'Empty SNS message'));
      if (!process.env.SES_SNS_TOPIC_ARN || msg.TopicArn !== process.env.SES_SNS_TOPIC_ARN) return reject(new InvalidSnsMessage('Unexpected SNS topic'));
      resolve(msg);
    });
  });
}

export const isSnsUrl = (u: unknown): u is string => typeof u === 'string' && /^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com\//.test(u);

export type MailEvent =
  | { kind: 'sent'; messageId: string; outboxId?: string }
  | { kind: 'delivered'; messageId: string; outboxId?: string }
  | { kind: 'bounce' | 'complaint' | 'unsubscribe'; messageId: string; outboxId?: string; workspaceId?: string; addresses: string[]; detail: string }
  // SES Auto Validation did not send it: the address is likely undeliverable. Not a real bounce.
  | { kind: 'validation'; messageId: string; outboxId?: string; workspaceId?: string; addresses: string[]; at?: string }
  | { kind: 'ignore' };

export function readSesEvent(e: any): MailEvent {
  const messageId = String(e?.mail?.messageId || '');
  const tag = (k: string): string | undefined => e?.mail?.tags?.[k]?.[0];
  const outboxId = tag('outboxId');
  const emails = (list: any): string[] => (Array.isArray(list) ? list : []).map((r: any) => String(r?.emailAddress || '').toLowerCase()).filter(Boolean);
  switch (e?.eventType) {
    case 'Send': return { kind: 'sent', messageId, outboxId };
    case 'Delivery': return { kind: 'delivered', messageId, outboxId };
    case 'Bounce':
      if (e.bounce?.bounceType !== 'Permanent') return { kind: 'ignore' }; // full mailbox etc: SES has already retried
      if (e.bounce.bounceSubType === 'EmailValidationSuppressed') {
        return { kind: 'validation', messageId, outboxId, workspaceId: tag('workspaceId'), addresses: emails(e.bounce.bouncedRecipients), at: e.bounce.timestamp };
      }
      return { kind: 'bounce', messageId, outboxId, workspaceId: tag('workspaceId'), detail: String(e.bounce.bounceSubType || ''), addresses: emails(e.bounce.bouncedRecipients) };
    case 'Complaint':
      return { kind: 'complaint', messageId, outboxId, workspaceId: tag('workspaceId'), detail: String(e.complaint?.complaintFeedbackType || ''), addresses: emails(e.complaint?.complainedRecipients) };
    default: return { kind: 'ignore' };
  }
}

/** Brevo's transactional webhook, turned into the same events. Our ids come back in X-Mailin-custom. */
export function readBrevoEvent(e: any): MailEvent {
  const messageId = String(e?.['message-id'] || '');
  const ids = new URLSearchParams(String(e?.['X-Mailin-custom'] || ''));
  const outboxId = ids.get('outboxId') || undefined; const workspaceId = ids.get('workspaceId') || undefined;
  const addresses = [String(e?.email || '').toLowerCase()].filter(Boolean);
  const kind = ({ delivered: 'delivered', hard_bounce: 'bounce', invalid_email: 'bounce', spam: 'complaint', unsubscribed: 'unsubscribe' } as const)[String(e?.event) as 'spam'] as string | undefined;
  if (kind === 'delivered') return { kind, messageId, outboxId };
  if (kind === 'bounce' || kind === 'complaint' || kind === 'unsubscribe') return { kind, messageId, outboxId, workspaceId, addresses, detail: String(e?.reason || e?.event) };
  return { kind: 'ignore' };
}
