/**
 * Cashfree adapter (INR). REST, API version pinned by CASHFREE_API_VERSION.
 *
 * Docs: https://www.cashfree.com/docs/api-reference/payments/latest/subscription
 *
 * Trial: a PERIODIC subscription with `subscription_first_charge_time` 30
 * days out. The customer authorises the mandate now (authorisation amount is
 * refunded); Cashfree raises the first debit on the first-charge date.
 *
 * VERIFY IN SANDBOX before go-live: Cashfree has revised field names between
 * API versions; the parsing below is deliberately defensive (optional
 * chaining everywhere) and the webhook fixtures in tests/ should be replaced
 * with real recorded payloads.
 *
 * OUR OWN RECURRING ENGINE (billing v2, BILLING_V2_PLAN.md §6.1) uses an
 * ON_DEMAND subscription: the customer authorises a mandate with a maximum
 * amount, and we raise each charge ourselves (POST /subscriptions/pay) with a
 * schedule date ≥ 24 h out so Cashfree's pre-debit notification goes first.
 * The PERIODIC-plan code below stays for anything created before v2.
 * VERIFY IN SANDBOX: inline ON_DEMAND plan_details, /subscriptions/pay field
 * names and the SUBSCRIPTION_PAYMENT_* payload's merchant payment id.
 *
 * Credentials (ctx.credentials): appId, secretKey. Webhooks are signed with
 * the secret key.
 */
import {
  PaymentGatewayAdapter, GatewayContext, NormalizedSubscription, NormalizedSubscriptionStatus,
  NormalizedPayment, GatewayEvent, ParsedWebhook, GatewayUnsupportedError, GatewayError, PlanForGateway,
  NormalizedMandate, MandateStatus,
} from '../types';
import { gatewayFetch, hmacBase64, safeEqual, sha256Hex, fromMajor, parseDate } from '../http';

const API_VERSION = () => process.env.CASHFREE_API_VERSION || '2025-01-01';

function base(ctx: GatewayContext): string {
  if (process.env.CASHFREE_API_BASE) return process.env.CASHFREE_API_BASE.replace(/\/+$/, '');
  return ctx.mode === 'live' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';
}

function call<T = any>(ctx: GatewayContext, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  return gatewayFetch<T>('cashfree', `${base(ctx)}${path}`, {
    method,
    headers: {
      'x-client-id': ctx.credentials.appId || '',
      'x-client-secret': ctx.credentials.secretKey || '',
      'x-api-version': API_VERSION(),
    },
    body,
  });
}

const major = (minor: number) => Math.round(minor) / 100;

const STATUS: Record<string, NormalizedSubscriptionStatus> = {
  INITIALIZED: 'created',
  BANK_APPROVAL_PENDING: 'created',
  ACTIVE: 'active',
  ON_HOLD: 'halted',
  PAUSED: 'halted',
  CUSTOMER_PAUSED: 'halted',
  CANCELLED: 'cancelled',
  CUSTOMER_CANCELLED: 'cancelled',
  LINK_EXPIRED: 'cancelled',
  EXPIRED: 'completed',
  COMPLETED: 'completed',
};

export function normalizeCashfreeSubscription(e: any): NormalizedSubscription {
  const raw = String(e?.subscription_status || e?.status || '');
  return {
    id: e?.subscription_id,
    status: STATUS[raw] || 'unknown',
    rawStatus: raw,
    gatewayPlanId: e?.plan_details?.plan_id,
    nextChargeAt: parseDate(e?.next_schedule_date || e?.subscription_first_charge_time),
    reference: e?.subscription_tags?.subscriptionRef,
  };
}

function sessionMode(ctx: GatewayContext): 'sandbox' | 'production' {
  return ctx.mode === 'live' ? 'production' : 'sandbox';
}

function requirePhone(phone?: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  if (digits.length < 10) {
    throw new GatewayError('cashfree', 'Cashfree needs a valid phone number. Add one in billing details.', 422, 'PHONE_REQUIRED');
  }
  return digits.slice(-10);
}

/** Cashfree ids: letters, digits, _ and -, max 50. */
function cfId(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50);
}

const MANDATE_STATUS: Record<string, MandateStatus> = {
  ACTIVE: 'active',
  INITIALIZED: 'pending',
  BANK_APPROVAL_PENDING: 'pending',
  ON_HOLD: 'cancelled',
  PAUSED: 'cancelled',
  CUSTOMER_PAUSED: 'cancelled',
  CANCELLED: 'cancelled',
  CUSTOMER_CANCELLED: 'cancelled',
  EXPIRED: 'cancelled',
  COMPLETED: 'cancelled',
  LINK_EXPIRED: 'failed',
};

