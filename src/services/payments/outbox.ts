/**
 * After-commit side effects of a payment (BillingOutbox): invoice PDF to S3,
 * owner notifications, cache refresh. Rows are written in the same
 * transaction as the payment; jobs/billingJobs.ts runs processOutbox() every
 * 30 s, and finalizePayment() kicks it right after a commit.
 */
import mongoose, { ClientSession } from 'mongoose';
import { hostname } from 'os';
import BillingOutbox, { BillingOutboxType, IBillingOutbox } from '../../models/BillingOutbox';

type Id = string | mongoose.Types.ObjectId;

const BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
const MAX_ATTEMPTS = 12;
const WORKER = `${hostname()}:${process.pid}`;

export async function enqueueOutbox(
  input: { type: BillingOutboxType; dedupeKey: string; workspaceId?: Id; payload: Record<string, unknown> },
  session?: ClientSession,
): Promise<void> {
  if (session) {
    // A duplicate key would abort the surrounding transaction, so look first.
    if (await BillingOutbox.exists({ dedupeKey: input.dedupeKey }).session(session)) return;
    await BillingOutbox.create([{ ...input, status: 'pending', nextAttemptAt: new Date() }], { session });
    return;
  }
  try {
    await BillingOutbox.create({ ...input, status: 'pending', nextAttemptAt: new Date() });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
  }
}

async function handle(row: IBillingOutbox): Promise<void> {
  const p = row.payload || {};
  switch (row.type) {
    case 'invoice_pdf': {
      const { storeInvoicePdf } = await import('./invoiceService');
      await storeInvoicePdf(p.invoiceId);
      return;
    }
    case 'notify_owner': {
      const { notifyOwner } = await import('./billingSupport');
      await notifyOwner(String(row.workspaceId), p.event, p.title, p.message, p.link);
      return;
    }
    case 'refresh_cache': {
      const { refreshBillingCache } = await import('./billingSupport');
      await refreshBillingCache(String(row.workspaceId));
      return;
    }
    default:
      throw new Error(`Unknown outbox type ${row.type}`);
  }
}

let running = false;

/** Claim and run due rows. Safe to call from several places — one batch at a time per process, leases across processes. */
export async function processOutbox(limit = 50): Promise<number> {
  if (running) return 0;
  running = true;
  let n = 0;
  try {
    for (let i = 0; i < limit; i++) {
      const now = new Date();
      const row = await BillingOutbox.findOneAndUpdate(
        {
          $or: [
            { status: 'pending', nextAttemptAt: { $lte: now } },
            { status: 'processing', leaseUntil: { $lt: now } },
          ],
        },
        { $set: { status: 'processing', leaseUntil: new Date(now.getTime() + 2 * 60_000), lastError: `claimed by ${WORKER}` }, $inc: { attempts: 1 } },
        { sort: { nextAttemptAt: 1 }, returnDocument: 'after' }
      );
      if (!row) break;
      try {
        await handle(row);
        await BillingOutbox.updateOne({ _id: row._id }, { $set: { status: 'done', doneAt: new Date() }, $unset: { leaseUntil: 1, lastError: 1 } });
        n++;
      } catch (err) {
        const dead = row.attempts >= MAX_ATTEMPTS;
        const delay = BACKOFF_MS[Math.min(row.attempts - 1, BACKOFF_MS.length - 1)];
        await BillingOutbox.updateOne({ _id: row._id }, {
          $set: {
            status: dead ? 'dead' : 'pending',
            nextAttemptAt: new Date(Date.now() + delay),
            lastError: String((err as Error).message || err).slice(0, 500),
          },
          $unset: { leaseUntil: 1 },
        });
        if (dead) console.error(`[billing-outbox] ${row.type} ${row.dedupeKey} gave up after ${row.attempts} attempts`, err);
      }
    }
  } finally {
    running = false;
  }
  return n;
}

/** Fire-and-forget kick after a commit. */
export function kickOutbox(): void {
  setImmediate(() => { processOutbox().catch((err) => console.error('[billing-outbox] run failed', err)); });
}
