/**
 * What a workspace may use RIGHT NOW: tier, MODULES, limits and features,
 * derived from its subscription. Every gate (planGate middleware, quotas.ts,
 * seat checks, email credits) asks this one service.
 *
 *   trialing                   → the seats + ONLY the modules chosen at checkout,
 *                                with BASE-tier usage (AI / email credits, storage)
 *   active                     → the seats + modules bought, the tier's usage
 *   past_due within grace      → same (banner shown) — failed charge, or a
 *                                prepaid term that ended without renewal
 *   anything else              → Free   (state 'expired' if the last one lapsed)
 *
 * Legacy rows (v1, migrated Premium, SuperAdmin "set plan") have no module
 * list and get every live module.
 *
 * Results are cached per workspace for 60 s; subscriptionService calls
 * invalidateEntitlements() on every change so a payment unlocks at once.
 *
 * ENFORCEMENT SWITCH: until ENFORCE_PLAN_LIMITS=true, entitlements are
 * computed and reported (GET /api/billing/me) but nothing is blocked, and
 * quotas.ts keeps its old "everyone unlimited" behaviour. Turning it on
 * moves every workspace without a paid subscription to Free limits — that
 * includes the 1-seat cap, so team members of free workspaces lose access.
 * Grandfather existing customers (superadmin override) BEFORE switching on.
 */
import mongoose from 'mongoose';
import Plan, { IPlan } from '../models/Plan';
import Subscription, { ISubscription } from '../models/Subscription';
import TeamMember from '../models/TeamMember';
import FileAsset from '../models/FileAsset';
import Project from '../models/Project';
import { FREE_PLAN_SEED, PLAN_SEEDS, PlanLimitsDoc, PlanTier, FEATURES, BASE_TIER, USAGE_LIMIT_KEYS, FREE_OWNER_SEATS, OWNER_ONLY_SEATS } from '../config/plans';
import { LIVE_MODULE_KEYS, MODULE_SCOPED_LIMITS, canonicalModuleKey, ModuleKey } from '../config/billingModules';
import { activeAddOns, sumAddOnUsage, applyAddOnLimits, NO_ADDON_USAGE, ActiveAddOn, AddOnUsage } from './addOnUsage';
import ExtraPurchase from '../models/ExtraPurchase';
import { summariseExtras, poolSeatLimit } from './extraPool';
import { disabledModules } from './payments/moduleSwitch';
import { offForTier } from './workspaceSwitch';
import { getPricingSettings, freeTrialOf } from './payments/pricingSettings';

type Id = string | mongoose.Types.ObjectId;

export type EntitlementState = 'free' | 'trialing' | 'active' | 'past_due' | 'cancelling' | 'expired';

export interface Entitlements {
  workspaceId: string;
  tier: PlanTier;
  planName: string;
  state: EntitlementState;
  limits: PlanLimitsDoc;
  features: string[];
  /** Paid modules open right now (empty on Free). */
  modules: ModuleKey[];
  /** Modules switched off for the whole platform by the SuperAdmin (hidden and blocked for everyone). */
  disabledModules?: ModuleKey[];
  /** A paid plan that ran out: the workspace keeps a small trial-sized allowance (earliest members, the modules it bought) until it pays again. */
  lapsed?: boolean;
  /** A trial or plan that ended without a purchase: the workspace keeps its trial-sized seats but only one person can be signed in at a time. */
  singleSession?: boolean;
  /** Total seats available: seats bought, the owner included (+ extras); null on Free / legacy plans (see limits.seats). */
  seats: number | null;
  /** The tier whose usage (credits, storage) applies now — 'base' during a trial. */
  usageTier: PlanTier;
  /**
   * Strict module lock (pricing v3): only the bought modules' paths are open.
   * True for seat-based (v3) subscriptions; v2 / legacy / manual plans keep
   * the v2 behaviour (Free allowances stay open) until they change plan.
   */
  strictModules: boolean;
  /** Usage packs bought on top of the plan and still running (see services/addOnUsage.ts). */
  addOns: ActiveAddOn[];
  /** What those packs add up to. Storage / AI / WhatsApp are already inside `limits`; emails sit in the credit balance. */
  addOnUsage: AddOnUsage;
  paid: boolean;
  billingType?: 'recurring' | 'prepaid';
  /** Access is paid up to here (trial end, period end or prepaid term end). */
  paidThrough?: Date;
  nextChargeAt?: Date;
  subscriptionId?: string;
  trialEnd?: Date;
  currentPeriodEnd?: Date;
  graceEndsAt?: Date;
  cancelAtPeriodEnd: boolean;
  /** Extra purchases (own term, own payment) running now and added into seats / modules above. */
  extraPurchases: { count: number; seats: number; modules: ModuleKey[] };
  enforced: boolean;
}

