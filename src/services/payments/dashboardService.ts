/**
 * The Billing dashboard feed: every purchase as its own row (seats, each module, extra seats / modules), the
 * recurring totals, the credit wallets and a plain purchase history.
 *
 *   GET /api/billing/subscriptions
 *
 * `buildRows` / `summarise` are pure (no database) so the rules are unit-tested. A row is one thing with one
 * renewal date: the main plan is split into its seats and each module (they share the plan's term), and every
 * extra purchase is split the same way with its own term.
 */
import mongoose from 'mongoose';
import Subscription from '../../models/Subscription';
import ExtraPurchase from '../../models/ExtraPurchase';
import UsageAddOn from '../../models/UsageAddOn';
import BillingPayment from '../../models/BillingPayment';
import { getEntitlements } from '../entitlementService';
import { getCreditSummary } from '../emailCreditService';
import { creditSummary } from '../usageCreditService';
import { liveSubscription, liveExtras } from './subscriptionCommon';
import { listPurchases } from './extraPurchaseService';

type Id = string | mongoose.Types.ObjectId;

export type RowState = 'active' | 'trial' | 'grace' | 'ending' | 'expired';
export type RowAccess = 'active' | 'owner_access' | 'grace' | 'blocked';
export type RowGroup = 'Seats' | 'Modules' | 'Plan';

export interface DashboardRow {
  id: string;                 // unique within the response
  purchaseId: string;         // the plan / extra it belongs to (what cancel / pay-now act on)
  source: 'main' | 'extra';
  group: RowGroup;
  name: string;
  detail?: string;
  quantity?: number;
  billing: 'monthly' | 'prepaid';
  termMonths: number;
  cycleLabel: string;         // Monthly · Yearly · 24 months · 36 months
  amountMinor: number;        // for one billing cycle (monthly: a month; prepaid: the whole term), before GST
  monthlyMinor: number;
  validUntil?: Date;
  nextChargeAt?: Date;
  state: RowState;
  access: RowAccess;
  autoRenew: boolean;
  canCancel: boolean;
  canReactivate: boolean;
  canPayNow: boolean;
  reauthRequired: boolean;
}

export const cycleLabel = (termMonths: number): string => (termMonths <= 1 ? 'Monthly' : termMonths === 12 ? 'Yearly' : `${termMonths} months`);

/** One plan or extra, already reduced to what the rows need. */
export interface PurchaseInput {
  id: string;
  source: 'main' | 'extra';
  billing: 'monthly' | 'prepaid';
  termMonths: number;
  status: string;                 // trialing | active | past_due | expired | cancelled
  cancelAtPeriodEnd?: boolean;
  validUntil?: Date;
  nextChargeAt?: Date;
  seats: number;
  seatMonthlyMinor: number;       // all seats together, per month
  tierName?: string;
  tierMonthlyMinor?: number;
  modules: { key: string; monthlyMinor: number }[];
  reauthRequired?: boolean;
}

const MODULE_NAMES: Record<string, string> = { crm: 'CRM', hrms: 'HRMS', finance: 'Finance', projects: 'Project Management', marketing: 'Marketing', support: 'Support', clients: 'Client Management', forms: 'Forms & Appointments' };
export const moduleName = (k: string): string => MODULE_NAMES[k] || k.charAt(0).toUpperCase() + k.slice(1);

function stateOf(p: PurchaseInput, now: Date): RowState {
  if (['expired', 'cancelled'].includes(p.status)) return 'expired';
  if (p.billing === 'prepaid' && p.validUntil && p.validUntil.getTime() <= now.getTime()) return 'expired';
  if (p.status === 'past_due') return 'grace';
  if (p.status === 'trialing') return 'trial';
  return p.cancelAtPeriodEnd ? 'ending' : 'active';
}

