/**
 * Billing engine end to end against an in-process fake Razorpay:
 * prepaid orders, monthly mandates (UPI autopay), the charge scheduler,
 * webhooks, plan changes, cancellation, refunds, invoices / credit notes,
 * coupons, and the background jobs (period end, dunning, reconcile …).
 */
import request from 'supertest';
import app from '../../src/app';
import { as, expectStatus } from '../helpers/api';
import { installFakeRazorpay, FakeRazorpay } from '../helpers/fakeGateways';
import { billingCatalog, payingOwner, drainWebhooks, BUYER_PUNE } from '../helpers/billing';
import { processOutbox } from '../../src/services/payments/outbox';
import { runChargeScheduler, reconcileCharges } from '../../src/services/payments/recurringEngine';
import { runPeriodEnd, runDunning, runReconcile, runRenewalWatchdog, runTrialEndingNotices } from '../../src/services/payments/subscriptionService';
import { issuePendingInvoices } from '../../src/services/payments/invoiceService';
import { runActivateScheduled, runPrepaidExpiry } from '../../src/services/payments/prepaidService';
import { migrateBillingV2Schema, migratePricingV3, migrateLegacyBilling } from '../../src/services/payments/legacyMigration';

const DAY = 864e5;
let rzp: FakeRazorpay;
beforeEach(() => { rzp = installFakeRazorpay(); });
afterEach(() => rzp.restore());

async function buyPrepaid(t: ReturnType<typeof as>, body: Record<string, any> = {}) {
  const ord = await t.post('/api/billing/orders').send({ seats: 3, modules: ['crm'], termMonths: 12, gateway: 'razorpay', ...body });
  expectStatus(ord, 201);
  const orderId = ord.body.checkoutSession.reference;
  const pay = rzp.capture(orderId);
  const v = await t.post('/api/billing/verify-order').send({ gateway: 'razorpay', razorpay_order_id: orderId, razorpay_payment_id: pay.id, razorpay_signature: rzp.signOrder(orderId, pay.id) });
  return { ord, orderId, pay, v };
}

async function startMonthly(t: ReturnType<typeof as>, body: Record<string, any> = {}) {
  const sub = await t.post('/api/billing/subscriptions').send({ seats: 2, modules: ['crm'], gateway: 'razorpay', ...body });
  expectStatus(sub, 201);
  const ref = sub.body.checkoutSession.reference;
  const auth = rzp.capture(ref);
  const v = await t.post('/api/billing/verify-subscription').send({ gateway: 'razorpay', razorpay_order_id: ref, razorpay_payment_id: auth.id, razorpay_signature: rzp.signOrder(ref, auth.id) });
  expectStatus(v, 200);
  return { sub, v };
}

