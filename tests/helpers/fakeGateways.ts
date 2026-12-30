/**
 * In-process fake of the Razorpay REST API, installed by stubbing global
 * `fetch`. Lets integration tests drive the real checkout → verify → finalize
 * → invoice pipeline (and webhooks) without network access.
 *
 *   const rzp = installFakeRazorpay();      // in beforeEach
 *   rzp.capture(orderId)                    // simulate the customer paying
 *   rzp.signOrder(orderId, paymentId)       // checkout callback signature
 *   rzp.webhook(body) → { raw, headers }    // signed webhook delivery
 *   rzp.restore()                           // in afterEach
 */
import crypto from 'crypto';

const KEY_SECRET = () => process.env.RAZORPAY_KEY_SECRET as string;
const WEBHOOK_SECRET = () => process.env.RAZORPAY_WEBHOOK_SECRET as string;
const now = () => Math.floor(Date.now() / 1000);
const hmac = (secret: string, data: string) => crypto.createHmac('sha256', secret).update(data).digest('hex');

export interface FakeRazorpay {
  calls: { method: string; path: string; body: any }[];
  orders: Map<string, any>;
  payments: Map<string, any>;
  subscriptions: Map<string, any>;
  tokens: Map<string, any>;
  /** Make the next call to `pathPrefix` fail with an HTTP status. */
  failNext(pathPrefix: string, status?: number, description?: string): void;
  capture(orderId: string, opts?: { amount?: number; status?: string }): any;
  activate(subId: string, opts?: { periodDays?: number }): { sub: any; payment: any };
  signOrder(orderId: string, paymentId: string): string;
  signSubscription(paymentId: string, subId: string): string;
  webhook(body: any): { raw: string; headers: Record<string, string> };
  restore(): void;
}

