import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * One workspace's use of one coupon. `reserved` at checkout, `redeemed` when
 * the discounted payment is captured, `released` if the checkout is abandoned
 * (so the workspace can try again). The partial unique index makes "once per
 * workspace" a database guarantee, not an app-level check.
 */
export const REDEMPTION_STATUSES = ['reserved', 'redeemed', 'released'] as const;
export type RedemptionStatus = typeof REDEMPTION_STATUSES[number];

export interface ICouponRedemption extends Document {
  couponId: Types.ObjectId;
  code: string;
  workspaceId: Types.ObjectId;
  billingType: 'recurring' | 'prepaid';
  discountMinor: number;
  currency: string;
  status: RedemptionStatus;
  subscriptionId?: Types.ObjectId;
  paymentIntentId?: Types.ObjectId;
  billingPaymentId?: Types.ObjectId;
  redeemedAt?: Date;
  releasedAt?: Date;
  /** Why it was released: checkout_abandoned, checkout_failed, stale, superadmin:<id> … */
  releaseReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const CouponRedemptionSchema = new Schema<ICouponRedemption>(
  {
    couponId:         { type: Schema.Types.ObjectId, ref: 'Coupon', required: true },
    code:             { type: String, required: true },
    workspaceId:      { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    billingType:      { type: String, enum: ['recurring', 'prepaid'], required: true },
    discountMinor:    { type: Number, required: true, min: 0 },
    currency:         { type: String, required: true },
    status:           { type: String, enum: REDEMPTION_STATUSES, default: 'reserved' },
    subscriptionId:   { type: Schema.Types.ObjectId, ref: 'Subscription' },
    paymentIntentId:  { type: Schema.Types.ObjectId, ref: 'PaymentIntent' },
    billingPaymentId: { type: Schema.Types.ObjectId, ref: 'BillingPayment' },
    redeemedAt:       Date,
    releasedAt:       Date,
    releaseReason:    String,
  },
  { timestamps: true }
);

CouponRedemptionSchema.index(
  { couponId: 1, workspaceId: 1 },
  { name: 'coupon_once_per_workspace', unique: true, partialFilterExpression: { status: { $in: ['reserved', 'redeemed'] } } }
);
CouponRedemptionSchema.index({ status: 1, createdAt: 1 });
CouponRedemptionSchema.index({ couponId: 1, status: 1, createdAt: -1 });

export default mongoose.model<ICouponRedemption>('CouponRedemption', CouponRedemptionSchema);
