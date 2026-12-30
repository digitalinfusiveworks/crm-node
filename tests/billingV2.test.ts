/**
 * Billing v2 (BILLING_V2_PLAN.md) — the pure parts: pricing, coupons, module
 * entitlements, the plan gate, amount verification, the recurring engine's
 * charge maths, mandate adapters (fetch stubbed) and webhook normalisation.
 * DB-backed flows (finalizePayment transaction, scheduler, prepaid lifecycle)
 * need a MongoDB replica set and gateway sandboxes — see the release
 * checklist in BILLING_V2_PLAN.md §13 step 8.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { buildQuote, couponDiscount, monthlyChargeFor, mandateCeiling, proratedIncrease, taxFor } from '../src/services/payments/pricing';
import { verifyAgainstIntent } from '../src/services/payments/paymentService';
import { gateDecision } from '../src/middleware/planGate';
import { modulesOf, effectiveLimits, effectiveFeatures } from '../src/services/entitlementService';
import { normaliseModules, moduleForPath, LIVE_MODULE_KEYS } from '../src/config/billingModules';
import { PLAN_SEEDS, FEATURES, isPrepaidTerm } from '../src/config/plans';
import { chargeLeadMs } from '../src/config/payments';
import { periodForNextCharge, mandateMaxFor, snapshotFromQuote } from '../src/services/payments/subscriptionCommon';
import { computeNextCharge } from '../src/services/payments/recurringEngine';
import { razorpayAdapter } from '../src/services/payments/gateways/razorpay';
import { cashfreeAdapter } from '../src/services/payments/gateways/cashfree';
import { paypalAdapter } from '../src/services/payments/gateways/paypal';
import { sanitizeEvents } from '../src/services/payments/webhookQueue';
import { describeSnapshot } from '../src/services/payments/paymentEffects';

const DAY = 86_400_000;
const tier = { code: 'growth', monthlyMinor: 2_499_00, version: 1 };
const mods = [{ key: 'crm', monthlyMinor: 999_00, version: 1 }, { key: 'hrms', monthlyMinor: 499_00, version: 2 }];

// ─── pricing ───────────────────────────────────────────────────────────────

test('Quote: tier + Σ modules per month, GST on top, monthly also returns the regular charge', () => {
  const q = buildQuote({ currency: 'INR', tier, modules: mods, termMonths: 1 });
  assert.equal(q.monthlyMinor, 3_997_00);
  assert.equal(q.grossMinor, 3_997_00);
  assert.equal(q.discountMinor, 0);
  assert.equal(q.taxMinor, 71_946);           // 18%
  assert.equal(q.totalMinor, 4_716_46);
  assert.deepEqual(q.recurring, { taxableMinor: 3_997_00, taxMinor: 71_946, totalMinor: 4_716_46 });
});

test('Quote: prepaid = monthly × 12 / 24 / 36, no recurring part', () => {
  for (const term of [12, 24, 36]) {
    const q = buildQuote({ currency: 'INR', tier, modules: mods, termMonths: term });
    assert.equal(q.grossMinor, 3_997_00 * term);
    assert.equal(q.recurring, undefined);
    assert.equal(q.totalMinor, q.taxableMinor + q.taxMinor);
  }
  assert.equal(isPrepaidTerm(12), true);
  assert.equal(isPrepaidTerm('24'), true);
  assert.equal(isPrepaidTerm(6), true);   // any whole number of months from 2 to 120; which are on sale is the admin's list
  assert.equal(isPrepaidTerm(1), false);
});

test('Coupons come off the total before GST; never more than the total', () => {
  assert.equal(couponDiscount(10_000_00, { code: 'A', type: 'percent', value: 10 }), 1_000_00);
  assert.equal(couponDiscount(10_000_00, { code: 'B', type: 'fixed', value: 2_500_00 }), 2_500_00);
  assert.equal(couponDiscount(1_000_00, { code: 'C', type: 'fixed', value: 5_000_00 }), 1_000_00);
  assert.equal(couponDiscount(1_000_00, { code: 'D', type: 'percent', value: 150 }), 1_000_00);
  assert.equal(couponDiscount(1_000_00, null), 0);

  const prepaid = buildQuote({ currency: 'INR', tier, modules: mods, termMonths: 12, coupon: { code: 'YEAR10', type: 'percent', value: 10 } });
  assert.equal(prepaid.discountMinor, Math.round(3_997_00 * 12 * 0.1));
  assert.equal(prepaid.taxableMinor, 3_997_00 * 12 - prepaid.discountMinor);
  assert.equal(prepaid.taxMinor, Math.round(prepaid.taxableMinor * 0.18));
  assert.equal(prepaid.couponCode, 'YEAR10');

  // Monthly: the coupon is priced on ONE month (the first paid charge); the regular charge has no discount.
  const monthly = buildQuote({ currency: 'INR', tier, modules: mods, termMonths: 1, coupon: { code: 'FIRST50', type: 'percent', value: 50 } });
  assert.equal(monthly.discountMinor, 1_998_50);
  assert.equal(monthly.recurring!.taxableMinor, 3_997_00);
});

test('USD is an export: no GST', () => {
  const q = buildQuote({ currency: 'USD', tier: { code: 'growth', monthlyMinor: 49_00 }, modules: [{ key: 'crm', monthlyMinor: 19_00 }], termMonths: 1 });
  assert.equal(q.taxMinor, 0);
  assert.equal(q.totalMinor, 68_00);
});

test('Monthly charge applies the one-time coupon at most up to the subtotal', () => {
  assert.deepEqual(monthlyChargeFor(1_000_00, 'INR', 0), { taxableMinor: 1_000_00, taxMinor: 18_000, totalMinor: 1_180_00, discountMinor: 0 });
  assert.equal(monthlyChargeFor(1_000_00, 'INR', 250_00).taxableMinor, 750_00);
  assert.equal(monthlyChargeFor(1_000_00, 'INR', 5_000_00).taxableMinor, 0);
});

test('Mandate ceiling = 2× the GST-inclusive monthly total, rounded up to a rupee', () => {
  assert.equal(mandateCeiling(4_716_46, 2), 9_433_00);
  assert.equal(mandateMaxFor(3_997_00, 'INR'), 9_433_00);
});

test('Prorated increase: (new − old) × term × remaining fraction; nothing for a decrease', () => {
  assert.equal(proratedIncrease(1_000_00, 2_000_00, 1, 0.5), 500_00);
  assert.equal(proratedIncrease(1_000_00, 2_000_00, 12, 0.25), 3_000_00);
  assert.equal(proratedIncrease(2_000_00, 1_000_00, 1, 0.5), 0);
  assert.equal(proratedIncrease(1_000_00, 2_000_00, 1, 2), 1_000_00);
});

// ─── amount verification ───────────────────────────────────────────────────

test('A captured payment must match the intent exactly (amount, currency, order, our reference)', () => {
  const intent = { _id: 'int_1', totalMinor: 4_716_46, currency: 'INR', gatewayOrderId: 'order_1' };
  assert.equal(verifyAgainstIntent(intent, { status: 'succeeded', amountMinor: 4_716_46, currency: 'INR', orderId: 'order_1', merchantRef: 'int_1' }), null);
  assert.match(verifyAgainstIntent(intent, { status: 'succeeded', amountMinor: 4_716_45, currency: 'INR', orderId: 'order_1' })!, /amount/);
  assert.match(verifyAgainstIntent(intent, { status: 'succeeded', amountMinor: 4_716_46, currency: 'USD', orderId: 'order_1' })!, /currency/);
  assert.match(verifyAgainstIntent(intent, { status: 'succeeded', amountMinor: 4_716_46, currency: 'INR', orderId: 'order_2' })!, /order/);
  assert.match(verifyAgainstIntent(intent, { status: 'succeeded', amountMinor: 4_716_46, currency: 'INR', merchantRef: 'int_2' })!, /reference/);
  assert.match(verifyAgainstIntent(intent, { status: 'succeeded', currency: 'INR' })!, /unknown/);
  assert.equal(verifyAgainstIntent(intent, { status: 'succeeded', amountMinor: 4_716_46, currency: 'inr' }), null);
});

// ─── modules & the gate ────────────────────────────────────────────────────

test('Module input is normalised; unknown and coming-soon modules are reported', () => {
  assert.deepEqual(normaliseModules(['HR', 'crm', 'crm']).modules, ['crm', 'hrms']);   // 'hr' is the old name of 'hrms'
  assert.deepEqual(normaliseModules(['crm', 'nope', 'ai']).unknown, ['nope', 'ai']);    // 'ai' was retired
  assert.deepEqual(normaliseModules(['support']).unavailable, ['support']);
  assert.deepEqual(normaliseModules('crm').modules, []);
  assert.equal(moduleForPath('/api/leads/123'), 'crm');
  assert.equal(moduleForPath('/api/payroll/runs'), 'hrms');
  assert.equal(moduleForPath('/api/tasks'), 'projects');
  assert.equal(moduleForPath('/api/team'), null);
});

test('Every paid feature belongs to a module (or to any paid plan)', () => {
  for (const f of FEATURES) assert.ok(f.module === 'any' || LIVE_MODULE_KEYS.includes(f.module as any), `${f.key} → ${f.module}`);
});

test('Entitlements: trial/paid modules, legacy rows get every module, module-scoped limits fall back to Free', () => {
  assert.deepEqual(modulesOf({ modules: ['crm'] }, true), ['crm']);
  assert.deepEqual(modulesOf({ modules: [] }, true), LIVE_MODULE_KEYS);
  assert.deepEqual(modulesOf({ modules: ['crm'] }, false), []);
  const free = PLAN_SEEDS[0].limits, growth = PLAN_SEEDS.find((p) => p.code === 'growth')!.limits;
  const crmOnly = effectiveLimits(growth, free, ['crm'], true);
  assert.equal(crmOnly.seats, growth.seats);                // tier quota
  assert.equal(crmOnly.maxProjects, free.maxProjects);      // Projects not bought → Free cap
  assert.equal(crmOnly.maxDealPipelines, growth.maxDealPipelines);
  assert.equal(effectiveLimits(growth, free, ['projects'], true).maxProjects, null);
  assert.deepEqual(effectiveLimits(growth, free, ['crm'], false), free);
  const feats = effectiveFeatures(PLAN_SEEDS.find((p) => p.code === 'growth')!.features, ['crm', 'clients'], true);
  assert.ok(feats.includes('clients') && feats.includes('globalSearch') && !feats.includes('payroll') && !feats.includes('invoicing'));
  assert.deepEqual(effectiveFeatures(PLAN_SEEDS.find((p) => p.code === 'growth')!.features, ['crm'], false), []);
});

test('Plan gate: module owned → open; not owned → MODULE_NOT_IN_PLAN; Free → FEATURE_NOT_IN_PLAN; expired → SUBSCRIPTION_EXPIRED', () => {
  const paidCrm = { features: effectiveFeatures(PLAN_SEEDS.find((p) => p.code === 'growth')!.features, ['crm', 'clients'], true), modules: ['crm', 'clients'] as any, paid: true, state: 'active' as const, tier: 'growth' as const, planName: 'Growth' };
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/clients' }, paidCrm), { allow: true });
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/leads' }, paidCrm), { allow: true });        // not a paid feature
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/search' }, paidCrm), { allow: true });      // 'any' feature
  const payroll = gateDecision({ method: 'GET', path: '/api/payroll/runs' }, paidCrm);
  assert.equal(payroll.allow, false);
  assert.equal((payroll as any).body.code, 'MODULE_NOT_IN_PLAN');
  assert.equal((payroll as any).body.module, 'hrms');
  const free = { features: [], modules: [], paid: false, state: 'free' as const, tier: 'free' as const, planName: 'Free Forever' };
  assert.equal((gateDecision({ method: 'GET', path: '/api/clients' }, free) as any).body.code, 'FEATURE_NOT_IN_PLAN');
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/leads' }, free), { allow: true });
  const expired = { ...free, state: 'expired' as const };
  assert.equal((gateDecision({ method: 'GET', path: '/api/clients' }, expired) as any).body.code, 'SUBSCRIPTION_EXPIRED');
});

// ─── recurring engine maths ────────────────────────────────────────────────

function sub(over: Record<string, any> = {}): any {
  const snap = snapshotFromQuote(buildQuote({ currency: 'INR', tier, modules: mods, termMonths: 1, coupon: { code: 'FIRST50', type: 'percent', value: 50 } }));
  return { status: 'active', paidCount: 3, currency: 'INR', amountMinor: snap.monthlyMinor, interval: 'month', priceSnapshot: snap, couponPending: false, pendingChange: null, ...over };
}

test('Next charge: renewals continue from the period end; trial charges from trial end; first no-trial charge pays the running period', () => {
  const end = new Date('2026-11-15T00:00:00Z');
  assert.deepEqual(periodForNextCharge({ status: 'active', paidCount: 2, currentPeriodStart: new Date('2026-10-15T00:00:00Z'), currentPeriodEnd: end, nextChargeAt: end }, new Date('2026-11-14T00:00:00Z')),
    { start: end, end: new Date('2026-12-15T00:00:00Z') });
  const trialEnd = new Date('2026-11-10T00:00:00Z');
  assert.deepEqual(periodForNextCharge({ status: 'trialing', paidCount: 0, trialEnd, nextChargeAt: trialEnd }, new Date('2026-11-09T00:00:00Z')).start, trialEnd);
  const now = new Date('2026-10-11T00:00:00Z');
  const cur = { status: 'active' as const, paidCount: 0, currentPeriodStart: now, currentPeriodEnd: new Date('2026-11-11T00:00:00Z'), nextChargeAt: now };
  assert.deepEqual(periodForNextCharge(cur, now), { start: now, end: new Date('2026-11-11T00:00:00Z') });
});

test('Next charge amount: snapshot price, minus the unused monthly coupon once, with a due pending change applied', () => {
  const due = new Date('2026-11-15T00:00:00Z');
  const plain = computeNextCharge(sub({ nextChargeAt: due, currentPeriodEnd: due }), new Date('2026-11-14T00:00:00Z'));
  assert.equal(plain.amounts.taxableMinor, 3_997_00);
  assert.equal(plain.snapshotAfter, undefined);

  const withCoupon = computeNextCharge(sub({ couponPending: true, nextChargeAt: due, currentPeriodEnd: due }), new Date('2026-11-14T00:00:00Z'));
  assert.equal(withCoupon.discountMinor, 1_998_50);
  assert.equal(withCoupon.amounts.taxableMinor, 1_998_50);

  const downgrade = snapshotFromQuote(buildQuote({ currency: 'INR', tier, modules: [mods[0]], termMonths: 1 }));
  const later = computeNextCharge(sub({ nextChargeAt: due, currentPeriodEnd: due, pendingChange: { planCode: 'growth', snapshot: downgrade, effectiveAt: due } }));
  assert.equal(later.amounts.taxableMinor, 3_498_00);
  assert.equal(later.snapshotAfter?.monthlyMinor, 3_498_00);

  const notYet = computeNextCharge(sub({ nextChargeAt: due, currentPeriodEnd: due, pendingChange: { planCode: 'growth', snapshot: downgrade, effectiveAt: new Date(due.getTime() + 10 * DAY) } }));
  assert.equal(notYet.amounts.taxableMinor, 3_997_00);
});

test('Charge lead time: UPI Autopay and Cashfree are raised 26 h early; card / eNACH on the day', () => {
  assert.equal(chargeLeadMs('razorpay', 'upi'), 26 * 3_600_000);
  assert.equal(chargeLeadMs('razorpay', 'card'), 0);
  assert.equal(chargeLeadMs('razorpay', 'emandate'), 0);
  assert.equal(chargeLeadMs('cashfree', 'card'), 26 * 3_600_000);
});

test('Invoice line text names the tier and modules', () => {
  assert.equal(describeSnapshot({ tierCode: 'growth', modules: [{ key: 'crm', monthlyMinor: 1 }, { key: 'hr', monthlyMinor: 1 }] } as any), 'Growth plan with CRM, HRMS');
});

// ─── adapters (fetch stubbed — no network) ─────────────────────────────────

type Call = { url: string; method: string; body: any; headers: Record<string, string> };
function stubFetch(responder: (c: Call) => any): { calls: Call[]; restore: () => void } {
  const calls: Call[] = [];
  const orig = globalThis.fetch;
  (globalThis as any).fetch = async (url: string, init: any) => {
    const c: Call = { url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers };
    calls.push(c);
    const out = responder(c);
    return new Response(JSON.stringify(out ?? {}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

const rzp = { mode: 'test' as const, credentials: { keyId: 'rzp_test_key', keySecret: 'secret', webhookSecret: 'wh' }, brandName: 'KeywordsFly' };
const customer = { workspaceId: 'ws1', name: 'Acme', email: 'a@acme.test', phone: '9999999999' };

test('Razorpay mandate: customer + order with a token block; checkout gets only public ids', async () => {
  const f = stubFetch((c) => (c.url.endsWith('/customers') ? { id: 'cust_1' } : { id: 'order_m1' }));
  try {
    const { mandate, checkout } = await razorpayAdapter.createMandate(rzp, { customer, reference: 'sub1', currency: 'INR', maxAmountMinor: 9_433_00, method: 'upi', description: 'x', returnUrl: 'https://crm.keywordsfly.com/billing/return' });
    const order = f.calls.find((c) => c.url.endsWith('/orders'))!;
    assert.equal(order.body.token.max_amount, 9_433_00);
    assert.equal(order.body.token.frequency, 'as_presented');
    assert.equal(order.body.customer_id, 'cust_1');
    assert.equal(order.body.method, 'upi');
    assert.equal(order.body.amount, 100);
    assert.equal(order.body.notes.purpose, 'mandate');
    assert.deepEqual([mandate.reference, mandate.customerId, mandate.status], ['order_m1', 'cust_1', 'pending']);
    assert.equal(checkout.payload.recurring, '1');
    assert.equal(checkout.payload.key, 'rzp_test_key');
    assert.ok(!JSON.stringify(checkout).includes('secret'), 'no secret in the checkout session');
  } finally { f.restore(); }

  const g = stubFetch(() => ({ id: 'order_e' }));
  try {
    await razorpayAdapter.createMandate(rzp, { customer, reference: 'sub2', currency: 'INR', maxAmountMinor: 1_000_00, method: 'emandate', description: 'x', returnUrl: 'r' });
    assert.equal(g.calls.find((c) => c.url.endsWith('/orders'))!.body.amount, 0); // eNACH authorises with ₹0
  } finally { g.restore(); }
});

test('Razorpay mandate state: order → payment → token status', async () => {
  const f = stubFetch((c) => {
    if (c.url.includes('/orders/order_m1/payments')) return { items: [{ id: 'pay_a', status: 'captured', token_id: 'token_1', customer_id: 'cust_1', amount: 100, method: 'upi' }] };
    if (c.url.includes('/tokens/token_1')) return { id: 'token_1', method: 'upi', max_amount: 9_433_00, recurring_details: { status: 'confirmed' } };
    return {};
  });
  try {
    const m = await razorpayAdapter.fetchMandate(rzp, 'order_m1');
    assert.deepEqual([m.status, m.mandateId, m.customerId, m.maxAmountMinor, m.authPaymentId], ['active', 'token_1', 'cust_1', 9_433_00, 'pay_a']);
  } finally { f.restore(); }
});

test('Razorpay recurring charge: order for the exact amount, then a recurring payment on the token', async () => {
  const f = stubFetch((c) => (c.method === 'GET' ? { items: [] } : c.url.endsWith('/orders') ? { id: 'order_c1' } : { razorpay_payment_id: 'pay_c1', razorpay_order_id: 'order_c1' }));
  try {
    const r = await razorpayAdapter.chargeMandate(rzp, { mandateId: 'token_1', customerId: 'cust_1', customer, amountMinor: 4_716_46, currency: 'INR', intentId: 'int_9', description: 'Nov', debitAt: new Date() });
    const [order, pay] = f.calls.filter((c) => c.method === 'POST');
    assert.equal(order.body.amount, 4_716_46);
    assert.equal(order.body.notes.intentId, 'int_9');
    assert.ok(pay.url.endsWith('/payments/create/recurring'));
    assert.deepEqual([pay.body.token, pay.body.customer_id, pay.body.order_id, pay.body.amount, pay.body.recurring], ['token_1', 'cust_1', 'order_c1', 4_716_46, '1']);
    assert.deepEqual(r, { orderId: 'order_c1', paymentId: 'pay_c1', status: 'pending' });
  } finally { f.restore(); }
});

test('Razorpay recurring charge is idempotent per intent: a retry after a timeout reuses the order and its payment', async () => {
  const f = stubFetch((c) => {
    if (c.url.includes('/orders?receipt=')) return { items: [{ id: 'order_c1', notes: { intentId: 'int_9' } }] };
    if (c.url.includes('/orders/order_c1/payments')) return { items: [{ id: 'pay_c1', status: 'created' }] };
    return {};
  });
  try {
    const r = await razorpayAdapter.chargeMandate(rzp, { mandateId: 'token_1', customerId: 'cust_1', customer, amountMinor: 4_716_46, currency: 'INR', intentId: 'int_9', description: 'Nov', debitAt: new Date() });
    assert.deepEqual(r, { orderId: 'order_c1', paymentId: 'pay_c1', status: 'pending' });
    assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0, 'no second order or debit');
  } finally { f.restore(); }
});

test('Plan gate matches paths case-insensitively', () => {
  const free = { features: [], modules: [], paid: false, state: 'free' as const, tier: 'free' as const, planName: 'Free Forever' };
  assert.equal(gateDecision({ method: 'GET', path: '/API/Invoices' }, free).allow, false);
});

test('Razorpay webhooks: token events and the mandate authorisation payment are mandate events, not revenue', () => {
  const tok = razorpayAdapter.parseWebhook(Buffer.from(JSON.stringify({ event: 'token.confirmed', payload: { token: { entity: { id: 'token_1', customer_id: 'cust_1', recurring_details: { status: 'confirmed' } } } } })), {});
  assert.equal(tok.events[0].type, 'mandate.active');
  assert.equal(tok.events[0].mandate?.mandateId, 'token_1');
  const cancelled = razorpayAdapter.parseWebhook(Buffer.from(JSON.stringify({ event: 'token.cancelled', payload: { token: { entity: { id: 'token_1', recurring_details: { status: 'cancelled' } } } } })), {});
  assert.equal(cancelled.events[0].type, 'mandate.cancelled');
  const auth = razorpayAdapter.parseWebhook(Buffer.from(JSON.stringify({ event: 'order.paid', payload: { order: { entity: { id: 'order_m1', notes: { purpose: 'mandate', subscriptionRef: 'sub1' } } }, payment: { entity: { id: 'pay_a', status: 'captured', amount: 100, order_id: 'order_m1', token_id: 'token_1' } } } })), {});
  assert.equal(auth.events[0].type, 'mandate.active');
  assert.equal(auth.events[0].reference, 'sub1');
  const charge = razorpayAdapter.parseWebhook(Buffer.from(JSON.stringify({ event: 'order.paid', payload: { order: { entity: { id: 'order_c1', notes: { intentId: 'int_9' } } }, payment: { entity: { id: 'pay_c1', status: 'captured', amount: 4_716_46, currency: 'INR', order_id: 'order_c1', notes: { intentId: 'int_9' } } } } })), {});
  assert.deepEqual([charge.events[0].type, charge.events[0].payment?.merchantRef, charge.events[0].payment?.amountMinor], ['payment.succeeded', 'int_9', 4_716_46]);
});

test('Cashfree on-demand: charge is scheduled ≥ 24 h out with our intent id as the payment id', async () => {
  const ctx = { mode: 'test' as const, credentials: { appId: 'app', secretKey: 'sk' }, brandName: 'KeywordsFly' };
  const f = stubFetch(() => ({ cf_payment_id: 123, payment_status: 'INITIALIZED' }));
  try {
    const before = Date.now();
    const r = await cashfreeAdapter.chargeMandate(ctx, { mandateId: 'kf_od_sub1', customer, amountMinor: 4_716_46, currency: 'INR', intentId: '66f1aa', description: 'Nov', debitAt: new Date() });
    const call = f.calls[0];
    assert.ok(call.url.endsWith('/subscriptions/pay'));
    assert.equal(call.body.payment_id, '66f1aa');
    assert.equal(call.body.payment_amount, 4716.46);
    assert.ok(new Date(call.body.payment_schedule_date).getTime() >= before + 24 * 3_600_000);
    assert.equal(r.paymentId, 'kf_od_sub1|66f1aa');
  } finally { f.restore(); }
});

test('PayPal has no merchant-initiated recurring (monthly USD stays on PayPal subscriptions)', async () => {
  assert.equal(paypalAdapter.capabilities.merchantInitiatedRecurring, false);
  assert.equal(razorpayAdapter.capabilities.merchantInitiatedRecurring, true);
  await assert.rejects(() => paypalAdapter.createMandate({} as any, {} as any), /Vault/);
});

test('Webhook queue stores only normalised fields', () => {
  const [ev] = sanitizeEvents([{
    type: 'payment.succeeded', rawType: 'order.paid', reference: 'int_1',
    payment: { paymentId: 'pay_1', status: 'succeeded', amountMinor: 100, currency: 'INR', email: 'leak@x.test', vpa: 'leak@upi' } as any,
  }]);
  assert.equal(ev.payment?.paymentId, 'pay_1');
  assert.ok(!JSON.stringify(ev).includes('leak'));
});

test('Razorpay mandate callback signature (order|payment) verifies', async () => {
  const sig = crypto.createHmac('sha256', 'secret').update('order_m1|pay_a').digest('hex');
  const r = await razorpayAdapter.verifyCheckoutCallback(rzp, { razorpay_order_id: 'order_m1', razorpay_payment_id: 'pay_a', razorpay_signature: sig });
  assert.deepEqual([r.ok, r.reference, r.paymentId], [true, 'order_m1', 'pay_a']);
});

test('GST helper agrees with the quote', () => {
  assert.deepEqual(taxFor(1_000_00, 'INR'), { taxableMinor: 1_000_00, taxMinor: 18_000, totalMinor: 1_180_00 });
});
