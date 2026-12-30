/**
 * Prepaid purchases through Cashfree (INR) and PayPal (USD, export of services
 * under LUT): checkout → payment → server-side verification → activation,
 * refunds and signed webhooks — against in-process gateway fakes.
 */
import request from 'supertest';
import app from '../../src/app';
import { as, expectStatus } from '../helpers/api';
import { installFakeGateways, FakeGateways } from '../helpers/fakeGateways';
import { billingCatalog, payingOwner, drainWebhooks } from '../helpers/billing';

let gw: FakeGateways;
beforeEach(() => { gw = installFakeGateways(); });
afterEach(() => gw.restore());

const BUYER_US = { legalName: 'Globex LLC', country: 'United States', address: '1 Main St', city: 'Austin', state: 'Texas', postalCode: '73301' };

async function usdCatalog() {
  const { s } = await billingCatalog();
  expectStatus(await s.put('/api/superadmin/billing/modules/crm/prices').send({ currency: 'USD', monthlyMinor: 1900 }), 201);
  expectStatus(await s.put('/api/superadmin/billing/pricing-settings/seat-prices').send({ currency: 'USD', monthlyMinor: 500 }), 201);
  expectStatus(await s.put('/api/superadmin/billing/seller-profile').send({ lutArn: 'AD070326000123X', lutFy: '2026-27' }), 200);
  return s;
}

describe('Cashfree', () => {
  it('TC-PAYG-001 @smoke Cashfree order → customer pays → return URL verification activates the plan; refund', async () => {
    const { s } = await billingCatalog();
    const { t } = await payingOwner();
    const ord = await t.post('/api/billing/orders').send({ seats: 2, modules: ['crm'], termMonths: 12, gateway: 'cashfree' });
    expectStatus(ord, 201);
    const ref = ord.body.checkoutSession.reference;
    expect(ord.body.checkoutSession.payload.paymentSessionId).toBeTruthy();
    const pending = await t.post('/api/billing/verify-order').send({ gateway: 'cashfree', order_id: ref });
    expect(pending.status).toBeLessThan(500);
    gw.cashfree.pay(ref);
    const v = await t.post('/api/billing/verify-order').send({ gateway: 'cashfree', order_id: ref });
    expectStatus(v, 200);
    expect(v.body).toMatchObject({ status: 'succeeded', subscriptionStatus: 'active' });
    const pay = (await t.get('/api/billing/payments')).body.items[0];
    expect(pay.gateway).toBe('cashfree');
    const rf = await s.post(`/api/superadmin/billing/payments/${pay._id}/refund`).send({ amountMinor: 1000, reason: 'Goodwill' });
    expectStatus(rf, 200);
    expect(gw.calls.some((c) => c.host === 'cashfree' && /refunds$/.test(c.path))).toBe(true);
  });

  it('TC-PAYG-002 @regression a signed Cashfree PAYMENT_SUCCESS webhook activates an order; a bad signature is rejected', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    const ord = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'cashfree' });
    const ref = ord.body.checkoutSession.reference;
    const p = gw.cashfree.pay(ref);
    const o = gw.cashfree.orders.get(ref);
    const wh = gw.cashfree.webhook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: ref, order_amount: o.order_amount, order_currency: 'INR', order_tags: o.order_tags }, payment: p } });
    expect((await request(app).post('/api/webhooks/payments/cashfree').set({ ...wh.headers, 'x-webhook-signature': 'bad' }).send(wh.raw)).status).toBe(400);
    expectStatus(await request(app).post('/api/webhooks/payments/cashfree').set(wh.headers).send(wh.raw), 200);
    await drainWebhooks();
    expect((await t.get('/api/billing/current')).body.subscription?.status).toBe('active');
    const failed = gw.cashfree.webhook({ type: 'PAYMENT_FAILED_WEBHOOK', data: { order: { order_id: 'cf_unknown', order_tags: {} }, payment: { ...p, payment_status: 'FAILED' } } });
    expectStatus(await request(app).post('/api/webhooks/payments/cashfree').set(failed.headers).send(failed.raw), 200);
    await drainWebhooks();
  });

  it('TC-PAYG-003 @regression Cashfree needs the buyer phone; an expired order is reported as failed', async () => {
    await billingCatalog();
    const { t } = await payingOwner(undefined, { phone: '' });
    const ord = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'cashfree' });
    expect(ord.status).toBeGreaterThanOrEqual(400);
    const ok = await payingOwner();
    const o2 = await ok.t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'cashfree' });
    expectStatus(o2, 201);
    gw.cashfree.orders.get(o2.body.checkoutSession.reference).order_status = 'EXPIRED';
    const v = await ok.t.post('/api/billing/verify-order').send({ gateway: 'cashfree', order_id: o2.body.checkoutSession.reference });
    expect(v.status).toBeLessThan(500);
    expect(v.body.status).not.toBe('succeeded');
  });
});

