/**
 * SuperAdmin coupon console (COUPONS_PLAN.md rev 2 — phases A2 + B).
 * Mounted under /api/superadmin/billing/coupons. Every write is audit-logged.
 *
 * Coupons are one-time: prepaid / monthly / both, once per workspace, percent or
 * fixed off the total before GST. The terms (code, type, value, currency,
 * appliesTo) freeze once any workspace has reserved or used the coupon.
 */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Coupon, { COUPON_SCOPES, ICoupon } from '../models/Coupon';
import CouponRedemption, { REDEMPTION_STATUSES } from '../models/CouponRedemption';
import BillingPayment from '../models/BillingPayment';
import { audit, superadminActor } from '../services/payments/billingSupport';
import { parseCouponInput, changedTermFields, couponState, couponLabel, normaliseCode, CouponState } from '../services/payments/couponRules';
import { releaseCoupon, couponInUse, recountCoupon, hasOpenOrder } from '../services/payments/couponService';
import { beginCsv, formatDate, timestampedFilename, EXPORT_ROW_CAP } from '../utils/csv';
import { sendBillingError } from './billing';

const actor = (req: Request) => superadminActor((req as any).userId);
const isId = (v: unknown) => mongoose.Types.ObjectId.isValid(String(v));
const STATES: CouponState[] = ['active', 'inactive', 'scheduled', 'expired', 'exhausted'];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Discount given + revenue received, per coupon and currency, from captured payments. */
async function moneyStats(couponIds: mongoose.Types.ObjectId[]) {
  if (!couponIds.length) return new Map<string, { currency: string; discountMinor: number; receivedMinor: number; payments: number }[]>();
  const rows = await CouponRedemption.aggregate([
    { $match: { couponId: { $in: couponIds }, status: 'redeemed' } },
    { $lookup: { from: BillingPayment.collection.name, localField: 'billingPaymentId', foreignField: '_id', as: 'pay' } },
    { $unwind: { path: '$pay', preserveNullAndEmptyArrays: true } },
    { $group: {
      _id: { couponId: '$couponId', currency: '$currency' },
      discountMinor: { $sum: '$discountMinor' },
      receivedMinor: { $sum: { $ifNull: ['$pay.amountMinor', 0] } },
      payments: { $sum: { $cond: [{ $ifNull: ['$pay._id', false] }, 1, 0] } },
    } },
  ]);
  const out = new Map<string, { currency: string; discountMinor: number; receivedMinor: number; payments: number }[]>();
  for (const r of rows) {
    const k = String(r._id.couponId);
    if (!out.has(k)) out.set(k, []);
    out.get(k)!.push({ currency: r._id.currency, discountMinor: r.discountMinor, receivedMinor: r.receivedMinor, payments: r.payments });
  }
  return out;
}

function present(c: any, stats?: { currency: string; discountMinor: number; receivedMinor: number; payments: number }[], now = new Date()) {
  const heldCount = c.heldCount || 0;
  return {
    ...c,
    heldCount,
    state: couponState({ ...c, heldCount }, now),
    label: couponLabel(c),
    remaining: c.maxRedemptions ? Math.max(0, c.maxRedemptions - c.redemptionCount - heldCount) : null,
    termsLocked: c.redemptionCount + heldCount > 0,
    totals: stats || [],
  };
}

// ─── list / detail ─────────────────────────────────────────────────────────

