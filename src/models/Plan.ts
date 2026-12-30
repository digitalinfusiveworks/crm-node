import mongoose, { Document, Schema } from 'mongoose';
import {
  PLAN_TIERS, PlanTier, BILLING_INTERVALS, BillingInterval, BILLING_CURRENCIES, BillingCurrency, PlanLimitsDoc,
} from '../config/plans';

/**
 * A sellable tier. Seeded from config/plans.ts on boot (only plans that don't
 * exist yet), then owned by the SuperAdmin.
 *
 * Prices are the tier's own MONTHLY price (billing v2: interval 'month'),
 * GST-exclusive and VERSIONED: changing a price adds a new row and
 * deactivates the old one. Only the SuperAdmin changes them. A subscription
 * keeps the price it bought in its priceSnapshot until the SuperAdmin moves
 * it to current prices. 'year' rows only exist on legacy (v1) data.
 */
export interface IPlanPrice {
  priceId: string;                 // stable id, e.g. "growth_month_INR_v1"
  interval: BillingInterval;
  currency: BillingCurrency;
  amountMinor: number;
  version: number;
  isActive: boolean;
  createdAt: Date;
}

export interface IPlan extends Document {
  code: PlanTier;
  name: string;
  description?: string;
  sortOrder: number;
  isPublic: boolean;
  /** Offer discount on this tier's price, whole percent 0–95. Set by the SuperAdmin; the list price stays in `prices`. */
  discountPercent: number;
  trialDays: number;
  limits: PlanLimitsDoc;
  features: string[];
  prices: IPlanPrice[];
  createdAt: Date;
  updatedAt: Date;
}

const limitField = { type: Number, default: null, min: 0 };

const PlanPriceSchema = new Schema<IPlanPrice>(
  {
    priceId:     { type: String, required: true },
    interval:    { type: String, enum: BILLING_INTERVALS, required: true },
    currency:    { type: String, enum: BILLING_CURRENCIES, required: true },
    amountMinor: { type: Number, required: true, min: 0 },
    version:     { type: Number, required: true, default: 1 },
    isActive:    { type: Boolean, default: true },
    createdAt:   { type: Date, default: () => new Date() },
  },
  { _id: false }
);

const PlanSchema = new Schema<IPlan>(
  {
    code:        { type: String, required: true, unique: true, trim: true, lowercase: true },
    name:        { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    sortOrder:   { type: Number, default: 0 },
    isPublic:    { type: Boolean, default: true },
    discountPercent: { type: Number, default: 0, min: 0, max: 95 },
    trialDays:   { type: Number, default: 30, min: 0, max: 365 },
    limits: {
      seats:            limitField,
      storageBytes:     limitField,
      emailCredits:     limitField,
      whatsappCredits:  limitField,
      aiCredits:        limitField,
      maxProjects:      limitField,
      maxActiveTasks:   limitField,
      maxDealPipelines: limitField,
      maxForms:         limitField,
      timeTracking:     { type: Boolean, default: false },
      exportEnabled:    { type: Boolean, default: false },
    },
    features: { type: [String], default: [] },
    prices:   { type: [PlanPriceSchema], default: [] },
  },
  { timestamps: true }
);

PlanSchema.index({ 'prices.priceId': 1 });

export default mongoose.model<IPlan>('Plan', PlanSchema);
