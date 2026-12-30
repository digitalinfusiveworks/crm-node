// Add-ons earn the affiliate nothing and take no payment number. Pure rules: no database needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { BILLING_PAYMENT_PURPOSES } from '../src/models/BillingPayment';
import { isCommissionable, paymentIndexFor, invoicePaidPartnerEvent } from '../src/services/payments/commissionRules';

test('only usage add-ons are kept out of commission; every other kind of payment still earns it', () => {
  assert.equal(isCommissionable('credit_topup'), false);
  const others = BILLING_PAYMENT_PURPOSES.filter((p) => p !== 'credit_topup');
  assert.ok(others.length >= 6, 'plan payments, renewals, prepaid, plan changes, manual ... are all there');
  for (const p of others) assert.equal(isCommissionable(p), true, `${p} must keep earning commission`);
});

test('a new kind of payment added later is commissionable unless someone decides otherwise', () => {
  assert.equal(isCommissionable('some_future_purpose'), true);
  assert.equal(isCommissionable(undefined), true);
});

test('an add-on takes no number; plan payments are numbered 1, 2, 3 ... as before', () => {
  assert.equal(paymentIndexFor('credit_topup', 0), 0);
  assert.equal(paymentIndexFor('credit_topup', 7), 0);
  assert.equal(paymentIndexFor('recurring_charge', 0), 1);
  assert.equal(paymentIndexFor('prepaid_purchase', 4), 5);
});

// Replays a workspace's payments the way the finaliser numbers them (it counts payments whose number is above 0).
function replay(purposes: string[]) {
  let numbered = 0;
  return purposes.map((purpose) => {
    const index = paymentIndexFor(purpose, numbered);
    if (index > 0) numbered += 1;
    return { purpose, index };
  });
}
const PARTNER_LIMIT = 12; // recurring commission is paid up to payment 12 by default (partner service)

test('the example: an add-on in month 3 no longer costs the affiliate the month-12 commission', () => {
  const months = Array.from({ length: 12 }, () => 'recurring_charge');
  const withAddOn = [...months.slice(0, 3), 'credit_topup', ...months.slice(3)];
  const paid = replay(withAddOn);

  const addOn = paid.find((p) => p.purpose === 'credit_topup')!;
  assert.equal(addOn.index, 0);
  assert.equal(invoicePaidPartnerEvent({ purpose: addOn.purpose, workspaceId: 'ws1', gatewayPaymentId: 'p', invoiceId: 'i', netAmount: 299, currency: 'INR', paidAt: new Date(), paymentIndex: addOn.index }), null);

  const plan = paid.filter((p) => p.purpose === 'recurring_charge');
  assert.deepEqual(plan.map((p) => p.index), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.ok(plan.every((p) => p.index <= PARTNER_LIMIT), 'all 12 plan payments are still inside the limit');

  // Before this change the add-on took a number and the 12th plan payment became payment 13: no commission.
  const oldBehaviour = withAddOn.map((_, i) => i + 1);
  assert.equal(oldBehaviour.at(-1), 13);
});

test('an add-on bought during the free trial does not turn the first plan payment into a "recurring" one', () => {
  const [addOn, firstPlan] = replay(['credit_topup', 'recurring_charge']);
  assert.equal(addOn.index, 0);
  assert.equal(firstPlan.index, 1);
  const ev = invoicePaidPartnerEvent({ purpose: 'recurring_charge', workspaceId: 'ws1', gatewayPaymentId: 'p1', invoiceId: 'i1', netAmount: 2000, currency: 'INR', paidAt: new Date('2026-12-05T00:00:00Z'), paymentIndex: firstPlan.index })!;
  assert.equal((ev.data as any).isRecurring, false, 'first payment keeps the initial commission rate');
});

// ─── the message sent to the partner service for a normal payment must not change ──────────────────────
const facts = {
  purpose: 'recurring_charge', workspaceId: 'ws1', gatewayPaymentId: 'pay_9', planCode: 'growth', invoiceId: 'inv1', subscriptionId: 'sub1',
  netAmount: 2000, currency: 'INR', paidAt: new Date('2026-12-05T10:00:00Z'), paymentIndex: 1, billingType: 'recurring', termMonths: 1,
};

test('a plan payment sends exactly the message the partner service already expects', () => {
  assert.deepEqual(invoicePaidPartnerEvent(facts), {
    eventId: 'pay:pay_9',
    workspaceId: 'ws1',
    type: 'invoice.paid',
    data: {
      orgCode: 'ws1', plan: 'Growth', paymentId: 'pay_9', invoiceId: 'inv1', subscriptionId: 'sub1', amount: 2000, currency: 'INR',
      period: '2026-12', isRecurring: false, paymentIndex: 1, billingType: 'recurring', termMonths: 1,
    },
  });
});

test('payment 2 onwards is marked recurring; a missing plan code reads "Subscription"', () => {
  const second = invoicePaidPartnerEvent({ ...facts, paymentIndex: 2, planCode: undefined })!;
  assert.equal((second.data as any).isRecurring, true);
  assert.equal((second.data as any).paymentIndex, 2);
  assert.equal((second.data as any).plan, 'Subscription');
});

test('prepaid, plan changes, renewals and manual payments all still send a message', () => {
  for (const purpose of ['prepaid_purchase', 'plan_change', 'renewal_paynow', 'subscription_charge', 'manual']) {
    assert.ok(invoicePaidPartnerEvent({ ...facts, purpose }), purpose);
  }
});

// ─── guard: the finaliser must go through the rule (it needs a database to run, so check the source) ───
test('the payment finaliser has no direct invoice.paid message that could bypass the rule', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/payments/paymentService.ts'), 'utf8');
  assert.ok(!/type:\s*'invoice\.paid'/.test(src), "build the message with invoicePaidPartnerEvent(), not by hand");
  assert.ok(src.includes('invoicePaidPartnerEvent('));
  assert.ok(src.includes('paymentIndexFor('), 'payment numbers must come from paymentIndexFor()');
  assert.equal((src.match(/isCommissionable\(payment\.purpose\)/g) || []).length, 2, 'refunds and lost chargebacks of add-ons must not reach the partner service');
});
