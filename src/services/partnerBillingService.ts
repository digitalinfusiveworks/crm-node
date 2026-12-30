import crypto from 'crypto';
import { Types, ClientSession } from 'mongoose';
import User from '../models/User';
import PartnerBillingOutbox, { IPartnerBillingOutbox } from '../models/PartnerBillingOutbox';

// Forwards billing events to the Cubigent Partner service
// (POST {AFFILIATE_API_URL}/api/webhooks/billing), signed with
// HMAC-SHA256(raw body, PARTNER_BILLING_WEBHOOK_SECRET) in X-Cubigent-Signature.
// PARTNER_BILLING_WEBHOOK_SECRET must equal BILLING_WEBHOOK_SECRET on the partner side.
//
// Only workspaces that signed up with an affiliate referral are forwarded.
// Events for one workspace are always delivered in order (a refund is never
// sent before the payment it refunds).

export const MAX_FORWARD_ATTEMPTS = 20;
// A referral still unconfirmed after this long is treated as never happening.
const WAIT_FOR_ATTRIBUTION_DAYS = 30;

export function isPartnerBillingConfigured(): boolean {
  return !!process.env.AFFILIATE_API_URL && !!process.env.PARTNER_BILLING_WEBHOOK_SECRET;
}

export function signPartnerPayload(body: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

// Exponential-ish backoff: 1, 2, 4, 8 ... minutes, capped at 6 hours.
export function nextDelayMs(attempts: number): number {
  return Math.min(6 * 60, 2 ** Math.max(0, attempts - 1)) * 60_000;
}

export async function enqueuePartnerEvent(input: {
  eventId: string;
  workspaceId: Types.ObjectId | string;
  type: string;
  data: Record<string, unknown>;
}, session?: ClientSession): Promise<void> {
  // Inside a transaction a duplicate-key error would abort it, so look first.
  if (session && await PartnerBillingOutbox.exists({ eventId: input.eventId }).session(session)) return;
  try {
    await PartnerBillingOutbox.create([{ ...input, status: 'pending', nextAttemptAt: new Date() }], { session });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err; // already queued — idempotent
  }
}

type Decision = { action: 'send' } | { action: 'skip'; reason: string } | { action: 'wait'; reason: string };

async function decide(row: IPartnerBillingOutbox): Promise<Decision> {
  const user = await User.findById(row.workspaceId).select('referral');
  const status = user?.referral?.status;
  if (!user?.referral?.code || !status) return { action: 'skip', reason: 'workspace has no affiliate referral' };
  if (status === 'not_attributed') return { action: 'skip', reason: 'referral was not attributed' };
  if (status === 'attributed') return { action: 'send' };
  // pending / failed: the signup hasn't reached the partner service yet
  // (jobs/referralAttributionRetry.ts is still trying). Hold the event.
  const ageDays = (Date.now() - row.createdAt.getTime()) / 86400000;
  if (ageDays > WAIT_FOR_ATTRIBUTION_DAYS) return { action: 'skip', reason: 'referral never attributed' };
  return { action: 'wait', reason: `referral is ${status}` };
}

async function post(row: IPartnerBillingOutbox): Promise<{ ok: boolean; status?: number; body?: any; error?: string }> {
  const secret = process.env.PARTNER_BILLING_WEBHOOK_SECRET!;
  const base = (process.env.AFFILIATE_API_URL || '').replace(/\/+$/, '');
  const body = JSON.stringify({ id: row.eventId, type: row.type, data: row.data });
  try {
    const res = await fetch(`${base}/api/webhooks/billing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cubigent-Signature': signPartnerPayload(body, secret) },
      body,
      signal: AbortSignal.timeout(Number(process.env.AFFILIATE_TIMEOUT_MS || 5000)),
    });
    const parsed: any = await res.json().catch(() => null);
    if (res.ok) return { ok: true, status: res.status, body: parsed };
    if (res.status === 401) console.error('[partner-billing] signature rejected — check PARTNER_BILLING_WEBHOOK_SECRET / BILLING_WEBHOOK_SECRET');
    return { ok: false, status: res.status, error: parsed?.message || `partner service returned ${res.status}` };
  } catch (err) {
    return { ok: false, error: (err as Error).name === 'TimeoutError' ? 'partner service timed out' : (err as Error).message };
  }
}

// Sends one row. Returns true if the workspace's queue can continue to the
// next event, false if this event is still outstanding (so later events for
// the same workspace must wait).
async function dispatchRow(row: IPartnerBillingOutbox): Promise<boolean> {
  const decision = await decide(row);
  if (decision.action === 'skip') {
    await PartnerBillingOutbox.updateOne({ _id: row._id, status: 'pending' }, { $set: { status: 'skipped', lastError: decision.reason } });
    return true;
  }
  if (decision.action === 'wait') {
    await PartnerBillingOutbox.updateOne({ _id: row._id }, { $set: { lastError: decision.reason, nextAttemptAt: new Date(Date.now() + 15 * 60_000) } });
    return false;
  }

  const result = await post(row);
  const attempts = row.attempts + 1;
  if (result.ok) {
    await PartnerBillingOutbox.updateOne(
      { _id: row._id },
      { $set: { status: 'sent', sentAt: new Date(), response: result.body || {}, attempts }, $unset: { lastError: 1 } }
    );
    return true;
  }
  const giveUp = attempts >= MAX_FORWARD_ATTEMPTS;
  await PartnerBillingOutbox.updateOne(
    { _id: row._id },
    {
      $set: {
        status: giveUp ? 'failed' : 'pending',
        attempts,
        lastError: result.error,
        nextAttemptAt: new Date(Date.now() + nextDelayMs(attempts)),
      },
    }
  );
  if (giveUp) console.error(`[partner-billing] giving up on ${row.eventId} after ${attempts} attempts: ${result.error}`);
  return giveUp; // a permanently failed event must not block the workspace forever
}

// Delivers a workspace's pending events in order. Called right after an
// event is queued (fire-and-forget) and by the retry job.
export async function dispatchWorkspace(workspaceId: Types.ObjectId | string, onlyDue = false): Promise<void> {
  if (!isPartnerBillingConfigured()) return;
  try {
    const rows = await PartnerBillingOutbox.find({ workspaceId, status: 'pending' }).sort({ createdAt: 1, _id: 1 });
    for (const row of rows) {
      if (onlyDue && row.nextAttemptAt > new Date()) return; // keep order: stop at the first not-yet-due event
      const canContinue = await dispatchRow(row);
      if (!canContinue) return;
    }
  } catch (err) {
    console.error('[partner-billing] dispatchWorkspace crashed', err);
  }
}

export async function dispatchDuePartnerEvents(limit = 100): Promise<number> {
  if (!isPartnerBillingConfigured()) return 0;
  const due = await PartnerBillingOutbox.distinct('workspaceId', { status: 'pending', nextAttemptAt: { $lte: new Date() } });
  const workspaces = due.slice(0, limit);
  for (const ws of workspaces) await dispatchWorkspace(ws, true);
  return workspaces.length;
}
