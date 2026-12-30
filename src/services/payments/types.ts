/**
 * The gateway-agnostic vocabulary every adapter speaks. Nothing outside
 * services/payments/gateways/* may depend on a gateway's own field names.
 *
 * Money is always integer MINOR units (paise / cents) + an ISO currency.
 */
import type { GatewayCode, PaymentsMode } from '../../config/payments';
import type { BillingCurrency, BillingInterval } from '../../config/plans';

export interface GatewayCredentials {
  [key: string]: string | undefined;
}

/** Passed to every adapter call. Adapters never read process.env for keys. */
export interface GatewayContext {
  mode: PaymentsMode;
  credentials: GatewayCredentials;
  /** Product name shown on the gateway's screens (KeywordsFly on test, Cubigent on live). */
  brandName: string;
}

export interface GatewayCapabilities {
  currencies: BillingCurrency[];
  /** Can authorise a mandate now and take the first debit later (our 30-day trial). */
  trialWithMandate: boolean;
  /** Can move an existing subscription to another plan without a new authorisation. */
  planChangeInPlace: boolean;
  /** Cancels only at the end of the current cycle when asked to (otherwise cancels now). */
  cancelAtCycleEnd: boolean;
  partialRefunds: boolean;
  checkoutMode: 'sdk' | 'redirect';
  /**
   * Can hold a mandate / token that WE charge for any amount up to a ceiling
   * (our own recurring engine, BILLING_V2_PLAN.md §6.1). False → monthly
   * billing falls back to the gateway's own subscription (PayPal).
   */
  merchantInitiatedRecurring: boolean;
}

export interface CustomerInfo {
  workspaceId: string;
  name: string;
  email: string;
  phone?: string;
}

/**
 * What the frontend receives to run our custom checkout (`checkoutSession`).
 * The ONLY gateway-specific thing it sees: public key id, order / mandate
 * reference, amount, currency, allowed methods and prefill. Never a secret.
 */
export interface CheckoutDescriptor {
  gateway: GatewayCode;
  mode: 'sdk' | 'redirect';
  kind: 'subscription' | 'order' | 'mandate';
  amountMinor?: number;
  currency?: string;
  /** Methods our UI may offer; cards always open the gateway's own card form. */
  allowedMethods?: string[];
  /** Gateway subscription id or order id the browser will complete. */
  reference: string;
  /** For mode 'redirect': where to send the browser. */
  redirectUrl?: string;
  /** For mode 'sdk': exactly what the gateway's JS SDK needs (public key, ids, prefill …). */
  payload: Record<string, unknown>;
}

export interface PlanForGateway {
  priceId: string;
  planCode: string;
  planName: string;
  interval: BillingInterval;
  currency: BillingCurrency;
  /** What the gateway must charge each period (price + GST for INR). */
  chargeAmountMinor: number;
}

export interface CreateSubscriptionInput {
  gatewayPlanId: string;
  plan: PlanForGateway;
  /** First debit date. Omit to charge immediately. */
  firstChargeAt?: Date;
  /** Billing cycles before the gateway stops (Razorpay requires a number). */
  totalCycles: number;
  customer: CustomerInfo;
  /** Our Subscription id — echoed back by webhooks so we can find the row. */
  reference: string;
  returnUrl: string;
  /** Max amount a mandate may debit (Cashfree / eNACH). */
  maxAmountMinor?: number;
}

export interface CreateOrderInput {
  intentId: string;
  amountMinor: number;
  currency: BillingCurrency;
  description: string;
  customer: CustomerInfo;
  returnUrl: string;
}

export type NormalizedSubscriptionStatus =
  | 'created'       // waiting for the customer to authorise
  | 'authorised'    // mandate set up, first debit not yet taken (our trial)
  | 'active'        // charging normally
  | 'past_due'      // a charge failed, gateway still retrying
  | 'halted'        // gateway gave up retrying / suspended
  | 'cancelled'
  | 'completed'
  | 'unknown';