export function planLimitsEnforced(): boolean {
  return String(process.env.ENFORCE_PLAN_LIMITS || '').toLowerCase() === 'true';
}

// ─── plan cache ────────────────────────────────────────────────────────────

let planCache: { at: number; byCode: Map<string, IPlan> } | null = null;
const PLAN_TTL = 60_000;

export async function getPlans(force = false): Promise<Map<string, IPlan>> {
  if (!force && planCache && Date.now() - planCache.at < PLAN_TTL) return planCache.byCode;
  const plans = await Plan.find({}).sort({ sortOrder: 1 });
  planCache = { at: Date.now(), byCode: new Map(plans.map((p) => [p.code, p])) };
  return planCache.byCode;
}

export function invalidatePlanCache(): void {
  planCache = null;
  cache.clear();
}

/** Seed plans that don't exist yet. Never overwrites a plan the SuperAdmin edited. */
export async function seedPlans(): Promise<void> {
  for (const seed of PLAN_SEEDS) {
    const exists = await Plan.exists({ code: seed.code });
    if (exists) continue;
    await Plan.create({
      code: seed.code,
      name: seed.name,
      sortOrder: seed.sortOrder,
      isPublic: seed.isPublic,
      trialDays: seed.trialDays,
      limits: seed.limits,
      features: seed.features,
      prices: seed.prices.map((p) => ({
        priceId: `${seed.code}_month_${p.currency}_v1`,
        interval: 'month',
        currency: p.currency,
        amountMinor: p.monthlyMinor,
        version: 1,
        isActive: true,
      })),
    });
    console.log(`[billing] seeded plan "${seed.code}"`);
  }
  // Billing v2: tier prices are monthly only — annual recurring prices from v1 are retired
  // (subscriptions that bought them keep their own snapshot).
  const retired = await Plan.updateMany(
    { prices: { $elemMatch: { interval: 'year', isActive: true } } },
    { $set: { 'prices.$[p].isActive': false } },
    { arrayFilters: [{ 'p.interval': 'year' }] }
  );
  if (retired.modifiedCount) console.log(`[billing] retired annual recurring prices on ${retired.modifiedCount} plan(s)`);
  invalidatePlanCache();
}

function limitsOf(plan: IPlan | undefined, code: PlanTier): PlanLimitsDoc {
  const seed = PLAN_SEEDS.find((s) => s.code === code) || FREE_PLAN_SEED;
  const raw: any = plan?.limits ? (typeof (plan.limits as any).toObject === 'function' ? (plan.limits as any).toObject() : plan.limits) : seed.limits;
  return { ...seed.limits, ...raw };
}

// ─── resolution ────────────────────────────────────────────────────────────

const cache = new Map<string, { at: number; value: Entitlements }>();
const TTL = 60_000;

export function invalidateEntitlements(workspaceId: Id): void {
  cache.delete(String(workspaceId));
}

/** Forget every workspace's cached entitlements (used when a platform-wide setting changes). */
export function invalidateAllEntitlements(): void {
  cache.clear();
}

/** Modules a paid subscription opens. Legacy rows without a list get every live module. */
export function modulesOf(sub: { modules?: string[] | null; createdAt?: Date | string | null } | null, paid: boolean): ModuleKey[] {
  if (!paid || !sub) return [];
  const list = [...new Set((sub.modules || []).map(canonicalModuleKey).filter((k): k is ModuleKey => !!k))];
  if (!list.length) return [...LIVE_MODULE_KEYS];
  // Clients and Meetings became modules of their own on MODULES_SPLIT_AT. Plans bought before that keep what they always had:
  // Clients came with CRM, and Meetings were open to every paid plan.
  const made = sub.createdAt ? new Date(sub.createdAt).getTime() : 0;
  if (made && made < MODULES_SPLIT_AT.getTime()) {
    if (list.includes('crm') && !list.includes('clients')) list.push('clients');
    if (!list.includes('meetings')) list.push('meetings');
  }
  return list;
}

export const MODULES_SPLIT_AT = new Date('2026-12-10T00:00:00Z');

