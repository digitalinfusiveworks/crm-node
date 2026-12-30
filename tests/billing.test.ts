import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { splitGross, taxOnTaxable, supplyTypeFor, gstinStateCode, financialYear, shortFy, amountInWords, gatewayChargeFor } from '../src/services/payments/tax';
import { quoteChange, classifyChange, addInterval, remainingFraction } from '../src/services/payments/proration';
import { featureForPath } from '../src/config/plans';
import { razorpayAdapter } from '../src/services/payments/gateways/razorpay';
import { cashfreeAdapter } from '../src/services/payments/gateways/cashfree';
import { paypalAdapter, normalizePaypalSubscription } from '../src/services/payments/gateways/paypal';
import { recordGatewayError, isGatewayHealthy, resetGatewayHealth } from '../src/services/payments/health';
import { signPartnerPayload, nextDelayMs } from '../src/services/partnerBillingService';
import { resolveState } from '../src/services/entitlementService';

const DAY = 86_400_000;

// ─── GST ───────────────────────────────────────────────────────────────────

test('GST: one gateway price (+18%) splits into CGST/SGST or IGST by place of supply', () => {
  assert.equal(gatewayChargeFor(249900, 'INR'), 294882);
  assert.equal(gatewayChargeFor(1900, 'USD'), 1900);

  const inter = splitGross(118000, 'inter');
  assert.deepEqual([inter.taxableMinor, inter.igstMinor, inter.cgstMinor], [100000, 18000, 0]);
  const intra = splitGross(118000, 'intra');
  assert.deepEqual([intra.taxableMinor, intra.cgstMinor, intra.sgstMinor, intra.igstMinor], [100000, 9000, 9000, 0]);
  const exp = splitGross(1900, 'export');
  assert.deepEqual([exp.taxableMinor, exp.taxMinor, exp.totalMinor], [1900, 0, 1900]);

  // Odd paise never go missing.
  const odd = taxOnTaxable(99901, 'intra');
  assert.equal(odd.cgstMinor + odd.sgstMinor, odd.taxMinor);
  assert.equal(odd.totalMinor, 99901 + odd.taxMinor);
});

test('GST: supply type from seller state and buyer GSTIN / state / country', () => {
  assert.equal(gstinStateCode('09AAACA1234A1Z5'), '09');
  assert.equal(gstinStateCode('not-a-gstin'), null);
  assert.equal(supplyTypeFor('09', { country: 'India', gstin: '09AAACA1234A1Z5' }), 'intra');
  assert.equal(supplyTypeFor('09', { country: 'IN', stateCode: '7' }), 'inter');
  assert.equal(supplyTypeFor('09', { country: 'United States' }), 'export');
});

test('Financial year follows IST and invoice numbers stay short', () => {
  assert.equal(financialYear(new Date('2026-03-31T18:00:00Z')), '2025-26'); // 23:30 IST, 31 Mar
  assert.equal(financialYear(new Date('2026-03-31T19:00:00Z')), '2026-27'); // 00:30 IST, 1 Apr
  assert.equal(shortFy('2026-27'), '26-27');
  assert.ok(`KF/${shortFy('2026-27')}/000123`.length <= 16);
});

test('Amount in words (Indian numbering)', () => {
  assert.equal(amountInWords(2948800, 'INR'), 'Twenty Nine Thousand Four Hundred Eighty Eight Rupees Only');
  assert.equal(amountInWords(707882, 'INR'), 'Seven Thousand Seventy Eight Rupees and Eighty Two Paise Only');
  assert.equal(amountInWords(12345678900, 'INR'), 'Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred Eighty Nine Rupees Only');
});

// ─── proration ─────────────────────────────────────────────────────────────

test('Upgrade/downgrade classification', () => {
  assert.equal(classifyChange({ tierRank: 1, interval: 'month' }, { tierRank: 2, interval: 'month' }), 'upgrade');
  assert.equal(classifyChange({ tierRank: 1, interval: 'month' }, { tierRank: 1, interval: 'year' }), 'upgrade');
  assert.equal(classifyChange({ tierRank: 2, interval: 'month' }, { tierRank: 1, interval: 'month' }), 'downgrade');
  assert.equal(classifyChange({ tierRank: 1, interval: 'year' }, { tierRank: 1, interval: 'month' }), 'downgrade');
  // Higher tier but shorter interval waits for the period end (no prepaid annual time lost).
  assert.equal(classifyChange({ tierRank: 1, interval: 'year' }, { tierRank: 2, interval: 'month' }), 'downgrade');
  assert.equal(classifyChange({ tierRank: 2, interval: 'year' }, { tierRank: 2, interval: 'year' }), 'same');
});