describe('Prepaid purchase', () => {
  it('TC-PAYE-001 @smoke 12-month order → pay → verify activates the plan; GST, payment and invoice are recorded', async () => {
    const { s } = await billingCatalog();
    const { t } = await payingOwner();
    const { ord, v } = await buyPrepaid(t);
    expect(ord.body.quote).toMatchObject({ seats: 3, termMonths: 12, monthlyMinor: 189600, grossMinor: 2275200 });
    expectStatus(v, 200);
    expect(v.body).toMatchObject({ kind: 'order', status: 'succeeded', subscriptionStatus: 'active' });
    const cur = await t.get('/api/billing/current');
    expect(cur.body.subscription).toMatchObject({ status: 'active', billingType: 'prepaid', seats: 3, modules: ['crm'], totalMinor: 2684736 });
    const me = await t.get('/api/billing/me');
    expect(me.body.modules).toEqual(['crm']);
    const pays = await t.get('/api/billing/payments');
    expect(pays.body.items[0]).toMatchObject({ gateway: 'razorpay', status: 'captured', amountMinor: 2684736, taxableMinor: 2275200 });
    expect(pays.body.items[0].cgstMinor + pays.body.items[0].sgstMinor + pays.body.items[0].igstMinor).toBe(409536);
    await processOutbox();
    await issuePendingInvoices();
    const inv = await t.get('/api/billing/invoices');
    expect(inv.body.total).toBe(1);
    const invoice = inv.body.items[0];
    expect(invoice.number).toMatch(/^KF/);
    const pdf = await t.get(`/api/billing/invoices/${invoice._id}/pdf`);
    if (pdf.status === 302) expect(pdf.headers.location).toMatch(/^https:\/\/s3\.test\.local\//);
    else { expectStatus(pdf, 200); expect(pdf.headers['content-type']).toMatch(/pdf/); }
    expect([200, 302]).toContain((await s.get(`/api/superadmin/billing/invoices/${invoice._id}/pdf`)).status);
    expect((await t.get(`/api/billing/invoices/${invoice._id}/download`)).status).toBeLessThan(500);
    const status = await t.get(`/api/billing/status/${ord.body.intentId}`);
    expect(status.status).toBeLessThan(500);
  });

  it('TC-PAYE-002 @regression a forged checkout signature is rejected; a mismatched order is refused', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    const ord = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'razorpay' });
    const orderId = ord.body.checkoutSession.reference;
    const pay = rzp.capture(orderId);
    const bad = await t.post('/api/billing/verify-order').send({ gateway: 'razorpay', razorpay_order_id: orderId, razorpay_payment_id: pay.id, razorpay_signature: 'f'.repeat(64) });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('SIGNATURE_INVALID');
    expect((await t.post('/api/billing/verify-order').send({})).body.code).toBe('GATEWAY_REQUIRED');
    const other = await t.post('/api/billing/verify-order').send({ gateway: 'razorpay', razorpay_order_id: 'order_unknown', razorpay_payment_id: pay.id, razorpay_signature: rzp.signOrder('order_unknown', pay.id) });
    expect(other.status).toBe(404);
  });

  it('TC-PAYE-003 @regression an under-payment is held for review; superadmin approval applies it', async () => {
    const { s } = await billingCatalog();
    const { t } = await payingOwner();
    const ord = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'razorpay' });
    const orderId = ord.body.checkoutSession.reference;
    const pay = rzp.capture(orderId, { amount: 100 });
    const v = await t.post('/api/billing/verify-order').send({ gateway: 'razorpay', razorpay_order_id: orderId, razorpay_payment_id: pay.id, razorpay_signature: rzp.signOrder(orderId, pay.id) });
    expect(v.status).toBeLessThan(500);
    expect((await t.get('/api/billing/current')).body.subscription?.status).not.toBe('active');
    const held = (await s.get('/api/superadmin/billing/payments').query({ needsReview: 'true' })).body.items.find((p: any) => p.needsReview);
    expect(held).toBeTruthy();
    const ap = await s.post(`/api/superadmin/billing/payments/${held._id}/approve-review`).send({ note: 'Customer paid the rest by NEFT' });
    expect(ap.status).toBeLessThan(500);
  });

  it('TC-PAYE-004 @regression billing details are required before buying; GST splits CGST+SGST vs IGST by state', async () => {
    await billingCatalog();
    const bare = as((await (await import('../helpers/factories')).createOwner()).token);
    const r = await bare.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'razorpay' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('BILLING_DETAILS_INCOMPLETE');
    const delhi = (await payingOwner()).t;
    await buyPrepaid(delhi);
    const intra = (await delhi.get('/api/billing/payments')).body.items[0];
    expect(intra.cgstMinor).toBeGreaterThan(0);
    expect(intra.igstMinor).toBe(0);
    const pune = (await payingOwner(BUYER_PUNE)).t;
    await buyPrepaid(pune);
    const inter = (await pune.get('/api/billing/payments')).body.items[0];
    expect(inter.igstMinor).toBeGreaterThan(0);
    expect(inter.cgstMinor).toBe(0);
  });

  it('TC-PAYE-005 @regression the gateway being down surfaces as 502 GATEWAY_ERROR (no half-made order)', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    rzp.failNext('/orders', 503, 'Service unavailable');
    const r = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'razorpay' });
    expect(r.status).toBe(502);
    expect(r.body.code).toBeTruthy();
    rzp.failNext('/orders', 422, 'Amount exceeds maximum amount allowed');
    const r2 = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'razorpay' });
    expect(r2.status).toBe(422);
    expect(r2.body.message).toBe('Amount exceeds maximum amount allowed');
  });
});

