/**
 * The webhook worker (BILLING_V2_PLAN.md §8). Rows are inserted `received` by
 * controllers/paymentWebhook.ts after the signature check; this claims them
 * with a lease, applies their normalised events, and retries failures with
 * backoff (1 m, 5 m, 15 m, 1 h, 6 h, 24 h …) until WEBHOOK_MAX_ATTEMPTS, then
 * marks them `dead` and alerts the SuperAdmin. A crashed worker's lease
 * expires and another instance picks the row up.
 */
import { hostname } from 'os';
import PaymentWebhookEvent, { IPaymentWebhookEvent } from '../../models/PaymentWebhookEvent';
import { WEBHOOK_BACKOFF_MS, WEBHOOK_MAX_ATTEMPTS, WEBHOOK_LEASE_MS } from '../../config/payments';
import { GatewayEvent } from './types';
import { applyEvent } from './paymentService';
import { audit } from './billingSupport';

const WORKER = `${hostname()}:${process.pid}`;

/** Our normalised events only — drop anything that could carry personal data. */
export function sanitizeEvents(events: GatewayEvent[]): GatewayEvent[] {
  return events.map((e) => {
    const out: GatewayEvent = { type: e.type, rawType: e.rawType, reference: e.reference };
    if (e.subscription) {
      const s = e.subscription;
      out.subscription = { id: s.id, status: s.status, rawStatus: s.rawStatus, gatewayPlanId: s.gatewayPlanId, currentStart: s.currentStart, currentEnd: s.currentEnd, nextChargeAt: s.nextChargeAt, paidCount: s.paidCount, reference: s.reference };
    }
    if (e.payment) {
      const p = e.payment;
      out.payment = { paymentId: p.paymentId, orderId: p.orderId, merchantRef: p.merchantRef, tokenId: p.tokenId, customerId: p.customerId, status: p.status, amountMinor: p.amountMinor, currency: p.currency, paidAt: p.paidAt, method: p.method, errorCode: p.errorCode, errorMessage: p.errorMessage?.slice(0, 200) };
    }
    if (e.refund) out.refund = { ...e.refund };
    if (e.dispute) out.dispute = { ...e.dispute };
    if (e.mandate) {
      const m = e.mandate;
      out.mandate = { reference: m.reference, mandateId: m.mandateId, customerId: m.customerId, status: m.status, rawStatus: m.rawStatus, method: m.method, maxAmountMinor: m.maxAmountMinor, authPaymentId: m.authPaymentId, authAmountMinor: m.authAmountMinor };
    }
    return out;
  });
}

function revive(e: any): GatewayEvent {
  const d = (v: unknown) => (v ? new Date(v as string) : undefined);
  if (e.subscription) e.subscription = { ...e.subscription, currentStart: d(e.subscription.currentStart), currentEnd: d(e.subscription.currentEnd), nextChargeAt: d(e.subscription.nextChargeAt) };
  if (e.payment) e.payment = { ...e.payment, paidAt: d(e.payment.paidAt) };
  return e as GatewayEvent;
}

async function processOne(row: IPaymentWebhookEvent): Promise<void> {
  try {
    let used = false;
    for (const ev of (row.normalized || []).map(revive)) {
      if (ev.type === 'ignored') continue;
      if (await applyEvent(row.gateway, ev)) used = true;
    }
    await PaymentWebhookEvent.updateOne(
      { _id: row._id, leaseOwner: WORKER },
      { $set: { status: used ? 'processed' : 'ignored', processedAt: new Date() }, $unset: { lastError: 1, leaseOwner: 1, leaseUntil: 1, nextAttemptAt: 1 } }
    );
  } catch (err) {
    const message = String((err as Error).message || err).slice(0, 500);
    const dead = row.attempts >= WEBHOOK_MAX_ATTEMPTS;
    const delay = WEBHOOK_BACKOFF_MS[Math.min(row.attempts - 1, WEBHOOK_BACKOFF_MS.length - 1)];
    await PaymentWebhookEvent.updateOne(
      { _id: row._id, leaseOwner: WORKER },
      { $set: { status: dead ? 'dead' : 'failed', lastError: message, nextAttemptAt: new Date(Date.now() + delay) }, $unset: { leaseOwner: 1, leaseUntil: 1 } }
    );
    console.error(`[webhook-worker] ${row.gateway} ${row.event} (${row.eventId}) attempt ${row.attempts} failed${dead ? ' — DEAD-LETTERED' : ''}: ${message}`);
    if (dead) {
      await audit({ actor: 'webhookWorker', action: 'webhook.dead_lettered', targetType: 'PaymentWebhookEvent', targetId: String(row._id), after: { gateway: row.gateway, event: row.event, eventId: row.eventId, attempts: row.attempts, lastError: message } });
      await alertSuperadmin(row, message);
    }
  }
}

async function alertSuperadmin(row: IPaymentWebhookEvent, message: string): Promise<void> {
  try {
    const { sendBillingAlert } = await import('./billingAlerts');
    await sendBillingAlert(`Payment webhook dead-lettered: ${row.gateway} ${row.event}`, `Event ${row.eventId} failed ${row.attempts} times. Last error: ${message}. Replay it from SuperAdmin → Billing → Webhook events once fixed.`);
  } catch (err) {
    console.error('[webhook-worker] superadmin alert failed', err);
  }
}

let running = false;

/** Claim and process due events. One batch at a time per process; leases make it safe across processes. */
export async function processWebhookQueue(limit = 50): Promise<number> {
  if (running) return 0;
  running = true;
  let n = 0;
  try {
    for (let i = 0; i < limit; i++) {
      const now = new Date();
      const row = await PaymentWebhookEvent.findOneAndUpdate(
        {
          $or: [
            { status: { $in: ['received', 'failed'] }, nextAttemptAt: { $lte: now } },
            { status: 'processing', leaseUntil: { $lt: now } }, // a crashed worker
          ],
        },
        { $set: { status: 'processing', leaseOwner: WORKER, leaseUntil: new Date(now.getTime() + WEBHOOK_LEASE_MS) }, $inc: { attempts: 1 } },
        { sort: { receivedAt: 1 }, returnDocument: 'after' }
      );
      if (!row) break;
      await processOne(row);
      n++;
    }
  } finally {
    running = false;
  }
  return n;
}

export function kickWebhookQueue(): void {
  setImmediate(() => { processWebhookQueue().catch((err) => console.error('[webhook-worker] run failed', err)); });
}

/** SuperAdmin replay: back into the queue as a fresh event. */
export async function requeueWebhookEvent(id: string): Promise<IPaymentWebhookEvent | null> {
  const row = await PaymentWebhookEvent.findOneAndUpdate(
    { _id: id, status: { $ne: 'processing' } },
    { $set: { status: 'received', attempts: 0, nextAttemptAt: new Date() }, $unset: { leaseOwner: 1, leaseUntil: 1, lastError: 1 } },
    { returnDocument: 'after' }
  );
  if (row) kickWebhookQueue();
  return row;
}