/** Seats and each module of every purchase become their own rows. Access follows the free-owner rule: with no paid seat running, modules stay open to the owner only. */
export function buildRows(purchases: PurchaseInput[], now = new Date()): DashboardRow[] {
  const draft = purchases.map((p) => ({ p, state: stateOf(p, now) }));
  const paidSeatsRunning = draft.some(({ p, state }) => p.seats > 0 && (state === 'active' || state === 'trial' || state === 'ending'));
  const rows: DashboardRow[] = [];
  for (const { p, state } of draft) {
    const monthly = p.billing === 'monthly';
    const live = state !== 'expired';
    const common = {
      purchaseId: p.id, source: p.source, billing: p.billing, termMonths: p.termMonths, cycleLabel: cycleLabel(p.termMonths),
      validUntil: p.validUntil, nextChargeAt: live && monthly && state !== 'ending' ? p.nextChargeAt : undefined, state,
      autoRenew: monthly && (state === 'active' || state === 'trial' || state === 'grace'),
      // Extras are acted on one by one; the main plan has its own Plan screen, so no actions here.
      canCancel: p.source === 'extra' && monthly && (state === 'active' || state === 'trial'),
      canReactivate: p.source === 'extra' && monthly && state === 'ending',
      canPayNow: p.source === 'extra' && monthly && state === 'grace',
      reauthRequired: !!p.reauthRequired,
    };
    const line = (monthlyMinor: number) => (monthly ? monthlyMinor : monthlyMinor * p.termMonths);
    const accessFor = (isModule: boolean): RowAccess => (state === 'expired' ? 'blocked' : state === 'grace' ? 'grace' : isModule && !paidSeatsRunning ? 'owner_access' : 'active');
    if (p.seats > 0) rows.push({ ...common, id: `${p.id}:seats`, group: 'Seats', name: `${p.seats} paid seat${p.seats === 1 ? '' : 's'}`, quantity: p.seats, amountMinor: line(p.seatMonthlyMinor), monthlyMinor: p.seatMonthlyMinor, access: accessFor(false) });
    for (const m of p.modules) rows.push({ ...common, id: `${p.id}:m:${m.key}`, group: 'Modules', name: moduleName(m.key), amountMinor: line(m.monthlyMinor), monthlyMinor: m.monthlyMinor, access: accessFor(true) });
    if ((p.tierMonthlyMinor ?? 0) > 0) rows.push({ ...common, id: `${p.id}:tier`, group: 'Plan', name: `${p.tierName || 'Plan'} usage allowance`, detail: 'Storage and credits included with the plan', amountMinor: line(p.tierMonthlyMinor!), monthlyMinor: p.tierMonthlyMinor!, access: accessFor(false) });
  }
  return rows;
}

export interface Metrics { monthlyRecurringMinor: number; prepaidPerYearMinor: number; activeSubscriptions: number; paidSeatsActive: number; totalSeats: number }

/** Monthly rows add into "monthly recurring"; prepaid rows are shown per year so 12 / 24 / 36 month terms compare. A free owner seat is always there. */
export function summarise(rows: DashboardRow[], poolSeats: number | null): Metrics {
  const running = rows.filter((r) => r.state === 'active' || r.state === 'trial' || r.state === 'ending' || r.state === 'grace');
  const paidSeatsActive = running.filter((r) => r.group === 'Seats').reduce((s, r) => s + (r.quantity || 0), 0);
  return {
    monthlyRecurringMinor: running.filter((r) => r.billing === 'monthly' && r.state !== 'ending').reduce((s, r) => s + r.monthlyMinor, 0),
    prepaidPerYearMinor: running.filter((r) => r.billing === 'prepaid').reduce((s, r) => s + r.monthlyMinor * 12, 0),
    activeSubscriptions: running.length,
    paidSeatsActive,
    totalSeats: poolSeats ?? Math.max(1, paidSeatsActive),
  };
}

const snapPrices = (s: any) => {
  const seats = Number(s?.seats) || 0;
  const blocks: { count: number; unitMinor: number }[] | undefined = s?.seatBlocks;
  const seatMonthly = blocks?.length ? blocks.reduce((t, b) => t + b.count * b.unitMinor, 0) : seats * (Number(s?.seatPriceMinor) || 0);
  return { seats, seatMonthly, tierMonthly: Number(s?.tierMonthlyMinor) || 0, modules: (s?.modules || []).map((m: any) => ({ key: m.key, monthlyMinor: Number(m.monthlyMinor) || 0 })) };
};

export function purchaseFromSubscription(sub: any): PurchaseInput {
  const s = snapPrices(sub.priceSnapshot);
  const prepaid = sub.billingType === 'prepaid';
  return {
    id: String(sub._id), source: sub.isExtra ? 'extra' : 'main', billing: prepaid ? 'prepaid' : 'monthly',
    termMonths: prepaid ? (sub.termMonths || 12) : 1, status: sub.status, cancelAtPeriodEnd: !!sub.cancelAtPeriodEnd,
    validUntil: sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd, nextChargeAt: sub.nextChargeAt,
    seats: sub.isExtra ? (sub.seats || s.seats) : s.seats, seatMonthlyMinor: s.seatMonthly, tierName: sub.priceSnapshot?.tierCode, tierMonthlyMinor: sub.isExtra ? 0 : s.tierMonthly,
    modules: s.modules.length ? s.modules : (sub.modules || []).map((k: string) => ({ key: k, monthlyMinor: 0 })), reauthRequired: !!sub.mandateReauthRequired,
  };
}