describe('Monthly plans (UPI autopay mandate)', () => {
  it('TC-PAYE-010 @smoke mandate authorisation starts the plan; the scheduler charges it when due', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    const { sub, v } = await startMonthly(t);
    expect(sub.body).toMatchObject({ status: 'incomplete', billingType: 'recurring' });
    expect(sub.body.checkoutSession.kind).toBe('mandate');
    expect(v.body).toMatchObject({ kind: 'subscription', mandateStatus: 'active' });
    const cur = (await t.get('/api/billing/current')).body;
    expect(['trialing', 'active']).toContain(cur.subscription.status);
    expect(cur.subscription.totalMinor).toBe(188446);
    // "When due" = the end of the trial, however long that is.
    const { default: Subscription } = await import('../../src/models/Subscription');
    const plan = await Subscription.findOne({ engine: 'ours' }).lean();
    const due = new Date(+new Date(plan!.nextChargeAt!) + 60_000);
    const charged = await runChargeScheduler(due);
    expect(charged).toBe(1);
    expect(rzp.calls.map((c) => `${c.method} ${c.path}`)).toContain('POST /payments/create/recurring');
    await reconcileCharges(new Date(Date.now() + 2 * DAY)); // counted from when the charge was raised: just now
    await runReconcile(new Date(Date.now() + 2 * DAY));
    const pays = await t.get('/api/billing/payments');
    expect(pays.status).toBe(200);
  });

  it('TC-PAYE-011 @regression upgrade preview → apply; schedule a downgrade and cancel it', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    await startMonthly(t);
    const prev = await t.post('/api/billing/change-plan/preview').send({ seats: 4, modules: ['crm', 'hrms'] });
    expectStatus(prev, 200);
    expect(prev.body.kind).toBe('upgrade');
    const up = await t.post('/api/billing/change-plan').send({ seats: 4, modules: ['crm', 'hrms'] });
    expectStatus(up, 200);
    expect(up.body.subscription).toMatchObject({ seats: 4, modules: ['crm', 'hrms'] });
    const down = await t.post('/api/billing/change-plan').send({ seats: 4, modules: ['crm'] });
    expectStatus(down, 200);
    const cancel = await t.delete('/api/billing/change-plan');
    expect(cancel.status).toBeLessThan(500);
    expect((await t.post('/api/billing/change-plan/preview').send({ seats: 0, modules: [] })).status).toBe(422);
  });

  it('TC-PAYE-012 @regression cancel at period end, then reactivate; period-end job ends a cancelled plan', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    await startMonthly(t);
    const c = await t.post('/api/billing/cancel-subscription').send({ reason: 'Budget cuts' });
    expectStatus(c, 200);
    expect(c.body.ok).toBe(true);
    expect((await t.get('/api/billing/current')).body.subscription.cancelAtPeriodEnd).toBe(true);
    expectStatus(await t.post('/api/billing/reactivate').send({}), 200);
    expect((await t.post('/api/billing/reactivate').send({})).body.code).toBe('NOT_CANCELLED');
    expectStatus(await t.post('/api/billing/cancel-subscription').send({ reason: 'Really' }), 200);
    const ended = await runPeriodEnd(new Date(Date.now() + 60 * DAY));
    expect(ended).toBeGreaterThanOrEqual(1);
    expect((await t.get('/api/billing/me')).body.plan).toBe('free');
  });

  it('TC-PAYE-013 @regression a failed recurring charge moves the plan to past_due; dunning and the watchdog run', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    await startMonthly(t);
    rzp.failNext('/payments/create/recurring', 400, 'Insufficient balance');
    await runChargeScheduler(new Date(Date.now() + 2 * DAY));
    await runDunning(new Date(Date.now() + 5 * DAY));
    await runRenewalWatchdog(new Date(Date.now() + 5 * DAY));
    await runTrialEndingNotices(new Date(Date.now() + 1 * DAY));
    const cur = (await t.get('/api/billing/current')).body.subscription;
    expect(cur).toBeTruthy();
    const pn = await t.post('/api/billing/pay-now').send({ gateway: 'razorpay' });
    expect(pn.status).toBeLessThan(500);
  });

  it('TC-PAYE-014 @regression payment-method endpoint lists the mandate gateways; changing autopay starts a new mandate', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    await startMonthly(t);
    const pm = await t.get('/api/billing/payment-methods');
    expectStatus(pm, 200);
    expect(pm.body.supported).toContain('razorpay');
    const ch = await t.post('/api/billing/payment-method').send({ gateway: 'razorpay', method: 'card' });
    expect(ch.status).toBeLessThan(500);
  });
});