/**
 * Pricing v3 on top of the tier limits (pure): the seats BOUGHT replace the
 * tier's seat limit, and a TRIAL uses the Base tier's usage (credits and
 * storage) whatever tier was chosen.
 */
export function applyPurchase(limits: PlanLimitsDoc, sub: { seats?: number | null; status?: string } | null, baseLimits: PlanLimitsDoc | null, paid: boolean): PlanLimitsDoc {
  if (!paid || !sub) return limits;
  const out: PlanLimitsDoc = { ...limits };
  if (sub.seats) out.seats = sub.seats + FREE_OWNER_SEATS; // the seats bought, the owner included
  if (sub.status === 'trialing' && baseLimits) for (const k of USAGE_LIMIT_KEYS) (out as any)[k] = (baseLimits as any)[k];
  return out;
}

/** Tier limits, with module-scoped limits falling back to Free when that module isn't owned. Pure. */
export function effectiveLimits(tierLimits: PlanLimitsDoc, freeLimits: PlanLimitsDoc, modules: ModuleKey[], paid: boolean): PlanLimitsDoc {
  if (!paid) return { ...freeLimits };
  const out: PlanLimitsDoc = { ...tierLimits };
  for (const [mod, keys] of Object.entries(MODULE_SCOPED_LIMITS) as Array<[ModuleKey, Array<keyof PlanLimitsDoc>]>) {
    if (modules.includes(mod)) continue;
    for (const k of keys) (out as any)[k] = (freeLimits as any)[k];
  }
  return out;
}

/** Paid features open: the tier lists it AND (its module is owned, or it's an 'any' feature on a paid plan). Pure. */
export function effectiveFeatures(tierFeatures: string[], modules: ModuleKey[], paid: boolean): string[] {
  if (!paid) return [];
  return FEATURES
    .filter((f) => tierFeatures.includes(f.key) && (f.module === 'any' || modules.includes(f.module)))
    .map((f) => f.key);
}

/** Pure part of the resolution — exported for tests. */
export function resolveState(sub: Pick<ISubscription, 'status' | 'graceEndsAt' | 'cancelAtPeriodEnd'> | null, now = new Date()): { paid: boolean; state: EntitlementState } {
  if (!sub) return { paid: false, state: 'free' };
  switch (sub.status) {
    case 'trialing': return { paid: true, state: 'trialing' };
    case 'active':   return { paid: true, state: sub.cancelAtPeriodEnd ? 'cancelling' : 'active' };
    case 'past_due':
      if (sub.graceEndsAt && sub.graceEndsAt.getTime() > now.getTime()) return { paid: true, state: 'past_due' };
      return { paid: false, state: 'expired' };
    case 'expired':  return { paid: false, state: 'expired' };
    default:         return { paid: false, state: 'free' };   // incomplete, cancelled
  }
}

