// What we do when a provider tells us what happened to an email, and the check the
// queue worker makes before sending. Every write is safe to repeat: SNS and Brevo
// can both deliver the same event twice.
import mongoose from 'mongoose';
import AutomationSuppression, { IAutomationSuppression } from '../models/AutomationSuppression';
import { liveSuppression, VALIDATION_BLOCK_DAYS } from './suppressionRules';
import EmailOutbox, { IEmailOutbox } from '../models/EmailOutbox';
import EmailSuppression from '../models/EmailSuppression';
import { CATEGORY_BY_KEY } from '../config/emailNotifications';
import { onEmailSettled } from './automation/inbound';
import { recordSesAccepted } from './emailSettlement';
import type { MailEvent } from './sesEvents';

const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{24}$/i.test(v);

async function suppressForWorkspace(workspaceId: string, address: string, reason: 'complaint' | 'unsubscribe', source: string): Promise<void> {
  const key = { workspaceId: new mongoose.Types.ObjectId(workspaceId), channel: 'email' as const, address };
  // A complaint is stronger than an earlier unsubscribe; never the other way round.
  if (reason === 'complaint') {
    await AutomationSuppression.updateOne(key, { $set: { reason, source, expiresAt: null } }, { upsert: true });
    return;
  }
  await addUnsubscribe(key, { source });
}

/** Records an unsubscribe. It replaces a temporary validation block, which would otherwise expire and take the opt-out with it. */
export async function addUnsubscribe(key: { workspaceId: unknown; channel: 'email'; address: string }, info: { source: string; leadId?: unknown }): Promise<void> {
  const fields = { reason: 'unsubscribe' as const, ...info };
  const res = await AutomationSuppression.updateOne(key as any, { $setOnInsert: fields } as any, { upsert: true });
  // There was already an entry: if it is the temporary one, make it the opt-out.
  if (res.upsertedCount === 0) await AutomationSuppression.updateOne({ ...key, reason: 'validation' } as any, { $set: { ...fields, expiresAt: null } } as any);
}

/** Blocks an address for one workspace for 30 days. A permanent entry for it is left as it is. */
async function blockUndeliverable(workspaceId: string, address: string, at: Date): Promise<void> {
  const key = { workspaceId: new mongoose.Types.ObjectId(workspaceId), channel: 'email' as const, address };
  // Counted from the event's own time, so a repeated delivery of the event changes nothing.
  const expiresAt = new Date(at.getTime() + VALIDATION_BLOCK_DAYS * 86_400_000);
  await AutomationSuppression.updateOne(key, { $setOnInsert: { reason: 'validation', source: 'Amazon SES address check', expiresAt } }, { upsert: true });
  // Blocked before, and SES has rated it the same way again.
  await AutomationSuppression.updateOne({ ...key, reason: 'validation' }, { $max: { expiresAt } });
}

async function workspaceOf(tagged: string | undefined, outboxId: string | null): Promise<string | null> {
  if (isId(tagged)) return tagged;
  if (!outboxId) return null;
  const row = await EmailOutbox.findById(outboxId).select('workspaceId').lean();
  return row?.workspaceId ? String(row.workspaceId) : null;
}

/** The email never arrived. Its row stays 'sent' (SES accepted it); bouncedAt and lastError say what happened. */
async function markNotDelivered(outboxId: string, error: string): Promise<void> {
  await EmailOutbox.updateOne({ _id: outboxId, bouncedAt: null }, { $set: { bouncedAt: new Date(), lastError: error } });
  await onEmailSettled(outboxId, 'failed', { error }); // no-op unless it was an automation email
}

export async function handleMailEvent(ev: MailEvent, provider: 'ses' | 'brevo'): Promise<void> {
  if (ev.kind === 'ignore') return;
  const outboxId = isId(ev.outboxId) ? ev.outboxId : null;

  if (ev.kind === 'sent') {
    if (outboxId && provider === 'ses') await recordSesAccepted(outboxId, ev.messageId);
    return;
  }
  if (ev.kind === 'delivered') {
    if (outboxId) await EmailOutbox.updateOne({ _id: outboxId, deliveredAt: null }, { $set: { deliveredAt: new Date() } });
    return;
  }
  if (ev.kind === 'bounce') {
    for (const address of ev.addresses) {
      await EmailSuppression.updateOne({ address }, { $setOnInsert: { reason: 'bounce', provider, detail: ev.detail.slice(0, 300) } }, { upsert: true });
    }
    if (outboxId) await markNotDelivered(outboxId, 'This email address does not exist or refuses email.');
    return;
  }
  if (ev.kind === 'validation') {
    // A guess about the address, not a bounce: block it for this workspace only, never for everyone.
    const workspaceId = await workspaceOf(ev.workspaceId, outboxId);
    if (workspaceId) {
      const at = ev.at && !Number.isNaN(Date.parse(ev.at)) ? new Date(ev.at) : new Date();
      for (const address of ev.addresses) await blockUndeliverable(workspaceId, address, at);
    }
    if (outboxId) await markNotDelivered(outboxId, 'This address looks undeliverable, so the email was not sent.');
    return;
  }

  // Complaint or unsubscribe: about this workspace as a sender, not about the address itself.
  if (outboxId && ev.kind === 'complaint') await EmailOutbox.updateOne({ _id: outboxId, complainedAt: null }, { $set: { complainedAt: new Date() } });
  const workspaceId = await workspaceOf(ev.workspaceId, outboxId);
  if (!workspaceId) return; // one of our own platform emails
  for (const address of ev.addresses) await suppressForWorkspace(workspaceId, address, ev.kind, `${provider} ${ev.kind}`);
}

const fmtDay = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

/** Why this queued email must not be sent, or null. */
export async function suppressionFor(row: Pick<IEmailOutbox, 'toEmail' | 'workspaceId' | 'recipientModel' | 'emailType'> & { category?: string; platform?: boolean }): Promise<string | null> {
  if (await EmailSuppression.exists({ address: row.toEmail })) return 'This address bounced earlier: it does not exist or refuses email.';
  if (!row.workspaceId) return null;
  const key = { workspaceId: row.workspaceId, channel: 'email' as const, address: row.toEmail };
  // An undeliverable address is blocked for team members too. Our own platform notices are not checked or blocked.
  const platform = row.platform || (!!row.category && CATEGORY_BY_KEY[row.category as keyof typeof CATEGORY_BY_KEY]?.group === 'platform');
  if (!platform) {
    const block = await AutomationSuppression.findOne({ ...key, reason: 'validation', expiresAt: { $gt: new Date() } }).select('expiresAt').lean();
    if (block) return `This address looks undeliverable, so it is blocked until ${fmtDay(block.expiresAt as Date)}.`;
  }
  if (row.recipientModel !== 'External') return null; // team members still need work notices
  // Unsubscribing stops automation emails, not an invoice or a booking confirmation the person asked for.
  // A spam complaint (or a bounce recorded for this workspace) stops everything.
  const reasons: IAutomationSuppression['reason'][] = row.emailType === 'automation.message' ? ['bounce', 'complaint', 'unsubscribe', 'manual'] : ['bounce', 'complaint'];
  const hit = await AutomationSuppression.findOne({ ...key, reason: { $in: reasons }, ...liveSuppression() }).select('reason').lean();
  if (!hit) return null;
  return hit.reason === 'complaint' ? 'This person marked an earlier email as spam.' : hit.reason === 'bounce' ? 'This address bounced earlier.' : 'This person unsubscribed.';
}