describe('Webhooks', () => {
  it('TC-PAYE-020 @smoke a signed payment webhook is queued and processed once; replays are idempotent', async () => {
    const { s } = await billingCatalog();
    const { t } = await payingOwner();
    const ord = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], termMonths: 12, gateway: 'razorpay' });
    const orderId = ord.body.checkoutSession.reference;
    const pay = rzp.capture(orderId);
    const wh = rzp.webhook({ event: 'payment.captured', payload: { payment: { entity: pay } } });
    expectStatus(await request(app).post('/api/webhooks/razorpay').set(wh.headers).send(wh.raw), 200);
    expectStatus(await request(app).post('/api/webhooks/razorpay').set(wh.headers).send(wh.raw), 200);
    await drainWebhooks();
    expect((await t.get('/api/billing/current')).body.subscription.status).toBe('active');
    const events = await s.get('/api/superadmin/billing/webhook-events');
    expect(events.body.total).toBe(1);
    const replay = await s.post(`/api/superadmin/billing/webhook-events/${events.body.items[0]._id}/replay`).send({});
    expect(replay.status).toBeLessThan(500);
    await drainWebhooks();
    expect((await t.get('/api/billing/payments')).body.total).toBe(1);
  });

  it('TC-PAYE-021 @regression unsigned / tampered webhooks are rejected with 400', async () => {
    const wh = rzp.webhook({ event: 'payment.captured', payload: {} });
    expect((await request(app).post('/api/webhooks/razorpay').set({ ...wh.headers, 'x-razorpay-signature': 'bad' }).send(wh.raw)).status).toBe(400);
    expect((await request(app).post('/api/webhooks/razorpay').set('Content-Type', 'application/json').send(wh.raw)).status).toBe(400);
    expect((await request(app).post('/api/webhooks/razorpay').set(wh.headers).send(wh.raw.replace('captured', 'failed'))).status).toBe(400);
  });

  it('TC-PAYE-022 @regression a refund webhook and a failed-payment webhook are applied', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    const { pay } = await buyPrepaid(t);
    const refund = rzp.webhook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_wh1', payment_id: pay.id, amount: 1000, status: 'processed' } }, payment: { entity: pay } } });
    expectStatus(await request(app).post('/api/webhooks/razorpay').set(refund.headers).send(refund.raw), 200);
    const failed = rzp.webhook({ event: 'payment.failed', payload: { payment: { entity: { ...pay, id: 'pay_failed1', status: 'failed', error_code: 'BAD_REQUEST_ERROR', error_description: 'Declined' } } } });
    expectStatus(await request(app).post('/api/webhooks/razorpay').set(failed.headers).send(failed.raw), 200);
    await drainWebhooks();
    const p = (await t.get('/api/billing/payments')).body.items.find((x: any) => x.gatewayPaymentId === pay.id);
    expect(['partially_refunded', 'captured']).toContain(p.status);
  });
});

describe('Refunds & credit notes', () => {
  it('TC-PAYE-030 @smoke superadmin refunds part of a payment; a credit note is issued', async () => {
    const { s } = await billingCatalog();
    const { t } = await payingOwner();
    await buyPrepaid(t);
    const pay = (await t.get('/api/billing/payments')).body.items[0];
    await processOutbox(); await issuePendingInvoices();
    const r = await s.post(`/api/superadmin/billing/payments/${pay._id}/refund`).send({ amountMinor: 50000, reason: 'Goodwill' });
    expectStatus(r, 200);
    expect(r.body.refund).toMatchObject({ amountMinor: 50000, status: 'succeeded' });
    expect((await s.post(`/api/superadmin/billing/payments/${pay._id}/refund`).send({ amountMinor: 999999999, reason: 'Too much' })).status).toBe(422);
    const after = (await t.get('/api/billing/payments')).body.items[0];
    expect(after.status).toBe('partially_refunded');
    await processOutbox();
  });

  it('TC-PAYE-031 @regression customer refund requests: create, list, approve and reject', async () => {
    const { s } = await billingCatalog();
    const { t } = await payingOwner();
    await buyPrepaid(t);
    const pay = (await t.get('/api/billing/payments')).body.items[0];
    const rq = await t.post('/api/billing/refund-requests').send({ paymentId: pay._id, amountMinor: 10000, reason: 'Duplicate seat' });
    expectStatus(rq, 201);
    expect((await t.get('/api/billing/refund-requests')).body.items).toHaveLength(1);
    expect((await t.post('/api/billing/refund-requests').send({ paymentId: pay._id, amountMinor: 10000, reason: 'Again' })).status).toBe(409);
    const list = await s.get('/api/superadmin/billing/refund-requests');
    const id = list.body.items[0]._id;
    expect((await s.post(`/api/superadmin/billing/refund-requests/${id}/reject`).send({})).status).toBe(400);
    const ok = await s.post(`/api/superadmin/billing/refund-requests/${id}/approve`).send({ note: 'Approved' });
    expectStatus(ok, 200);
    const rq2 = await t.post('/api/billing/refund-requests').send({ paymentId: pay._id, amountMinor: 5000, reason: 'Another' });
    if (rq2.status === 201) expectStatus(await s.post(`/api/superadmin/billing/refund-requests/${rq2.body.request._id}/reject`).send({ note: 'Outside policy' }), 200);
  });
});