export interface NormalizedSubscription {
  id: string;
  status: NormalizedSubscriptionStatus;
  rawStatus: string;
  gatewayPlanId?: string;
  currentStart?: Date;
  currentEnd?: Date;
  nextChargeAt?: Date;
  paidCount?: number;
  reference?: string;     // our Subscription id, when the gateway stores it
  checkoutUrl?: string;
}

export type NormalizedPaymentStatus = 'pending' | 'succeeded' | 'failed';

export interface NormalizedPayment {
  /** Gateway payment / capture / sale id — the unique key of a BillingPayment. */
  paymentId?: string;
  orderId?: string;
  /** Our own reference the gateway echoes back (Cashfree merchant payment id = our intent id). */
  merchantRef?: string;
  /** Recurring token created by this payment (Razorpay mandate registration). */
  tokenId?: string;
  customerId?: string;
  status: NormalizedPaymentStatus;
  amountMinor?: number;
  currency?: string;
  paidAt?: Date;
  method?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface NormalizedRefund {
  refundId: string;
  paymentId: string;
  amountMinor: number;
  status: 'pending' | 'succeeded' | 'failed';
}

// ─── mandates (our own recurring engine) ───────────────────────────────────

export type MandateStatus = 'pending' | 'active' | 'failed' | 'cancelled';

export interface CreateMandateInput {
  customer: CustomerInfo;
  /** Our Subscription id. */
  reference: string;
  currency: BillingCurrency;
  /** Most we may ever debit in one charge. */
  maxAmountMinor: number;
  /** upi | card | emandate (Razorpay) · upi | enach | card (Cashfree). */
  method?: string;
  description: string;
  returnUrl: string;
  /** First debit date (trial end) — informational for gateways that show it. */
  firstChargeAt?: Date;
}

export interface NormalizedMandate {
  /** Registration reference: Razorpay order id / Cashfree subscription id. */
  reference: string;
  /** What charges go against: Razorpay token id / Cashfree subscription id. */
  mandateId?: string;
  customerId?: string;
  status: MandateStatus;
  rawStatus?: string;
  method?: string;
  maxAmountMinor?: number;
  authPaymentId?: string;
  authAmountMinor?: number;
}

export interface ChargeMandateInput {
  mandateId: string;
  customerId?: string;
  customer: CustomerInfo;
  amountMinor: number;
  currency: BillingCurrency;
  /** Our PaymentIntent id — echoed back on every webhook for this charge. */
  intentId: string;
  description: string;
  /** When the debit should happen (Cashfree schedules; Razorpay UPI debits after its own notice). */
  debitAt: Date;
}

export interface ChargeMandateResult {
  orderId?: string;
  paymentId?: string;
  status: NormalizedPaymentStatus;
}

/** Our event vocabulary (see PAYMENT_GATEWAY_PLAN.md §3.3). */
export type GatewayEventType =
  | 'subscription.authorised'
  | 'subscription.activated'
  | 'subscription.charged'
  | 'subscription.charge_failed'
  | 'subscription.halted'
  | 'subscription.cancelled'
  | 'subscription.updated'
  | 'payment.succeeded'
  | 'payment.failed'
  | 'order.approved'       // PayPal: buyer approved, we must capture
  | 'refund.succeeded'
  | 'refund.failed'
  | 'dispute.opened'
  | 'dispute.lost'
  | 'mandate.active'
  | 'mandate.failed'
  | 'mandate.cancelled'
  | 'ignored';

export interface GatewayEvent {
  type: GatewayEventType;
  rawType: string;
  subscription?: NormalizedSubscription;
  /** Our Subscription id or PaymentIntent id, when the gateway echoes it. */
  reference?: string;
  payment?: NormalizedPayment;
  refund?: NormalizedRefund;
  dispute?: { id: string; paymentId: string; amountMinor?: number };
  mandate?: NormalizedMandate;
}

export interface ParsedWebhook {
  eventId: string;
  rawType: string;
  events: GatewayEvent[];
}

export interface PaymentGatewayAdapter {
  code: GatewayCode;
  capabilities: GatewayCapabilities;