function normalizeMandate(e: any, reference: string): NormalizedMandate {
  const raw = String(e?.subscription_status || e?.status || '');
  return {
    reference,
    mandateId: e?.subscription_id || reference,
    status: MANDATE_STATUS[raw] || 'pending',
    rawStatus: raw,
    method: e?.authorization_details?.payment_method || e?.authorization_details?.payment_group,
    maxAmountMinor: fromMajor(e?.plan_details?.plan_max_amount),
  };
}

function cashfreeMethods(m?: string): string[] {
  if (m === 'card') return ['card'];
  if (m === 'enach' || m === 'emandate' || m === 'nach') return ['enach'];
  if (m === 'upi') return ['upi'];
  return ['upi', 'enach', 'card'];
}

export const cashfreeAdapter: PaymentGatewayAdapter = {
  code: 'cashfree',
  capabilities: {
    currencies: ['INR'],
    trialWithMandate: true,
    planChangeInPlace: true,
    cancelAtCycleEnd: false,
    partialRefunds: true,
    checkoutMode: 'sdk',
    merchantInitiatedRecurring: true,
  },

  isConfigured(ctx) {
    return !!ctx.credentials.appId && !!ctx.credentials.secretKey;
  },

  async createMandate(ctx, input) {
    const subscriptionId = cfId(`kf_od_${input.reference}_${Date.now().toString(36)}`);
    const e = await call(ctx, 'POST', '/subscriptions', {
      subscription_id: subscriptionId,
      customer_details: {
        customer_name: input.customer.name,
        customer_email: input.customer.email,
        customer_phone: requirePhone(input.customer.phone),
      },
      plan_details: {
        plan_name: `${ctx.brandName} monthly`.slice(0, 40),
        plan_type: 'ON_DEMAND',
        plan_currency: input.currency,
        plan_max_amount: major(input.maxAmountMinor),
        plan_note: 'Charged monthly for the modules you choose; up to this amount per debit',
      },
      authorization_details: { authorization_amount: 1, authorization_amount_refund: true, payment_methods: cashfreeMethods(input.method) },
      subscription_meta: { return_url: input.returnUrl },
      subscription_expiry_time: new Date(Date.now() + 10 * 365 * 86_400_000).toISOString(),
      subscription_tags: { workspaceId: input.customer.workspaceId, subscriptionRef: input.reference, purpose: 'mandate' },
    });
    const ref = e?.subscription_id || subscriptionId;
    return {
      mandate: { ...normalizeMandate({ ...e, subscription_id: ref }, ref), maxAmountMinor: input.maxAmountMinor, status: 'pending' },
      checkout: {
        gateway: 'cashfree',
        mode: 'sdk',
        kind: 'mandate',
        reference: ref,
        amountMinor: 100,
        currency: input.currency,
        allowedMethods: cashfreeMethods(input.method),
        payload: { subsSessionId: e?.subscription_session_id, mode: sessionMode(ctx) },
      },
    };
  },

  async fetchMandate(ctx, reference) {
    return normalizeMandate(await call(ctx, 'GET', `/subscriptions/${encodeURIComponent(reference)}`), reference);
  },

  async chargeMandate(ctx, input) {
    const merchantPaymentId = cfId(input.intentId);
    // Cashfree sends the pre-debit notification and debits on the schedule date (≥ 24 h out).
    const debitAt = new Date(Math.max(input.debitAt.getTime(), Date.now() + 24 * 3_600_000 + 5 * 60_000));
    let r: any;
    try {
      r = await call(ctx, 'POST', '/subscriptions/pay', {
        subscription_id: input.mandateId,
        payment_id: merchantPaymentId,
        payment_amount: major(input.amountMinor),
        payment_schedule_date: debitAt.toISOString(),
        payment_remarks: input.description.slice(0, 100),
        payment_type: 'CHARGE',
      });
    } catch (err) {
      // Same payment id again (a retry after a timeout): Cashfree already has this charge — never raise a second one.
      if (err instanceof GatewayError && err.status && err.status < 500 && /exist|duplicate|already/i.test(err.message)) {
        return { paymentId: `${input.mandateId}|${merchantPaymentId}`, status: 'pending' as const };
      }
      throw err;
    }
    const st = String(r?.payment_status || '');
    return {
      // Kept as "<subscription>|<our payment id>" so fetchPayment can find it again.
      paymentId: `${input.mandateId}|${merchantPaymentId}`,
      status: st === 'SUCCESS' ? 'succeeded' : st === 'FAILED' ? 'failed' : 'pending',
    };
  },

  async revokeMandate(ctx, mandate) {
    await call(ctx, 'POST', `/subscriptions/${encodeURIComponent(mandate.mandateId)}/manage`, { subscription_id: mandate.mandateId, action: 'CANCEL' });
  },

  async fetchPayment(ctx, paymentId) {
    const [subscriptionId, merchantPaymentId] = String(paymentId).split('|');
    if (!subscriptionId || !merchantPaymentId) return { paymentId, status: 'pending' };
    const p = await call(ctx, 'GET', `/subscriptions/${encodeURIComponent(subscriptionId)}/payments/${encodeURIComponent(merchantPaymentId)}`);
    const st = String(p?.payment_status || '');
    return {
      paymentId: p?.cf_payment_id ? String(p.cf_payment_id) : undefined,
      merchantRef: merchantPaymentId,
      status: st === 'SUCCESS' ? 'succeeded' : ['FAILED', 'CANCELLED', 'DECLINED'].includes(st) ? 'failed' : 'pending',
      amountMinor: fromMajor(p?.payment_amount),
      currency: p?.payment_currency || 'INR',
      paidAt: parseDate(p?.payment_completion_time || p?.payment_initiated_date),
      errorMessage: p?.failure_details?.failure_reason,
    };
  },

  async ensurePlan(ctx, plan: PlanForGateway) {
    const planId = cfId(`kf_${plan.priceId}_${ctx.mode}`);
    try {
      await call(ctx, 'POST', '/plans', {
        plan_id: planId,
        plan_name: `${ctx.brandName} ${plan.planName} ${plan.interval === 'year' ? 'annual' : 'monthly'}`,
        plan_type: 'PERIODIC',
        plan_currency: plan.currency,
        plan_recurring_amount: major(plan.chargeAmountMinor),
        plan_max_amount: major(plan.chargeAmountMinor),
        plan_max_cycles: plan.interval === 'year' ? 10 : 120,
        plan_intervals: 1,
        plan_interval_type: plan.interval === 'year' ? 'YEAR' : 'MONTH',
        plan_note: `${plan.priceId} — price incl. GST`,
      });
    } catch (err) {
      // Plan ids are deterministic, so "already exists" means a previous call succeeded.
      if (!(err instanceof GatewayError && err.status && err.status < 500 && /exist/i.test(err.message))) throw err;
    }
    return { gatewayPlanId: planId };
  },

  async createSubscription(ctx, input) {
    const subscriptionId = cfId(`kf_${input.reference}_${Date.now().toString(36)}`);
    const expiry = new Date(Date.now() + 10 * 365 * 86_400_000);
    const body: Record<string, unknown> = {
      subscription_id: subscriptionId,
      customer_details: {
        customer_name: input.customer.name,
        customer_email: input.customer.email,
        customer_phone: requirePhone(input.customer.phone),
      },
      plan_details: { plan_id: input.gatewayPlanId },
      authorization_details: { authorization_amount: 1, authorization_amount_refund: true },
      subscription_meta: { return_url: input.returnUrl },
      subscription_expiry_time: expiry.toISOString(),
      subscription_tags: { workspaceId: input.customer.workspaceId, subscriptionRef: input.reference },
    };
    if (input.firstChargeAt) body.subscription_first_charge_time = input.firstChargeAt.toISOString();

    const e = await call(ctx, 'POST', '/subscriptions', body);
    const subscription = normalizeCashfreeSubscription({ ...e, subscription_id: e?.subscription_id || subscriptionId });
    return {
      subscription,
      checkout: {
        gateway: 'cashfree',
        mode: 'sdk',
        kind: 'subscription',
        reference: subscription.id,
        payload: { subsSessionId: e?.subscription_session_id, mode: sessionMode(ctx) },
      },
    };
  },

  async fetchSubscription(ctx, id) {
    return normalizeCashfreeSubscription(await call(ctx, 'GET', `/subscriptions/${encodeURIComponent(id)}`));
  },

  async changeSubscriptionPlan(ctx, id, gatewayPlanId) {
    try {
      const e = await call(ctx, 'POST', `/subscriptions/${encodeURIComponent(id)}/manage`, {
        subscription_id: id,
        action: 'CHANGE_PLAN',
        action_details: { plan_id: gatewayPlanId },
      });
      return normalizeCashfreeSubscription(e);
    } catch (err) {
      if (err instanceof GatewayError && err.status && err.status < 500) {
        throw new GatewayUnsupportedError(`Cashfree could not change the plan in place: ${err.message}`);
      }
      throw err;
    }
  },

  async cancelSubscription(ctx, id) {
    // Cashfree cancels immediately; the service keeps access until the paid period ends.
    const e = await call(ctx, 'POST', `/subscriptions/${encodeURIComponent(id)}/manage`, { subscription_id: id, action: 'CANCEL' });
    return normalizeCashfreeSubscription(e);
  },

  async createOrder(ctx, input) {
    const orderId = cfId(input.intentId);
    const e = await call(ctx, 'POST', '/orders', {
      order_id: orderId,
      order_amount: major(input.amountMinor),
      order_currency: input.currency,
      customer_details: {
        customer_id: cfId(input.customer.workspaceId),
        customer_name: input.customer.name,
        customer_email: input.customer.email,
        customer_phone: requirePhone(input.customer.phone),
      },
      order_meta: { return_url: `${input.returnUrl}${input.returnUrl.includes('?') ? '&' : '?'}order_id={order_id}` },
      order_note: input.description.slice(0, 200),
      order_tags: { intentId: input.intentId },
    });
    return {
      orderId,
      checkout: {
        gateway: 'cashfree',
        mode: 'sdk',
        kind: 'order',
        reference: orderId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        allowedMethods: ['upi', 'netbanking', 'card'],
        payload: { paymentSessionId: e?.payment_session_id, mode: sessionMode(ctx) },
      },
    };
  },

  async fetchOrder(ctx, orderId) {
    const order = await call(ctx, 'GET', `/orders/${encodeURIComponent(orderId)}`);
    const payments = await call<any[]>(ctx, 'GET', `/orders/${encodeURIComponent(orderId)}/payments`).catch(() => [] as any[]);
    const list = Array.isArray(payments) ? payments : [];
    const ok = list.find((p) => p?.payment_status === 'SUCCESS');
    if (ok || order?.order_status === 'PAID') {
      return {
        paymentId: ok ? String(ok.cf_payment_id) : undefined,
        orderId,
        status: 'succeeded',
        amountMinor: fromMajor(ok?.payment_amount ?? order?.order_amount),
        currency: ok?.payment_currency || order?.order_currency,
        paidAt: parseDate(ok?.payment_completion_time || ok?.payment_time),
        method: ok?.payment_group,
      };
    }
    if (order?.order_status === 'EXPIRED' || order?.order_status === 'TERMINATED') {
      return { orderId, status: 'failed', errorCode: order.order_status };
    }
    return { orderId, status: 'pending' };
  },

  async verifyCheckoutCallback(_ctx, payload) {
    // Cashfree's browser callback isn't signed; the service always re-reads the
    // order / subscription server-side before trusting it.
    const reference = String(payload.order_id || payload.subscription_id || '');
    return { ok: true, reference: reference || undefined };
  },

  async refund(ctx, input) {
    const refundId = input.idempotencyKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
    const amount = major(input.amountMinor);
    let r: any;
    if (input.orderId) {
      r = await call(ctx, 'POST', `/orders/${encodeURIComponent(input.orderId)}/refunds`, {
        refund_amount: amount, refund_id: refundId, refund_note: input.reason.slice(0, 100),
      });
    } else if (input.subscriptionId) {
      r = await call(ctx, 'POST', `/subscriptions/${encodeURIComponent(input.subscriptionId)}/refund`, {
        payment_id: input.paymentId, refund_amount: amount, refund_id: refundId, refund_note: input.reason.slice(0, 100),
      });
    } else {
      throw new GatewayError('cashfree', 'Cashfree refunds need the order or subscription id', 422);
    }
    const st = String(r?.refund_status || '');
    return {
      refundId: String(r?.cf_refund_id || r?.refund_id || refundId),
      paymentId: input.paymentId,
      amountMinor: fromMajor(r?.refund_amount) ?? input.amountMinor,
      status: st === 'SUCCESS' ? 'succeeded' : st === 'CANCELLED' ? 'failed' : 'pending',
    };
  },

  async verifyWebhook(ctx, rawBody, headers) {
    const secret = ctx.credentials.secretKey;
    const sig = headers['x-webhook-signature'];
    const ts = headers['x-webhook-timestamp'];
    if (!secret || !sig || !ts || !rawBody?.length) return false;
    return safeEqual(hmacBase64(secret, ts + rawBody.toString('utf8')), sig);
  },

  parseWebhook(rawBody, headers): ParsedWebhook {
    const body = JSON.parse(rawBody.toString('utf8'));
    const rawType = String(body?.type || body?.event || '');
    const eventId = headers['x-idempotency-key'] || sha256Hex(rawBody);
    const d = body?.data || {};
    const ev = (type: GatewayEvent['type'], extra: Partial<GatewayEvent> = {}): GatewayEvent => ({ type, rawType, ...extra });

    // Subscription events carry either a full subscription_details block or just ids.
    const subDetails = d.subscription_details || (d.subscription_id ? { subscription_id: d.subscription_id, subscription_status: d.subscription_status } : null);
    const subscription = subDetails ? normalizeCashfreeSubscription({ ...subDetails, subscription_tags: d.subscription_tags || subDetails.subscription_tags }) : undefined;

    let events: GatewayEvent[];
    switch (rawType) {
      case 'SUBSCRIPTION_STATUS_CHANGED':
      case 'SUBSCRIPTION_AUTH_STATUS': {
        const st = subscription?.status;
        if (!subscription) { events = [ev('ignored')]; break; }
        if (st === 'active') events = [ev('subscription.authorised', { subscription, reference: subscription.reference })];
        else if (st === 'halted') events = [ev('subscription.halted', { subscription, reference: subscription.reference })];
        else if (st === 'cancelled' || st === 'completed') events = [ev('subscription.cancelled', { subscription, reference: subscription.reference })];
        else events = [ev('subscription.updated', { subscription, reference: subscription.reference })];
        break;
      }
      case 'SUBSCRIPTION_PAYMENT_SUCCESS':
      case 'SUBSCRIPTION_PAYMENT_FAILED':
      case 'SUBSCRIPTION_PAYMENT_CANCELLED': {
        const p = d.payment_details || d;
        const payment: NormalizedPayment = {
          paymentId: String(p.cf_payment_id || p.payment_id || ''),
          merchantRef: p.payment_id ? String(p.payment_id) : undefined,
          status: rawType === 'SUBSCRIPTION_PAYMENT_SUCCESS' ? 'succeeded' : 'failed',
          amountMinor: fromMajor(p.payment_amount),
          currency: p.payment_currency || 'INR',
          paidAt: parseDate(p.payment_completion_time || p.payment_initiated_date || body.event_time),
          errorMessage: p.failure_details?.failure_reason,
        };
        events = [ev(rawType === 'SUBSCRIPTION_PAYMENT_SUCCESS' ? 'subscription.charged' : 'subscription.charge_failed', {
          subscription, payment, reference: subscription?.reference,
        })];
        break;
      }
      case 'PAYMENT_SUCCESS_WEBHOOK':
      case 'PAYMENT_FAILED_WEBHOOK':
      case 'PAYMENT_USER_DROPPED_WEBHOOK': {
        const p = d.payment || {};
        const order = d.order || {};
        const payment: NormalizedPayment = {
          paymentId: p.cf_payment_id ? String(p.cf_payment_id) : undefined,
          orderId: order.order_id,
          status: rawType === 'PAYMENT_SUCCESS_WEBHOOK' ? 'succeeded' : 'failed',
          amountMinor: fromMajor(p.payment_amount ?? order.order_amount),
          currency: p.payment_currency || order.order_currency,
          paidAt: parseDate(p.payment_time),
          method: p.payment_group,
          errorMessage: p.payment_message,
        };
        events = [ev(rawType === 'PAYMENT_SUCCESS_WEBHOOK' ? 'payment.succeeded' : 'payment.failed', {
          payment, reference: order.order_tags?.intentId || order.order_id,
        })];
        break;
      }
      case 'REFUND_STATUS_WEBHOOK':
      case 'SUBSCRIPTION_REFUND_STATUS': {
        const r = d.refund || d;
        const ok = r.refund_status === 'SUCCESS';
        events = [ev(ok ? 'refund.succeeded' : r.refund_status === 'PENDING' ? 'ignored' : 'refund.failed', {
          refund: { refundId: String(r.cf_refund_id || r.refund_id), paymentId: String(r.cf_payment_id || r.payment_id || ''), amountMinor: fromMajor(r.refund_amount) ?? 0, status: ok ? 'succeeded' : 'failed' },
        })];
        break;
      }
      case 'DISPUTE_CREATED':
      case 'DISPUTE_CLOSED': {
        const dis = d.dispute || {};
        const paymentId = String(d.payment_details?.cf_payment_id || dis.cf_payment_id || '');
        const lost = rawType === 'DISPUTE_CLOSED' && /lost|merchant_lost/i.test(String(dis.dispute_status || ''));
        events = paymentId
          ? [ev(rawType === 'DISPUTE_CREATED' ? 'dispute.opened' : lost ? 'dispute.lost' : 'ignored', {
              dispute: { id: String(dis.dispute_id || ''), paymentId, amountMinor: fromMajor(dis.dispute_amount) },
            })]
          : [ev('ignored')];
        break;
      }
      default: events = [ev('ignored')];
    }
    return { eventId, rawType, events };
  },
};