export async function getEntitlements(workspaceId: Id, opts: { fresh?: boolean } = {}): Promise<Entitlements> {
  const key = String(workspaceId);
  const hit = cache.get(key);
  if (!opts.fresh && hit && Date.now() - hit.at < TTL) return hit.value;

  // The live subscription if there is one; otherwise the most recent one that
  // actually ran (so a lapsed plan reads as 'expired', not 'free'). Abandoned
  // or failed checkouts never count.
  const sub =
    (await Subscription.findOne({ workspaceId, isExtra: { $ne: true }, status: { $in: ['trialing', 'active', 'past_due'] } }).sort({ createdAt: -1 })) ||
    (await Subscription.findOne({ workspaceId, isExtra: { $ne: true }, status: { $in: ['expired', 'cancelled'] }, $or: [{ paidCount: { $gt: 0 } }, { trialStart: { $exists: true } }] }).sort({ createdAt: -1 }));
  const plans = await getPlans();
  const resolved = resolveState(sub);
  const paid = resolved.paid;
  // Extra purchases (seats + modules bought on top, each with its own term) join the pool while they run.
  const extraRows = await ExtraPurchase.find({ workspaceId, status: 'active', endsAt: { $gt: new Date() } }).select('seats modules startsAt endsAt status').lean();
  // Monthly extras are full subscriptions of their own: running while active, or past due and still inside the grace period.
  const now = new Date();
  const monthlyRows = await Subscription.find({ workspaceId, isExtra: true, status: { $in: ['active', 'past_due'] } }).select('seats modules status graceEndsAt').lean();
  const monthlyLike = monthlyRows
    .filter((m: any) => m.status === 'active' || (m.graceEndsAt && new Date(m.graceEndsAt).getTime() > now.getTime()))
    .map((m: any) => ({ seats: m.seats || 0, modules: m.modules || [], startsAt: new Date(0), endsAt: new Date(8.64e15 - 1e9), status: 'active' }));
  const pool = summariseExtras([...(extraRows as any[]), ...monthlyLike], now);
  const prepaidEnds = summariseExtras(extraRows as any[], now).endsAt;
  const paidAny = paid || pool.count > 0;
  const state: EntitlementState = !paid && pool.count > 0 ? 'active' : resolved.state;
  const tier: PlanTier = paid && sub ? sub.planCode : pool.count > 0 ? BASE_TIER : 'free';
  const plan = plans.get(tier);
  // A module the SuperAdmin switched off for the whole platform is closed for everyone, whatever the plan says.
  const switchedOff = await disabledModules();
  // A plan that was bought and then ran out: trial-sized seats, only the modules it had. Buying again lifts this at once.
  const lapsed = !paidAny && !!sub && !!sub.seats && (sub.paidCount || 0) > 0 && ['expired', 'past_due'].includes(sub.status);
  const lapsedModules = lapsed ? modulesOf(sub, true) : [];
  // Trial over (or plan over) and nothing bought since: the trial's people stay, but one at a time.
  const ended = !paidAny && !!sub;
  const modules = ([...new Set([...modulesOf(sub, paid), ...lapsedModules, ...pool.modules.map(canonicalModuleKey).filter((k): k is ModuleKey => !!k)])] as ModuleKey[]).filter((k) => !switchedOff.includes(k));
  let limits = effectiveLimits(limitsOf(plan, tier), limitsOf(plans.get('free'), 'free'), modules, paidAny);
  limits = applyPurchase(limits, sub, limitsOf(plans.get(BASE_TIER), BASE_TIER), paid);
  const trialCfg = ended || (paid && sub?.status === 'trialing') ? freeTrialOf(await getPricingSettings()) : null;
  if (ended && trialCfg) limits = { ...limits, seats: trialCfg.seats as any };
  const pooledSeats = poolSeatLimit(limits.seats as number | null, paid, pool);
  if (pooledSeats !== limits.seats) limits = { ...limits, seats: pooledSeats as any };
  if (paid && sub?.customLimits) limits = { ...limits, ...(sub.customLimits as Partial<PlanLimitsDoc>) };
  // What a free trial includes (SuperAdmin → Pricing → Free trial): its own credits and storage, when set. Otherwise the Base usage tier.
  if (paid && sub?.status === 'trialing' && trialCfg?.credits) limits = { ...limits, ...trialCfg.credits };
  // Usage packs bought on top of the plan: extra storage / AI / WhatsApp while they run.
  const addOns = paidAny ? await activeAddOns(workspaceId) : [];
  const addOnUsage = addOns.length ? sumAddOnUsage(addOns) : { ...NO_ADDON_USAGE };
  limits = applyAddOnLimits(limits, addOnUsage);
  const tierFeatures = plan?.features ? [...plan.features] : (PLAN_SEEDS.find((s) => s.code === tier)?.features ?? []);

  const value: Entitlements = {
    workspaceId: key,
    tier,
    planName: plan?.name || (tier === 'free' ? 'Free Forever' : tier),
    state,
    limits,
    features: effectiveFeatures(tierFeatures, modules, paidAny),
    modules,
    disabledModules: await offForTier(String(workspaceId), tier) as ModuleKey[],
    lapsed,
    singleSession: ended,
    seats: paid && sub?.seats ? sub.seats + FREE_OWNER_SEATS + pool.seats : pool.count > 0 ? OWNER_ONLY_SEATS + pool.seats : null,
    strictModules: paidAny && (!!sub?.seats || pool.count > 0),
    addOns,
    addOnUsage,
    usageTier: paid && sub?.status === 'trialing' ? BASE_TIER : tier,
    paid: paidAny,
    billingType: sub?.billingType || (sub ? 'recurring' : undefined),
    paidThrough: sub ? (sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd) : prepaidEnds,
    nextChargeAt: sub?.engine === 'ours' && !sub.cancelAtPeriodEnd ? sub.nextChargeAt : undefined,
    subscriptionId: sub ? String(sub._id) : undefined,
    trialEnd: sub?.trialEnd,
    currentPeriodEnd: sub?.currentPeriodEnd,
    graceEndsAt: sub?.graceEndsAt,
    cancelAtPeriodEnd: !!sub?.cancelAtPeriodEnd,
    extraPurchases: { count: pool.count, seats: pool.seats, modules: pool.modules.map(canonicalModuleKey).filter((k): k is ModuleKey => !!k) as ModuleKey[] },
    enforced: planLimitsEnforced(),
  };
  cache.set(key, { at: Date.now(), value });
  return value;
}

