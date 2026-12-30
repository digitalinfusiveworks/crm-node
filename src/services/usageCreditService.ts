// AI and WhatsApp credits: reserve → consume / release, with a ledger (F12).
//
//   reserveCredits()  before the action        → reservedCredits += n   (refused if the balance is short)
//   consumeCredits()  when the action worked   → reservedCredits -= n, usedCredits += n   (+ ledger row)
//   releaseCredits()  when the action failed   → reservedCredits -= n
//
// The check-and-hold is ONE atomic update, so two requests cannot both take the last credit. Metering applies
// only where plan limits are enforced and the plan has a finite allowance (null = unlimited).
import mongoose from 'mongoose';
import UsageCreditAccount, { CreditResource, IUsageCreditAccount } from '../models/UsageCreditAccount';
import UsageCreditLedger, { UsageCreditTx } from '../models/UsageCreditLedger';

type Id = string | mongoose.Types.ObjectId;

export class InsufficientCreditsError extends Error {
  code = 'INSUFFICIENT_CREDITS';
  status = 402;
  constructor(public resource: CreditResource, public available: number, public needed: number) {
    super(`You have no ${resource === 'aiCredits' ? 'AI' : 'WhatsApp'} credits left. Buy an add-on or wait for your monthly allowance to renew.`);
  }
}

// ── pure rules (unit-tested) ────────────────────────────────────────────────

type Bal = { planCredits: number; purchasedCredits: number; usedCredits: number; reservedCredits: number };

/** Credits that can be held right now. */
export function availableOf(a: Bal): number {
  return Math.max(0, a.planCredits + a.purchasedCredits - a.usedCredits - a.reservedCredits);
}

/** Credits not yet used this period (a held credit still counts until it is consumed). */
export function remainingOf(a: Bal): number {
  return Math.max(0, a.planCredits + a.purchasedCredits - a.usedCredits);
}

/** What carries into a new period: top-ups minus the part of this period's use that went beyond the plan allowance. */
export function rolloverOf(a: Bal): { purchasedCredits: number; expired: number } {
  const overflow = Math.max(0, a.usedCredits - a.planCredits);
  return { purchasedCredits: Math.max(0, a.purchasedCredits - overflow), expired: Math.max(0, a.planCredits - a.usedCredits) };
}

function addOneMonth(d: Date): Date {
  const next = new Date(d);
  const day = next.getUTCDate();
  next.setUTCMonth(next.getUTCMonth() + 1);
  if (next.getUTCDate() < day) next.setUTCDate(0);
  return next;
}

// ── persistence ─────────────────────────────────────────────────────────────

/** The monthly allowance for a resource. null = unlimited, or limits are not enforced: then nothing is metered. */
export async function allowanceFor(workspaceId: Id, resource: CreditResource): Promise<number | null> {
  const { getEntitlements, planLimitsEnforced } = await import('./entitlementService');
  if (!planLimitsEnforced()) return null;
  const v = (await getEntitlements(workspaceId)).limits[resource];
  return v === null || v === undefined ? null : Math.max(0, Number(v) || 0);
}

/** Internal seam so tests can replace the entitlement lookup. */
export const hooks = { allowanceFor };

async function ledger(workspaceId: Id, resource: CreditResource, type: UsageCreditTx, amount: number, acc: Bal, reference?: string, description?: string) {
  await UsageCreditLedger.create({ workspaceId, resource, type, amount, balanceAfter: remainingOf(acc), reference: reference ?? null, description: description ?? null });
}

/** The account for the current period; created on first use, rolled over lazily after periodEnd. Null when not metered. */
export async function currentAccount(workspaceId: Id, resource: CreditResource): Promise<IUsageCreditAccount | null> {
  const plan = await hooks.allowanceFor(workspaceId, resource);
  if (plan === null) return null;
  const now = new Date();
  let acc = await UsageCreditAccount.findOne({ workspaceId, resource });
  if (!acc) {
    try {
      acc = await UsageCreditAccount.create({ workspaceId, resource, planCredits: plan, periodStart: now, periodEnd: addOneMonth(now) });
      await ledger(workspaceId, resource, 'PLAN_ALLOCATION', plan, acc, undefined, 'Monthly allowance');
      return acc;
    } catch (e: any) {
      if (e?.code !== 11000) throw e;
      acc = await UsageCreditAccount.findOne({ workspaceId, resource });
      if (!acc) throw e;
    }
  }
  if (now < acc.periodEnd) return acc;
  let periodStart = acc.periodEnd;
  let periodEnd = addOneMonth(periodStart);
  while (periodEnd <= now) { periodStart = periodEnd; periodEnd = addOneMonth(periodStart); }
  const { purchasedCredits, expired } = rolloverOf(acc);
  const rolled = await UsageCreditAccount.findOneAndUpdate(
    { _id: acc._id, periodEnd: acc.periodEnd },
    { $set: { planCredits: plan, purchasedCredits, usedCredits: 0, periodStart, periodEnd } },
    { returnDocument: 'after' },
  );
  if (rolled) {
    if (expired > 0) await ledger(workspaceId, resource, 'EXPIRED', -expired, rolled, undefined, 'Unused monthly allowance expired');
    await ledger(workspaceId, resource, 'PLAN_ALLOCATION', plan, rolled, undefined, 'Monthly allowance');
    return rolled;
  }
  return (await UsageCreditAccount.findOne({ workspaceId, resource })) || acc;
}