export function purchaseFromExtra(e: any, now = new Date()): PurchaseInput {
  return {
    id: String(e._id), source: 'extra', billing: 'prepaid', termMonths: e.termMonths, status: e.status === 'active' && e.endsAt > now ? 'active' : 'expired',
    validUntil: e.endsAt, seats: e.seats || 0, seatMonthlyMinor: (e.seats || 0) * (e.seatPriceMinor || 0), modules: (e.modules || []).map((k: string) => ({ key: k, monthlyMinor: (e.modulePricesMinor || []).find((m: any) => m.key === k)?.monthlyMinor || 0 })),
  };
}

const PURPOSE_NAME: Record<string, string> = { subscription_charge: 'Subscription payment', recurring_charge: 'Monthly renewal', prepaid_purchase: 'Plan purchase', plan_change: 'Plan change', renewal_paynow: 'Renewal', credit_topup: 'Add-on / credits', extra_purchase: 'Extra seats & modules', renewal_bundle: 'Renewal with extras', manual: 'Manual payment' };

/** GET /api/billing/subscriptions */
export async function dashboard(workspaceId: Id, now = new Date()) {
  const [ent, main, monthlyExtras, prepaidExtras, purchases, addOns, payments, email, ai, wa] = await Promise.all([
    getEntitlements(workspaceId, { fresh: true }),
    liveSubscription(workspaceId, ['trialing', 'active', 'past_due']),
    liveExtras(workspaceId),
    ExtraPurchase.find({ workspaceId, $or: [{ status: 'active' }, { endsAt: { $gt: new Date(now.getTime() - 90 * 86_400_000) } }] }).lean(),
    listPurchases(workspaceId),
    UsageAddOn.find({ workspaceId }).sort({ startsAt: -1 }).limit(20).lean(),
    BillingPayment.find({ workspaceId, status: { $in: ['captured', 'refunded', 'partially_refunded'] } }).sort({ createdAt: -1 }).limit(30).select('purpose status amountMinor currency createdAt periodStart periodEnd').lean(),
    getCreditSummary(workspaceId).catch(() => null),
    creditSummary(workspaceId, 'aiCredits').catch(() => ({ metered: false as const })),
    creditSummary(workspaceId, 'whatsappCredits').catch(() => ({ metered: false as const })),
  ]);
  const inputs: PurchaseInput[] = [
    ...(main ? [purchaseFromSubscription(main)] : []),
    ...(monthlyExtras as any[]).map(purchaseFromSubscription),
    ...(prepaidExtras as any[]).map((e) => purchaseFromExtra(e, now)),
  ];
  const rows = buildRows(inputs, now);
  const metrics = summarise(rows, ent.limits.seats);
  const wallet = (key: string, name: string, s: any) => (s && s.metered !== false
    ? { key, name, available: true, balance: s.availableCredits ?? s.available ?? 0, total: s.totalCredits ?? ((s.planCredits || 0) + (s.purchasedCredits || 0)), periodEnd: s.periodEnd }
    : { key, name, available: false, balance: 0, total: 0 });
  return {
    currency: purchases.currency || 'INR',
    eligible: purchases.eligible, reason: purchases.reason,
    freeOwnerSeat: true,
    paidSeatsRunning: metrics.paidSeatsActive > 0,
    metrics,
    rows,
    wallets: [wallet('email', 'Email', email), wallet('ai', 'AI', ai), wallet('whatsapp', 'WhatsApp', wa)],
    history: [
      ...(payments as any[]).map((p) => ({ id: String(p._id), name: PURPOSE_NAME[p.purpose] || 'Payment', amountMinor: p.amountMinor, currency: p.currency, date: p.createdAt, status: p.status === 'captured' ? 'paid' : p.status })),
    ].sort((a, b) => +new Date(b.date) - +new Date(a.date)),
    addOns: (addOns as any[]).map((a) => ({ id: String(a._id), name: a.packName, endsAt: a.expiresAt, amountMinor: a.amountMinor, totalMinor: a.totalMinor, status: a.expiresAt > now ? 'active' : 'expired' })),
    services: { available: false, note: 'Hosting, domains and marketing services are not sold from this workspace yet.' },
  };
}
