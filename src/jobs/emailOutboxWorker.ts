// Delivers queued emails from EmailOutbox.
//
// - Runs every EMAIL_WORKER_INTERVAL_SECONDS (default 15s), processing up to
//   BATCH_SIZE rows per tick. A tick never overlaps the previous one.
// - Rows are claimed atomically (queued → sending with lockedAt), so running
//   several server instances is safe: each row is picked up by exactly one.
// - A row stuck in 'sending' for longer than STALE_LOCK_MS (the process died
//   mid-send) is reclaimed and retried.
// - Transient failures retry with backoff (1 min, 5 min, 15 min). After
//   MAX_ATTEMPTS, or on a permanent provider error, the row is marked 'failed'
//   and its reserved credit is released. A successful send consumes the credit.
// - No answer from SES (it may have accepted the email): the row waits
//   UNCERTAIN_WAIT_MS for SES's Send event before it is sent again, so nobody
//   gets the email twice. See services/emailSettlement.ts.
// - An address that bounced or complained, or an email with a blocked word, is
//   cancelled and its credit released (services/emailFeedback.ts, emailContentFilter.ts).
// - SES sending paused or the daily quota used up: the row is held and tried
//   again every HOLD_RETRY_MS without using up an attempt, for up to HOLD_MAX_MS.
import EmailOutbox, { IEmailOutbox } from '../models/EmailOutbox';
import { BlockedContentError, getEmailProvider, PermanentEmailError, UncertainEmailError } from '../services/emailProvider';
import { releaseCredit } from '../services/emailCreditService';
import { settleSent } from '../services/emailSettlement';
import { suppressionFor } from '../services/emailFeedback';
import { CATEGORY_BY_KEY } from '../config/emailNotifications';
import { withJobLogging } from '../services/errorLogService';
import { onEmailSettled } from '../services/automation/inbound';
import { prepareInvoiceEmail } from '../services/finance/invoiceEmail';
import { prepareFinanceReminder, trackFinanceReminder } from '../services/finance/reminders';

const BATCH_SIZE = 25;
const STALE_LOCK_MS = 5 * 60 * 1000;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];
const UNCERTAIN_WAIT_MS = 15 * 60_000;
const HOLD_RETRY_MS = 60 * 60_000;
const HOLD_MAX_MS = 24 * 60 * 60_000;

/** SES is refusing all mail for now (paused, or today's quota is used up). Not this email's fault. */
function isSendingHeld(err: any): boolean {
  return ['SendingPausedException', 'AccountSuspendedException'].includes(err?.name) || /daily (message|sending) quota/i.test(String(err?.message || ''));
}

function maxAttempts(): number {
  const n = Number(process.env.EMAIL_MAX_ATTEMPTS);
  return Number.isInteger(n) && n > 0 ? n : 3;
}

async function claimNext(): Promise<IEmailOutbox | null> {
  const now = new Date();
  return EmailOutbox.findOneAndUpdate(
    {
      $or: [
        { status: 'queued', nextAttemptAt: { $lte: now } },
        { status: 'sending', lockedAt: { $lte: new Date(now.getTime() - STALE_LOCK_MS) } },
      ],
    },
    { $set: { status: 'sending', lockedAt: now }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, returnDocument: 'after' }
  );
}

/**
 * One-click unsubscribe (RFC 8058): Gmail, Yahoo and Outlook show their own Unsubscribe button and POST to this
 * address when it is used (routes/publicAutomation.ts). The standard only allows https addresses.
 */
