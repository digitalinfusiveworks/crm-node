import mongoose, { Document, Schema, Types } from 'mongoose';
import { BILLING_CURRENCIES, BillingCurrency, BILLING_TYPES, BillingType } from '../config/plans';

/**
 * A calculator configuration saved from the public "Build your plan" page
 * (BILLING_V3_PRICING.md §6) — seats, modules, usage tier, billing type /
 * term, currency and an optional coupon. Created WITHOUT login; the browser
 * gets a one-time `sessionToken` (only its SHA-256 is stored) that proves it
 * owns the configuration until a workspace claims it (at signup or after
 * login). Prices are never stored as truth here — the configuration is
 * re-priced on every read, and checkout prices it again.
 *
 *   draft → claimed (bound to a workspace) → checkout_started
 *   expiresAt: PricingSettings.configurationTtlDays after the last save
 *   (TTL index); cleared once a checkout starts, so the record survives
 *   for conversion reporting.
 */
export const CONFIGURATION_STATUSES = ['draft', 'claimed', 'checkout_started'] as const;
export type ConfigurationStatus = typeof CONFIGURATION_STATUSES[number];

export interface IPricingConfiguration extends Document {
  sessionTokenHash: string;
  status: ConfigurationStatus;
  currency: BillingCurrency;
  seats: number;
  modules: string[];
  tierCode: string;
  billingType: BillingType;
  termMonths: number;            // 1 for monthly
  couponCode?: string;
  /** The last price shown (display only — never charged from). */
  lastQuote?: { pricingVersion?: string; monthlyMinor: number; taxableMinor: number; taxMinor: number; totalMinor: number; discountMinor: number; gst: boolean } | null;
  workspaceId?: Types.ObjectId;
  claimedAt?: Date;
  checkoutStartedAt?: Date;
  subscriptionId?: Types.ObjectId;
  paymentIntentId?: Types.ObjectId;
  source?: { utmSource?: string; utmMedium?: string; utmCampaign?: string; referrer?: string; landingPath?: string };
  expiresAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const PricingConfigurationSchema = new Schema<IPricingConfiguration>(
  {
    sessionTokenHash: { type: String, required: true },
    status:           { type: String, enum: CONFIGURATION_STATUSES, default: 'draft' },
    currency:         { type: String, enum: BILLING_CURRENCIES, required: true },
    seats:            { type: Number, required: true, min: 1 },
    modules:          { type: [String], default: [] },
    tierCode:         { type: String, required: true },
    billingType:      { type: String, enum: BILLING_TYPES, default: 'recurring' },
    termMonths:       { type: Number, default: 1 },
    couponCode:       String,
    lastQuote:        { type: Schema.Types.Mixed, default: null },
    workspaceId:      { type: Schema.Types.ObjectId, ref: 'User', index: true },
    claimedAt:        Date,
    checkoutStartedAt: Date,
    subscriptionId:   { type: Schema.Types.ObjectId, ref: 'Subscription' },
    paymentIntentId:  { type: Schema.Types.ObjectId, ref: 'PaymentIntent' },
    source: {
      _id: false,
      utmSource: String, utmMedium: String, utmCampaign: String, referrer: String, landingPath: String,
    },
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true }
);

PricingConfigurationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
PricingConfigurationSchema.index({ status: 1, createdAt: -1 });

export default mongoose.model<IPricingConfiguration>('PricingConfiguration', PricingConfigurationSchema);