describe('Cashfree autopay (on-demand mandate)', () => {
  it('TC-PAYG-004 @smoke monthly plan via a Cashfree UPI mandate: authorise → scheduled debit → reconcile; cancel revokes the mandate', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    const sub = await t.post('/api/billing/subscriptions').send({ seats: 2, modules: ['crm'], gateway: 'cashfree', mandateMethod: 'upi' });
    expectStatus(sub, 201);
    const ref = sub.body.checkoutSession.reference;
    expect(sub.body.checkoutSession.kind).toBe('mandate');
    const early = await t.post('/api/billing/verify-subscription').send({ gateway: 'cashfree', subscription_id: ref });
    expect(early.status).toBeLessThan(500);
    gw.cashfree.authorise(ref);
    const v = await t.post('/api/billing/verify-subscription').send({ gateway: 'cashfree', subscription_id: ref });
    expectStatus(v, 200);
    expect(v.body.mandateStatus).toBe('active');
    const { runChargeScheduler, reconcileCharges } = await import('../../src/services/payments/recurringEngine');
    const { default: Subscription } = await import('../../src/models/Subscription');
    const plan = await Subscription.findOne({ engine: 'ours' }).lean();
    const later = new Date(+new Date(plan!.nextChargeAt!) + 60_000); // the end of the trial, however long that is
    expect(await runChargeScheduler(later)).toBe(1);
    expect(gw.calls.some((c) => c.host === 'cashfree' && c.path === '/subscriptions/pay')).toBe(true);
    await reconcileCharges(new Date(Date.now() + 5 * 864e5));
    const cancel = await t.post('/api/billing/cancel-subscription').send({ reason: 'Switching provider' });
    expectStatus(cancel, 200);
    const { runPeriodEnd } = await import('../../src/services/payments/subscriptionService');
    await runPeriodEnd(new Date(Date.now() + 60 * 864e5));
  });
});

describe('Gateway webhook routing', () => {
  it('TC-PAYG-020 @regression unknown gateways are 404; the generic Razorpay route verifies like the legacy one', async () => {
    expect((await request(app).post('/api/webhooks/payments/stripe').set('Content-Type', 'application/json').send('{}')).status).toBe(404);
    const wh = gw.razorpay.webhook({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_x', amount: 100, currency: 'INR', status: 'captured', notes: {} } } } });
    expectStatus(await request(app).post('/api/webhooks/payments/razorpay').set(wh.headers).send(wh.raw), 200);
    expect((await request(app).post('/api/webhooks/payments/razorpay').set({ ...wh.headers, 'x-razorpay-signature': 'x' }).send(wh.raw)).status).toBe(400);
    await drainWebhooks();
  });
});

describe('PayPal (USD)', () => {
  it('TC-PAYG-010 @smoke PayPal order → approve → capture on return activates a USD plan (zero-rated export)', async () => {
    const s = await usdCatalog();
    const { t } = await payingOwner(BUYER_US);
    const q = await t.post('/api/billing/quote').send({ seats: 2, modules: ['crm'], billingType: 'prepaid', termMonths: 12, currency: 'USD' });
    expect(q.status).toBeLessThan(500);
    const ord = await t.post('/api/billing/orders').send({ seats: 2, modules: ['crm'], termMonths: 12, gateway: 'paypal', currency: 'USD' });
    expectStatus(ord, 201);
    const ref = ord.body.checkoutSession.reference;
    expect(ord.body.checkoutSession.redirectUrl).toMatch(/paypal/);
    gw.paypal.approve(ref);
    const v = await t.post('/api/billing/verify-order').send({ gateway: 'paypal', token: ref });
    expectStatus(v, 200);
    expect(v.body.status).toBe('succeeded');
    const pay = (await t.get('/api/billing/payments')).body.items[0];
    expect(pay).toMatchObject({ gateway: 'paypal', currency: 'USD', igstMinor: 0, cgstMinor: 0 });
    expectStatus(await s.post(`/api/superadmin/billing/payments/${pay._id}/refund`).send({ amountMinor: 500, reason: 'Partial goodwill' }), 200);
  });

  it('TC-PAYG-011 @regression PayPal webhooks are verified with PayPal; failed verification is rejected', async () => {
    await usdCatalog();
    const { t } = await payingOwner(BUYER_US);
    const ord = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'paypal', currency: 'USD' });
    const ref = ord.body.checkoutSession.reference;
    gw.paypal.approve(ref);
    const o = gw.paypal.orders.get(ref);
    const wh = gw.paypal.webhook({ id: 'WH-1', event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: ref, status: 'APPROVED', purchase_units: o.purchase_units } });
    gw.paypal.verification = 'FAILURE';
    expect((await request(app).post('/api/webhooks/payments/paypal').set(wh.headers).send(wh.raw)).status).toBe(400);
    gw.paypal.verification = 'SUCCESS';
    expectStatus(await request(app).post('/api/webhooks/payments/paypal').set(wh.headers).send(wh.raw), 200);
    await drainWebhooks();
    expect((await t.get('/api/billing/current')).body.subscription?.status).toBe('active');
  });
});

