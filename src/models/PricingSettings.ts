import mongoose, { Document, Schema } from 'mongoose';
import { BILLING_CURRENCIES, BillingCurrency } from '../config/plans';

/**
 * Platform-wide pricing settings (BILLING_V3_PRICING.md §3) — ONE document,
 * key 'global', owned by the SuperAdmin:
 *
 *   seatPrices        the per-seat MONTHLY price, GST-exclusive, VERSIONED per
 *                     currency like tier and module prices (a change adds a row
 *                     and deactivates the previous one)
 *   minSeats/maxSeats what the calculator and checkout accept; above maxSeats
 *                     the customer is sent to "Talk to sales"
 *   configurationTtlDays  how long a saved calculator configuration lives
 *   pricingVersion    'YYYY.MM.N' — bumped on EVERY price change (seat, module,
 *                     tier price or tier usage). Quotes and subscriptions
 *                     record the version they were priced at.
 */
export interface ISeatPrice {
  priceId: string;          // e.g. "seat_INR_v3"
  currency: BillingCurrency;
  amountMinor: number;      // per seat per month, GST-exclusive
  version: number;
  isActive: boolean;
  createdAt: Date;
}

/** The offer for one billing term: how much it takes off, and an optional badge such as "Most popular". */
export interface ITermOffer {
  termMonths: number;        // 1, 12, 24, 36 or a duration the SuperAdmin created (2–120)
  discountPercent: number;   // 0–95, on top of the item discounts
  badge?: string;            // ≤ 24 characters
}

/**
 * What applies until the SuperAdmin sets their own: NO discount (existing prices must not change by themselves),
 * with the two badges the pricing page shows. The admin console can fill in sample discounts in one click.
 */
export const DEFAULT_TERM_OFFERS: ITermOffer[] = [
  { termMonths: 1, discountPercent: 0 },
  { termMonths: 12, discountPercent: 0, badge: 'Most popular' },
  { termMonths: 24, discountPercent: 0 },
  { termMonths: 36, discountPercent: 0, badge: 'Best value' },
];

/** A ready-made starting plan on the public calculator page ("Sales starter", "Operations" …). Editable by the SuperAdmin. */
export interface ICalculatorBundle {
  id: string;               // slug, unique on the page
  name: string;             // ≤ 40
  description: string;      // ≤ 120
  seats: number;
  modules: string[];        // module keys
  badge?: string;           // one of the page's badges ("Most popular", "Best value" …); '' = none
  popular?: boolean;        // legacy: the old single "Most popular" flag, read as badge "Most popular"
}

/** What the /pricing-calculator page shows besides prices: the seat count it opens on and its presets. */
export interface ICalculatorPage {
  defaultSeats: number;
  /** Modules ticked when the page opens (unset = the built-in default, CRM). */
  defaultModules?: string[];
  /** The badges the SuperAdmin created; each plan can carry one of them. */
  badges?: string[];
  bundles: ICalculatorBundle[];
}

export interface IPricingVersionEntry {
  version: string;
  at: Date;
  actor?: string;
  change: string;           // human-readable: "seat price INR → ₹499.00"
}

export interface IPricingSettings extends Document {
  key: 'global';
  seatPrices: ISeatPrice[];
  /** Offer discount on the seat price, whole percent 0–95. */
  seatDiscountPercent: number;
  /** Discount and badge per billing term (monthly, 12, 24, 36 months). */
  termOffers: ITermOffer[];
  /** F17: the most the offer discounts and a coupon may take off the list price together, whole percent 1–100 (100 = no cap). */
  maxCombinedDiscountPercent: number;
  minSeats: number;
  maxSeats: number;
  configurationTtlDays: number;
  /** Presets and opening seat count for /pricing-calculator (not a price: changing it does not bump the pricing version). */
  calculatorPage?: ICalculatorPage;
  /** What every card-less free trial gets: total seats (including the owner's free seat) and which modules. Unset modules = every module on sale. */
  freeTrial?: { seats: number; modules?: string[]; credits?: { emailCredits: number; aiCredits: number; whatsappCredits: number; storageBytes: number } };
  /** Modules switched off for every workspace (Admin → Global modules). */
  globalOff?: string[];
  pricingVersion: string;
  versionHistory: IPricingVersionEntry[];
  /** When the v2 (seat-inclusive) tier prices were retired by the pricing-v3 migration. */
  v2TierPricesRetiredAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const SeatPriceSchema = new Schema<ISeatPrice>(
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

const PricingSettingsSchema = new Schema<IPricingSettings>(
  {
    key:                  { type: String, enum: ['global'], default: 'global', unique: true },
    seatPrices:           { type: [SeatPriceSchema], default: [] },
    seatDiscountPercent:  { type: Number, default: 0, min: 0, max: 95 },
    termOffers: {
      type: [new Schema<ITermOffer>({
        termMonths:      { type: Number, min: 1, max: 120, validate: Number.isInteger, required: true },
        discountPercent: { type: Number, default: 0, min: 0, max: 95 },
        badge:           { type: String, trim: true, maxlength: 24 },
      }, { _id: false })],
      default: () => DEFAULT_TERM_OFFERS.map((o) => ({ ...o })),
    },
    maxCombinedDiscountPercent: { type: Number, default: 100, min: 1, max: 100 },
    minSeats:             { type: Number, default: 1, min: 1 },
    maxSeats:             { type: Number, default: 500, min: 1 },
    configurationTtlDays: { type: Number, default: 7, min: 1, max: 90 },
    globalOff: { type: [String], default: [] },
    freeTrial: {
      type: new Schema({
        seats: { type: Number, default: 5, min: 2 },
        modules: { type: [String], default: undefined },
        credits: { type: new Schema({ emailCredits: Number, aiCredits: Number, whatsappCredits: Number, storageBytes: Number }, { _id: false }), default: undefined },
      }, { _id: false }),
      default: undefined,
    },
    calculatorPage: {
      type: new Schema<ICalculatorPage>({
        defaultSeats: { type: Number, default: 5, min: 1 },
        defaultModules: { type: [String], default: undefined },
        badges: { type: [String], default: undefined },
        bundles: {
          type: [new Schema<ICalculatorBundle>({
            id: { type: String, required: true, trim: true, maxlength: 40 },
            name: { type: String, required: true, trim: true, maxlength: 40 },
            description: { type: String, default: '', trim: true, maxlength: 120 },
            seats: { type: Number, required: true, min: 1 },
            modules: { type: [String], default: [] },
            badge: { type: String, default: '', trim: true, maxlength: 24 },
            popular: { type: Boolean, default: false },
          }, { _id: false })],
          default: [],
        },
      }, { _id: false }),
      default: undefined,
    },
    pricingVersion:       { type: String, default: '' },
    v2TierPricesRetiredAt: Date,
    versionHistory: [{
      _id: false,
      version: { type: String, required: true },
      at:      { type: Date, default: () => new Date() },
      actor:   String,
      change:  { type: String, required: true },
    }],
  },
  { timestamps: true }
);

export default mongoose.model<IPricingSettings>('PricingSettings', PricingSettingsSchema);