function unsubscribeHeaders(url?: string | null): Record<string, string> | undefined {
  if (!url || !/^https:\/\/[^\s<>]+$/.test(url)) return undefined;
  return { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}

/** Decided not to send it (blocked address or blocked word). The credit goes back. */
async function cancel(row: IEmailOutbox, reason: 'suppressed' | 'blocked_content', message: string): Promise<void> {
  const updated = await EmailOutbox.findOneAndUpdate(
    { _id: row._id, status: 'sending', attempts: row.attempts },
    {
      $set: {
        status: 'cancelled', cancelReason: reason, lockedAt: null, lastError: message,
        ...(row.creditStatus === 'reserved' ? { creditStatus: 'released' } : {}),
      },
    },
  );
  if (!updated) return;
  await trackFinanceReminder(row, 'cancelled', message);
  if (row.creditStatus === 'reserved' && row.workspaceId) await releaseCredit(row.workspaceId);
  if (row.emailType === 'automation.message') await onEmailSettled(row._id, 'failed', { error: message }).catch((e) => console.error('[emailWorker] automation log update failed', e));
  console.warn(`[emailWorker] ${row._id} not sent (${reason}): ${message}`);
}

async function deliver(row: IEmailOutbox): Promise<void> {
  const provider = getEmailProvider();
  try {
    // An earlier attempt did go out: SES confirmed it after we stopped waiting (or the process died).
    if (row.acceptedMessageId) {
      await settleSent(row, { messageId: row.acceptedMessageId, provider: 'ses' });
      return;
    }
    if (!await prepareInvoiceEmail(row) || !await prepareFinanceReminder(row)) return;
    const suppressed = await suppressionFor(row);
    if (suppressed) { await cancel(row, 'suppressed', suppressed); return; }
    if (!row.html) throw new PermanentEmailError('Email has no body');
    const res = await provider.send({
      to: row.toEmail,
      toName: row.toName,
      fromName: row.fromName,
      replyTo: row.replyTo,
      subject: row.subject,
      html: row.html,
      text: row.text,
      headers: unsubscribeHeaders(row.unsubscribeUrl),
      ref: String(row._id),
      workspaceId: row.workspaceId ? String(row.workspaceId) : null,
      platform: CATEGORY_BY_KEY[row.category]?.group === 'platform',
    });
    await settleSent(row, { messageId: res.messageId, provider: res.provider ?? provider.name });
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 500);
    if (err instanceof BlockedContentError) { await cancel(row, 'blocked_content', message); return; }
    const permanent = err instanceof PermanentEmailError;
    const exhausted = row.attempts >= maxAttempts();
    const mine = { _id: row._id, status: 'sending' as const, attempts: row.attempts };

    if (err instanceof UncertainEmailError) {
      // The Send event may have arrived while we were waiting for the answer.
      const latest = await EmailOutbox.findOne(mine);
      if (latest?.acceptedMessageId) {
        await settleSent(latest, { messageId: latest.acceptedMessageId, provider: 'ses' });
        return;
      }
      if (!exhausted) {
        // If the event lands between the read above and this write, the next claim sees acceptedMessageId.
        await EmailOutbox.updateOne(mine, {
          $set: { status: 'queued', lockedAt: null, lastError: message, uncertainAt: new Date(), nextAttemptAt: new Date(Date.now() + UNCERTAIN_WAIT_MS) },
        });
        console.warn(`[emailWorker] ${row._id} no answer from SES, waiting for confirmation: ${message}`);
        return;
      }
    }

    if (isSendingHeld(err) && Date.now() - new Date(row.createdAt).getTime() < HOLD_MAX_MS) {
      await EmailOutbox.updateOne(mine, {
        $set: { status: 'queued', lockedAt: null, lastError: message, nextAttemptAt: new Date(Date.now() + HOLD_RETRY_MS) },
        $inc: { attempts: -1 },
      });
      console.error(`[emailWorker] ${row._id} held, SES is not accepting email: ${message}`);
      return;
    }

    if (permanent || exhausted) {
      const updated = await EmailOutbox.findOneAndUpdate(
        { _id: row._id, status: 'sending', attempts: row.attempts },
        {
          $set: {
            status: 'failed', lockedAt: null, lastError: message, provider: provider.name,
            ...(row.creditStatus === 'reserved' ? { creditStatus: 'released' } : {}),
          },
        },
      );
      if (updated) await trackFinanceReminder(row, 'failed', message);
      if (updated && row.creditStatus === 'reserved' && row.workspaceId) {
        await releaseCredit(row.workspaceId);
      }
      if (updated && row.emailType === 'automation.message') await onEmailSettled(row._id, 'failed', { error: message }).catch((e) => console.error('[emailWorker] automation log update failed', e));
      console.error(`[emailWorker] ${row._id} → ${row.toEmail} failed permanently: ${message}`);
    } else {
      const delay = BACKOFF_MS[Math.min(row.attempts - 1, BACKOFF_MS.length - 1)];
      await EmailOutbox.updateOne(
        { _id: row._id, status: 'sending', attempts: row.attempts },
        { $set: { status: 'queued', lockedAt: null, lastError: message, nextAttemptAt: new Date(Date.now() + delay) } },
      );
      console.warn(`[emailWorker] ${row._id} → ${row.toEmail} attempt ${row.attempts} failed, retrying: ${message}`);
    }
  }
}

let running = false;

export async function processEmailOutboxBatch(): Promise<number> {
  if (running) return 0;
  running = true;
  let processed = 0;
  try {
    while (processed < BATCH_SIZE) {
      const row = await claimNext();
      if (!row) break;
      await deliver(row);
      processed++;
    }
  } catch (err) {
    console.error('[emailWorker] batch failed', err);
  } finally {
    running = false;
  }
  return processed;
}

export function startEmailOutboxWorker(): void {
  const seconds = Number(process.env.EMAIL_WORKER_INTERVAL_SECONDS);
  const intervalMs = (Number.isFinite(seconds) && seconds >= 5 ? seconds : 15) * 1000;
  setInterval(withJobLogging('emailOutbox', () => processEmailOutboxBatch()), intervalMs).unref();
  console.log(`[emailWorker] started (every ${intervalMs / 1000}s, provider: ${getEmailProvider().name})`);
}
