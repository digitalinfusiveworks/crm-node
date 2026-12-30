import mongoose, { Document, Schema } from 'mongoose';
import { ADDON_RESOURCES, AddOnResource } from '../config/addOns';
import { BILLING_CURRENCIES, BillingCurrency } from '../config/plans';

/**
 * SuperAdmin-owned pricing of one usage add-on resource (emails, AI credits, storage, WhatsApp).
 * Missing row = not on sale. Quantities are in the display unit (a count, or GB for storage).
 *
 *   unitPrices     the price of ONE unit per currency, in major units (₹0.50 per email), GST-exclusive.
 *   discounts      quantity ranges with a discount %: { fromQty: 1, toQty: 1000, percent: 5 },
 *                  { fromQty: 1000, toQty: 2000, percent: 10 } … `toQty` empty = "and above".
 *                  A quantity on a shared boundary falls into the higher range.
 *   gstApplicable  GST is added on top for customers who owe it (India); off = this add-on is sold without GST.
 */
export interface IAddOnUnitPrice { currency: BillingCurrency; unitPrice: number }
export interface IAddOnDiscount { fromQty: number; toQty?: number | null; percent: number }
/** Older shape (price per 1,000 / GB with volume tiers) — only read, to carry old prices over. */
export interface ILegacyTier { fromQty: number; unitPriceMinor: number }

export interface IAddOnPricing extends Document {
  resource: AddOnResource;
  isActive: boolean;
  gstApplicable: boolean;
  /** SuperAdmin override of ADDON_DEFS[resource].carriesOver (emails only). Unset = the default. */
  carriesOver?: boolean;
  /** Terms (months) this add-on is sold for: any of 1, 12, 24, 36. Unset = all four. Not used for emails that carry over. */
  allowedTerms?: number[];
  minQty?: number;
  maxQty?: number;
  stepQty?: number;
  unitPrices: IAddOnUnitPrice[];
  discounts: IAddOnDiscount[];
  prices?: Array<{ currency: BillingCurrency; tiers: ILegacyTier[] }>;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const UnitPriceSchema = new Schema<IAddOnUnitPrice>(
  { currency: { type: String, enum: BILLING_CURRENCIES, required: true }, unitPrice: { type: Number, required: true, min: 0.0001 } },
  { _id: false },
);
const DiscountSchema = new Schema<IAddOnDiscount>(
  { fromQty: { type: Number, required: true, min: 1 }, toQty: { type: Number, default: null }, percent: { type: Number, required: true, min: 0, max: 95 } },
  { _id: false },
);
const LegacyTierSchema = new Schema({ fromQty: Number, unitPriceMinor: Number }, { _id: false });

const AddOnPricingSchema = new Schema<IAddOnPricing>(
  {
    resource:      { type: String, enum: ADDON_RESOURCES, required: true, unique: true },
    isActive:      { type: Boolean, default: false },
    gstApplicable: { type: Boolean, default: true },
    carriesOver:   { type: Boolean },
    allowedTerms:  { type: [Number], default: undefined },
    minQty:        { type: Number, min: 1 },
    maxQty:        { type: Number, min: 1 },
    stepQty:       { type: Number, min: 1 },
    unitPrices:    { type: [UnitPriceSchema], default: [] },
    discounts:     { type: [DiscountSchema], default: [] },
    prices:        { type: [new Schema({ currency: String, tiers: [LegacyTierSchema] }, { _id: false })], default: undefined },
    updatedBy:     String,
  },
  { timestamps: true },
);

export default mongoose.model<IAddOnPricing>('AddOnPricing', AddOnPricingSchema);
