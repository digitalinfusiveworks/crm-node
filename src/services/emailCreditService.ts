// Workspace email credits — 1 recipient = 1 credit.
//
// Lifecycle of a chargeable email (see services/emailNotificationService.ts
// and jobs/emailOutboxWorker.ts):
//   reserveCredit()  when the email is queued   → reservedCredits += 1
//   consumeCredit()  when it's actually sent    → reservedCredits -= 1, usedCredits += 1  (+ ledger row)
//   releaseCredit()  when it fails permanently  → reservedCredits -= 1
// If reserveCredit() fails (not enough credits) the email is not queued — the
// outbox row is written as cancelled / 'insufficient_credits' so the owner can
// see what was blocked. Hard block, no overage.
//
// Allocation: there's no subscription/plan code yet, so every workspace gets
// EMAIL_CREDITS_MONTHLY_ALLOCATION (default 500 — the Free tier) per period.
// When billing lands, only monthlyAllocationFor() needs to change.
import mongoose, { ClientSession } from 'mongoose';
import UsageAddOn from '../models/UsageAddOn';
import EmailCreditAccount, { IEmailCreditAccount } from '../models/EmailCreditAccount';
import EmailCreditLedger from '../models/EmailCreditLedger';

type Id = string | mongoose.Types.ObjectId;

export const LOW_CREDIT_THRESHOLDS = [25, 10, 5, 0] as const; // percent remaining

export async function monthlyAllocationFor(workspaceId: Id): Promise<number> {
  const n = Number(process.env.EMAIL_CREDITS_MONTHLY_ALLOCATION);
  const fallback = Number.isFinite(n) && n >= 0 ? n : 500;
  // Plan-based allowance once plan limits are enforced (Free 500 / Starter 2,500 / …).
  // Lazy import: entitlementService → models → … must not load at module init here.
  const { getEntitlements, planLimitsEnforced } = await import('./entitlementService');
  if (!planLimitsEnforced()) return fallback;
  try {
    const credits = (await getEntitlements(workspaceId)).limits.emailCredits;
    return credits === null ? 1_000_000 : credits;
  } catch {
    return fallback;
  }
}

function addOneMonth(d: Date): Date {
  const next = new Date(d);
  const day = next.getUTCDate();
  next.setUTCMonth(next.getUTCMonth() + 1);
  // Clamp e.g. 31 Jan → 28/29 Feb instead of spilling into March.
  if (next.getUTCDate() < day) next.setUTCDate(0);
  return next;
}

/**
 * How many emails to take off the balance when a term-based email pack lapses (pure).
 * Plan credits are spent first, so only the overflow of `usedCredits` has touched purchased ones; the
 * rest of the purchased balance is what is still unspent. A lapsing pack removes at most its own credits
 * and never more than that unspent balance, so used emails are never charged twice.
 */
export function lapsedPackDeduction(
  acc: Pick<IEmailCreditAccount, 'planCredits' | 'purchasedCredits' | 'usedCredits'>, packCredits: number,
): number {
  const spentFromPurchased = Math.max(0, acc.usedCredits - acc.planCredits);
  const unspent = Math.max(0, acc.purchasedCredits - spentFromPurchased);
  return Math.max(0, Math.min(Math.floor(packCredits), unspent));
}

/**
 * Takes the unused emails of term-based packs off the balance once their term ended. Each pack is claimed
 * first (emailsExpiredAt), so concurrent callers can never expire it twice. Safe to call on every read.
 */
export async function expireLapsedEmailPacks(workspaceId: Id, now = new Date()): Promise<void> {
  const lapsed = await UsageAddOn.find({
    workspaceId, status: 'active', emailsExpire: true, emailsExpiredAt: null, expiresAt: { $lte: now }, 'usage.emailCredits': { $gt: 0 },
  }).sort({ expiresAt: 1 }).lean();
  for (const pack of lapsed) {
    const claimed = await UsageAddOn.findOneAndUpdate({ _id: pack._id, emailsExpiredAt: null }, { $set: { emailsExpiredAt: now } });
    if (!claimed) continue;
    for (let attempt = 0; attempt < 3; attempt++) {
      const acc = await EmailCreditAccount.findOne({ workspaceId });
      if (!acc) break;
      const take = lapsedPackDeduction(acc, pack.usage.emailCredits);
      if (take <= 0) break;
      // Guarded on the balance we read, so a spend in between retries instead of over-deducting.
      const next = await EmailCreditAccount.findOneAndUpdate(
        { _id: acc._id, purchasedCredits: acc.purchasedCredits, usedCredits: acc.usedCredits },
        { $inc: { purchasedCredits: -take } }, { returnDocument: 'after' },
      );
      if (!next) continue;
      await EmailCreditLedger.create({
        workspaceId, type: 'CREDIT_EXPIRED', amount: -take, balanceAfter: remainingCredits(next),
        description: `Unused emails from "${pack.packName}" expired at the end of its term`,
      });
      break;
    }
  }
}