export function installFakeRazorpay(): FakeRazorpay {
  const realFetch = global.fetch;
  let seq = 0;
  const id = (p: string) => `${p}_${Date.now().toString(36)}${(++seq).toString(36)}`;
  const failures: { prefix: string; status: number; description: string }[] = [];
  const state: FakeRazorpay = {
    calls: [], orders: new Map(), payments: new Map(), subscriptions: new Map(), tokens: new Map(),
    failNext(prefix, status = 400, description = 'Bad request') { failures.push({ prefix, status, description }); },
    capture(orderId, opts = {}) {
      const o = state.orders.get(orderId);
      const p: any = { id: id('pay'), entity: 'payment', order_id: orderId, amount: opts.amount ?? o.amount, currency: o.currency, status: opts.status ?? 'captured', method: o.method || 'upi', created_at: now(), notes: o.notes };
      if (o.token && o.customer_id) {
        // Mandate authorisation order: Razorpay creates a recurring token for the customer.
        const tok = { id: id('token'), entity: 'token', customer_id: o.customer_id, method: p.method, max_amount: o.token.max_amount, recurring_details: { status: 'confirmed' } };
        state.tokens.set(tok.id, tok);
        Object.assign(p, { token_id: tok.id, customer_id: o.customer_id });
      }
      state.payments.set(p.id, p);
      o.status = 'paid';
      return p;
    },
    activate(subId, opts = {}) {
      const s = state.subscriptions.get(subId);
      const start = now(), end = start + (opts.periodDays ?? 30) * 86400;
      Object.assign(s, { status: 'active', current_start: start, current_end: end, charge_at: end, paid_count: (s.paid_count || 0) + 1 });
      const p = { id: id('pay'), entity: 'payment', amount: s.amount, currency: s.currency || 'INR', status: 'captured', method: 'card', created_at: now(), subscription_id: subId, notes: s.notes };
      state.payments.set(p.id, p);
      return { sub: s, payment: p };
    },
    signOrder: (orderId, paymentId) => hmac(KEY_SECRET(), `${orderId}|${paymentId}`),
    signSubscription: (paymentId, subId) => hmac(KEY_SECRET(), `${paymentId}|${subId}`),
    webhook(body) {
      const raw = JSON.stringify(body);
      return { raw, headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': hmac(WEBHOOK_SECRET(), raw), 'x-razorpay-event-id': id('evt') } };
    },
    restore() { global.fetch = realFetch; },
  };

  const reply = (status: number, body: any) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  global.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (!/razorpay/.test(url.hostname)) return reply(404, { message: `fakeGateways: no fake for ${url.hostname}` });
    const method = String(init.method || 'GET').toUpperCase();
    const path = url.pathname.replace(/^\/v1/, '');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    state.calls.push({ method, path, body });
    const f = failures.findIndex((x) => path.startsWith(x.prefix));
    if (f >= 0) { const [x] = failures.splice(f, 1); return reply(x.status, { error: { code: 'BAD_REQUEST_ERROR', description: x.description } }); }
    let m: RegExpMatchArray | null;
    if (method === 'POST' && path === '/customers') return reply(200, { id: id('cust'), entity: 'customer', name: body.name, email: body.email });
    if (method === 'GET' && path === '/orders') {
      const receipt = url.searchParams.get('receipt');
      return reply(200, { items: [...state.orders.values()].filter((o) => o.receipt === receipt) });
    }
    if ((m = path.match(/^\/customers\/([^/]+)\/tokens\/([^/]+)(\/cancel)?$/))) {
      const tok = state.tokens.get(decodeURIComponent(m[2])); if (!tok) return reply(404, { error: { description: 'token not found' } });
      if (m[3]) tok.recurring_details.status = 'cancelled';
      return reply(200, tok);
    }
    if (method === 'POST' && path === '/payments/create/recurring') {
      const o = state.orders.get(body.order_id);
      const p = { id: id('pay'), entity: 'payment', order_id: body.order_id, amount: body.amount, currency: body.currency, status: 'captured', method: 'upi', token_id: body.token, customer_id: body.customer_id, created_at: now(), notes: { ...(o?.notes || {}), ...(body.notes || {}) } };
      state.payments.set(p.id, p);
      if (o) o.status = 'paid';
      return reply(200, { razorpay_payment_id: p.id, razorpay_order_id: body.order_id });
    }
    if (method === 'POST' && path === '/orders') {
      const o = { id: id('order'), entity: 'order', amount: body.amount, currency: body.currency, receipt: body.receipt, status: 'created', notes: body.notes || {}, customer_id: body.customer_id, token: body.token, method: body.method };
      state.orders.set(o.id, o);
      return reply(200, o);
    }
    if (method === 'GET' && (m = path.match(/^\/orders\/([^/]+)\/payments$/))) {
      return reply(200, { items: [...state.payments.values()].filter((p) => p.order_id === m![1]) });
    }
    if (method === 'POST' && path === '/plans') return reply(200, { id: id('plan'), item: body.item, period: body.period });
    if (method === 'POST' && path === '/subscriptions') {
      const s = { id: id('sub'), entity: 'subscription', plan_id: body.plan_id, status: 'created', total_count: body.total_count, notes: body.notes || {}, short_url: 'https://rzp.io/i/fake', amount: 0 };
      state.subscriptions.set(s.id, s);
      return reply(200, s);
    }
    if ((m = path.match(/^\/subscriptions\/([^/]+)\/cancel$/)) && method === 'POST') {
      const s = state.subscriptions.get(decodeURIComponent(m[1])); if (!s) return reply(404, { error: { description: 'not found' } });
      s.status = body?.cancel_at_cycle_end ? s.status : 'cancelled';
      return reply(200, s);
    }
    if ((m = path.match(/^\/subscriptions\/([^/]+)$/))) {
      const s = state.subscriptions.get(decodeURIComponent(m[1])); if (!s) return reply(404, { error: { description: 'not found' } });
      if (method === 'PATCH') Object.assign(s, { plan_id: body.plan_id });
      return reply(200, s);
    }
    if ((m = path.match(/^\/payments\/([^/]+)\/refund$/)) && method === 'POST') {
      return reply(200, { id: id('rfnd'), payment_id: decodeURIComponent(m[1]), amount: body.amount, status: 'processed' });
    }
    if ((m = path.match(/^\/payments\/([^/]+)\/capture$/))) {
      const p = state.payments.get(decodeURIComponent(m[1])); p.status = 'captured'; return reply(200, p);
    }
    if ((m = path.match(/^\/payments\/([^/]+)$/))) {
      const p = state.payments.get(decodeURIComponent(m[1])); return p ? reply(200, p) : reply(404, { error: { description: 'not found' } });
    }
    return reply(404, { error: { description: `fakeGateways: unhandled ${method} ${path}` } });
  }) as any;
  return state;
}