/** GET /coupons?q=&state=&appliesTo=&type=&page=&limit= */
export async function saListCoupons(req: Request, res: Response): Promise<void> {
  try {
    const now = new Date();
    const filter: Record<string, any> = {};
    const q = String(req.query.q || '').trim();
    if (q) filter.$or = [{ code: { $regex: escapeRegex(q.toUpperCase()) } }, { description: { $regex: escapeRegex(q), $options: 'i' } }];
    if (req.query.appliesTo && (COUPON_SCOPES as readonly string[]).includes(String(req.query.appliesTo))) filter.appliesTo = String(req.query.appliesTo);
    if (req.query.type && ['percent', 'fixed'].includes(String(req.query.type))) filter.type = String(req.query.type);
    const state = String(req.query.state || '');
    if (state && !STATES.includes(state as CouponState)) { res.status(400).json({ message: `state must be one of ${STATES.join(', ')}` }); return; }
    const capReached = { $expr: { $and: [{ $gt: ['$maxRedemptions', 0] }, { $gte: [{ $add: ['$redemptionCount', { $ifNull: ['$heldCount', 0] }] }, '$maxRedemptions'] }] } };
    const notExpired = { $or: [{ validUntil: null }, { validUntil: { $exists: false } }, { validUntil: { $gte: now } }] };
    const and: any[] = [];
    if (state === 'inactive') filter.isActive = false;
    if (state === 'expired') { filter.isActive = true; filter.validUntil = { $lt: now }; }
    if (state === 'exhausted') { filter.isActive = true; and.push(notExpired, capReached); }
    if (state === 'scheduled') { filter.isActive = true; filter.validFrom = { $gt: now }; and.push(notExpired, { $nor: [capReached] }); }
    if (state === 'active') {
      filter.isActive = true;
      and.push(notExpired, { $nor: [capReached] }, { $or: [{ validFrom: null }, { validFrom: { $exists: false } }, { validFrom: { $lte: now } }] });
    }
    if (and.length) filter.$and = and;

    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '25'), 10) || 25));
    const [items, total, counts] = await Promise.all([
      Coupon.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Coupon.countDocuments(filter),
      Coupon.aggregate([{ $group: { _id: null, all: { $sum: 1 }, inactive: { $sum: { $cond: ['$isActive', 0, 1] } } } }]),
    ]);
    const stats = await moneyStats(items.map((c) => c._id as mongoose.Types.ObjectId));
    res.json({
      coupons: items.map((c) => present(c, stats.get(String(c._id)), now)),
      total, page, limit, pages: Math.ceil(total / limit),
      summary: { all: counts[0]?.all || 0, inactive: counts[0]?.inactive || 0 },
    });
  } catch (err) { sendBillingError(res, err, 'sa/coupons'); }
}