export function totalCredits(a: Pick<IEmailCreditAccount, 'planCredits' | 'purchasedCredits'>): number {
  return a.planCredits + a.purchasedCredits;
}

/** Credits not yet used this period (reserved ones are still counted as remaining). */
export function remainingCredits(a: Pick<IEmailCreditAccount, 'planCredits' | 'purchasedCredits' | 'usedCredits'>): number {
  return Math.max(0, a.planCredits + a.purchasedCredits - a.usedCredits);
}

/** Credits that can be reserved right now. */
export function availableCredits(a: IEmailCreditAccount): number {
  return Math.max(0, remainingCredits(a) - a.reservedCredits);
}

async function getOrCreateAccount(workspaceId: Id): Promise<IEmailCreditAccount> {
  const existing = await EmailCreditAccount.findOne({ workspaceId });
  if (existing) return existing;

  const plan = await monthlyAllocationFor(workspaceId);
  const now = new Date();
  try {
    const created = await EmailCreditAccount.create({
      workspaceId, planCredits: plan, periodStart: now, periodEnd: addOneMonth(now),
    });
    await EmailCreditLedger.create({
      workspaceId, type: 'PLAN_ALLOCATION', amount: plan, balanceAfter: plan,
      description: 'Monthly email credit allocation',
    });
    return created;
  } catch (err: any) {
    if (err?.code === 11000) {
      const acc = await EmailCreditAccount.findOne({ workspaceId });
      if (acc) return acc;
    }
    throw err;
  }
}

/**
 * Returns the account for the CURRENT period, rolling it over first if
 * periodEnd has passed. Rollover is guarded on the old periodEnd so two
 * concurrent callers can't both roll it over.
 */
export async function getCurrentAccount(workspaceId: Id): Promise<IEmailCreditAccount> {
  let acc = await getOrCreateAccount(workspaceId);
  const now = new Date();
  await expireLapsedEmailPacks(workspaceId, now);
  acc = (await EmailCreditAccount.findById(acc._id)) || acc;
  if (now < acc.periodEnd) return acc;

  // Advance past any skipped months (e.g. a workspace idle for a quarter).
  let periodStart = acc.periodEnd;
  let periodEnd = addOneMonth(periodStart);
  while (periodEnd <= now) {
    periodStart = periodEnd;
    periodEnd = addOneMonth(periodStart);
  }

  const plan = await monthlyAllocationFor(workspaceId);
  const overflow = Math.max(0, acc.usedCredits - acc.planCredits);       // spent from top-ups
  const purchased = Math.max(0, acc.purchasedCredits - overflow);
  const expired = Math.max(0, acc.planCredits - acc.usedCredits);        // unused plan credits

  const rolled = await EmailCreditAccount.findOneAndUpdate(
    { _id: acc._id, periodEnd: acc.periodEnd },
    {
      $set: {
        planCredits: plan, purchasedCredits: purchased, usedCredits: 0,
        periodStart, periodEnd, warningsSent: [],
      },
    },
    { returnDocument: 'after' }
  );

  if (!rolled) {
    // Someone else rolled it over first — just re-read.
    return (await EmailCreditAccount.findById(acc._id))!;
  }

  if (expired > 0) {
    await EmailCreditLedger.create({
      workspaceId, type: 'CREDIT_EXPIRED', amount: -expired, balanceAfter: purchased,
      description: 'Unused monthly credits expired at the end of the period (no rollover)',
    });
  }
  await EmailCreditLedger.create({
    workspaceId, type: 'PLAN_ALLOCATION', amount: plan, balanceAfter: plan + purchased,
    description: 'Monthly email credit allocation',
  });
  acc = rolled;
  return acc;
}

/** Atomically holds `count` credits. Returns false if the workspace doesn't have enough. */
export async function reserveCredits(workspaceId: Id, count = 1): Promise<boolean> {
  await getCurrentAccount(workspaceId);
  const updated = await EmailCreditAccount.findOneAndUpdate(
    {
      workspaceId,
      $expr: {
        $gte: [
          { $subtract: [
            { $add: ['$planCredits', '$purchasedCredits'] },
            { $add: ['$usedCredits', '$reservedCredits'] },
          ] },
          count,
        ],
      },
    },
    { $inc: { reservedCredits: count } },
    { returnDocument: 'after' }
  );
  // Fire-and-forget: low-credit / exhausted alert to the owner.
  checkLowCreditWarnings(workspaceId).catch((e) => console.error('[emailCredits] warning check failed', e));
  return !!updated;
}

