/**
 * Razorpay adapter (INR). REST, no SDK. Ported from the old
 * services/razorpayService.ts and extended to plans, orders and refunds.
 *
 * Docs: https://razorpay.com/docs/api/payments/subscriptions/
 *
 * Trial: a subscription created with `start_at` in the future asks the
 * customer for an authentication transaction now (a small amount Razorpay
 * refunds) and takes the first real debit at start_at. Status goes
 * created → authenticated (our trial) → active.
 *
 * OUR OWN RECURRING ENGINE (billing v2, BILLING_V2_PLAN.md §6.1) uses
 * Razorpay Recurring Payments instead of Subscriptions:
 *   createMandate  customer + an order with a `token` block (max_amount,
 *                  frequency as_presented) → the customer authorises in our
 *                  custom checkout (`recurring: 1`) → a token is created.
 *   fetchMandate   order → its payment → token → recurring_details.status.
 *   chargeMandate  order for the exact amount + POST /payments/create/recurring.
 *                  UPI debits execute after Razorpay's own 24 h pre-debit notice.
 *   revokeMandate  PUT /customers/:id/tokens/:token/cancel.
 * Recurring Payments must be ENABLED on the Razorpay account (ask support).
 * VERIFY IN SANDBOX: token field names (max_amount location), emandate auth
 * amount 0, card mandate auth amount.
 *
 * The Subscriptions code below stays for legacy v1 subscriptions only.
 *
 * Credentials (ctx.credentials): keyId, keySecret, webhookSecret.
 */
import {
  PaymentGatewayAdapter, GatewayContext, NormalizedSubscription, NormalizedSubscriptionStatus,
  NormalizedPayment, GatewayEvent, ParsedWebhook, GatewayUnsupportedError, GatewayError, PlanForGateway,
  NormalizedMandate, MandateStatus,
} from '../types';
import { gatewayFetch, hmacHex, safeEqual, sha256Hex, fromUnix, toUnix } from '../http';

