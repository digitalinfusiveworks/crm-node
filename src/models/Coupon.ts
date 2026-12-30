import mongoose, { Document, Schema } from 'mongoose';
import { BILLING_CURRENCIES, BillingCurrency } from '../config/plans';

/**
 * A discount code (BILLING_V2_PLAN.md decision 4), SuperAdmin-managed.
 *
 *   appliesTo  prepaid | monthly | both
 *   type       percent (1–100) | fixed (minor units of `currency`)
 *
 * A workspace can use a given coupon ONCE (CouponRedemption, unique per
 * coupon + workspace). On prepaid it discounts that purchase's total; on
 * monthly it discounts ONE charge — the first paid month. The discount comes
 * off the total before GST.
 */
export const COUPON_SCOPES = ['prepaid', 'monthly', 'both'] as const;
export type CouponScope = typeof COUPON_SCOPES[number];

export interface ICoupon extends Document {
  code: string;                 // stored upper-case
  description?: string;
  type: 'percent' | 'fixed';
  value: number;                // percent, or minor units for fixed
  currency?: BillingCurrency;   // required for fixed
  appliesTo: CouponScope;
  isActive: boolean;
  validFrom?: Date;
  validUntil?: Date;
  maxRedemptions?: number | null;   // across all workspaces; null = unlimited
  /** F13: the most this coupon ever takes off one purchase (minor units). null = no cap. */
  maxDiscountMinor?: number | null;
  /** F13: billing terms it may be used on (1 = monthly, 12 / 24 / 36 = prepaid). Empty = every term. */
  allowedTerms?: number[];
  redemptionCount: number;          // uses that ended in a captured payment (or a fully discounted month)
  /**
   * Uses held by live checkouts / monthly plans waiting for their first charge.
   * Taken atomically at reserve time against `maxRedemptions`, so the last use
   * can't be sold twice — the loser is refused BEFORE paying (COUPONS_PLAN.md A3).
   */
  heldCount: number;
  createdBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const CouponSchema = new Schema<ICoupon>(
  {
    code:            { type: String, required: true, unique: true, uppercase: true, trim: true },
    description:     { type: String, trim: true },
    type:            { type: String, enum: ['percent', 'fixed'], required: true },
    value:           { type: Number, required: true, min: 1 },
    currency:        { type: String, enum: BILLING_CURRENCIES },
    appliesTo:       { type: String, enum: COUPON_SCOPES, default: 'both' },
    isActive:        { type: Boolean, default: true },
    validFrom:       Date,
    validUntil:      Date,
    maxRedemptions:  { type: Number, default: null, min: 1 },
    maxDiscountMinor: { type: Number, default: null, min: 1 },
    allowedTerms:    { type: [Number], default: [] },
    redemptionCount: { type: Number, default: 0 },
    heldCount:       { type: Number, default: 0, min: 0 },
    createdBy:       String,
  },
  { timestamps: true }
);

CouponSchema.index({ isActive: 1, validUntil: 1 });

/** Fields that decide the discount. Frozen once any workspace has reserved or used the coupon (A2). */
export const COUPON_TERM_FIELDS = ['code', 'type', 'value', 'currency', 'appliesTo', 'maxDiscountMinor', 'allowedTerms'] as const;

export default mongoose.model<ICoupon>('Coupon', CouponSchema);