test('Same-interval upgrade halfway through pays half the difference, period unchanged', () => {
  const start = new Date('2026-10-01T00:00:00Z');
  const end = new Date('2026-10-31T00:00:00Z');
  const now = new Date('2026-10-16T00:00:00Z');
  const q = quoteChange({ priceMinor: 99900, interval: 'month', tierRank: 1, periodStart: start, periodEnd: end, trialing: false },
    { priceMinor: 249900, interval: 'month', tierRank: 2 }, now);
  assert.equal(q.kind, 'upgrade');
  assert.equal(q.effective, 'now');
  assert.equal(q.chargeMinor, 75000);
  assert.equal(q.newPeriodEnd, undefined);
});

test('Monthly → annual credits the unused month and starts a new year', () => {
  const start = new Date('2026-10-01T00:00:00Z');
  const end = new Date('2026-10-31T00:00:00Z');
  const now = new Date('2026-10-16T00:00:00Z');
  const q = quoteChange({ priceMinor: 249900, interval: 'month', tierRank: 2, periodStart: start, periodEnd: end, trialing: false },
    { priceMinor: 2499000, interval: 'year', tierRank: 2 }, now);
  assert.equal(q.creditMinor, 124950);
  assert.equal(q.chargeMinor, 2499000 - 124950);
  assert.equal(q.newPeriodEnd?.toISOString(), '2027-10-16T00:00:00.000Z');
});

test('During the trial an upgrade costs nothing; downgrades wait for period end', () => {
  const start = new Date(), end = new Date(Date.now() + 30 * DAY);
  const trial = quoteChange({ priceMinor: 99900, interval: 'month', tierRank: 1, periodStart: start, periodEnd: end, trialing: true }, { priceMinor: 599900, interval: 'month', tierRank: 3 });
  assert.deepEqual([trial.kind, trial.chargeMinor, trial.effective], ['upgrade', 0, 'now']);
  const down = quoteChange({ priceMinor: 599900, interval: 'month', tierRank: 3, periodStart: start, periodEnd: end, trialing: false }, { priceMinor: 99900, interval: 'month', tierRank: 1 });
  assert.deepEqual([down.kind, down.chargeMinor, down.effective], ['downgrade', 0, 'period_end']);
});

test('Calendar maths: month-end clamping and remaining fraction', () => {
  assert.equal(addInterval(new Date('2026-01-31T00:00:00Z'), 'month').toISOString(), '2026-02-28T00:00:00.000Z');
  assert.equal(addInterval(new Date('2028-02-29T00:00:00Z'), 'year').toISOString(), '2029-02-28T00:00:00.000Z');
  assert.equal(remainingFraction(new Date(0), new Date(100), new Date(150)), 0);
  assert.equal(remainingFraction(new Date(0), new Date(100), new Date(25)), 0.75);
});

// ─── feature gating ────────────────────────────────────────────────────────

test('Paths map to the right paid feature', () => {
  assert.equal(featureForPath('/api/invoices')?.key, 'invoicing');
  assert.equal(featureForPath('/api/invoices/66f1/pdf')?.key, 'invoicing');
  assert.equal(featureForPath('/api/leads/follow-ups')?.key, 'followUps');
  assert.equal(featureForPath('/api/employees/abc/salary')?.key, 'payroll');
  assert.equal(featureForPath('/api/payroll/runs')?.key, 'payroll');
  assert.equal(featureForPath('/api/tasks/export')?.key, 'importExport');
  assert.equal(featureForPath('/api/leads'), null);
  assert.equal(featureForPath('/api/deals/123'), null);
  assert.equal(featureForPath('/api/invoices-archive'), null);
  // Attachments: only new uploads are gated, and core uploads stay free.
  assert.equal(featureForPath('/api/files/upload-url', 'POST', { module: 'taskAttachment' })?.key, 'attachments');
  assert.equal(featureForPath('/api/files/upload-url', 'POST', { module: 'avatar' }), null);
  assert.equal(featureForPath('/api/files/66f1/url'), null);
  assert.equal(featureForPath('/api/tasks/66f1/attachments/upload-url', 'POST')?.key, 'attachments');
});