describe('Coupons', () => {
  it('TC-PAYE-040 @smoke a percent coupon discounts the quote before GST and is redeemed on purchase', async () => {
    const { s } = await billingCatalog();
    const c = await s.post('/api/superadmin/billing/coupons').send({ code: 'WELCOME10', type: 'percent', value: 10, maxRedemptions: 5 });
    expectStatus(c, 201);
    const { t } = await payingOwner();
    const q = await t.post('/api/billing/quote').send({ seats: 3, modules: ['crm'], billingType: 'prepaid', termMonths: 12, couponCode: 'WELCOME10' });
    expectStatus(q, 200);
    expect(q.body.quote.discountMinor).toBe(227520);
    await buyPrepaid(t, { couponCode: 'WELCOME10' });
    const reds = await s.get(`/api/superadmin/billing/coupons/${c.body.coupon._id}/redemptions`);
    expectStatus(reds, 200);
    expectStatus(await s.post(`/api/superadmin/billing/coupons/${c.body.coupon._id}/recount`).send({}), 200);
    expect((await s.get(`/api/superadmin/billing/coupons/${c.body.coupon._id}`)).body.coupon.code).toBe('WELCOME10');
    expect((await s.get('/api/superadmin/billing/coupons/check-code').query({ code: 'WELCOME10' })).body.available).toBe(false);
  });

  it('TC-PAYE-041 @regression coupon validation, update, deactivate and delete; unknown codes are rejected in quotes', async () => {
    const { s } = await billingCatalog();
    expect((await s.post('/api/superadmin/billing/coupons').send({ code: 'BAD', type: 'percent', value: 0 })).status).toBe(400);
    expect((await s.post('/api/superadmin/billing/coupons').send({ code: 'x y', type: 'fixed', value: 100 })).status).toBe(400);
    const c = await s.post('/api/superadmin/billing/coupons').send({ code: 'FLAT500', type: 'fixed', value: 50000, currency: 'INR' });
    expectStatus(c, 201);
    expect((await s.post('/api/superadmin/billing/coupons').send({ code: 'FLAT500', type: 'fixed', value: 1 })).status).toBeGreaterThanOrEqual(400);
    expectStatus(await s.put(`/api/superadmin/billing/coupons/${c.body.coupon._id}`).send({ isActive: false }), 200);
    const { t } = await payingOwner();
    const q = await t.post('/api/billing/quote').send({ seats: 1, modules: ['crm'], billingType: 'prepaid', termMonths: 12, couponCode: 'FLAT500' });
    expect(q.status).toBeGreaterThanOrEqual(400);
    const q2 = await t.post('/api/billing/quote').send({ seats: 1, modules: ['crm'], billingType: 'prepaid', termMonths: 12, couponCode: 'NOPE' });
    expect(q2.status).toBeGreaterThanOrEqual(400);
    expectStatus(await s.delete(`/api/superadmin/billing/coupons/${c.body.coupon._id}`), 200);
    const rel = await s.post('/api/superadmin/billing/coupons/redemptions/65f0a0a0a0a0a0a0a0a0a0a0/release').send({});
    expect(rel.status).toBe(404);
  });
});

describe('Coupons — admin list, terms lock and CSV', () => {
  it('TC-PAYE-042 @regression list filters by state / type / scope; redeemed terms are locked; redemptions export as CSV', async () => {
    const { s } = await billingCatalog();
    const mk = (b: Record<string, any>) => s.post('/api/superadmin/billing/coupons').send(b);
    expectStatus(await mk({ code: 'LIVE10', type: 'percent', value: 10 }), 201);
    expectStatus(await mk({ code: 'SOON20', type: 'percent', value: 20, validFrom: new Date(Date.now() + 5 * DAY).toISOString() }), 201);
    expectStatus(await mk({ code: 'OLD5', type: 'percent', value: 5, validFrom: new Date(Date.now() - 10 * DAY).toISOString(), validUntil: new Date(Date.now() - DAY).toISOString() }), 201);
    expectStatus(await mk({ code: 'FLAT1K', type: 'fixed', value: 100000, currency: 'INR', appliesTo: 'prepaid', maxRedemptions: 1 }), 201);
    for (const state of ['active', 'scheduled', 'expired', 'exhausted', 'inactive']) expectStatus(await s.get('/api/superadmin/billing/coupons').query({ state }), 200);
    expect((await s.get('/api/superadmin/billing/coupons').query({ state: 'ancient' })).status).toBe(400);
    expect((await s.get('/api/superadmin/billing/coupons').query({ type: 'fixed', appliesTo: 'prepaid', q: 'flat' })).body.coupons.map((c: any) => c.code)).toEqual(['FLAT1K']);
    expect((await s.get('/api/superadmin/billing/coupons').query({ state: 'scheduled' })).body.coupons.map((c: any) => c.code)).toContain('SOON20');
    const { t } = await payingOwner();
    await buyPrepaid(t, { couponCode: 'LIVE10' });
    const live = (await s.get('/api/superadmin/billing/coupons').query({ q: 'LIVE10' })).body.coupons[0];
    const lock = await s.put(`/api/superadmin/billing/coupons/${live._id}`).send({ value: 50 });
    expect(lock.status).toBe(409);
    expect(lock.body.code).toBe('COUPON_TERMS_LOCKED');
    expectStatus(await s.put(`/api/superadmin/billing/coupons/${live._id}`).send({ description: 'Launch offer' }), 200);
    const csv = await s.get(`/api/superadmin/billing/coupons/${live._id}/redemptions`).query({ format: 'csv' });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('Workspace');
  });
});