  /** True when this mode's credentials are present. */
  isConfigured(ctx: GatewayContext): boolean;

  /** Create (or find) the gateway-side recurring plan for one of our prices. Idempotent. */
  ensurePlan(ctx: GatewayContext, plan: PlanForGateway): Promise<{ gatewayPlanId: string }>;

  createSubscription(ctx: GatewayContext, input: CreateSubscriptionInput): Promise<{ subscription: NormalizedSubscription; checkout: CheckoutDescriptor }>;
  fetchSubscription(ctx: GatewayContext, id: string): Promise<NormalizedSubscription>;
  /** Move to another plan from the next cycle. Throws GatewayUnsupportedError when it needs a new authorisation. */
  changeSubscriptionPlan(ctx: GatewayContext, id: string, gatewayPlanId: string): Promise<NormalizedSubscription>;
  cancelSubscription(ctx: GatewayContext, id: string, atCycleEnd: boolean): Promise<NormalizedSubscription>;

  createOrder(ctx: GatewayContext, input: CreateOrderInput): Promise<{ orderId: string; checkout: CheckoutDescriptor }>;
  /** Server-side status of a one-time order. Captures it first where the gateway needs that (PayPal). */
  fetchOrder(ctx: GatewayContext, orderId: string): Promise<NormalizedPayment>;

  /** Verify the browser's success callback. Returns the order/subscription reference it proves. */
  verifyCheckoutCallback(ctx: GatewayContext, payload: Record<string, any>): Promise<{ ok: boolean; reference?: string; paymentId?: string }>;

  refund(ctx: GatewayContext, input: { paymentId: string; amountMinor: number; currency: string; reason: string; idempotencyKey: string; orderId?: string; subscriptionId?: string }): Promise<NormalizedRefund>;

  verifyWebhook(ctx: GatewayContext, rawBody: Buffer, headers: Record<string, string | undefined>): Promise<boolean>;
  parseWebhook(rawBody: Buffer, headers: Record<string, string | undefined>): ParsedWebhook;

  // ── our own recurring engine (merchantInitiatedRecurring) ──
  /** Start mandate / token registration. The customer authorises it in our checkout. */
  createMandate(ctx: GatewayContext, input: CreateMandateInput): Promise<{ mandate: NormalizedMandate; checkout: CheckoutDescriptor }>;
  /** Server-side state of a mandate, from its registration reference (and the payment that registered it, if known). */
  fetchMandate(ctx: GatewayContext, reference: string, hint?: { paymentId?: string; customerId?: string; mandateId?: string }): Promise<NormalizedMandate>;
  /** Charge a confirmed mandate for an exact amount. The outcome arrives by webhook / fetchOrder. */
  chargeMandate(ctx: GatewayContext, input: ChargeMandateInput): Promise<ChargeMandateResult>;
  /** Stop the mandate at the gateway (cancel / bank revocation). */
  revokeMandate(ctx: GatewayContext, mandate: { mandateId: string; customerId?: string }): Promise<void>;
  /** Server-side state of one payment. */
  fetchPayment(ctx: GatewayContext, paymentId: string): Promise<NormalizedPayment>;
}

export class GatewayError extends Error {
  status?: number;
  code?: string;
  gateway: GatewayCode;
  constructor(gateway: GatewayCode, message: string, status?: number, code?: string) {
    super(message);
    this.name = 'GatewayError';
    this.gateway = gateway;
    this.status = status;
    this.code = code;
  }
}

/** The gateway can't do this without the customer authorising again. */
export class GatewayUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayUnsupportedError';
  }
}