test('Entitlement state from a subscription', () => {
  const future = new Date(Date.now() + DAY), past = new Date(Date.now() - DAY);
  assert.deepEqual(resolveState(null), { paid: false, state: 'free' });
  assert.deepEqual(resolveState({ status: 'trialing', cancelAtPeriodEnd: false } as any), { paid: true, state: 'trialing' });
  assert.deepEqual(resolveState({ status: 'active', cancelAtPeriodEnd: true } as any), { paid: true, state: 'cancelling' });
  assert.deepEqual(resolveState({ status: 'past_due', graceEndsAt: future } as any), { paid: true, state: 'past_due' });
  assert.deepEqual(resolveState({ status: 'past_due', graceEndsAt: past } as any), { paid: false, state: 'expired' });
  assert.deepEqual(resolveState({ status: 'expired' } as any), { paid: false, state: 'expired' });
  assert.deepEqual(resolveState({ status: 'cancelled' } as any), { paid: false, state: 'free' });
});

// ─── Razorpay ──────────────────────────────────────────────────────────────

const rzpCtx = { mode: 'test' as const, credentials: { keyId: 'rzp_test', keySecret: 'ks', webhookSecret: 'wh' } };

test('Razorpay checkout signatures (subscription and order)', async () => {
  const subSig = crypto.createHmac('sha256', 'ks').update('pay_1|sub_1').digest('hex');
  assert.equal((await razorpayAdapter.verifyCheckoutCallback(rzpCtx, { razorpay_payment_id: 'pay_1', razorpay_subscription_id: 'sub_1', razorpay_signature: subSig })).ok, true);
  assert.equal((await razorpayAdapter.verifyCheckoutCallback(rzpCtx, { razorpay_payment_id: 'pay_1', razorpay_subscription_id: 'sub_2', razorpay_signature: subSig })).ok, false);
  const orderSig = crypto.createHmac('sha256', 'ks').update('order_1|pay_1').digest('hex');
  const r = await razorpayAdapter.verifyCheckoutCallback(rzpCtx, { razorpay_payment_id: 'pay_1', razorpay_order_id: 'order_1', razorpay_signature: orderSig });
  assert.deepEqual([r.ok, r.reference], [true, 'order_1']);
});

test('Razorpay webhook: signature over raw body, events normalised', async () => {
  const body = Buffer.from(JSON.stringify({
    event: 'subscription.charged',
    payload: {
      subscription: { entity: { id: 'sub_1', status: 'active', plan_id: 'plan_1', current_start: 1790000000, current_end: 1792600000, paid_count: 1, notes: { subscriptionRef: 'abc' } } },
      payment: { entity: { id: 'pay_9', status: 'captured', amount: 294882, currency: 'INR', created_at: 1790000000 } },
    },
  }));
  const sig = crypto.createHmac('sha256', 'wh').update(body).digest('hex');
  assert.equal(await razorpayAdapter.verifyWebhook(rzpCtx, body, { 'x-razorpay-signature': sig }), true);
  assert.equal(await razorpayAdapter.verifyWebhook(rzpCtx, Buffer.from('{}'), { 'x-razorpay-signature': sig }), false);
  const parsed = razorpayAdapter.parseWebhook(body, { 'x-razorpay-event-id': 'evt_1' });
  assert.equal(parsed.eventId, 'evt_1');
  const ev = parsed.events[0];
  assert.equal(ev.type, 'subscription.charged');
  assert.equal(ev.payment?.paymentId, 'pay_9');
  assert.equal(ev.payment?.status, 'succeeded');
  assert.equal(ev.subscription?.reference, 'abc');

  const trial = razorpayAdapter.parseWebhook(Buffer.from(JSON.stringify({ event: 'subscription.authenticated', payload: { subscription: { entity: { id: 'sub_1', status: 'authenticated' } } } })), {});
  assert.equal(trial.events[0].type, 'subscription.authorised');
  assert.equal(trial.events[0].subscription?.status, 'authorised');

  const paid = razorpayAdapter.parseWebhook(Buffer.from(JSON.stringify({ event: 'order.paid', payload: { order: { entity: { id: 'order_1', notes: { intentId: 'int_1' } } }, payment: { entity: { id: 'pay_2', status: 'captured', amount: 100, order_id: 'order_1' } } } })), {});
  assert.deepEqual([paid.events[0].type, paid.events[0].reference, paid.events[0].payment?.orderId], ['payment.succeeded', 'int_1', 'order_1']);
});

// ─── Cashfree ──────────────────────────────────────────────────────────────

