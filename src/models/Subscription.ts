import mongoose, { Document, Schema, Types } from 'mongoose';
import { PLAN_TIERS, PlanTier, BILLING_INTERVALS, BillingInterval, BILLING_CURRENCIES, BillingCurrency, PlanLimitsDoc, BILLING_TYPES, BillingType } from '../config/plans';
import { GATEWAY_CODES, GatewayCode } from '../config/payments';

/**
 * One row per purchase a workspace has made (BILLING_V2_PLAN.md §4). At most
 * one is LIVE (incomplete / trialing / active / past_due) and at most one is
 * SCHEDULED (a prepaid term or monthly plan that starts when the live one
 * ends) — both enforced by partial unique indexes, so two concurrent
 * checkouts can't both succeed.
 *
 * Our `status` is the source of truth for access.
 *
 *   recurring (monthly):  incomplete → trialing → active ⇄ past_due → expired
 *   prepaid (12/24/36 m): active → past_due (7-day grace after term end) → expired
 *   either:               scheduled → active when the live one ends
 *                         ↘ cancelled
 *
 * `engine` says who runs the schedule:
 *   'ours'     our chargeScheduler charges a saved mandate (Razorpay recurring
 *              token / Cashfree on-demand) for exactly what is owed — all new
 *              INR monthly plans, and every prepaid plan.
 *   'gateway'  the gateway's own subscription charges a fixed amount — PayPal
 *              USD monthly (no merchant-initiated recurring yet) and legacy v1
 *              subscriptions. Rows without the field are 'gateway'.
 */
export const SUBSCRIPTION_STATUSES = ['incomplete', 'trialing', 'active', 'past_due', 'scheduled', 'expired', 'cancelled'] as const;
export type SubscriptionStatus = typeof SUBSCRIPTION_STATUSES[number];

export const LIVE_SUBSCRIPTION_STATUSES: SubscriptionStatus[] = ['incomplete', 'trialing', 'active', 'past_due'];

export interface ISubscriptionHistory {
  at: Date;
  from?: string;
  to: string;
  reason: string;
  actor?: string;     // 'system' | 'webhook:<gateway>' | 'owner:<id>' | 'admin:<id>' | 'superadmin:<id>'
}

/** The price a purchase was made at — never recomputed from the catalogue (plan §3.3). */
export interface IPriceSnapshot {
  currency: BillingCurrency;
  /** PAID seats bought (the owner's free seat is on top) and the per-seat monthly price — absent on v2 / legacy snapshots. */
  seats?: number;
  seatPriceMinor?: number;
  seatVersion?: number;
  /** F15: present only when seats were bought at different prices — `seats × seatPriceMinor` is then an average, for display. */
  seatBlocks?: { count: number; unitMinor: number; version?: number }[];
  tierCode: PlanTier;
  tierMonthlyMinor: number;
  tierVersion?: number;
  modules: { key: string; monthlyMinor: number; version?: number }[];
  monthlyMinor: number;          // seats + modules + tier, GST-exclusive, after the offer discounts
  /** The same before the offer discounts — only to show "was ₹X". Absent on snapshots bought before offers existed. */
  listMonthlyMinor?: number;
  termMonths: number;            // 1 for monthly
  grossMinor: number;            // monthly × term
  couponCode?: string;
  /** The coupon's terms, so a monthly percent coupon is worked out at CHARGE time on whatever plan is charged (F06). */
  couponType?: 'percent' | 'fixed';
  couponValue?: number;          // percent, or minor units
  couponMaxDiscountMinor?: number; // F13: the coupon's cap, so the charge-time discount honours it
  discountMinor: number;         // prepaid: off this purchase · monthly: off the first paid charge
  taxableMinor: number;          // gross − discount
  taxMinor: number;
  totalMinor: number;
  /** GST charged on this purchase (Indian buyer). Absent on v2 snapshots: INR = GST. */
  gst?: boolean;
  /** PricingSettings.pricingVersion this was priced at. */
  pricingVersion?: string;
  /** The calculator configuration it was bought from, if any. */
  configurationId?: string;
}

export interface ISubscriptionMandate {
  gateway: GatewayCode;
  /** Registration reference: Razorpay order id / Cashfree subscription id. */
  reference?: string;
  /** What we charge against: Razorpay token id / Cashfree subscription id. */
  mandateId?: string;
  customerId?: string;
  method?: string;              // upi | card | emandate | enach
  maxAmountMinor?: number;
  status: 'pending' | 'active' | 'failed' | 'cancelled';
  authorisedAt?: Date;
  authPaymentId?: string;       // the small authorisation payment (refunded)
  createdAt?: Date;
}

