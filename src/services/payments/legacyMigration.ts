/**
 * One-time move from the Razorpay-only "Premium" billing (#64) to the
 * multi-gateway model. Idempotent — safe to run on every boot; it only
 * touches documents that don't have a `gateway` field yet.
 *
 * - Subscription: razorpay* fields → gateway fields; Razorpay status → ours.
 *   "Premium" maps to LEGACY_PREMIUM_PLAN_CODE (default 'growth') at the
 *   price the customer actually pays (grandfathered — no priceId).
 * - BillingPayment: razorpayPaymentId / amountPaise → gateway fields. Marked
 *   `legacy` so no new KeywordsFly GST invoice is issued for old payments.
 * - User.billing.plan 'premium' → the mapped tier (via refreshBillingCache).
 * - Drops the old single-field unique indexes (razorpaySubscriptionId_1,
 *   razorpayPaymentId_1) — documents without those fields would collide on
 *   null — then syncs the new indexes.
 *
 * Run manually with `npx ts-node scripts/migrate-billing-v2.ts [--dry-run]`.
 */
import mongoose from 'mongoose';
import Subscription from '../../models/Subscription';
import BillingPayment from '../../models/BillingPayment';
import User from '../../models/User';
import { isPlanTier, PlanTier } from '../../config/plans';
import { graceDays } from '../../config/payments';
import { splitGross } from './tax';
import { refreshBillingCache } from './billingSupport';

const DAY = 86_400_000;

function legacyPlanCode(): PlanTier {
  const v = process.env.LEGACY_PREMIUM_PLAN_CODE;
  return isPlanTier(v) && v !== 'free' ? v : 'growth';
}

async function dropIndexIfExists(collection: any, name: string, dryRun: boolean, log: string[]): Promise<void> {
  try {
    const indexes: Array<{ name: string }> = await collection.indexes();
    if (indexes.some((i) => i.name === name)) {
      log.push(`drop index ${collection.collectionName}.${name}`);
      if (!dryRun) await collection.dropIndex(name);
    }
  } catch (err: any) {
    if (err?.codeName !== 'NamespaceNotFound') throw err;
  }
}

/**
 * Billing v2 schema catch-up (idempotent): v1 rows written before payment
 * statuses, invoice statuses and the normalised webhook queue existed.
 * Also drops raw webhook bodies v1 kept — they can hold customer details.
 */
export async function migrateBillingV2Schema(opts: { dryRun?: boolean } = {}): Promise<string[]> {
  const log: string[] = [];
  const dryRun = !!opts.dryRun;
  const PaymentWebhookEvent = (await import('../../models/PaymentWebhookEvent')).default;
  const BillingInvoice = (await import('../../models/BillingInvoice')).default;
  const steps: Array<[string, any, any, any]> = [
    ['payments without status (captured)', BillingPayment.collection, { status: { $exists: false }, $expr: { $lt: [{ $ifNull: ['$refundedMinor', 0] }, '$amountMinor'] } }, [{ $set: { status: { $cond: [{ $gt: [{ $ifNull: ['$refundedMinor', 0] }, 0] }, 'partially_refunded', 'captured'] }, appliedAt: { $ifNull: ['$paidAt', '$createdAt'] } } }]],
    ['payments without status (refunded)', BillingPayment.collection, { status: { $exists: false } }, [{ $set: { status: 'refunded', appliedAt: { $ifNull: ['$paidAt', '$createdAt'] } } }]],
    ['invoices without status', BillingInvoice.collection, { status: { $exists: false } }, { $set: { status: 'issued' } }],
    ['raw webhook bodies', PaymentWebhookEvent.collection, { $or: [{ rawBody: { $exists: true } }, { headers: { $exists: true } }] }, { $unset: { rawBody: 1, headers: 1 } }],
    ['v1 webhook rows', PaymentWebhookEvent.collection, { normalized: { $exists: false } }, { $set: { normalized: [], status: 'processed' } }],
  ];
  for (const [label, coll, filter, update] of steps) {
    const count = await coll.countDocuments(filter);
    if (!count) continue;
    log.push(`[billing-migration] ${dryRun ? 'would update' : 'updated'} ${count} ${label}`);
    if (!dryRun) await coll.updateMany(filter, update);
  }
  return log;
}

/**
 * Pricing v3 catch-up (idempotent): module 'hr' → 'hrms' and 'ai' removed on
 * stored subscriptions; the new Base tier ordered before the paid tiers; the
 * PricingSettings document created. (BillingModule rows are renamed by
 * catalogService.seedModules().) v2 subscriptions keep their v2 snapshot —
 * they have no seat block and are billed exactly as before until changed or
 * repriced.
 */
