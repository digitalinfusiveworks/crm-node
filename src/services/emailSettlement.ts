// What happens once a provider has accepted a queued email. Shared by the queue
// worker and the SES event webhook, because either one can be first to know.
//
// When SES accepts an email but its answer never reaches us, the worker cannot
// tell whether it was sent. SES also reports every accepted email as a "Send"
// event carrying our outbox id, and that event can arrive before OR after the
// worker gives up waiting. So the event is always saved on the row first
// (acceptedMessageId), and the worker checks it before it ever sends again.
import mongoose from 'mongoose';
import EmailOutbox, { IEmailOutbox } from '../models/EmailOutbox';
import { consumeCredit } from './emailCreditService';
import { onEmailSettled } from './automation/inbound';
import { trackFinanceReminder } from './finance/reminders';

/**
 * Marks a row sent and uses its credit. `row` must be the state the caller last
 * read: the update only applies if status and attempts are unchanged, so when the
 * worker and the webhook race, exactly one of them wins and the credit is used once.
 * Returns false when the other side got there first.
 */
export async function settleSent(row: IEmailOutbox, res: { messageId: string; provider: string }): Promise<boolean> {
  const updated = await EmailOutbox.findOneAndUpdate(
    { _id: row._id, status: row.status, attempts: row.attempts },
    {
      $set: {
        status: 'sent', sentAt: new Date(), lockedAt: null, lastError: null, uncertainAt: null,
        provider: res.provider, providerMessageId: res.messageId,
        ...(row.creditStatus === 'reserved' ? { creditStatus: 'consumed' } : {}),
      },
    },
  );
  if (!updated) return false;
  // The bounce event can beat us here. `updated` is the row as it was, so put its explanation back.
  if (updated.bouncedAt) await EmailOutbox.updateOne({ _id: row._id }, { $set: { lastError: updated.lastError } });
  await trackFinanceReminder(row, 'sent', undefined, res.provider);
  if (row.creditStatus === 'reserved' && row.workspaceId) {
    await consumeCredit(row.workspaceId, { outboxId: row._id as any, category: row.category, emailType: row.emailType });
  }
  if (row.emailType === 'automation.message') {
    await onEmailSettled(row._id, 'sent').catch((e) => console.error('[email] automation log update failed', e));
  }
  return true;
}

/**
 * SES confirmed it accepted this email (its "Send" event). Safe to call more than
 * once. Settles the row now only if the worker had already given up waiting;
 * otherwise the worker is still on it and will read acceptedMessageId itself.
 */
export async function recordSesAccepted(outboxId: string, messageId: string): Promise<void> {
  if (!mongoose.isValidObjectId(outboxId) || !messageId) return;
  const row = await EmailOutbox.findOneAndUpdate(
    { _id: outboxId, status: { $in: ['queued', 'sending'] } },
    { $set: { acceptedMessageId: messageId } },
    { returnDocument: 'after' },
  );
  if (row && row.status === 'queued' && row.uncertainAt) await settleSent(row, { messageId, provider: 'ses' });
}