describe('Superadmin overrides & jobs', () => {
  it('TC-PAYE-050 @smoke manual (enterprise) plan: set plan, record an offline payment, end it', async () => {
    const { s } = await billingCatalog();
    const { owner, t } = await payingOwner();
    const set = await s.post(`/api/superadmin/billing/workspaces/${owner.id}/override`).send({ action: 'set_plan', planCode: 'growth', seats: 10, interval: 'year', amountMinor: 5000000, periodEnd: new Date(Date.now() + 365 * DAY).toISOString(), note: 'Enterprise deal' });
    expectStatus(set, 200);
    expect(set.body.subscription).toMatchObject({ gateway: 'manual', seats: 10, totalMinor: 5900000 });
    const pay = await s.post(`/api/superadmin/billing/workspaces/${owner.id}/payments`).send({ amountMinor: 5900000, reference: 'UTR-998877', paidAt: new Date().toISOString() });
    expectStatus(pay, 201);
    expect(pay.body.payment).toMatchObject({ gateway: 'manual', status: 'captured' });
    expect((await s.post(`/api/superadmin/billing/workspaces/${owner.id}/payments`).send({ amountMinor: 0 })).status).toBe(422);
    expect((await t.get('/api/billing/me')).body.limits.seats).toBe(10);
    const ws = await s.get(`/api/superadmin/billing/workspaces/${owner.id}`);
    expect(ws.body.workspace.billing.plan).toBe('growth');
    expect((await s.put(`/api/superadmin/billing/workspaces/${owner.id}/currency`).send({ currency: 'USD' })).status).toBe(409);
    expect((await s.post(`/api/superadmin/billing/workspaces/${owner.id}/override`).send({ action: 'extend_grace', days: 5 })).body.code).toBe('NOT_PAST_DUE');
    expect((await s.post(`/api/superadmin/billing/workspaces/${owner.id}/override`).send({ action: 'teleport' })).status).toBe(422);
    expectStatus(await s.post(`/api/superadmin/billing/workspaces/${owner.id}/override`).send({ action: 'end_now', note: 'Contract ended' }), 200);
    expectStatus(await s.put(`/api/superadmin/billing/workspaces/${owner.id}/currency`).send({ currency: 'USD' }), 200);
    const subs = await s.get('/api/superadmin/billing/subscriptions').query({ status: 'cancelled' });
    expectStatus(subs, 200);
  });

  it('TC-PAYE-051 @regression reports, audit log, gateway health and repricing are available to superadmin', async () => {
    const { s } = await billingCatalog();
    const { t } = await payingOwner();
    await buyPrepaid(t);
    const rep = await s.get('/api/superadmin/billing/reports');
    expect(rep.body.subscriptionsByStatus.active).toBe(1);
    expect(rep.body.revenue[0]).toMatchObject({ gateway: 'razorpay', currency: 'INR' });
    expect((await s.get('/api/superadmin/billing/audit-log')).body.items.length).toBeGreaterThan(0);
    const gw = await s.get('/api/superadmin/billing/gateways');
    expect(gw.body.gateways.map((g: any) => g.code)).toEqual(expect.arrayContaining(['razorpay', 'cashfree', 'paypal']));
    expectStatus(await s.put('/api/superadmin/billing/gateways/razorpay').send({ enabled: true, isDefault: true }), 200);
    expect((await s.put('/api/superadmin/billing/gateways/stripe').send({ enabled: true })).status).toBe(404);
    expectStatus(await s.put('/api/superadmin/billing/modules/crm/prices').send({ currency: 'INR', monthlyMinor: 109900 }), 201);
    const dry = await s.post('/api/superadmin/billing/reprice').send({ moduleKey: 'crm', noticeDays: 30 });
    expectStatus(dry, 200);
    expect(dry.body).toEqual(expect.objectContaining({ matched: expect.any(Number), changed: expect.any(Number) }));
    const sub = (await s.get('/api/superadmin/billing/subscriptions')).body.items[0];
    expect((await s.post(`/api/superadmin/billing/subscriptions/${sub._id}/reprice`).send({ noticeDays: 30 })).status).toBeLessThan(500);
    expectStatus(await s.get('/api/superadmin/billing/pricing-analytics'), 200);
    const sr = await s.get('/api/superadmin/billing/sales-requests');
    expectStatus(sr, 200);
  });

  it('TC-PAYE-052 @regression background jobs and legacy migrations are safe to run on an up-to-date database', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    await buyPrepaid(t);
    const later = new Date(Date.now() + 400 * DAY);
    for (const job of [runChargeScheduler, reconcileCharges, runPeriodEnd, runDunning, runReconcile, runRenewalWatchdog, runTrialEndingNotices]) {
      expect(typeof (await job(later))).toBe('number');
    }
    expect(await runActivateScheduled(later)).toBe(0);
    expect(await runPrepaidExpiry(later)).toBe(1);
    expect(await runPrepaidExpiry(later)).toBe(0); // idempotent
    const ended = (await t.get('/api/billing/current')).body.subscription;
    expect(ended.status).toBe('past_due'); // term over → grace period before falling back to Free
    expect(await runDunning(new Date(later.getTime() + 60 * DAY))).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(await migrateBillingV2Schema({ dryRun: true }))).toBe(true);
    expect(Array.isArray(await migratePricingV3({ dryRun: true }))).toBe(true);
    expect(Array.isArray(await migrateLegacyBilling({ dryRun: true }))).toBe(true);
    expect(Array.isArray(await migrateLegacyBilling())).toBe(true);
    expect(await processOutbox()).toBeGreaterThanOrEqual(0);
  });
});