export async function migratePricingV3(opts: { dryRun?: boolean } = {}): Promise<string[]> {
  const log: string[] = [];
  const dryRun = !!opts.dryRun;
  const c = Subscription.collection;
  const steps: Array<[string, any, any, any?]> = [
    ['subscription modules hr → hrms', { modules: 'hr' }, { $set: { 'modules.$[m]': 'hrms' } }, { arrayFilters: [{ m: 'hr' }] }],
    ['subscription modules without ai', { modules: 'ai' }, { $pull: { modules: 'ai' } }],
    ['snapshot modules hr → hrms', { 'priceSnapshot.modules.key': 'hr' }, { $set: { 'priceSnapshot.modules.$[x].key': 'hrms' } }, { arrayFilters: [{ 'x.key': 'hr' }] }],
    ['pending-change modules hr → hrms', { 'pendingChange.modules': 'hr' }, { $set: { 'pendingChange.modules.$[m]': 'hrms' } }, { arrayFilters: [{ m: 'hr' }] }],
    ['pending-change snapshot hr → hrms', { 'pendingChange.snapshot.modules.key': 'hr' }, { $set: { 'pendingChange.snapshot.modules.$[x].key': 'hrms' } }, { arrayFilters: [{ 'x.key': 'hr' }] }],
  ];
  for (const [label, filter, update, options] of steps) {
    const count = await c.countDocuments(filter);
    if (!count) continue;
    log.push(`[pricing-v3] ${dryRun ? 'would update' : 'updated'} ${count} ${label}`);
    if (!dryRun) await c.updateMany(filter, update, options);
  }
  // The Base tier sorts before every paid tier (tier rank decides upgrade vs downgrade).
  const Plan = (await import('../../models/Plan')).default;
  const base = await Plan.collection.findOne({ code: 'base' });
  const starter = await Plan.collection.findOne({ code: 'starter' });
  if (base && starter && Number(starter.sortOrder) <= Number(base.sortOrder)) {
    const shift = Number(base.sortOrder) - Number(starter.sortOrder) + 1;
    log.push(`[pricing-v3] ${dryRun ? 'would move' : 'moved'} paid tiers after Base in sort order (+${shift})`);
    if (!dryRun) await Plan.collection.updateMany({ code: { $in: ['starter', 'growth', 'business', 'enterprise'] } }, { $inc: { sortOrder: shift } });
  }
  // v2 tier prices INCLUDED seats; under v3 a tier price is a flat add-on on top of seats + modules,
  // so the old ones are retired ONCE (the SuperAdmin sets v3 tier prices). Subscriptions keep their snapshots.
  if (!dryRun) {
    const { getPricingSettings, invalidatePricingSettings } = await import('./pricingSettings');
    const settings = await getPricingSettings(true);
    if (!settings.v2TierPricesRetiredAt) {
      const r = await Plan.collection.updateMany(
        { code: { $in: ['starter', 'growth', 'business'] }, prices: { $elemMatch: { isActive: true } } },
        { $set: { 'prices.$[p].isActive': false } },
        { arrayFilters: [{ 'p.isActive': true }] }
      );
      const PricingSettings = (await import('../../models/PricingSettings')).default;
      await PricingSettings.updateOne({ key: 'global', v2TierPricesRetiredAt: { $exists: false } }, { $set: { v2TierPricesRetiredAt: new Date() } });
      invalidatePricingSettings();
      const { invalidatePlanCache } = await import('../entitlementService');
      invalidatePlanCache();
      if (r.modifiedCount) log.push(`[pricing-v3] retired the v2 (seat-inclusive) prices of ${r.modifiedCount} usage tier(s) — set v3 tier prices in SuperAdmin → Billing`);
    }
  } else {
    log.push('[pricing-v3] would retire v2 tier prices (once) and create PricingSettings');
  }
  return log;
}

