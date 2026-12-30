import mongoose, { Document, Schema, Types } from 'mongoose';
import { GATEWAY_CODES, GatewayCode } from '../config/payments';

/**
 * Every payment ATTEMPT a workspace made to us (SaaS billing), with its status
 * (BILLING_V2_PLAN.md §7): pending, captured, failed, refunded, partially
 * refunded, disputed. Only `captured` rows (and their refunds) are money
 * received; failed attempts are kept so payment history shows them, and never
 * grant access. Unrelated to models/Payment.ts, which is a workspace's own
 * client paying them.
 *
 * Amounts are in minor units of `currency`. The GST split is computed by us
 * (services/payments/tax.ts) from the buyer's billing details at the time of
 * payment, never trusted from the gateway. `netAmount` (major units, tax
 * excluded) is what affiliate commission is calculated on.
 */
export const BILLING_PAYMENT_PURPOSES = ['subscription_charge', 'recurring_charge', 'prepaid_purchase', 'plan_change', 'renewal_paynow', 'credit_topup', 'extra_purchase', 'renewal_bundle', 'manual'] as const;
export type BillingPaymentPurpose = typeof BILLING_PAYMENT_PURPOSES[number];

export const BILLING_PAYMENT_STATUSES = ['pending', 'captured', 'failed', 'refunded', 'partially_refunded', 'disputed'] as const;
export type BillingPaymentStatus = typeof BILLING_PAYMENT_STATUSES[number];

export interface IBillingPayment extends Document {
  workspaceId: Types.ObjectId;
  gateway: GatewayCode;
  gatewayPaymentId: string;
  gatewaySubscriptionId?: string;
  gatewayOrderId?: string;
  gatewayInvoiceId?: string;

  purpose: BillingPaymentPurpose;
  status: BillingPaymentStatus;
  method?: string;
  failureCode?: string;
  failureReason?: string;
  attempt?: number;
  /** Set when the payment's effect (period, term, plan change) has been applied — inside the same transaction. */
  appliedAt?: Date;
  /** Captured, but the amount / currency / order didn't match what we expected — no access until a SuperAdmin reviews it. */
  needsReview?: boolean;
  reviewReason?: string;
  subscriptionId?: Types.ObjectId;
  paymentIntentId?: Types.ObjectId;
  planCode?: string;
  priceId?: string;
  periodStart?: Date;
  periodEnd?: Date;

  currency: string;
  amountMinor: number;      // gross, as received
  taxableMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  igstMinor: number;
  supplyType: 'intra' | 'inter' | 'export';
  netAmount: number;        // taxable, major units — affiliate commission base (already AFTER any coupon discount)
  /** Coupon discount on this payment, before GST (minor units). List price = taxableMinor + discountMinor. */
  discountMinor?: number;
  couponCode?: string;
  couponRedemptionId?: Types.ObjectId;
  inrEquivalentMinor?: number;
  fxRate?: number;

  // 1 for the workspace's first ever CAPTURED payment, 2 for the next … counted
  // across subscriptions so re-subscribing doesn't restart recurring-commission
  // counts. 0 for attempts that never captured.
  paymentIndex: number;
  paidAt?: Date;
  failedAt?: Date;

  refundedMinor: number;
  refunds: { refundId: string; amountMinor: number; at: Date; creditNoteId?: Types.ObjectId }[];
  disputed?: boolean;

  billingInvoiceId?: Types.ObjectId;
  legacy?: boolean;         // migrated from the Razorpay-only era — no KeywordsFly GST invoice is issued for it

  // Legacy (Razorpay-only era) — read by the migration only.
  razorpayPaymentId?: string;
  amountPaise?: number;
  refundedPaise?: number;

  createdAt: Date;
  updatedAt: Date;
}

const BillingPaymentSchema = new Schema<IBillingPayment>(
  {
    workspaceId:           { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    gateway:               { type: String, enum: GATEWAY_CODES, required: true },
    gatewayPaymentId:      { type: String, required: true },
    gatewaySubscriptionId: String,
    gatewayOrderId:        String,
    gatewayInvoiceId:      String,

    purpose:         { type: String, enum: BILLING_PAYMENT_PURPOSES, default: 'subscription_charge' },
    status:          { type: String, enum: BILLING_PAYMENT_STATUSES, default: 'captured' },
    method:          String,
    failureCode:     String,
    failureReason:   String,
    attempt:         Number,
    appliedAt:       Date,
    needsReview:     Boolean,
    reviewReason:    String,
    subscriptionId:  { type: Schema.Types.ObjectId, ref: 'Subscription' },
    paymentIntentId: { type: Schema.Types.ObjectId, ref: 'PaymentIntent' },
    planCode:        String,
    priceId:         String,
    periodStart:     Date,
    periodEnd:       Date,

    currency:     { type: String, default: 'INR' },
    amountMinor:  { type: Number, required: true },
    taxableMinor: { type: Number, default: 0 },
    cgstMinor:    { type: Number, default: 0 },
    sgstMinor:    { type: Number, default: 0 },
    igstMinor:    { type: Number, default: 0 },
    supplyType:   { type: String, enum: ['intra', 'inter', 'export'], default: 'intra' },
    netAmount:    { type: Number, default: 0 },
    discountMinor:      { type: Number, default: 0 },
    couponCode:         String,
    couponRedemptionId: { type: Schema.Types.ObjectId, ref: 'CouponRedemption' },
    inrEquivalentMinor: Number,
    fxRate:             Number,

    paymentIndex: { type: Number, default: 0 },
    paidAt:       Date,
    failedAt:     Date,

    refundedMinor: { type: Number, default: 0 },
    refunds: [{
      _id: false,
      refundId:     String,
      amountMinor:  Number,
      at:           Date,
      creditNoteId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice' },
    }],
    disputed: Boolean,

    billingInvoiceId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice' },
    legacy:           Boolean,

    razorpayPaymentId: String,
    amountPaise:       Number,
    refundedPaise:     Number,
  },
  { timestamps: true }
);

BillingPaymentSchema.index({ gateway: 1, gatewayPaymentId: 1 }, { unique: true });
BillingPaymentSchema.index({ workspaceId: 1, paidAt: -1 });
BillingPaymentSchema.index({ workspaceId: 1, createdAt: -1 });
BillingPaymentSchema.index({ status: 1, needsReview: 1 });

export default mongoose.model<IBillingPayment>('BillingPayment', BillingPaymentSchema);
