/**
 * Gap closers: F06 the discount actually taken is what the redemption and invoice record; F08 the finance list of invoices
 * whose GST split would change; F07 the buyer country is stored as an ISO code. Pure rules plus a faked subscription lookup.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Subscription from '../src/models/Subscription';
import { applyPaymentEffect } from '../src/services/payments/paymentEffects';
import { splitMismatch, toCsv } from '../src/services/payments/invoiceAudit';
import { resolveBuyerGeo } from '../src/utils/buyerGeo';
import { monthlyChargeFor } from '../src/services/payments/pricing';

async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([o, k]) => o[k]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { await fn(); } finally { stubs.forEach(([o, k], i) => { o[k] = originals[i]; }); }
}
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

test('F06 the first charge records the discount actually taken (₹749 of a ₹1,498 plan), on the redemption and the invoice lines', async () => {
  const snapshot: any = { currency: 'INR', seats: 1, seatPriceMinor: 49_800, tierCode: 'base', tierMonthlyMinor: 0, modules: [{ key: 'crm', monthlyMinor: 100_000 }], monthlyMinor: 149_800, termMonths: 1, grossMinor: 149_800, couponCode: 'HALF', couponType: 'percent', couponValue: 50, discountMinor: 74_900, taxableMinor: 74_900, taxMinor: 13_482, totalMinor: 88_382, gst: true };
  const charge = monthlyChargeFor(149_800, true, 74_900);
  assert.equal(charge.totalMinor, 88_382, 'the charge is ₹749 + GST = ₹883.82, not ₹0');
  const sub: any = {
    _id: 'sub1', workspaceId: 'ws1', status: 'trialing', billingType: 'recurring', engine: 'ours', planCode: 'base', paidCount: 0, currency: 'INR', priceSnapshot: snapshot,
    couponPending: true, couponRedemptionId: 'red1', trialEnd: d('2027-01-31'), nextChargeAt: d('2027-01-31'), history: [], modules: ['crm'], remindersSent: [], retryCount: 0,
    markModified: () => undefined, save: async () => sub,
  };
  await withStubs([[Subscription, 'findById', () => ({ session: async () => sub })], [Subscription, 'exists', () => ({ session: async () => null })]], async () => {
    const out: any = await applyPaymentEffect({
      workspaceId: 'ws1', gateway: 'razorpay', purpose: 'recurring_charge', subscriptionId: 'sub1', actor: 'test', paymentIndex: 1, paidAt: d('2027-01-31'),
      payment: { paymentId: 'pay_1', status: 'succeeded', amountMinor: charge.totalMinor, currency: 'INR' },
      intent: { subscriptionId: 'sub1', metadata: { discountMinor: 74_900, snapshotAfter: snapshot, periodStart: d('2027-01-31'), periodEnd: d('2027-02-28') }, amountMinor: charge.taxableMinor, taxMinor: charge.taxMinor, totalMinor: charge.totalMinor, currency: 'INR' },
    } as any);
    assert.equal(out.couponRedemptionId, 'red1');
    assert.equal(out.discountMinor, 74_900, 'the amount recorded on the redemption is the amount taken off this charge');
    assert.equal(sub.couponPending, false, 'the coupon is used up');
    const discountLine = (out.lines || []).find((l: any) => l.amountMinor < 0);
    assert.equal(discountLine?.amountMinor, -74_900, 'the invoice shows the coupon line');
    assert.equal((out.lines || []).reduce((s: number, l: any) => s + l.amountMinor, 0), charge.taxableMinor, 'invoice lines add up to the taxable amount');
  });
});

const inv = (over: any = {}) => ({ _id: 'i1', number: 'KF/26-27/0001', kind: 'invoice', issueDate: d('2026-10-01'), currency: 'INR', supplyType: 'inter' as const, seller: { stateCode: '06' }, buyer: { legalName: 'Acme', state: 'Haryana', country: 'IN' }, taxableMinor: 100_000, igstMinor: 18_000, cgstMinor: 0, sgstMinor: 0, ...over });

test('F08 an issued IGST invoice to a same-state buyer without GSTIN is listed for finance', () => {
  const row = splitMismatch(inv());
  assert.ok(row);
  assert.equal(row!.charged, 'inter');
  assert.equal(row!.corrected, 'intra');
  assert.equal(row!.igstMinor, 18_000);
});

test('F08 correct invoices, other-state buyers, exports and credit notes are not listed', () => {
  assert.equal(splitMismatch(inv({ supplyType: 'intra' })), null, 'already CGST+SGST');
  assert.equal(splitMismatch(inv({ buyer: { legalName: 'Acme', state: 'Delhi', country: 'IN' } })), null, 'Delhi is inter-state from 06');
  assert.equal(splitMismatch(inv({ supplyType: 'export', buyer: { legalName: 'Acme', country: 'US' } })), null);
  assert.equal(splitMismatch(inv({ kind: 'credit_note' })), null);
});

test('F08 the export is a CSV with one row per affected invoice, amounts in major units', () => {
  const csv = toCsv([splitMismatch(inv())!]);
  const [head, row] = csv.split('\n');
  assert.match(head, /^invoiceId,number,issueDate/);
  assert.match(row, /"KF\/26-27\/0001"/);
  assert.match(row, /"1000.00","180.00"/);
});

test('F07 the country is stored as the ISO code, and a typo is refused', () => {
  const ok = resolveBuyerGeo({ country: 'India', state: 'Haryana' }, null, { country: true, state: true, stateCode: false });
  assert.ok(ok.ok && ok.country === 'IN' && ok.stateCode === '06');
  const bad = resolveBuyerGeo({ country: 'Republic of Indai' }, null, { country: true, state: false, stateCode: false });
  assert.equal(bad.ok, false);
});