/** GET /coupons/:id — coupon + counts by redemption status + money totals. */
export async function saGetCoupon(req: Request, res: Response): Promise<void> {
  try {
    if (!isId(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const c = await Coupon.findById(req.params.id).lean();
    if (!c) { res.status(404).json({ message: 'Coupon not found' }); return; }
    const [byStatus, stats] = await Promise.all([
      CouponRedemption.aggregate([{ $match: { couponId: c._id } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      moneyStats([c._id as mongoose.Types.ObjectId]),
    ]);
    const counts = Object.fromEntries(REDEMPTION_STATUSES.map((s) => [s, byStatus.find((r) => r._id === s)?.n || 0]));
    res.json({ coupon: present(c, stats.get(String(c._id))), counts });
  } catch (err) { sendBillingError(res, err, 'sa/coupon'); }
}

// ─── create / update / delete ──────────────────────────────────────────────

export async function saCreateCoupon(req: Request, res: Response): Promise<void> {
  try {
    const parsed = parseCouponInput(req.body, false);
    if (!parsed.ok) { res.status(400).json({ code: 'INVALID_COUPON', field: parsed.field, message: parsed.message }); return; }
    try {
      const { currency, ...rest } = parsed.fields;
      const c = await Coupon.create({ ...rest, ...(currency ? { currency } : {}), heldCount: 0, redemptionCount: 0, createdBy: actor(req) } as Record<string, unknown>);
      await audit({ actor: actor(req), action: 'coupon.created', targetType: 'Coupon', targetId: String(c._id), after: c.toObject() });
      res.status(201).json({ coupon: present(c.toObject()) });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) { res.status(409).json({ code: 'COUPON_EXISTS', field: 'code', message: 'A coupon with this code already exists' }); return; }
      throw err;
    }
  } catch (err) { sendBillingError(res, err, 'sa/coupon-create'); }
}

/**
 * PUT /coupons/:id — once any workspace has reserved or used the coupon, only
 * description, isActive, validFrom, validUntil and maxRedemptions may change.
 */
export async function saUpdateCoupon(req: Request, res: Response): Promise<void> {
  try {
    if (!isId(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const c = await Coupon.findById(req.params.id);
    if (!c) { res.status(404).json({ message: 'Coupon not found' }); return; }
    const parsed = parseCouponInput(req.body, true, c.toObject() as any);
    if (!parsed.ok) { res.status(400).json({ code: 'INVALID_COUPON', field: parsed.field, message: parsed.message }); return; }
    const fields = parsed.fields;

    const locked = changedTermFields(c.toObject(), fields);
    if (locked.length && (c.redemptionCount + (c.heldCount || 0) > 0 || await couponInUse(c._id))) {
      res.status(409).json({
        code: 'COUPON_TERMS_LOCKED', fields: locked,
        message: 'Workspaces have already reserved or used this coupon, so its code, discount and billing type can’t change. Create a new coupon instead.',
      });
      return;
    }
    if (fields.maxRedemptions) {
      const taken = c.redemptionCount + (c.heldCount || 0);
      if (fields.maxRedemptions < taken) {
        res.status(400).json({ code: 'INVALID_COUPON', field: 'maxRedemptions', message: `Usage limit can’t be below the ${taken} use${taken === 1 ? '' : 's'} already taken` });
        return;
      }
    }
    const before = c.toObject();
    c.set(fields);
    try {
      await c.save();
    } catch (err) {
      if ((err as { code?: number }).code === 11000) { res.status(409).json({ code: 'COUPON_EXISTS', field: 'code', message: 'A coupon with this code already exists' }); return; }
      throw err;
    }
    await audit({ actor: actor(req), action: 'coupon.updated', targetType: 'Coupon', targetId: String(c._id), before, after: c.toObject() });
    res.json({ coupon: present(c.toObject()) });
  } catch (err) { sendBillingError(res, err, 'sa/coupon-update'); }
}

/** DELETE /coupons/:id — only a coupon nobody ever reserved. Otherwise deactivate it. */
export async function saDeleteCoupon(req: Request, res: Response): Promise<void> {
  try {
    if (!isId(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const c = await Coupon.findById(req.params.id);
    if (!c) { res.status(404).json({ message: 'Coupon not found' }); return; }
    if (c.redemptionCount > 0 || (c.heldCount || 0) > 0 || await CouponRedemption.exists({ couponId: c._id })) {
      res.status(409).json({ code: 'COUPON_HAS_HISTORY', message: 'This coupon has been used, so it can’t be deleted — deactivate it instead.' });
      return;
    }
    await c.deleteOne();
    await audit({ actor: actor(req), action: 'coupon.deleted', targetType: 'Coupon', targetId: String(c._id), before: c.toObject() });
    res.json({ deleted: true });
  } catch (err) { sendBillingError(res, err, 'sa/coupon-delete'); }
}

// ─── redemptions ───────────────────────────────────────────────────────────

/** GET /coupons/:id/redemptions?status=&page=&limit=&format=csv */
export async function saCouponRedemptions(req: Request, res: Response): Promise<void> {
  try {
    if (!isId(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const coupon = await Coupon.findById(req.params.id).select('code').lean<ICoupon>();
    if (!coupon) { res.status(404).json({ message: 'Coupon not found' }); return; }
    const filter: Record<string, any> = { couponId: coupon._id };
    const status = String(req.query.status || '');
    if (status) {
      if (!(REDEMPTION_STATUSES as readonly string[]).includes(status)) { res.status(400).json({ message: `status must be one of ${REDEMPTION_STATUSES.join(', ')}` }); return; }
      filter.status = status;
    }
    const populate = [
      { path: 'workspaceId', select: 'name email company.name' },
      { path: 'billingPaymentId', select: 'amountMinor taxableMinor discountMinor currency paidAt gateway status billingInvoiceId' },
    ];

    if (req.query.format === 'csv') {
      const write = beginCsv(res, {
        filename: timestampedFilename(`coupon-${coupon.code}-redemptions`),
        headers: ['Workspace', 'Owner email', 'Status', 'Billing type', 'Currency', 'Discount', 'Amount received (incl. GST)', 'Reserved at', 'Redeemed at', 'Released at', 'Release reason'],
      });
      const cursor = CouponRedemption.find(filter).sort({ createdAt: -1 }).limit(EXPORT_ROW_CAP).populate(populate).lean().cursor();
      for await (const r of cursor as any) {
        const ws = r.workspaceId || {};
        const pay = r.billingPaymentId || {};
        write([
          ws.company?.name || ws.name || '', ws.email || '', r.status, r.billingType, r.currency,
          (r.discountMinor || 0) / 100, pay.amountMinor !== undefined ? pay.amountMinor / 100 : '',
          formatDate(r.createdAt), formatDate(r.redeemedAt), formatDate(r.releasedAt), r.releaseReason || '',
        ]);
      }
      await audit({ actor: actor(req), action: 'coupon.redemptions_exported', targetType: 'Coupon', targetId: String(coupon._id), after: { status: status || 'all' } });
      res.end();
      return;
    }

    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '25'), 10) || 25));
    const [items, total] = await Promise.all([
      CouponRedemption.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate(populate).lean(),
      CouponRedemption.countDocuments(filter),
    ]);
    res.json({ items, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (err) { sendBillingError(res, err, 'sa/coupon-redemptions'); }
}

/**
 * POST /coupons/redemptions/:redemptionId/release — give a stuck reservation back
 * (abandoned checkout, support case). Only `reserved` rows; a used coupon stays used.
 * A monthly plan still waiting for its first charge loses the discount.
 */
export async function saReleaseRedemption(req: Request, res: Response): Promise<void> {
  try {
    if (!isId(req.params.redemptionId)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const r = await CouponRedemption.findById(req.params.redemptionId);
    if (!r) { res.status(404).json({ message: 'Redemption not found' }); return; }
    if (r.status !== 'reserved') { res.status(409).json({ code: 'NOT_RESERVED', message: `Only a reserved use can be released (this one is ${r.status})` }); return; }
    // An order still open at the gateway keeps its hold: the customer may be paying right now.
    if (await hasOpenOrder(r)) {
      res.status(409).json({ code: 'CHECKOUT_OPEN', message: 'This use belongs to a payment that is still open at the payment gateway, so it can’t be released yet. Try again once the checkout has expired or been paid.' });
      return;
    }
    const note = String(req.body?.reason || '').trim().slice(0, 200);
    const released = await releaseCoupon(r._id, `${actor(req)}${note ? `: ${note}` : ''}`);
    if (!released) { res.status(409).json({ code: 'NOT_RESERVED', message: 'This use was redeemed or released a moment ago' }); return; }
    if (r.subscriptionId) {
      // The plan must not still discount its first charge.
      const Subscription = (await import('../models/Subscription')).default;
      await Subscription.updateOne({ _id: r.subscriptionId, couponRedemptionId: r._id, couponPending: true }, { $set: { couponPending: false } });
    }
    await audit({ workspaceId: r.workspaceId, actor: actor(req), action: 'coupon.reservation_released', targetType: 'CouponRedemption', targetId: String(r._id), note: note || undefined });
    res.json({ released: true });
  } catch (err) { sendBillingError(res, err, 'sa/coupon-release'); }
}

/** POST /coupons/:id/recount — rebuild held / used counters from the redemption rows. */
export async function saRecountCoupon(req: Request, res: Response): Promise<void> {
  try {
    if (!isId(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    if (!await Coupon.exists({ _id: req.params.id })) { res.status(404).json({ message: 'Coupon not found' }); return; }
    const counts = await recountCoupon(String(req.params.id));
    await audit({ actor: actor(req), action: 'coupon.recounted', targetType: 'Coupon', targetId: String(req.params.id), after: counts });
    res.json(counts);
  } catch (err) { sendBillingError(res, err, 'sa/coupon-recount'); }
}

/** GET /coupons/check-code?code= — is this code free? (for the create form) */
export async function saCheckCouponCode(req: Request, res: Response): Promise<void> {
  try {
    const code = normaliseCode(req.query.code);
    res.json({ code, available: !!code && !(await Coupon.exists({ code })) });
  } catch (err) { sendBillingError(res, err, 'sa/coupon-check'); }
}