export async function hasFeature(workspaceId: Id, feature: string): Promise<boolean> {
  if (!planLimitsEnforced()) return true;
  return (await getEntitlements(workspaceId)).features.includes(feature);
}

export async function hasModule(workspaceId: Id, module: ModuleKey): Promise<boolean> {
  if (!planLimitsEnforced()) return true;
  return (await getEntitlements(workspaceId)).modules.includes(module);
}

// ─── seats ─────────────────────────────────────────────────────────────────

const SEAT_STATUSES: Array<'pending' | 'active'> = ['pending', 'active'];

/** Owner + invited members who hold a seat (pending or active; suspended/archived don't). */
export async function seatsUsed(workspaceId: Id): Promise<number> {
  const members = await TeamMember.countDocuments({ invitedBy: workspaceId, isDeleted: { $ne: true }, status: { $in: SEAT_STATUSES } });
  return 1 + members;
}

export class SeatLimitError extends Error {
  code = 'SEAT_LIMIT_REACHED';
  details: Record<string, unknown>;
  constructor(limit: number, used: number) {
    super(`Your plan includes ${limit} seat${limit === 1 ? '' : 's'} (including the owner). Upgrade to add more people.`);
    this.details = { limit, used };
  }
}

/** Throws SeatLimitError when one more seat would exceed the plan. */
export async function assertSeatAvailable(workspaceId: Id): Promise<void> {
  if (!planLimitsEnforced()) return;
  const { limits } = await getEntitlements(workspaceId);
  if (limits.seats === null) return;
  const used = await seatsUsed(workspaceId);
  if (used + 1 > limits.seats) throw new SeatLimitError(limits.seats, used);
}

/**
 * Whether a member may use the workspace under the current seat cap. When a
 * workspace is over its cap (downgrade, expiry) the owner plus the
 * earliest-added members keep their seats; everyone else is locked out.
 */
export async function memberHasSeat(workspaceId: Id, memberId: Id): Promise<{ ok: boolean; state: EntitlementState }> {
  if (!planLimitsEnforced()) return { ok: true, state: 'active' };
  const ent = await getEntitlements(workspaceId);
  if (ent.limits.seats === null) return { ok: true, state: ent.state };
  const memberSeats = Math.max(0, ent.limits.seats - 1);
  if (memberSeats === 0) return { ok: false, state: ent.state };
  const allowed = await TeamMember.find({ invitedBy: workspaceId, isDeleted: { $ne: true }, status: { $in: SEAT_STATUSES } })
    .sort({ createdAt: 1 }).limit(memberSeats).select('_id').lean();
  return { ok: allowed.some((m) => String(m._id) === String(memberId)), state: ent.state };
}

// ─── downgrade fit check ───────────────────────────────────────────────────

export interface FitProblem {
  limit: keyof PlanLimitsDoc;
  label: string;
  used: number;
  allowed: number;
}

/** What must be reduced before moving to `limits` (plan §5.5). */
export async function checkFits(workspaceId: Id, limits: PlanLimitsDoc): Promise<FitProblem[]> {
  const problems: FitProblem[] = [];
  if (limits.seats !== null) {
    const used = await seatsUsed(workspaceId);
    if (used > limits.seats) problems.push({ limit: 'seats', label: 'Team seats (incl. owner)', used, allowed: limits.seats });
  }
  if (limits.storageBytes !== null) {
    const agg = await FileAsset.aggregate([
      { $match: { workspaceId: new mongoose.Types.ObjectId(String(workspaceId)), status: 'confirmed' } },
      { $group: { _id: null, total: { $sum: '$sizeBytes' } } },
    ]);
    const used = agg[0]?.total || 0;
    if (used > limits.storageBytes) problems.push({ limit: 'storageBytes', label: 'File storage (bytes)', used, allowed: limits.storageBytes });
  }
  if (limits.maxProjects !== null) {
    const used = await Project.countDocuments({ workspaceId, isDeleted: false });
    if (used > limits.maxProjects) problems.push({ limit: 'maxProjects', label: 'Projects (incl. archived)', used, allowed: limits.maxProjects });
  }
  return problems;
}