export async function migrateLegacyBilling(opts: { dryRun?: boolean } = {}): Promise<string[]> {
  const dryRun = !!opts.dryRun;
  const log: string[] = [];
  const now = new Date();
  const planCode = legacyPlanCode();

  await dropIndexIfExists(Subscription.collection, 'razorpaySubscriptionId_1', dryRun, log);
  await dropIndexIfExists(BillingPayment.collection, 'razorpayPaymentId_1', dryRun, log);

  // ── payments first (subscriptions read amounts from them) ──
  const oldPayments = await BillingPayment.collection.find({ gateway: { $exists: false }, razorpayPaymentId: { $exists: true } }).toArray();
  for (const p of oldPayments) {
    const gross = Number(p.amountPaise || 0);
    const split = splitGross(gross, 'inter');
    const set = {
      gateway: 'razorpay',
      gatewayPaymentId: p.razorpayPaymentId,
      gatewaySubscriptionId: p.razorpaySubscriptionId,
      gatewayInvoiceId: p.razorpayInvoiceId,
      purpose: 'subscription_charge',
      planCode: p.planKey ? planCode : undefined,
      amountMinor: gross,
      taxableMinor: p.netAmount ? Math.round(p.netAmount * 100) : split.taxableMinor,
      igstMinor: p.netAmount ? gross - Math.round(p.netAmount * 100) : split.igstMinor,
      cgstMinor: 0,
      sgstMinor: 0,
      supplyType: 'inter',
      refundedMinor: Number(p.refundedPaise || 0),
      refunds: (p.refunds || []).map((r: any) => ({ refundId: r.refundId, amountMinor: r.amountPaise ?? r.amountMinor ?? 0, at: r.at })),
      status: Number(p.refundedPaise || 0) >= gross && gross > 0 ? 'refunded' : Number(p.refundedPaise || 0) > 0 ? 'partially_refunded' : 'captured',
      appliedAt: p.paidAt || now,
      legacy: true,
    };
    log.push(`payment ${p._id} → razorpay ${p.razorpayPaymentId}`);
    if (!dryRun) await BillingPayment.collection.updateOne({ _id: p._id }, { $set: set });
  }

  // ── subscriptions ──
  const oldSubs = await Subscription.collection.find({ gateway: { $exists: false } }).sort({ createdAt: 1 }).toArray();
  const touched = new Set<string>();
  for (const s of oldSubs) {
    const raw = String(s.status || 'created');
    const end: Date | undefined = s.currentEnd || undefined;
    const interval = String(s.planKey || '').includes('year') ? 'year' : 'month';
    const lastPay = await BillingPayment.collection.find({ razorpaySubscriptionId: s.razorpaySubscriptionId }).sort({ paidAt: -1 }).limit(1).toArray();
    const totalMinor = Number(lastPay[0]?.amountPaise || 0);
    const split = splitGross(totalMinor, 'inter');

    let status: string;
    const extra: Record<string, unknown> = {};
    switch (raw) {
      case 'authenticated':
      case 'active':
        status = 'active';
        break;
      case 'pending':
      case 'halted':
      case 'paused':
        status = 'past_due';
        extra.pastDueSince = now;
        extra.graceEndsAt = new Date(now.getTime() + graceDays() * DAY);
        if (raw !== 'pending') { extra.renewalMode = 'manual'; extra.mandateReauthRequired = true; }
        break;
      case 'created':
        status = (s.createdAt && now.getTime() - new Date(s.createdAt).getTime() < 2 * DAY) ? 'incomplete' : 'cancelled';
        break;
      default: // cancelled / completed / expired
        if (end && end.getTime() > now.getTime()) { status = 'active'; extra.cancelAtPeriodEnd = true; }
        else { status = 'cancelled'; extra.endedAt = s.endedAt || now; }
    }
    if (s.cancelAtCycleEnd && status === 'active') extra.cancelAtPeriodEnd = true;

    const set = {
      planCode,
      interval,
      currency: 'INR',
      amountMinor: split.taxableMinor,
      taxMinor: split.taxMinor,
      totalMinor,
      gateway: 'razorpay',
      gatewaySubscriptionId: s.razorpaySubscriptionId,
      gatewayPlanId: s.razorpayPlanId,
      gatewayStatus: raw,
      checkoutUrl: s.shortUrl,
      status,
      currentPeriodStart: s.currentStart,
      currentPeriodEnd: end,
      cancelAtPeriodEnd: false,
      renewalMode: 'auto',
      mandateReauthRequired: false,
      remindersSent: [],
      paidCount: Number(s.paidCount || 0),
      ...extra,
    };
    log.push(`subscription ${s._id} (${raw}) → ${status} on ${planCode}`);
    if (!dryRun) {
      try {
        await Subscription.collection.updateOne(
          { _id: s._id },
          { $set: set, $push: { history: { at: now, from: raw, to: status, reason: 'migrated_from_premium', actor: 'system' } } as any }
        );
      } catch (err: any) {
        // Two live rows for one workspace — keep the newest live, end this one.
        await Subscription.collection.updateOne({ _id: s._id }, { $set: { ...set, status: 'cancelled', endedAt: now } });
        log.push(`  ↳ conflict, ended (${err?.code})`);
      }
    }
    touched.add(String(s.workspaceId));
  }

  // Users still on the old 'premium' tier label with no subscription doc.
  const premiumUsers = await User.collection.find({ 'billing.plan': 'premium' }).project({ _id: 1 }).toArray();
  for (const u of premiumUsers) touched.add(String(u._id));

  if (!dryRun) {
    if (oldPayments.length || oldSubs.length) {
      await Subscription.syncIndexes();
      await BillingPayment.syncIndexes();
    }
    for (const ws of touched) {
      await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(ws) }, { $unset: { 'billing.planKey': 1, 'billing.cancelAtCycleEnd': 1 } });
      await refreshBillingCache(ws).catch((err) => log.push(`  ↳ cache refresh failed for ${ws}: ${err.message}`));
    }
  }
  if (log.length) log.unshift(`[billing-migration] ${dryRun ? 'DRY RUN — ' : ''}legacy Premium → ${planCode}`);
  log.push(...await migrateBillingV2Schema({ dryRun }));
  log.push(...await migratePricingV3({ dryRun }));
  return log;
}