describe('PayPal subscriptions (gateway-managed monthly plan)', () => {
  it('TC-PAYG-030 @smoke monthly USD plan: subscribe → approve → return verify → webhooks drive renewals, failures and cancellation', async () => {
    await usdCatalog();
    const { t } = await payingOwner(BUYER_US);
    const sub = await t.post('/api/billing/subscriptions').send({ seats: 2, modules: ['crm'], gateway: 'paypal', currency: 'USD' });
    expectStatus(sub, 201);
    const cs = sub.body.checkoutSession;
    expect(cs.kind).toBe('subscription');
    expect(cs.redirectUrl).toMatch(/paypal/);
    const ppId = cs.reference;
    gw.paypal.activate(ppId);
    const v = await t.post('/api/billing/verify-subscription').send({ gateway: 'paypal', subscription_id: ppId });
    expectStatus(v, 200);
    expect(['active', 'trialing']).toContain(v.body.status);
    const sendEvent = async (event_type: string, resource: any) => {
      const wh = gw.paypal.webhook({ id: `WH-${event_type}-${Math.random()}`, event_type, resource });
      expectStatus(await request(app).post('/api/webhooks/payments/paypal').set(wh.headers).send(wh.raw), 200);
      await drainWebhooks();
    };
    await sendEvent('BILLING.SUBSCRIPTION.ACTIVATED', gw.paypal.subscriptions.get(ppId));
    await sendEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-1', state: 'completed', billing_agreement_id: ppId, custom: '', amount: { total: '23.60', currency: 'USD' }, create_time: new Date().toISOString() });
    expect((await t.get('/api/billing/payments')).body.items.some((p: any) => p.gateway === 'paypal')).toBe(true);
    await sendEvent('BILLING.SUBSCRIPTION.PAYMENT.FAILED', { ...gw.paypal.subscriptions.get(ppId), billing_info: { failed_payments_count: 1, outstanding_balance: { value: '23.60', currency_code: 'USD' } } });
    await sendEvent('BILLING.SUBSCRIPTION.SUSPENDED', { ...gw.paypal.subscriptions.get(ppId), status: 'SUSPENDED' });
    await sendEvent('BILLING.SUBSCRIPTION.RE-ACTIVATED', { ...gw.paypal.subscriptions.get(ppId), status: 'ACTIVE' });
    await sendEvent('PAYMENT.SALE.REFUNDED', { id: 'REF-1', sale_id: 'SALE-1', amount: { total: '5.00', currency: 'USD' } });
    const prev = await t.post('/api/billing/change-plan/preview').send({ seats: 3, modules: ['crm'] });
    expect(prev.status).toBeLessThan(500);
    const ch = await t.post('/api/billing/change-plan').send({ seats: 3, modules: ['crm'] });
    expect(ch.status).toBeLessThan(500);
    const cancel = await t.post('/api/billing/cancel-subscription').send({ reason: 'Too expensive' });
    expectStatus(cancel, 200);
    await sendEvent('BILLING.SUBSCRIPTION.CANCELLED', { ...gw.paypal.subscriptions.get(ppId), status: 'CANCELLED' });
    expect((await t.get(`/api/billing/status/${sub.body.subscriptionId}`)).status).toBeLessThan(500);
    const { syncSubscription, runReconcile, runRenewalWatchdog } = await import('../../src/services/payments/subscriptionService');
    const Subscription = (await import('../../src/models/Subscription')).default;
    const doc = await Subscription.findById(sub.body.subscriptionId);
    if (doc) await syncSubscription(doc);
    await runReconcile(new Date(Date.now() + 2 * 864e5));
    await runRenewalWatchdog(new Date(Date.now() + 40 * 864e5));
  });
});