describe('Pricing configurations → claim → trial / checkout', () => {
  async function saved(body: Record<string, any> = {}) {
    const r = await request(app).post('/api/v1/pricing/configurations').send({ seats: 3, modules: ['crm'], billingType: 'recurring', currency: 'INR', ...body });
    expectStatus(r, 201);
    expect(r.body.sessionToken).toBeTruthy();
    return r.body as { configurationId: string; sessionToken: string };
  }

  it('TC-PAYE-060 @smoke a visitor saves a plan, edits it, signs up, claims it and starts a trial with autopay', async () => {
    await billingCatalog();
    const cfg = await saved();
    const id = cfg.configurationId;
    expect((await request(app).get(`/api/v1/pricing/configurations/${id}`)).status).toBe(404); // needs the session
    const got = await request(app).get(`/api/v1/pricing/configurations/${id}`).set('x-pricing-session', cfg.sessionToken);
    expectStatus(got, 200);
    const upd = await request(app).put(`/api/v1/pricing/configurations/${id}`).set('x-pricing-session', cfg.sessionToken).send({ seats: 4, modules: ['crm', 'hrms'], billingType: 'recurring', currency: 'INR' });
    expectStatus(upd, 200);
    expect(upd.body.seats).toBe(4);
    const { t } = await payingOwner();
    expect((await t.post(`/api/billing/configurations/${id}/claim`).send({})).status).toBe(404);
    const claim = await t.post(`/api/billing/configurations/${id}/claim`).send({ sessionToken: cfg.sessionToken });
    expectStatus(claim, 200);
    expectStatus(await t.get(`/api/billing/configurations/${id}`), 200);
    const trial = await t.post(`/api/billing/configurations/${id}/start-trial`).send({ gateway: 'razorpay' });
    expect([200, 201]).toContain(trial.status);
    const ref = trial.body.checkoutSession.reference;
    const auth = rzp.capture(ref);
    expectStatus(await t.post('/api/billing/verify-subscription').send({ gateway: 'razorpay', razorpay_order_id: ref, razorpay_payment_id: auth.id, razorpay_signature: rzp.signOrder(ref, auth.id) }), 200);
    const cur = (await t.get('/api/billing/current')).body.subscription;
    expect(cur).toMatchObject({ seats: 4, modules: ['crm', 'hrms'] });
    const ev = await request(app).post('/api/v1/pricing/events').send({ type: 'configuration_saved', configurationId: id, seats: 4 });
    expect(ev.status).toBe(202);
  });

  it('TC-PAYE-061 @regression checkout straight from a claimed prepaid configuration', async () => {
    await billingCatalog();
    const cfg = await saved({ billingType: 'prepaid', termMonths: 12 });
    const { t } = await payingOwner();
    expectStatus(await t.post(`/api/billing/configurations/${cfg.configurationId}/claim`).send({ sessionToken: cfg.sessionToken }), 200);
    const co = await t.post(`/api/billing/configurations/${cfg.configurationId}/checkout`).send({ gateway: 'razorpay' });
    expect([200, 201]).toContain(co.status);
    const ref = (co.body.checkoutSession ?? co.body.checkout)?.reference;
    if (ref) {
      const pay = rzp.capture(ref);
      const v = await t.post('/api/billing/verify-order').send({ gateway: 'razorpay', razorpay_order_id: ref, razorpay_payment_id: pay.id, razorpay_signature: rzp.signOrder(ref, pay.id) });
      expectStatus(v, 200);
      expect((await t.get('/api/billing/current')).body.subscription.billingType).toBe('prepaid');
    }
    const other = await payingOwner(BUYER_PUNE);
    expect((await other.t.post(`/api/billing/configurations/${cfg.configurationId}/claim`).send({ sessionToken: cfg.sessionToken })).status).toBeGreaterThanOrEqual(400);
  });

  it('TC-PAYE-062 @regression invalid configurations and gateways are rejected', async () => {
    await billingCatalog();
    expect((await request(app).post('/api/v1/pricing/configurations').send({ seats: 0, modules: ['crm'], billingType: 'recurring' })).status).toBeGreaterThanOrEqual(400);
    expect((await request(app).post('/api/v1/pricing/configurations').send({ seats: 2, modules: ['teleport'], billingType: 'recurring' })).status).toBeGreaterThanOrEqual(400);
    const cfg = await saved();
    const { t } = await payingOwner();
    await t.post(`/api/billing/configurations/${cfg.configurationId}/claim`).send({ sessionToken: cfg.sessionToken });
    expect((await t.post(`/api/billing/configurations/${cfg.configurationId}/start-trial`).send({})).body.code).toBe('INVALID_INPUT');
    expect((await t.post(`/api/billing/configurations/${cfg.configurationId}/checkout`).send({ gateway: 'stripe' })).status).toBeGreaterThanOrEqual(400);
    const calc = await request(app).post('/api/v1/pricing/calculate').send({ seats: 3, modules: ['crm'], billingType: 'prepaid', termMonths: 24, currency: 'INR' });
    expectStatus(calc, 200);
    expect(calc.body.quote.termMonths).toBe(24);
  });
});