export async function releaseCredit(workspaceId: Id): Promise<void> {
  await EmailCreditAccount.updateOne(
    { workspaceId, reservedCredits: { $gte: 1 } },
    { $inc: { reservedCredits: -1 } }
  );
}

export async function consumeCredit(
  workspaceId: Id,
  info: { outboxId: Id; category: string; emailType: string },
): Promise<void> {
  let acc = await EmailCreditAccount.findOneAndUpdate(
    { workspaceId, reservedCredits: { $gte: 1 } },
    { $inc: { reservedCredits: -1, usedCredits: 1 } },
    { returnDocument: 'after' }
  );
  if (!acc) {
    // Reservation was lost (e.g. period rolled over mid-flight) — still count the send.
    acc = await EmailCreditAccount.findOneAndUpdate(
      { workspaceId }, { $inc: { usedCredits: 1 } }, { returnDocument: 'after' }
    );
  }
  if (!acc) return;
  await EmailCreditLedger.create({
    workspaceId, type: 'EMAIL_CONSUMED', amount: -1, balanceAfter: remainingCredits(acc),
    category: info.category, emailType: info.emailType, outboxId: info.outboxId,
  });
}

export async function releaseCredits(workspaceId: Id, count: number): Promise<void> {
  await EmailCreditAccount.updateOne(
    { workspaceId, reservedCredits: { $gte: count } },
    { $inc: { reservedCredits: -count } }
  );
}

/** Turns credits held by reserveCredits() into used ones for an address verification. */
export async function consumeVerificationCredits(workspaceId: Id, count: number): Promise<void> {
  let acc = await EmailCreditAccount.findOneAndUpdate(
    { workspaceId, reservedCredits: { $gte: count } },
    { $inc: { reservedCredits: -count, usedCredits: count } },
    { returnDocument: 'after' }
  );
  if (!acc) {
    // Reservation was lost (period rolled over mid-flight) — still count the use.
    acc = await EmailCreditAccount.findOneAndUpdate(
      { workspaceId }, { $inc: { usedCredits: count } }, { returnDocument: 'after' }
    );
  }
  if (!acc) return;
  await EmailCreditLedger.create({
    workspaceId, type: 'EMAIL_VERIFICATION', amount: -count, balanceAfter: remainingCredits(acc),
    description: 'Email address verification',
  });
}

/** SuperAdmin top-up / correction. Positive adds purchased credits, negative removes them. */
export async function adjustCredits(
  workspaceId: Id, amount: number, description: string, superAdminId: Id,
): Promise<IEmailCreditAccount> {
  if (!Number.isInteger(amount) || amount === 0) throw new Error('amount must be a non-zero integer');
  await getCurrentAccount(workspaceId);
  const filter: any = { workspaceId };
  if (amount < 0) filter.purchasedCredits = { $gte: -amount };
  const acc = await EmailCreditAccount.findOneAndUpdate(
    filter, { $inc: { purchasedCredits: amount } }, { returnDocument: 'after' }
  );
  if (!acc) throw new Error('Cannot remove more purchased credits than the workspace has');
  if (amount > 0) {
    // Balance went up — allow alerts to fire again if it drops later this period.
    const pct = totalCredits(acc) > 0 ? (availableCredits(acc) / totalCredits(acc)) * 100 : 0;
    const keep = acc.warningsSent.filter((t) => pct <= t);
    if (keep.length !== acc.warningsSent.length) {
      await EmailCreditAccount.updateOne({ _id: acc._id }, { $set: { warningsSent: keep } });
    }
  }
  await EmailCreditLedger.create({
    workspaceId, type: 'CREDIT_ADJUSTMENT', amount, balanceAfter: remainingCredits(acc),
    description, createdById: superAdminId, createdByModel: 'SuperAdmin',
  });
  return acc;
}

/**
 * Adds purchased email credits for a paid add-on pack. Same effect as the SuperAdmin top-up
 * (adjustCredits): they join `purchasedCredits`, carry over between months and are spent after
 * the plan allowance. Takes the finaliser's session so the credits and the payment commit
 * together. The ledger row is a CREDIT_ADJUSTMENT written by 'System'.
 */