/** Hold `n` credits, or refuse. A no-op returning false when the resource is not metered for this workspace. */
export async function reserveCredits(workspaceId: Id, resource: CreditResource, n = 1, reference?: string): Promise<boolean> {
  if (!Number.isInteger(n) || n <= 0) throw new Error('n must be a positive integer');
  const acc = await currentAccount(workspaceId, resource);
  if (!acc) return false;
  const held = await UsageCreditAccount.findOneAndUpdate(
    {
      _id: acc._id,
      $expr: { $gte: [{ $subtract: [{ $add: ['$planCredits', '$purchasedCredits'] }, { $add: ['$usedCredits', '$reservedCredits'] }] }, n] },
    },
    { $inc: { reservedCredits: n } },
    { returnDocument: 'after' },
  );
  if (!held) throw new InsufficientCreditsError(resource, availableOf(acc), n);
  return true;
}

/** The held credits were used: move them from reserved to used and write the ledger row. */
export async function consumeCredits(workspaceId: Id, resource: CreditResource, n = 1, reference?: string, description?: string): Promise<void> {
  const acc = await UsageCreditAccount.findOneAndUpdate({ workspaceId, resource, reservedCredits: { $gte: n } }, { $inc: { reservedCredits: -n, usedCredits: n } }, { returnDocument: 'after' });
  if (acc) await ledger(workspaceId, resource, 'CONSUMED', -n, acc, reference, description);
}

/** The action failed: give the held credits back. */
export async function releaseCredits(workspaceId: Id, resource: CreditResource, n = 1): Promise<void> {
  await UsageCreditAccount.updateOne({ workspaceId, resource, reservedCredits: { $gte: n } }, { $inc: { reservedCredits: -n } });
}

/** A paid add-on's credits. Carried over between periods. */
export async function grantPurchasedCredits(workspaceId: Id, resource: CreditResource, n: number, description: string, session?: mongoose.ClientSession): Promise<void> {
  if (!Number.isInteger(n) || n <= 0) throw new Error('n must be a positive integer');
  // Make sure the account exists first (its own writes). If this workspace is not metered, the credits are still recorded
  // so they are there when metering applies.
  const plan = (await hooks.allowanceFor(workspaceId, resource)) ?? 0;
  const now = new Date();
  const acc = await UsageCreditAccount.findOneAndUpdate(
    { workspaceId, resource },
    { $inc: { purchasedCredits: n }, $setOnInsert: { planCredits: plan, periodStart: now, periodEnd: addOneMonth(now) } },
    { upsert: true, returnDocument: 'after', session },
  );
  if (acc) await UsageCreditLedger.create([{ workspaceId, resource, type: 'PURCHASED', amount: n, balanceAfter: remainingOf(acc), description }], { session });
}

/**
 * Runs `action` holding `n` credits: refused first if the balance is short; consumed if it returns; released if it throws.
 * Use it around every AI call and every WhatsApp send.
 */
export async function withCredits<T>(workspaceId: Id, resource: CreditResource, n: number, action: () => Promise<T>, o: { reference?: string; description?: string } = {}): Promise<T> {
  const held = await reserveCredits(workspaceId, resource, n, o.reference);
  if (!held) return action();
  let out: T;
  try {
    out = await action();
  } catch (e) {
    await releaseCredits(workspaceId, resource, n).catch(() => null);
    throw e;
  }
  await consumeCredits(workspaceId, resource, n, o.reference, o.description).catch((e) => console.error('[credits] consume failed', e));
  return out;
}

/** Balance and recent ledger rows for the Billing screen / SuperAdmin. */
export async function creditSummary(workspaceId: Id, resource: CreditResource) {
  const acc = await currentAccount(workspaceId, resource);
  if (!acc) return { metered: false as const };
  const recent = await UsageCreditLedger.find({ workspaceId, resource }).sort({ createdAt: -1 }).limit(20).lean();
  return { metered: true as const, planCredits: acc.planCredits, purchasedCredits: acc.purchasedCredits, usedCredits: acc.usedCredits, reservedCredits: acc.reservedCredits, available: availableOf(acc), periodEnd: acc.periodEnd, recent };
}