test('Cashfree webhook: base64 HMAC of timestamp + body with the secret key', async () => {
  const ctx = { mode: 'test' as const, credentials: { appId: 'app', secretKey: 'sk' } };
  const body = Buffer.from(JSON.stringify({
    type: 'SUBSCRIPTION_PAYMENT_SUCCESS',
    data: { subscription_id: 'kf_sub_1', cf_payment_id: 555, payment_amount: 2948.82, payment_currency: 'INR', subscription_tags: { subscriptionRef: 'ref1' } },
  }));
  const ts = '1790000000';
  const sig = crypto.createHmac('sha256', 'sk').update(ts + body.toString('utf8')).digest('base64');
  assert.equal(await cashfreeAdapter.verifyWebhook(ctx, body, { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts }), true);
  assert.equal(await cashfreeAdapter.verifyWebhook(ctx, body, { 'x-webhook-signature': sig, 'x-webhook-timestamp': '1' }), false);
  const ev = cashfreeAdapter.parseWebhook(body, {}).events[0];
  assert.equal(ev.type, 'subscription.charged');
  assert.equal(ev.subscription?.id, 'kf_sub_1');
  assert.equal(ev.payment?.paymentId, '555');
  assert.equal(ev.payment?.amountMinor, 294882);

  const order = cashfreeAdapter.parseWebhook(Buffer.from(JSON.stringify({
    type: 'PAYMENT_SUCCESS_WEBHOOK',
    data: { order: { order_id: 'int_1', order_amount: 750, order_tags: { intentId: 'int_1' } }, payment: { cf_payment_id: 9, payment_amount: 750, payment_currency: 'INR' } },
  })), {}).events[0];
  assert.deepEqual([order.type, order.reference, order.payment?.amountMinor], ['payment.succeeded', 'int_1', 75000]);
});

// ─── PayPal ────────────────────────────────────────────────────────────────

test('PayPal: future-start ACTIVE subscription is a trial; sale completed is a charge', () => {
  const s = normalizePaypalSubscription({ id: 'I-1', status: 'ACTIVE', start_time: new Date(Date.now() + 10 * DAY).toISOString(), custom_id: 'ref1', billing_info: {} });
  assert.deepEqual([s.status, s.reference], ['authorised', 'ref1']);
  const paid = normalizePaypalSubscription({ id: 'I-1', status: 'ACTIVE', start_time: new Date(Date.now() - DAY).toISOString(), billing_info: { last_payment: { time: new Date().toISOString() } } });
  assert.equal(paid.status, 'active');

  const ev = paypalAdapter.parseWebhook(Buffer.from(JSON.stringify({
    id: 'WH-1', event_type: 'PAYMENT.SALE.COMPLETED',
    resource: { id: 'SALE-1', billing_agreement_id: 'I-1', amount: { total: '19.00', currency: 'USD' }, create_time: '2026-11-10T00:00:00Z' },
  })), {});
  assert.equal(ev.eventId, 'WH-1');
  assert.deepEqual([ev.events[0].type, ev.events[0].subscription?.id, ev.events[0].payment?.amountMinor], ['subscription.charged', 'I-1', 1900]);

  const refund = paypalAdapter.parseWebhook(Buffer.from(JSON.stringify({
    id: 'WH-2', event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: { id: 'RF-1', amount: { value: '5.00' }, links: [{ rel: 'up', href: 'https://api-m.paypal.com/v2/payments/captures/CAP-1' }] },
  })), {});
  assert.deepEqual([refund.events[0].type, refund.events[0].refund?.paymentId, refund.events[0].refund?.amountMinor], ['refund.succeeded', 'CAP-1', 500]);
});

// ─── infrastructure ────────────────────────────────────────────────────────

test('Circuit breaker hides a failing gateway, then recovers', () => {
  resetGatewayHealth();
  const t = 1_000_000;
  for (let i = 0; i < 5; i++) recordGatewayError('cashfree', t + i);
  assert.equal(isGatewayHealthy('cashfree', t + 10), false);
  assert.equal(isGatewayHealthy('cashfree', t + 11 * 60_000), true);
  assert.equal(isGatewayHealthy('razorpay', t), true);
  resetGatewayHealth();
});

test('partner forward is signed like the partner service expects', () => {
  const body = '{"id":"pay:pay_1","type":"invoice.paid","data":{}}';
  assert.equal(signPartnerPayload(body, 's'), crypto.createHmac('sha256', 's').update(body).digest('hex'));
});

test('partner retry backoff grows and is capped at 6 hours', () => {
  assert.equal(nextDelayMs(1), 60_000);
  assert.equal(nextDelayMs(4), 8 * 60_000);
  assert.equal(nextDelayMs(30), 6 * 60 * 60_000);
});