export async function grantPurchasedCredits(
  workspaceId: Id, amount: number, description: string, session?: ClientSession,
): Promise<IEmailCreditAccount> {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('amount must be a positive integer');
  // Creates / rolls over the account first (idempotent, its own writes), then credit it.
  await getCurrentAccount(workspaceId);
  const acc = await EmailCreditAccount.findOneAndUpdate(
    { workspaceId }, { $inc: { purchasedCredits: amount } }, { returnDocument: 'after', session },
  );
  if (!acc) throw new Error('Email credit account not found');
  // Balance went up: let the low-credit alerts fire again if it drops later this period.
  const pct = totalCredits(acc) > 0 ? (availableCredits(acc) / totalCredits(acc)) * 100 : 0;
  const keep = acc.warningsSent.filter((t) => pct <= t);
  if (keep.length !== acc.warningsSent.length) {
    await EmailCreditAccount.updateOne({ _id: acc._id }, { $set: { warningsSent: keep } }, { session });
  }
  await EmailCreditLedger.create([{
    workspaceId, type: 'CREDIT_ADJUSTMENT', amount, balanceAfter: remainingCredits(acc),
    description, createdById: null, createdByModel: 'System',
  }], { session });
  return acc;
}

export interface CreditSummary {
  planCredits: number;
  purchasedCredits: number;
  totalCredits: number;
  usedCredits: number;
  reservedCredits: number;
  remainingCredits: number;
  availableCredits: number;
  usedPercent: number;
  remainingPercent: number;
  warningLevel: 'ok' | 'low25' | 'low10' | 'low5' | 'exhausted';
  periodStart: Date;
  periodEnd: Date;
}

export async function getCreditSummary(workspaceId: Id): Promise<CreditSummary> {
  const a = await getCurrentAccount(workspaceId);
  const total = totalCredits(a);
  const available = availableCredits(a);
  const remainingPct = total > 0 ? (available / total) * 100 : 0;
  const round = (x: number) => Math.round(x * 100) / 100;
  let warningLevel: CreditSummary['warningLevel'] = 'ok';
  if (available <= 0) warningLevel = 'exhausted';
  else if (remainingPct <= 5) warningLevel = 'low5';
  else if (remainingPct <= 10) warningLevel = 'low10';
  else if (remainingPct <= 25) warningLevel = 'low25';
  return {
    planCredits: a.planCredits,
    purchasedCredits: a.purchasedCredits,
    totalCredits: total,
    usedCredits: a.usedCredits,
    reservedCredits: a.reservedCredits,
    remainingCredits: remainingCredits(a),
    availableCredits: available,
    usedPercent: total > 0 ? round((a.usedCredits / total) * 100) : 0,
    remainingPercent: round(remainingPct),
    warningLevel,
    periodStart: a.periodStart,
    periodEnd: a.periodEnd,
  };
}

/**
 * Sends the owner an in-app notification (which is also emailed — the
 * "Subscriptions and payments" row is locked and never charged) the first
 * time this period that remaining credits cross 25% / 10% / 5% / 0%.
 */
export async function checkLowCreditWarnings(workspaceId: Id): Promise<void> {
  const acc = await EmailCreditAccount.findOne({ workspaceId });
  if (!acc) return;
  const total = totalCredits(acc);
  const available = availableCredits(acc);
  const pct = total > 0 ? (available / total) * 100 : 0;

  const crossed = LOW_CREDIT_THRESHOLDS.filter((t) => (t === 0 ? available <= 0 : pct <= t));
  const fresh = crossed.filter((t) => !acc.warningsSent.includes(t));
  if (!fresh.length) return;

  const lowest = Math.min(...fresh);
  // Claim atomically so concurrent sends don't double-notify.
  const claimed = await EmailCreditAccount.findOneAndUpdate(
    { _id: acc._id, warningsSent: { $ne: lowest } },
    { $addToSet: { warningsSent: { $each: crossed } } },
  );
  if (!claimed) return;

  // Lazy import — notificationService imports the email pipeline, which imports this file.
  const { createActivityNotification } = await import('./notificationService');
  const exhausted = lowest === 0;
  await createActivityNotification({
    workspaceId: String(workspaceId),
    baseRecipientIds: [String(workspaceId)],
    module: 'emailCredits' as any,
    entityId: String(acc._id),
    event: exhausted ? 'credits-exhausted' : 'credits-low',
    title: exhausted ? 'Email credits exhausted' : `Email credits below ${lowest}%`,
    message: exhausted
      ? 'Your workspace has used all of its email credits for this period. Notification emails are paused until credits are added or the period resets on '
        + acc.periodEnd.toISOString().slice(0, 10) + '. In-app notifications continue as normal.'
      : `Your workspace has ${available} of ${total} email credits left for this period (resets on ${acc.periodEnd.toISOString().slice(0, 10)}).`,
    link: '/dashboard/settings?tab=Notifications',
  });
}
