import mongoose, { Document, Schema } from 'mongoose';
import { MODULE_KEYS, ModuleKey, ModuleAvailability } from '../config/billingModules';
import { BILLING_CURRENCIES, BillingCurrency } from '../config/plans';

/**
 * A sellable product module (CRM, HR, Projects …) and its MONTHLY price.
 * Seeded from config/billingModules.ts (names only — no prices), then owned
 * by the SuperAdmin. Prices are GST-exclusive and VERSIONED like tier prices:
 * a change adds a row and deactivates the previous one for that currency.
 */
export interface IModulePrice {
  priceId: string;          // e.g. "crm_INR_v2"
  currency: BillingCurrency;
  amountMinor: number;      // per month, GST-exclusive
  version: number;
  isActive: boolean;
  createdAt: Date;
}

export interface IBillingModule extends Document {
  key: ModuleKey;
  name: string;
  description?: string;
  sortOrder: number;
  isActive: boolean;
  /** Platform-wide switch: false = the module is hidden and blocked for every workspace (default true). */
  platformEnabled?: boolean;
  availability: ModuleAvailability;
  /** Offer discount on this module's price, whole percent 0–95. The list price stays in `prices`. */
  discountPercent: number;
  /** Billing terms (months) this module is sold for: any of 1, 12, 24, 36. Unset = all four. A plan can only be bought for a term every chosen module allows. */
  allowedTerms?: number[];
  prices: IModulePrice[];
  createdAt: Date;
  updatedAt: Date;
}

const ModulePriceSchema = new Schema<IModulePrice>(
  {
    priceId:     { type: String, required: true },
    currency:    { type: String, enum: BILLING_CURRENCIES, required: true },
    amountMinor: { type: Number, required: true, min: 0 },
    version:     { type: Number, required: true, default: 1 },
    isActive:    { type: Boolean, default: true },
    createdAt:   { type: Date, default: () => new Date() },
  },
  { _id: false }
);

const BillingModuleSchema = new Schema<IBillingModule>(
  {
    key:          { type: String, enum: MODULE_KEYS, required: true, unique: true },
    name:         { type: String, required: true, trim: true },
    description:  { type: String, trim: true },
    sortOrder:    { type: Number, default: 0 },
    isActive:     { type: Boolean, default: true },
    platformEnabled: { type: Boolean, default: true },
    availability: { type: String, enum: ['live', 'coming_soon'], default: 'live' },
    discountPercent: { type: Number, default: 0, min: 0, max: 95 },
    allowedTerms: { type: [Number], default: undefined },
    prices:       { type: [ModulePriceSchema], default: [] },
  },
  { timestamps: true }
);

export default mongoose.model<IBillingModule>('BillingModule', BillingModuleSchema);