export interface ISubscription extends Document {
  workspaceId: Types.ObjectId;

  billingType: BillingType;
  engine?: 'ours' | 'gateway';
  planCode: PlanTier;            // the tier
  modules?: string[];            // modules bought; empty/absent on legacy rows = all live modules
  seats?: number;                // PAID seats bought (owner's free seat is extra); absent on v2/legacy rows = the tier's seat limit
  termMonths?: number;           // 1 (monthly) | 12 | 24 | 36
  /**
   * An EXTRA monthly purchase (seats + modules bought on top of the main plan, billed on its own mandate). It is a
   * full subscription — own mandate, charges, invoices, dunning, cancel — but it is not "the plan": every lookup of
   * the workspace's main plan skips it, and entitlements add it into the pool. `extraKey` is its own id, so the
   * one-live-main-plan index lets any number of extras exist.
   */
  isExtra?: boolean;
  extraKey?: string;
  priceSnapshot?: IPriceSnapshot | null;
  priceId?: string;              // legacy (v1)
  interval?: BillingInterval;
  currency: BillingCurrency;
  amountMinor: number;           // GST-exclusive per period (monthly) or for the term (prepaid)
  taxMinor: number;
  totalMinor: number;

  gateway: GatewayCode;
  gatewaySubscriptionId?: string;   // engine 'gateway' only
  gatewayPlanId?: string;
  gatewayCustomerId?: string;
  gatewayStatus?: string;
  gatewayOrderId?: string;          // prepaid purchase order
  paymentIntentId?: Types.ObjectId; // prepaid purchase intent
  checkoutUrl?: string;
  mandate?: ISubscriptionMandate | null;

  status: SubscriptionStatus;
  trialStart?: Date;
  trialEnd?: Date;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;          // prepaid: end of the paid term
  cancelAtPeriodEnd: boolean;
  cancelledAt?: Date;
  cancelReason?: string;

  // ── our recurring engine ──
  nextChargeAt?: Date;              // when the next debit should happen (trial end, period end, retry)
  noticeSentFor?: Date;             // the nextChargeAt the pre-debit notice was sent for
  noticeSentAt?: Date;
  noticeAmountMinor?: number;       // the amount that notice promised — a different charge needs a new notice
  chargeIntentId?: Types.ObjectId;  // charge in flight
  retryCount: number;
  couponRedemptionId?: Types.ObjectId;
  couponPending?: boolean;          // monthly coupon not yet used on a charge
  lastPaymentAt?: Date;

  pendingChange?: {
    planCode: PlanTier;
    modules?: string[];
    seats?: number;
    priceId?: string;               // legacy
    interval?: BillingInterval;     // legacy
    reason?: 'downgrade' | 'reprice' | 'module_change';
    /** The price snapshot that takes over at effectiveAt. */
    snapshot?: IPriceSnapshot | null;
    effectiveAt: Date;
  } | null;

  /**
   * New unit prices from a SuperAdmin reprice, kept apart from `pendingChange` (the customer's own change) so
   * neither can overwrite or cancel the other. Applied on top of whichever plan is charged next. (F01 / F02)
   */
  pendingReprice?: {
    seatPriceMinor?: number;
    seatVersion?: number;
    tierPrices: { code: string; monthlyMinor: number; version?: number }[];
    modulePrices: { key: string; monthlyMinor: number; version?: number }[];
    effectiveAt: Date;
    actor?: string;
  } | null;

  /** Day of the month this billing cycle is anchored to (1–31), so 31 Jan → 28 Feb → 31 Mar. (F10) */
  billingAnchorDay?: number;

  /** What was paid for a prepaid term at purchase — never changed by a later plan change. (F11) */
  purchase?: {
    termMonths: number;
    grossMinor: number;
    discountMinor: number;
    taxableMinor: number;
    taxMinor: number;
    totalMinor: number;
    paymentIntentId?: Types.ObjectId;
    paidAt?: Date;
  } | null;
  /** Each paid mid-term change, with its payment. Total paid for a term = purchase + adjustments. (F11) */
  adjustments?: { at: Date; paymentIntentId?: Types.ObjectId; description?: string; taxableMinor: number; taxMinor: number; totalMinor: number }[];

