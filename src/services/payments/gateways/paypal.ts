/**
 * PayPal adapter (USD — international customers). REST v1 billing + v2 checkout.
 *
 * Docs: https://developer.paypal.com/docs/api/subscriptions/v1/
 *       https://developer.paypal.com/docs/api/orders/v2/
 *
 * Trial: the subscription is created with `start_time` 30 days out. The buyer
 * approves now (redirect to PayPal), the subscription turns ACTIVE, and PayPal
 * takes the first payment at start_time.
 *
 * One-time payments are Orders with intent CAPTURE: after the buyer approves,
 * WE must capture — fetchOrder() captures an APPROVED order, and the
 * CHECKOUT.ORDER.APPROVED webhook triggers the same path.
 *
 * Plan changes always need the buyer's approval on PayPal, so
 * changeSubscriptionPlan() reports "unsupported" and the service falls back
 * to a new authorisation.
 *
 * No merchant-initiated recurring (needs PayPal Vault / reference
 * transactions approval), so USD MONTHLY uses PayPal's own subscription for
 * the current amount (engine 'gateway'); one gateway plan is created per
 * subscription amount. Prepaid USD uses Orders normally.
 *
 * Credentials (ctx.credentials): clientId, clientSecret, webhookId.
 */
import {
  PaymentGatewayAdapter, GatewayContext, NormalizedSubscription, NormalizedSubscriptionStatus,
  NormalizedPayment, GatewayEvent, ParsedWebhook, GatewayUnsupportedError, GatewayError, PlanForGateway,
} from '../types';

const noMandates = (): never => { throw new GatewayUnsupportedError('PayPal recurring charges need PayPal Vault approval — monthly USD uses a PayPal subscription'); };
import { gatewayFetch, toMajorString, fromMajor, parseDate } from '../http';

const PRODUCT_ID = () => process.env.PAYPAL_PRODUCT_ID || 'KEYWORDSFLY-CRM';

function base(ctx: GatewayContext): string {
  if (process.env.PAYPAL_API_BASE) return process.env.PAYPAL_API_BASE.replace(/\/+$/, '');
  return ctx.mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

async function accessToken(ctx: GatewayContext): Promise<string> {
  const key = `${ctx.mode}:${ctx.credentials.clientId}`;
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAt > Date.now() + 60_000) return hit.token;
  const basic = Buffer.from(`${ctx.credentials.clientId}:${ctx.credentials.clientSecret}`).toString('base64');
  const res = await gatewayFetch<{ access_token: string; expires_in: number }>('paypal', `${base(ctx)}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}` },
    form: { grant_type: 'client_credentials' },
  });
  tokenCache.set(key, { token: res.access_token, expiresAt: Date.now() + (res.expires_in || 300) * 1000 });
  return res.access_token;
}

async function call<T = any>(ctx: GatewayContext, method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, requestId?: string): Promise<T> {
  const token = await accessToken(ctx);
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Prefer: 'return=representation' };
  if (requestId) headers['PayPal-Request-Id'] = requestId;
  return gatewayFetch<T>('paypal', `${base(ctx)}${path}`, { method, headers, body });
}

const STATUS: Record<string, NormalizedSubscriptionStatus> = {
  APPROVAL_PENDING: 'created',
  APPROVED: 'created',
  ACTIVE: 'active',
  SUSPENDED: 'halted',
  CANCELLED: 'cancelled',
  EXPIRED: 'completed',
};

function approveLink(links?: Array<{ rel: string; href: string }>): string | undefined {
  return links?.find((l) => l.rel === 'approve' || l.rel === 'payer-action')?.href;
}

export function normalizePaypalSubscription(e: any): NormalizedSubscription {
  const raw = String(e?.status || '');
  const lastPayment = e?.billing_info?.last_payment;
  let status = STATUS[raw] || 'unknown';
  // ACTIVE with no payment yet and a future start = mandate set up, first debit pending (our trial).
  if (status === 'active' && !lastPayment && e?.start_time && new Date(e.start_time).getTime() > Date.now()) status = 'authorised';
  if (status === 'active' && Number(e?.billing_info?.failed_payments_count || 0) > 0 && e?.billing_info?.outstanding_balance?.value > 0) status = 'past_due';
  return {
    id: e?.id,
    status,
    rawStatus: raw,
    gatewayPlanId: e?.plan_id,
    nextChargeAt: parseDate(e?.billing_info?.next_billing_time),
    currentStart: parseDate(lastPayment?.time),
    reference: e?.custom_id,
    checkoutUrl: approveLink(e?.links),
  };
}