const API = () => (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1').replace(/\/+$/, '');

function auth(ctx: GatewayContext): Record<string, string> {
  const { keyId, keySecret } = ctx.credentials;
  return { Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` };
}

function call<T = any>(ctx: GatewayContext, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  return gatewayFetch<T>('razorpay', `${API()}${path}`, { method, headers: auth(ctx), body });
}

const STATUS: Record<string, NormalizedSubscriptionStatus> = {
  created: 'created',
  authenticated: 'authorised',
  active: 'active',
  pending: 'past_due',
  halted: 'halted',
  paused: 'halted',
  cancelled: 'cancelled',
  completed: 'completed',
  expired: 'completed',
};

export function normalizeRazorpaySubscription(e: any): NormalizedSubscription {
  return {
    id: e.id,
    status: STATUS[e.status] || 'unknown',
    rawStatus: e.status,
    gatewayPlanId: e.plan_id,
    currentStart: fromUnix(e.current_start),
    currentEnd: fromUnix(e.current_end),
    nextChargeAt: fromUnix(e.charge_at),
    paidCount: e.paid_count,
    reference: e.notes?.subscriptionRef,
    checkoutUrl: e.short_url,
  };
}

function normalizePayment(p: any): NormalizedPayment {
  const status = p.status === 'captured' ? 'succeeded' : p.status === 'failed' ? 'failed' : 'pending';
  return {
    paymentId: p.id,
    orderId: p.order_id || undefined,
    tokenId: p.token_id || undefined,
    customerId: p.customer_id || undefined,
    merchantRef: p.notes?.intentId || undefined,
    status,
    amountMinor: p.amount,
    currency: p.currency,
    paidAt: fromUnix(p.created_at),
    method: p.method,
    errorCode: p.error_code || undefined,
    errorMessage: p.error_description || undefined,
  };
}

const TOKEN_STATUS: Record<string, MandateStatus> = {
  confirmed: 'active',
  initiated: 'pending',
  rejected: 'failed',
  cancelled: 'cancelled',
  paused: 'cancelled',
  completed: 'cancelled',
  expired: 'cancelled',
};

function normalizeToken(t: any, reference: string, extra: Partial<NormalizedMandate> = {}): NormalizedMandate {
  const raw = String(t?.recurring_details?.status || t?.status || '');
  const max = t?.max_amount ?? t?.recurring_details?.max_amount ?? t?.mandate_details?.max_amount;
  return {
    reference,
    mandateId: t?.id,
    customerId: t?.customer_id || extra.customerId,
    status: TOKEN_STATUS[raw] || 'pending',
    rawStatus: raw,
    method: t?.method,
    maxAmountMinor: typeof max === 'number' ? max : undefined,
    ...extra,
  };
}

/** Razorpay method name for our mandate method. */
function mandateMethod(m?: string): 'upi' | 'card' | 'emandate' {
  if (m === 'card') return 'card';
  if (m === 'emandate' || m === 'enach' || m === 'nach') return 'emandate';
  return 'upi';
}

export const razorpayAdapter: PaymentGatewayAdapter = {
  code: 'razorpay',
  capabilities: {
    currencies: ['INR'],
    trialWithMandate: true,
    planChangeInPlace: true,
    cancelAtCycleEnd: true,
    partialRefunds: true,
    checkoutMode: 'sdk',
    merchantInitiatedRecurring: true,
  },

  isConfigured(ctx) {
    return !!ctx.credentials.keyId && !!ctx.credentials.keySecret;
  },

  async createMandate(ctx, input) {
    const customer = await call<{ id: string }>(ctx, 'POST', '/customers', {
      name: input.customer.name.slice(0, 50),
      email: input.customer.email,
      contact: input.customer.phone || undefined,
      fail_existing: '0',          // return the existing customer for this email/contact
      notes: { workspaceId: input.customer.workspaceId },
    });
    const method = mandateMethod(input.method);
    // eNACH authorisations are ₹0; card and UPI need a small authorisation amount, refunded once the token is confirmed.
    const authAmount = method === 'emandate' ? 0 : 100;
    const order = await call<{ id: string }>(ctx, 'POST', '/orders', {
      amount: authAmount,
      currency: input.currency,
      customer_id: customer.id,
      method,
      payment_capture: true,
      receipt: `mandate_${input.reference}`.slice(0, 40),
      notes: { subscriptionRef: input.reference, workspaceId: input.customer.workspaceId, purpose: 'mandate' },
      token: {
        max_amount: input.maxAmountMinor,
        expire_at: toUnix(new Date(Date.now() + 10 * 365 * 86_400_000)),
        frequency: 'as_presented',
      },
    });
    return {
      mandate: { reference: order.id, customerId: customer.id, status: 'pending', method, maxAmountMinor: input.maxAmountMinor, authAmountMinor: authAmount },
      checkout: {
        gateway: 'razorpay',
        mode: 'sdk',
        kind: 'mandate',
        reference: order.id,
        amountMinor: authAmount,
        currency: input.currency,
        allowedMethods: [method],
        payload: {
          key: ctx.credentials.keyId,
          order_id: order.id,
          customer_id: customer.id,
          recurring: '1',
          method,
          amount: authAmount,
          currency: input.currency,
          name: ctx.brandName,
          description: input.description,
          prefill: { name: input.customer.name, email: input.customer.email, contact: input.customer.phone || undefined, method },
          notes: { subscriptionRef: input.reference },
        },
      },
    };
  },

  async fetchMandate(ctx, reference, hint = {}) {
    let payment: any = null;
    if (hint.paymentId) payment = await call(ctx, 'GET', `/payments/${encodeURIComponent(hint.paymentId)}`).catch(() => null);
    if (!payment) {
      const res = await call<{ items: any[] }>(ctx, 'GET', `/orders/${encodeURIComponent(reference)}/payments`);
      const items = res.items || [];
      payment = items.find((p) => p.status === 'captured' || p.status === 'authorized') || null;
      if (!payment) {
        const failed = items.length > 0 && items.every((p) => p.status === 'failed');
        return { reference, status: failed ? 'failed' : 'pending', rawStatus: failed ? 'payment_failed' : 'awaiting_payment' };
      }
    }
    const tokenId = payment.token_id || hint.mandateId;
    const customerId = payment.customer_id || hint.customerId;
    const base = { customerId, authPaymentId: payment.id, authAmountMinor: payment.amount, method: payment.method };
    if (!tokenId || !customerId) return { reference, status: 'pending', rawStatus: 'token_not_created', ...base };
    const token = await call(ctx, 'GET', `/customers/${encodeURIComponent(customerId)}/tokens/${encodeURIComponent(tokenId)}`);
    return normalizeToken(token, reference, base);
  },

  async chargeMandate(ctx, input) {
    // Idempotent per intent: a retry after a timeout finds the order (receipt = intent id)
    // and any payment already raised on it, instead of debiting twice.
    const receipt = input.intentId.slice(0, 40);
    // If this lookup fails we must NOT go on and create another order — the error propagates and the scheduler retries later.
    const found = await call<{ items: any[] }>(ctx, 'GET', `/orders?receipt=${encodeURIComponent(receipt)}&count=10`);
    let order: { id: string } | null = (found.items || []).find((o) => o?.notes?.intentId === input.intentId) || null;
    if (order) {
      const pays = await call<{ items: any[] }>(ctx, 'GET', `/orders/${encodeURIComponent(order.id)}/payments`);
      const raised = (pays.items || []).find((p) => p.status !== 'failed');
      if (raised) return { orderId: order.id, paymentId: raised.id, status: raised.status === 'captured' ? 'succeeded' : 'pending' };
    } else {
      order = await call<{ id: string }>(ctx, 'POST', '/orders', {
        amount: input.amountMinor,
        currency: input.currency,
        payment_capture: true,
        receipt,
        notes: { intentId: input.intentId, workspaceId: input.customer.workspaceId, purpose: 'recurring_charge' },
      });
    }
    const res = await call<{ razorpay_payment_id?: string; razorpay_order_id?: string }>(ctx, 'POST', '/payments/create/recurring', {
      email: input.customer.email,
      contact: input.customer.phone || undefined,
      amount: input.amountMinor,
      currency: input.currency,
      order_id: order.id,
      customer_id: input.customerId,
      token: input.mandateId,
      recurring: '1',
      description: input.description.slice(0, 250),
      notes: { intentId: input.intentId },
    });
    return { orderId: order.id, paymentId: res.razorpay_payment_id || undefined, status: 'pending' };
  },

  async revokeMandate(ctx, mandate) {
    if (!mandate.customerId) throw new GatewayError('razorpay', 'Razorpay needs the customer id to cancel a token', 422);
    await call(ctx, 'PUT', `/customers/${encodeURIComponent(mandate.customerId)}/tokens/${encodeURIComponent(mandate.mandateId)}/cancel`, {});
  },

  async fetchPayment(ctx, paymentId) {
    return normalizePayment(await call(ctx, 'GET', `/payments/${encodeURIComponent(paymentId)}`));
  },

  async ensurePlan(ctx, plan: PlanForGateway) {
    const created = await call<{ id: string }>(ctx, 'POST', '/plans', {
      period: plan.interval === 'year' ? 'yearly' : 'monthly',
      interval: 1,
      item: {
        name: `${ctx.brandName} ${plan.planName} (${plan.interval === 'year' ? 'annual' : 'monthly'})`,
        amount: plan.chargeAmountMinor,
        currency: plan.currency,
        description: `${plan.priceId} — price incl. GST`,
      },
      notes: { priceId: plan.priceId, planCode: plan.planCode },
    });
    return { gatewayPlanId: created.id };
  },

  async createSubscription(ctx, input) {
    const body: Record<string, unknown> = {
      plan_id: input.gatewayPlanId,
      total_count: input.totalCycles,
      quantity: 1,
      customer_notify: 1,
      notes: { workspaceId: input.customer.workspaceId, subscriptionRef: input.reference, priceId: input.plan.priceId },
    };
    if (input.firstChargeAt && input.firstChargeAt.getTime() > Date.now() + 60_000) {
      body.start_at = toUnix(input.firstChargeAt);
    }
    const e = await call(ctx, 'POST', '/subscriptions', body);
    const subscription = normalizeRazorpaySubscription(e);
    return {
      subscription,
      checkout: {
        gateway: 'razorpay',
        mode: 'sdk',
        kind: 'subscription',
        reference: e.id,
        redirectUrl: e.short_url,
        payload: {
          key: ctx.credentials.keyId,
          subscription_id: e.id,
          name: ctx.brandName,
          description: `${input.plan.planName} — ${input.plan.interval === 'year' ? 'annual' : 'monthly'}`,
          prefill: { name: input.customer.name, email: input.customer.email, contact: input.customer.phone || undefined },
          notes: { subscriptionRef: input.reference },
          callback_url: undefined,
        },
      },
    };
  },

  async fetchSubscription(ctx, id) {
    return normalizeRazorpaySubscription(await call(ctx, 'GET', `/subscriptions/${encodeURIComponent(id)}`));
  },

  async changeSubscriptionPlan(ctx, id, gatewayPlanId) {
    try {
      const e = await call(ctx, 'PATCH', `/subscriptions/${encodeURIComponent(id)}`, {
        plan_id: gatewayPlanId,
        schedule_change_at: 'cycle_end',
        customer_notify: 0,
      });
      return normalizeRazorpaySubscription(e);
    } catch (err) {
      // Razorpay only updates some mandate types (e.g. not UPI) and not every
      // status — anything it refuses needs a fresh authorisation.
      if (err instanceof GatewayError && err.status && err.status < 500) {
        throw new GatewayUnsupportedError(`Razorpay could not change the plan in place: ${err.message}`);
      }
      throw err;
    }
  },

  async cancelSubscription(ctx, id, atCycleEnd) {
    const e = await call(ctx, 'POST', `/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: atCycleEnd ? 1 : 0 });
    return normalizeRazorpaySubscription(e);
  },

  async createOrder(ctx, input) {
    const order = await call<{ id: string }>(ctx, 'POST', '/orders', {
      amount: input.amountMinor,
      currency: input.currency,
      payment_capture: true, 
      receipt: input.intentId.slice(0, 40),
      notes: { intentId: input.intentId, workspaceId: input.customer.workspaceId },
    });
    return {
      orderId: order.id,
      checkout: {
        gateway: 'razorpay',
        mode: 'sdk',
        kind: 'order',
        reference: order.id,
        amountMinor: input.amountMinor,
        currency: input.currency,
        allowedMethods: ['upi', 'netbanking', 'card'],
        payload: {
          key: ctx.credentials.keyId,
          order_id: order.id,
          amount: input.amountMinor,
          currency: input.currency,
          name: ctx.brandName,
          description: input.description,
          prefill: { name: input.customer.name, email: input.customer.email, contact: input.customer.phone || undefined },
          notes: { intentId: input.intentId },
        },
      },
    };
  },

  async fetchOrder(ctx, orderId) {
    const res = await call<{ items: any[] }>(ctx, 'GET', `/orders/${encodeURIComponent(orderId)}/payments`);
    const items = res.items || [];
    const captured = items.find((p) => p.status === 'captured');
    if (captured) return normalizePayment(captured);
    // Authorised but not captured (the account's capture setting is manual): capture it now.
    const authorized = items.find((p) => p.status === 'authorized');
    if (authorized) {
      let done: any;
      try {
        done = await call(ctx, 'POST', `/payments/${encodeURIComponent(authorized.id)}/capture`, { amount: authorized.amount, currency: authorized.currency });
      } catch {
        // Another request (verify vs. poll) may have captured it first: read the payment as it is now.
        done = await call(ctx, 'GET', `/payments/${encodeURIComponent(authorized.id)}`);
      }
      return normalizePayment(done);
    }
    if (items.length && items.every((p) => p.status === 'failed')) return normalizePayment(items[items.length - 1]);
    return { orderId, status: 'pending' };
  },

  async verifyCheckoutCallback(ctx, payload) {
    const secret = ctx.credentials.keySecret;
    const paymentId = String(payload.razorpay_payment_id || '');
    const signature = String(payload.razorpay_signature || '');
    if (!secret || !paymentId || !signature) return { ok: false };
    if (payload.razorpay_subscription_id) {
      const subId = String(payload.razorpay_subscription_id);
      return { ok: safeEqual(hmacHex(secret, `${paymentId}|${subId}`), signature), reference: subId, paymentId };
    }
    if (payload.razorpay_order_id) {
      const orderId = String(payload.razorpay_order_id);
      return { ok: safeEqual(hmacHex(secret, `${orderId}|${paymentId}`), signature), reference: orderId, paymentId };
    }
    return { ok: false };
  },

  async refund(ctx, input) {
    const r = await call(ctx, 'POST', `/payments/${encodeURIComponent(input.paymentId)}/refund`, {
      amount: input.amountMinor,
      receipt: input.idempotencyKey.slice(0, 40),
      notes: { reason: input.reason.slice(0, 250) },
    });
    return {
      refundId: r.id,
      paymentId: r.payment_id,
      amountMinor: r.amount,
      status: r.status === 'processed' ? 'succeeded' : r.status === 'failed' ? 'failed' : 'pending',
    };
  },

  async verifyWebhook(ctx, rawBody, headers) {
    const secret = ctx.credentials.webhookSecret;
    const sig = headers['x-razorpay-signature'];
    if (!secret || !sig || !rawBody?.length) return false;
    return safeEqual(hmacHex(secret, rawBody), sig);
  },

  parseWebhook(rawBody, headers): ParsedWebhook {
    const body = JSON.parse(rawBody.toString('utf8'));
    const rawType = String(body?.event || '');
    const eventId = headers['x-razorpay-event-id'] || sha256Hex(rawBody);
    const subEntity = body?.payload?.subscription?.entity;
    const payEntity = body?.payload?.payment?.entity;
    const orderEntity = body?.payload?.order?.entity;
    const subscription = subEntity ? normalizeRazorpaySubscription(subEntity) : undefined;
    const payment = payEntity ? normalizePayment(payEntity) : undefined;
    const ev = (type: GatewayEvent['type'], extra: Partial<GatewayEvent> = {}): GatewayEvent =>
      ({ type, rawType, subscription, payment, reference: subscription?.reference, ...extra });

    let events: GatewayEvent[];
    switch (rawType) {
      case 'subscription.authenticated': events = [ev('subscription.authorised')]; break;
      case 'subscription.activated':     events = [ev('subscription.activated')]; break;
      case 'subscription.charged':       events = [ev('subscription.charged')]; break;
      case 'subscription.pending':       events = [ev('subscription.charge_failed')]; break;
      case 'subscription.halted':
      case 'subscription.paused':        events = [ev('subscription.halted')]; break;
      case 'subscription.cancelled':
      case 'subscription.completed':
      case 'subscription.expired':       events = [ev('subscription.cancelled')]; break;
      case 'subscription.resumed':
      case 'subscription.updated':       events = [ev('subscription.updated')]; break;
      case 'order.paid':
      case 'payment.captured':
        // The small authorisation payment of a mandate registration is not revenue.
        if (orderEntity?.notes?.purpose === 'mandate' || payEntity?.notes?.purpose === 'mandate' || (payEntity?.token_id && !orderEntity?.notes?.intentId && !payEntity?.notes?.intentId && payEntity?.recurring)) {
          events = [ev('mandate.active', {
            reference: orderEntity?.notes?.subscriptionRef || payEntity?.notes?.subscriptionRef,
            mandate: { reference: payment?.orderId || orderEntity?.id, mandateId: payEntity?.token_id, customerId: payEntity?.customer_id, status: 'pending', authPaymentId: payEntity?.id },
          })];
          break;
        }
        if (rawType === 'payment.captured' && !payEntity?.notes?.intentId) { events = [ev('ignored')]; break; }
        events = [ev('payment.succeeded', {
          reference: orderEntity?.notes?.intentId || payEntity?.notes?.intentId,
          payment: payment ? { ...payment, orderId: payment.orderId || orderEntity?.id } : undefined,
        })];
        break;
      case 'payment.failed':
        // One-time orders and our recurring charges; v1 subscription charge failures arrive as subscription.pending.
        if (payEntity?.notes?.purpose === 'mandate') {
          events = [ev('mandate.failed', { reference: payEntity?.notes?.subscriptionRef, mandate: { reference: payment?.orderId || '', status: 'failed' } })];
          break;
        }
        events = payment?.orderId ? [ev('payment.failed', { reference: payEntity?.notes?.intentId })] : [ev('ignored')];
        break;
      case 'token.confirmed':
      case 'token.rejected':
      case 'token.cancelled':
      case 'token.paused': {
        const t = body?.payload?.token?.entity;
        if (!t?.id) { events = [ev('ignored')]; break; }
        const m = normalizeToken(t, '', {});
        events = [ev(rawType === 'token.confirmed' ? 'mandate.active' : rawType === 'token.rejected' ? 'mandate.failed' : 'mandate.cancelled', { mandate: m })];
        break;
      }
      case 'refund.processed':
      case 'refund.failed': {
        const r = body?.payload?.refund?.entity;
        events = r ? [ev(rawType === 'refund.processed' ? 'refund.succeeded' : 'refund.failed', {
          refund: { refundId: r.id, paymentId: r.payment_id, amountMinor: r.amount, status: rawType === 'refund.processed' ? 'succeeded' : 'failed' },
        })] : [ev('ignored')];
        break;
      }
      case 'payment.dispute.created':
      case 'payment.dispute.lost': {
        const d = body?.payload?.dispute?.entity;
        events = d ? [ev(rawType === 'payment.dispute.lost' ? 'dispute.lost' : 'dispute.opened', {
          dispute: { id: d.id, paymentId: d.payment_id, amountMinor: d.amount },
        })] : [ev('ignored')];
        break;
      }
      default: events = [ev('ignored')];
    }
    return { eventId, rawType, events };
  },
};