  renewalMode: 'auto' | 'manual';
  mandateReauthRequired: boolean;   // the owner must set up auto-pay again
  // A replacement mandate being set up while this subscription stays live.
  pendingMandate?: {
    gateway: GatewayCode;
    engine?: 'ours' | 'gateway';
    gatewaySubscriptionId?: string; // engine 'gateway'
    reference?: string;             // engine 'ours'
    customerId?: string;
    method?: string;
    maxAmountMinor?: number;
    gatewayPlanId?: string;
    priceId?: string;
    firstChargeAt?: Date;
    createdAt: Date;
  } | null;

  pastDueSince?: Date;
  graceEndsAt?: Date;
  remindersSent: number[];
  trialNoticeSentAt?: Date;
  /** A free trial that started with no payment method (no mandate): it simply ends at trialEnd unless a plan is bought. */
  cardlessTrial?: boolean;
  expiryNoticesSent?: number[];     // prepaid: days-before-end notices already sent

  paidCount: number;
  customLimits?: Partial<PlanLimitsDoc> | null;
  notes?: string;
  history: ISubscriptionHistory[];
  endedAt?: Date;

  // Legacy (pre multi-gateway, Razorpay-only) — read by the migration only.
  razorpaySubscriptionId?: string;
  razorpayPlanId?: string;
  planKey?: string;

  createdAt: Date;
  updatedAt: Date;
}

const SubscriptionSchema = new Schema<ISubscription>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    billingType:   { type: String, enum: BILLING_TYPES, default: 'recurring' },
    engine:        { type: String, enum: ['ours', 'gateway'] },
    planCode:      { type: String, required: true },
    modules:       { type: [String], default: undefined },
    seats:         { type: Number, min: 1 },
    termMonths:    Number,
    priceSnapshot: { type: Schema.Types.Mixed, default: null },
    priceId:       String,
    interval:      { type: String, enum: BILLING_INTERVALS },
    currency:      { type: String, enum: BILLING_CURRENCIES, default: 'INR' },
    amountMinor:   { type: Number, default: 0 },
    taxMinor:      { type: Number, default: 0 },
    totalMinor:    { type: Number, default: 0 },

    gateway:               { type: String, enum: GATEWAY_CODES, required: true },
    gatewaySubscriptionId: String,
    gatewayPlanId:         String,
    gatewayCustomerId:     String,
    gatewayStatus:         String,
    gatewayOrderId:        String,
    paymentIntentId:       { type: Schema.Types.ObjectId, ref: 'PaymentIntent' },
    checkoutUrl:           String,
    mandate: {
      type: new Schema({
        gateway:        { type: String, enum: GATEWAY_CODES, required: true },
        reference:      String,
        mandateId:      String,
        customerId:     String,
        method:         String,
        maxAmountMinor: Number,
        status:         { type: String, enum: ['pending', 'active', 'failed', 'cancelled'], default: 'pending' },
        authorisedAt:   Date,
        authPaymentId:  String,
        createdAt:      { type: Date, default: () => new Date() },
      }, { _id: false }),
      default: null,
    },

    status:             { type: String, enum: SUBSCRIPTION_STATUSES, default: 'incomplete' },
    trialStart:         Date,
    trialEnd:           Date,
    currentPeriodStart: Date,
    currentPeriodEnd:   Date,
    cancelAtPeriodEnd:  { type: Boolean, default: false },
    cancelledAt:        Date,
    cancelReason:       String,

    nextChargeAt:       Date,
    noticeSentFor:      Date,
    noticeSentAt:       Date,
    noticeAmountMinor:  Number,
    chargeIntentId:     { type: Schema.Types.ObjectId, ref: 'PaymentIntent' },
    retryCount:         { type: Number, default: 0 },
    couponRedemptionId: { type: Schema.Types.ObjectId, ref: 'CouponRedemption' },
    couponPending:      Boolean,
    lastPaymentAt:      Date,

    pendingChange: {
      type: new Schema({
        planCode:    { type: String, required: true },
        modules:     { type: [String], default: undefined },
        seats:       Number,
        priceId:     String,
        interval:    { type: String, enum: BILLING_INTERVALS },
        reason:      { type: String, enum: ['downgrade', 'reprice', 'module_change'] },
        snapshot:    { type: Schema.Types.Mixed, default: null },
        effectiveAt: { type: Date, required: true },
      }, { _id: false }),
      default: null,
    },

    pendingReprice: {
      type: new Schema({
        seatPriceMinor: Number,
        seatVersion:    Number,
        tierPrices:     { type: [new Schema({ code: String, monthlyMinor: Number, version: Number }, { _id: false })], default: [] },
        modulePrices:   { type: [new Schema({ key: String, monthlyMinor: Number, version: Number }, { _id: false })], default: [] },
        effectiveAt:    { type: Date, required: true },
        actor:          String,
      }, { _id: false }),
      default: null,
    },
    billingAnchorDay: { type: Number, min: 1, max: 31 },
    isExtra:  { type: Boolean },
    extraKey: { type: String },
    purchase: { type: Schema.Types.Mixed, default: null },
    adjustments: { type: [new Schema({
      at: { type: Date, default: () => new Date() },
      paymentIntentId: { type: Schema.Types.ObjectId, ref: 'PaymentIntent' },
      description: String,
      taxableMinor: Number, taxMinor: Number, totalMinor: Number,
    }, { _id: false })], default: undefined },

    renewalMode:            { type: String, enum: ['auto', 'manual'], default: 'auto' },
    mandateReauthRequired:  { type: Boolean, default: false },
    pendingMandate: {
      type: new Schema({
        gateway:               { type: String, enum: GATEWAY_CODES, required: true },
        engine:                { type: String, enum: ['ours', 'gateway'] },
        gatewaySubscriptionId: String,
        reference:             String,
        customerId:            String,
        method:                String,
        maxAmountMinor:        Number,
        gatewayPlanId:         String,
        priceId:               String,
        firstChargeAt:         Date,
        createdAt:             { type: Date, default: () => new Date() },
      }, { _id: false }),
      default: null,
    },

    pastDueSince:      Date,
    graceEndsAt:       Date,
    remindersSent:     { type: [Number], default: [] },
    trialNoticeSentAt: Date,
    cardlessTrial:     { type: Boolean, default: undefined },
    expiryNoticesSent: { type: [Number], default: [] },

    paidCount:    { type: Number, default: 0 },
    customLimits: { type: Schema.Types.Mixed, default: null },
    notes:        String,
    history: [{
      _id: false,
      at:     { type: Date, default: () => new Date() },
      from:   String,
      to:     { type: String, required: true },
      reason: { type: String, required: true },
      actor:  String,
    }],
    endedAt: Date,

    razorpaySubscriptionId: String,
    razorpayPlanId:         String,
    planKey:                String,
  },
  { timestamps: true }
);