function captureToPayment(c: any, orderId?: string): NormalizedPayment {
  const st = String(c?.status || '');
  return {
    paymentId: c?.id,
    orderId: orderId || c?.supplementary_data?.related_ids?.order_id,
    status: st === 'COMPLETED' ? 'succeeded' : st === 'DECLINED' || st === 'FAILED' ? 'failed' : 'pending',
    amountMinor: fromMajor(c?.amount?.value),
    currency: c?.amount?.currency_code,
    paidAt: parseDate(c?.create_time),
  };
}

export const paypalAdapter: PaymentGatewayAdapter = {
  code: 'paypal',
  capabilities: {
    currencies: ['USD'],
    trialWithMandate: true,
    planChangeInPlace: false,
    cancelAtCycleEnd: false,
    partialRefunds: true,
    checkoutMode: 'redirect',
    merchantInitiatedRecurring: false,
  },

  createMandate: async () => noMandates(),
  fetchMandate: async () => noMandates(),
  chargeMandate: async () => noMandates(),
  revokeMandate: async () => noMandates(),

  async fetchPayment(ctx, paymentId) {
    return captureToPayment(await call(ctx, 'GET', `/v2/payments/captures/${encodeURIComponent(paymentId)}`));
  },

  isConfigured(ctx) {
    return !!ctx.credentials.clientId && !!ctx.credentials.clientSecret;
  },

  async ensurePlan(ctx, plan: PlanForGateway) {
    try {
      await call(ctx, 'POST', '/v1/catalogs/products', {
        id: PRODUCT_ID(), name: `${ctx.brandName} CRM`, type: 'SERVICE', category: 'SOFTWARE',
      }, `product-${PRODUCT_ID()}`);
    } catch (err) {
      if (!(err instanceof GatewayError && err.status === 422)) throw err; // 422 DUPLICATE_RESOURCE_IDENTIFIER = already there
    }
    const created = await call<{ id: string }>(ctx, 'POST', '/v1/billing/plans', {
      product_id: PRODUCT_ID(),
      name: `${ctx.brandName} ${plan.planName} (${plan.interval === 'year' ? 'annual' : 'monthly'})`,
      description: plan.priceId,
      status: 'ACTIVE',
      billing_cycles: [{
        frequency: { interval_unit: plan.interval === 'year' ? 'YEAR' : 'MONTH', interval_count: 1 },
        tenure_type: 'REGULAR',
        sequence: 1,
        total_cycles: 0,
        pricing_scheme: { fixed_price: { value: toMajorString(plan.chargeAmountMinor), currency_code: plan.currency } },
      }],
      payment_preferences: { auto_bill_outstanding: true, setup_fee_failure_action: 'CONTINUE', payment_failure_threshold: 3 },
    }, `plan-${plan.priceId}-${ctx.mode}`);
    return { gatewayPlanId: created.id };
  },

  async createSubscription(ctx, input) {
    const body: Record<string, unknown> = {
      plan_id: input.gatewayPlanId,
      custom_id: input.reference,
      subscriber: {
        name: { given_name: input.customer.name.slice(0, 140) },
        email_address: input.customer.email,
      },
      application_context: {
        brand_name: ctx.brandName,
        shipping_preference: 'NO_SHIPPING',
        user_action: 'SUBSCRIBE_NOW',
        return_url: input.returnUrl,
        cancel_url: input.returnUrl + (input.returnUrl.includes('?') ? '&' : '?') + 'cancelled=1',
      },
    };
    if (input.firstChargeAt && input.firstChargeAt.getTime() > Date.now() + 60_000) {
      body.start_time = input.firstChargeAt.toISOString();
    }
    const e = await call(ctx, 'POST', '/v1/billing/subscriptions', body, `sub-${input.reference}-${Date.now()}`);
    const subscription = normalizePaypalSubscription(e);
    const url = approveLink(e?.links);
    return {
      subscription,
      checkout: { gateway: 'paypal', mode: 'redirect', kind: 'subscription', reference: e.id, redirectUrl: url, payload: { approveUrl: url } },
    };
  },

  async fetchSubscription(ctx, id) {
    return normalizePaypalSubscription(await call(ctx, 'GET', `/v1/billing/subscriptions/${encodeURIComponent(id)}`));
  },

  async changeSubscriptionPlan() {
    throw new GatewayUnsupportedError('PayPal needs the buyer to approve a plan change');
  },

  async cancelSubscription(ctx, id) {
    await call(ctx, 'POST', `/v1/billing/subscriptions/${encodeURIComponent(id)}/cancel`, { reason: 'Cancelled by customer' });
    return paypalAdapter.fetchSubscription(ctx, id);
  },

  async createOrder(ctx, input) {
    const e = await call(ctx, 'POST', '/v2/checkout/orders', {
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: input.intentId,
        custom_id: input.intentId,
        description: input.description.slice(0, 127),
        amount: { currency_code: input.currency, value: toMajorString(input.amountMinor) },
      }],
      application_context: {
        brand_name: ctx.brandName,
        shipping_preference: 'NO_SHIPPING',
        user_action: 'PAY_NOW',
        return_url: input.returnUrl,
        cancel_url: input.returnUrl + (input.returnUrl.includes('?') ? '&' : '?') + 'cancelled=1',
      },
    }, `order-${input.intentId}`);
    const url = approveLink(e?.links);
    return {
      orderId: e.id,
      checkout: { gateway: 'paypal', mode: 'redirect', kind: 'order', reference: e.id, redirectUrl: url, amountMinor: input.amountMinor, currency: input.currency, allowedMethods: ['paypal', 'card'], payload: { approveUrl: url } },
    };
  },

  async fetchOrder(ctx, orderId) {
    let order = await call(ctx, 'GET', `/v2/checkout/orders/${encodeURIComponent(orderId)}`);
    if (order?.status === 'APPROVED') {
      order = await call(ctx, 'POST', `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {}, `capture-${orderId}`);
    }
    const capture = order?.purchase_units?.[0]?.payments?.captures?.[0];
    if (capture) return captureToPayment(capture, orderId);
    if (order?.status === 'VOIDED') return { orderId, status: 'failed', errorCode: 'VOIDED' };
    return { orderId, status: 'pending' };
  },

  async verifyCheckoutCallback(_ctx, payload) {
    // PayPal returns ?token=<orderId> or ?subscription_id=… — not signed; the
    // service re-reads (and for orders captures) server-side.
    const reference = String(payload.subscription_id || payload.token || payload.orderID || '');
    return { ok: true, reference: reference || undefined };
  },

  async refund(ctx, input) {
    if (input.orderId) {
      const r = await call(ctx, 'POST', `/v2/payments/captures/${encodeURIComponent(input.paymentId)}/refund`, {
        amount: { value: toMajorString(input.amountMinor), currency_code: input.currency },
        note_to_payer: input.reason.slice(0, 255),
      }, input.idempotencyKey);
      return { refundId: r.id, paymentId: input.paymentId, amountMinor: fromMajor(r?.amount?.value) ?? input.amountMinor, status: r.status === 'COMPLETED' ? 'succeeded' : r.status === 'FAILED' ? 'failed' : 'pending' };
    }
    // Subscription payments are "sales" (v1).
    const r = await call(ctx, 'POST', `/v1/payments/sale/${encodeURIComponent(input.paymentId)}/refund`, {
      amount: { total: toMajorString(input.amountMinor), currency: input.currency },
      description: input.reason.slice(0, 255),
    }, input.idempotencyKey);
    return { refundId: r.id, paymentId: input.paymentId, amountMinor: fromMajor(r?.amount?.total) ?? input.amountMinor, status: r.state === 'completed' ? 'succeeded' : r.state === 'failed' ? 'failed' : 'pending' };
  },

  async verifyWebhook(ctx, rawBody, headers) {
    const webhookId = ctx.credentials.webhookId;
    if (!webhookId || !rawBody?.length || !headers['paypal-transmission-id']) return false;
    let event: unknown;
    try { event = JSON.parse(rawBody.toString('utf8')); } catch { return false; }
    const res = await call<{ verification_status: string }>(ctx, 'POST', '/v1/notifications/verify-webhook-signature', {
      auth_algo: headers['paypal-auth-algo'],
      cert_url: headers['paypal-cert-url'],
      transmission_id: headers['paypal-transmission-id'],
      transmission_sig: headers['paypal-transmission-sig'],
      transmission_time: headers['paypal-transmission-time'],
      webhook_id: webhookId,
      webhook_event: event,
    });
    return res?.verification_status === 'SUCCESS';
  },

  parseWebhook(rawBody): ParsedWebhook {
    const body = JSON.parse(rawBody.toString('utf8'));
    const rawType = String(body?.event_type || '');
    const eventId = String(body?.id || '');
    const r = body?.resource || {};
    const ev = (type: GatewayEvent['type'], extra: Partial<GatewayEvent> = {}): GatewayEvent => ({ type, rawType, ...extra });

    let events: GatewayEvent[];
    switch (rawType) {
      case 'BILLING.SUBSCRIPTION.ACTIVATED': {
        const s = normalizePaypalSubscription(r);
        events = [ev('subscription.authorised', { subscription: s, reference: s.reference })];
        break;
      }
      case 'BILLING.SUBSCRIPTION.UPDATED':
      case 'BILLING.SUBSCRIPTION.RE-ACTIVATED': {
        const s = normalizePaypalSubscription(r);
        events = [ev('subscription.updated', { subscription: s, reference: s.reference })];
        break;
      }
      case 'BILLING.SUBSCRIPTION.SUSPENDED': {
        const s = normalizePaypalSubscription(r);
        events = [ev('subscription.halted', { subscription: s, reference: s.reference })];
        break;
      }
      case 'BILLING.SUBSCRIPTION.CANCELLED':
      case 'BILLING.SUBSCRIPTION.EXPIRED': {
        const s = normalizePaypalSubscription(r);
        events = [ev('subscription.cancelled', { subscription: s, reference: s.reference })];
        break;
      }
      case 'BILLING.SUBSCRIPTION.PAYMENT.FAILED': {
        const s = normalizePaypalSubscription(r);
        events = [ev('subscription.charge_failed', { subscription: s, reference: s.reference, payment: { status: 'failed' } })];
        break;
      }
      case 'PAYMENT.SALE.COMPLETED': {
        const subId = r.billing_agreement_id;
        events = subId ? [ev('subscription.charged', {
          subscription: { id: subId, status: 'active', rawStatus: 'ACTIVE', reference: r.custom || r.custom_id },
          reference: r.custom || r.custom_id,
          payment: { paymentId: r.id, status: 'succeeded', amountMinor: fromMajor(r.amount?.total), currency: r.amount?.currency, paidAt: parseDate(r.create_time) },
        })] : [ev('ignored')];
        break;
      }
      case 'PAYMENT.SALE.REFUNDED': {
        events = [ev('refund.succeeded', { refund: { refundId: r.id, paymentId: r.sale_id, amountMinor: Math.abs(fromMajor(r.amount?.total) ?? 0), status: 'succeeded' } })];
        break;
      }
      case 'CHECKOUT.ORDER.APPROVED': {
        const pu = r.purchase_units?.[0] || {};
        events = [ev('order.approved', { reference: pu.custom_id || pu.reference_id, payment: { orderId: r.id, status: 'pending' } })];
        break;
      }
      case 'PAYMENT.CAPTURE.COMPLETED':
      case 'PAYMENT.CAPTURE.DENIED':
      case 'PAYMENT.CAPTURE.DECLINED': {
        const p = captureToPayment(r);
        events = [ev(p.status === 'succeeded' ? 'payment.succeeded' : 'payment.failed', { payment: p, reference: r.custom_id })];
        break;
      }
      case 'PAYMENT.CAPTURE.REFUNDED': {
        const up = (r.links || []).find((l: any) => l.rel === 'up')?.href as string | undefined;
        const captureId = up ? up.split('/').pop() : undefined;
        events = captureId
          ? [ev('refund.succeeded', { refund: { refundId: r.id, paymentId: captureId, amountMinor: fromMajor(r.amount?.value) ?? 0, status: 'succeeded' } })]
          : [ev('ignored')];
        break;
      }
      case 'CUSTOMER.DISPUTE.CREATED':
      case 'CUSTOMER.DISPUTE.RESOLVED': {
        const tx = r.disputed_transactions?.[0];
        const lost = rawType === 'CUSTOMER.DISPUTE.RESOLVED' && r.dispute_outcome?.outcome_code === 'RESOLVED_BUYER_FAVOUR';
        events = tx?.seller_transaction_id
          ? [ev(rawType === 'CUSTOMER.DISPUTE.CREATED' ? 'dispute.opened' : lost ? 'dispute.lost' : 'ignored', {
              dispute: { id: r.dispute_id, paymentId: tx.seller_transaction_id, amountMinor: fromMajor(r.dispute_amount?.value) },
            })]
          : [ev('ignored')];
        break;
      }
      default: events = [ev('ignored')];
    }
    return { eventId: eventId || `${rawType}:${Date.now()}`, rawType, events };
  },
};