// ─── Cashfree + PayPal ──────────────────────────────────────────────────────
/**
 * Fakes for Cashfree (orders, refunds, signed webhooks) and PayPal (OAuth,
 * orders → approve → capture, refunds, webhook verification). Hosts are set
 * in tests/setup/env.ts (CASHFREE_API_BASE / PAYPAL_API_BASE). Install
 * together with the Razorpay fake: `installFakeGateways()`.
 */
export interface FakeGateways {
  razorpay: FakeRazorpay;
  cashfree: { orders: Map<string, any>; subscriptions: Map<string, any>; pay(orderId: string, opts?: { amount?: number; status?: string }): any; authorise(subscriptionId: string): void; webhook(body: any): { raw: string; headers: Record<string, string> } };
  paypal: { orders: Map<string, any>; subscriptions: Map<string, any>; activate(subId: string, opts?: { paid?: boolean }): any; approve(orderId: string): void; webhook(body: any): { raw: string; headers: Record<string, string> }; verification: 'SUCCESS' | 'FAILURE' };
  calls: { host: string; method: string; path: string; body: any }[];
  restore(): void;
}

export function installFakeGateways(): FakeGateways {
  const razorpay = installFakeRazorpay();
  const rzpFetch = global.fetch;
  let seq = 0;
  const id = (p: string) => `${p}_${Date.now().toString(36)}${(++seq).toString(36)}`;
  const reply = (status: number, body: any) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const cfOrders = new Map<string, any>(), cfPayments = new Map<string, any[]>(), ppOrders = new Map<string, any>();
  const cfSubs = new Map<string, any>(), cfSubPayments = new Map<string, any>();
  const ppSubs = new Map<string, any>();
  const calls: FakeGateways['calls'] = [];
  const out: FakeGateways = {
    razorpay, calls,
    cashfree: {
      orders: cfOrders,
      subscriptions: cfSubs,
      authorise(subscriptionId) { const sub = cfSubs.get(subscriptionId); sub.subscription_status = 'ACTIVE'; sub.authorization_details = { ...(sub.authorization_details || {}), payment_method: 'upi' }; },
      pay(orderId, opts = {}) {
        const o = cfOrders.get(orderId);
        const p = { cf_payment_id: Number(String(Date.now()).slice(-9)) + ++seq, order_id: orderId, payment_status: opts.status ?? 'SUCCESS', payment_amount: opts.amount ?? o.order_amount, payment_currency: o.order_currency, payment_group: 'upi', payment_completion_time: new Date().toISOString() };
        cfPayments.set(orderId, [...(cfPayments.get(orderId) || []), p]);
        if (p.payment_status === 'SUCCESS') o.order_status = 'PAID';
        return p;
      },
      webhook(body) {
        const raw = JSON.stringify(body), ts = String(Math.floor(Date.now() / 1000));
        const sig = crypto.createHmac('sha256', process.env.CASHFREE_SECRET_KEY as string).update(ts + raw).digest('base64');
        return { raw, headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig, 'x-webhook-timestamp': ts, 'x-idempotency-key': id('cfevt') } };
      },
    },
    paypal: {
      orders: ppOrders,
      subscriptions: ppSubs,
      activate(subId, opts = { paid: true }) {
        const sub = ppSubs.get(subId);
        sub.status = 'ACTIVE';
        sub.billing_info = { next_billing_time: new Date(Date.now() + 30 * 864e5).toISOString(), failed_payments_count: 0, ...(opts.paid ? { last_payment: { amount: { value: '10.00', currency_code: 'USD' }, time: new Date().toISOString() } } : {}) };
        return sub;
      },
      verification: 'SUCCESS',
      approve(orderId) { ppOrders.get(orderId).status = 'APPROVED'; },
      webhook(body) {
        const raw = JSON.stringify(body);
        return { raw, headers: { 'Content-Type': 'application/json', 'paypal-transmission-id': id('pptx'), 'paypal-transmission-time': new Date().toISOString(), 'paypal-transmission-sig': 'sig', 'paypal-cert-url': 'https://api.paypal.com/cert.pem', 'paypal-auth-algo': 'SHA256withRSA' } };
      },
    },
    restore() { razorpay.restore(); },
  };

  global.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = String(init.method || 'GET').toUpperCase();
    let body: any;
    try { body = init.body ? JSON.parse(String(init.body)) : undefined; } catch { body = String(init.body); }
    if (url.hostname === 'cashfree.fake') {
      const path = url.pathname.replace(/^\/pg/, '');
      calls.push({ host: 'cashfree', method, path, body });
      let m: RegExpMatchArray | null;
      if (method === 'POST' && path === '/subscriptions/pay') {
        const pmt = { cf_payment_id: ++seq + 9000, payment_id: body.payment_id, subscription_id: body.subscription_id, payment_status: 'SUCCESS', payment_amount: body.payment_amount, payment_currency: 'INR', payment_completion_time: new Date().toISOString() };
        cfSubPayments.set(`${body.subscription_id}|${body.payment_id}`, pmt);
        return reply(200, pmt);
      }
      if (method === 'POST' && path === '/subscriptions') {
        const sub = { ...body, cf_subscription_id: id('cfsub'), subscription_status: 'INITIALIZED', subscription_session_id: id('subsession') };
        cfSubs.set(body.subscription_id, sub);
        return reply(200, sub);
      }
      if ((m = path.match(/^\/subscriptions\/([^/]+)\/payments\/([^/]+)$/))) {
        const pmt = cfSubPayments.get(`${decodeURIComponent(m[1])}|${decodeURIComponent(m[2])}`);
        return pmt ? reply(200, pmt) : reply(404, { message: 'payment not found' });
      }
      if ((m = path.match(/^\/subscriptions\/([^/]+)\/manage$/))) {
        const sub = cfSubs.get(decodeURIComponent(m[1])); if (sub) sub.subscription_status = body.action === 'CANCEL' ? 'CANCELLED' : sub.subscription_status;
        return reply(200, sub || {});
      }
      if ((m = path.match(/^\/subscriptions\/([^/]+)\/refund$/))) return reply(200, { refund_id: body.refund_id, refund_amount: body.refund_amount, refund_status: 'SUCCESS' });
      if ((m = path.match(/^\/subscriptions\/([^/]+)$/))) { const sub = cfSubs.get(decodeURIComponent(m[1])); return sub ? reply(200, sub) : reply(404, { message: 'subscription not found' }); }
      if (method === 'POST' && path === '/orders') {
        const o = { ...body, cf_order_id: id('cf'), order_status: 'ACTIVE', payment_session_id: id('session') };
        cfOrders.set(body.order_id, o);
        return reply(200, o);
      }
      if ((m = path.match(/^\/orders\/([^/]+)\/payments$/))) return reply(200, cfPayments.get(decodeURIComponent(m[1])) || []);
      if ((m = path.match(/^\/orders\/([^/]+)\/refunds$/))) return reply(200, { refund_id: body.refund_id, cf_payment_id: 1, refund_amount: body.refund_amount, refund_status: 'SUCCESS' });
      if ((m = path.match(/^\/orders\/([^/]+)$/))) { const o = cfOrders.get(decodeURIComponent(m[1])); return o ? reply(200, o) : reply(404, { message: 'order not found' }); }
      return reply(404, { message: `fake cashfree: unhandled ${method} ${path}` });
    }
    if (url.hostname === 'paypal.fake') {
      const path = url.pathname;
      calls.push({ host: 'paypal', method, path, body });
      let m: RegExpMatchArray | null;
      if (path === '/v1/oauth2/token') return reply(200, { access_token: 'pp_access', expires_in: 32400 });
      if (method === 'POST' && path === '/v1/catalogs/products') return reply(201, { id: body?.id || id('PROD') });
      if (method === 'POST' && path === '/v1/billing/plans') return reply(201, { id: id('P').toUpperCase(), status: 'ACTIVE', ...body });
      if (method === 'POST' && path === '/v1/billing/subscriptions') {
        const sub = { id: id('I').toUpperCase(), status: 'APPROVAL_PENDING', plan_id: body.plan_id, custom_id: body.custom_id, start_time: body.start_time, links: [{ rel: 'approve', href: 'https://paypal.fake/webapps/billing/subscriptions?ba_token=x' }] };
        ppSubs.set(sub.id, sub);
        return reply(201, sub);
      }
      if ((m = path.match(/^\/v1\/billing\/subscriptions\/([^/]+)\/(cancel|suspend|activate|revise)$/))) {
        const sub = ppSubs.get(decodeURIComponent(m[1])); if (!sub) return reply(404, { message: 'not found' });
        if (m[2] === 'cancel') sub.status = 'CANCELLED'; else if (m[2] === 'suspend') sub.status = 'SUSPENDED'; else if (m[2] === 'activate') sub.status = 'ACTIVE'; else if (body?.plan_id) sub.plan_id = body.plan_id;
        return m[2] === 'revise' ? reply(200, { plan_id: sub.plan_id, links: sub.links }) : new Response(null, { status: 204 });
      }
      if ((m = path.match(/^\/v1\/billing\/subscriptions\/([^/]+)$/))) {
        const sub = ppSubs.get(decodeURIComponent(m[1]));
        if (method === 'PATCH' && sub) return new Response(null, { status: 204 });
        return sub ? reply(200, sub) : reply(404, { message: 'not found' });
      }
      if (method === 'POST' && path === '/v2/checkout/orders') {
        const o = { id: id('PPORD').toUpperCase(), status: 'CREATED', purchase_units: body.purchase_units, links: [{ rel: 'approve', href: 'https://paypal.fake/checkoutnow?token=x' }] };
        ppOrders.set(o.id, o);
        return reply(201, o);
      }
      if ((m = path.match(/^\/v2\/checkout\/orders\/([^/]+)\/capture$/))) {
        const o = ppOrders.get(decodeURIComponent(m[1]));
        const pu = o.purchase_units[0];
        o.status = 'COMPLETED';
        pu.payments = { captures: [{ id: id('CAP'), status: 'COMPLETED', amount: pu.amount, custom_id: pu.custom_id, create_time: new Date().toISOString() }] };
        return reply(201, o);
      }
      if ((m = path.match(/^\/v2\/checkout\/orders\/([^/]+)$/))) { const o = ppOrders.get(decodeURIComponent(m[1])); return o ? reply(200, o) : reply(404, { message: 'not found' }); }
      if ((m = path.match(/^\/v2\/payments\/captures\/([^/]+)\/refund$/))) return reply(201, { id: id('REF'), status: 'COMPLETED', amount: body.amount });
      if (path === '/v1/notifications/verify-webhook-signature') return reply(200, { verification_status: out.paypal.verification });
      return reply(404, { message: `fake paypal: unhandled ${method} ${path}` });
    }
    return rzpFetch(input, init);
  }) as any;
  return out;
}