// One MAIN plan per workspace in each live status. A main plan has no `extraKey` (indexed as null, so a second one
// collides); every extra purchase carries its own id there, so any number of extras can run beside it.
// One index per status with a plain equality filter, because `status: { $in: [...] }` in a partial index needs
// MongoDB 6.0+ and fails with CannotCreateIndex on older servers. Moving between statuses is done by the billing code.
// (Replaces `one_live_subscription_per_workspace` — see ensureMultiSubscriptionIndex in faultMigrations.ts.)
for (const liveStatus of LIVE_SUBSCRIPTION_STATUSES) {
  SubscriptionSchema.index(
    { workspaceId: 1, extraKey: 1 },
    { name: `one_${liveStatus}_main_subscription_per_workspace`, unique: true, partialFilterExpression: { status: liveStatus } }
  );
}
// At most one purchase waiting to start.
SubscriptionSchema.index(
  { workspaceId: 1, status: 1 },
  { name: 'one_scheduled_subscription_per_workspace', unique: true, partialFilterExpression: { status: 'scheduled' } }
);
SubscriptionSchema.index(
  { gateway: 1, gatewaySubscriptionId: 1 },
  { unique: true, partialFilterExpression: { gatewaySubscriptionId: { $type: 'string' } } }
);
SubscriptionSchema.index({ 'pendingMandate.gatewaySubscriptionId': 1 }, { sparse: true });
SubscriptionSchema.index({ 'pendingMandate.reference': 1 }, { sparse: true });
SubscriptionSchema.index({ 'mandate.gateway': 1, 'mandate.mandateId': 1 }, { sparse: true });
SubscriptionSchema.index({ 'mandate.gateway': 1, 'mandate.reference': 1 }, { sparse: true });
SubscriptionSchema.index({ engine: 1, status: 1, nextChargeAt: 1 });
SubscriptionSchema.index({ status: 1, currentPeriodEnd: 1 });
SubscriptionSchema.index({ status: 1, currentPeriodStart: 1 });
SubscriptionSchema.index({ status: 1, trialEnd: 1 });
SubscriptionSchema.index({ status: 1, graceEndsAt: 1 });

export default mongoose.model<ISubscription>('Subscription', SubscriptionSchema);