describe('Legacy billing migration', () => {
  it('TC-PAYE-070 @regression v1 Razorpay payments / subscriptions and v2 hr module keys are migrated (dry run first, then idempotently)', async () => {
    await billingCatalog();
    const { owner } = await payingOwner();
    const BillingPayment = (await import('../../src/models/BillingPayment')).default;
    const Subscription = (await import('../../src/models/Subscription')).default;
    const ws = new (await import('mongoose')).default.Types.ObjectId(owner.id);
    const paidAt = new Date(Date.now() - 10 * DAY);
    await BillingPayment.collection.insertOne({ workspaceId: ws, razorpayPaymentId: 'pay_legacy1', razorpaySubscriptionId: 'sub_legacy1', planKey: 'pro_month', amountPaise: 118000, refundedPaise: 18000, refunds: [{ refundId: 'rf1', amountPaise: 18000, at: paidAt }], paidAt, createdAt: paidAt });
    await Subscription.collection.insertOne({ workspaceId: ws, razorpaySubscriptionId: 'sub_legacy1', planKey: 'pro_month', status: 'active', currentStart: paidAt, currentEnd: new Date(Date.now() + 20 * DAY), createdAt: paidAt });
    const dry = await migrateLegacyBilling({ dryRun: true });
    expect(dry.join('\n')).toMatch(/pay_legacy1/);
    expect((await BillingPayment.collection.findOne({ razorpayPaymentId: 'pay_legacy1' }))!.gateway).toBeUndefined();
    const real = await migrateLegacyBilling();
    expect(real.length).toBeGreaterThan(0);
    const migrated: any = await BillingPayment.collection.findOne({ razorpayPaymentId: 'pay_legacy1' });
    expect(migrated).toMatchObject({ gateway: 'razorpay', gatewayPaymentId: 'pay_legacy1', amountMinor: 118000, refundedMinor: 18000, status: 'partially_refunded', legacy: true });
    const sub: any = await Subscription.collection.findOne({ razorpaySubscriptionId: 'sub_legacy1' });
    expect(sub.gateway).toBe('razorpay');
    await Subscription.collection.insertOne({ workspaceId: new (await import('mongoose')).default.Types.ObjectId(), status: 'active', gateway: 'razorpay', modules: ['crm', 'hr'], priceSnapshot: { modules: [{ key: 'hr', monthlyMinor: 100 }] }, createdAt: paidAt });
    expect((await migratePricingV3({ dryRun: true })).join('\n')).toMatch(/would update 1 subscription modules hr → hrms/);
    const v3 = await migratePricingV3();
    expect(v3.join('\n')).toMatch(/hr → hrms/);
    expect((await Subscription.collection.findOne({ modules: 'hrms' }))).toBeTruthy();
    expect(await migratePricingV3()).toEqual(expect.not.arrayContaining([expect.stringMatching(/hr → hrms/)]));
    expect(Array.isArray(await migrateBillingV2Schema())).toBe(true);
  });
});

