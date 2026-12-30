import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import BillingInvoice from '../src/models/BillingInvoice';
import { splitPaid, splitGross, hasGst } from '../src/services/payments/tax';
import { lineDescription, renderInvoicePdf, GST_EXCLUDED_NOTE, missingSellerFields } from '../src/services/payments/invoiceService';
import { invoiceBrand } from '../src/config/payments';

// ── GST on a bill follows the SuperAdmin's "Add GST" box for the add-on ───────────

test('a GST-excluded sale keeps its domestic supply type and finds no tax inside the amount', () => {
  const s = splitPaid(1_000_000, 'inter', false);
  assert.equal(s.supplyType, 'inter');           // NOT turned into an "export"
  assert.equal(s.taxableMinor, 1_000_000);       // the whole amount is the taxable value
  assert.equal(s.taxMinor, 0);
  assert.equal(s.igstMinor + s.cgstMinor + s.sgstMinor, 0);
  assert.equal(s.totalMinor, 1_000_000);
});

test('a GST-charged sale still splits 18% out of the gross (intra = 9+9, inter = 18)', () => {
  const inter = splitPaid(1_180_000, 'inter', true);
  assert.equal(inter.taxableMinor, 1_000_000); assert.equal(inter.igstMinor, 180_000); assert.equal(inter.igstRate, 18);
  const intra = splitPaid(1_180_000, 'intra', true);
  assert.equal(intra.cgstRate, 9); assert.equal(intra.sgstRate, 9); assert.equal(intra.cgstMinor + intra.sgstMinor, 180_000);
  assert.deepEqual(splitPaid(1_180_000, 'inter', true), splitGross(1_180_000, 'inter'));
});

test('a refund on a GST-excluded payment does not carve GST out of it', () => {
  const paid = splitPaid(500_000, 'intra', false);
  assert.equal(hasGst(paid), false);
  const refund = splitPaid(500_000, 'intra', hasGst(paid));
  assert.equal(refund.taxableMinor, 500_000); assert.equal(refund.taxMinor, 0);
});

test('export of services is still zero-rated and still an export', () => {
  const s = splitPaid(200_000, 'export', false);
  assert.equal(s.supplyType, 'export'); assert.equal(s.taxMinor, 0); assert.equal(s.totalMinor, 200_000);
});

test('an Indian GST-excluded sale does not need the LUT; a real export does', () => {
  const profile: any = { legalName: 'KeywordsFly', gstin: '09AAAAA0000A1Z5', pan: 'AAAAA0000A', address: 'a', city: 'c', state: 's', stateCode: '09', postalCode: '201001', sacCode: '998314', signatoryName: 'x' };
  assert.deepEqual(missingSellerFields(profile, 'inter'), []);
  assert.deepEqual(missingSellerFields(profile, 'export'), ['lutArn', 'lutFy']);
});

// ── invoices are issued by KeywordsFly, not the product brand ─────────────────────

test('invoice lines name KeywordsFly, even though the product brand is Cubigent', () => {
  assert.equal(invoiceBrand(), 'KeywordsFly');
  assert.match(lineDescription({ planCode: 'growth', purpose: 'prepaid_purchase' } as any), /^KeywordsFly CRM Growth plan/);
  assert.match(lineDescription({ purpose: 'credit_topup' } as any), /^KeywordsFly CRM/);
  assert.doesNotMatch(lineDescription({ planCode: 'growth', purpose: 'recurring_charge' } as any), /Cubigent/);
});

test('INVOICE_BRAND_NAME overrides the invoice brand', () => {
  process.env.INVOICE_BRAND_NAME = 'KeywordsFly Pvt Ltd';
  try { assert.equal(invoiceBrand(), 'KeywordsFly Pvt Ltd'); } finally { delete process.env.INVOICE_BRAND_NAME; }
});

function invoiceDoc(over: Record<string, unknown> = {}) {
  const party = { legalName: 'KeywordsFly Pvt Ltd', gstin: '09AAAAA0000A1Z5', pan: 'AAAAA0000A', address: 'Sector 62', city: 'Noida', state: 'Uttar Pradesh', stateCode: '09', postalCode: '201301', country: 'India', sacCode: '998314', signatoryName: 'A Signer' };
  return new BillingInvoice({
    workspaceId: new mongoose.Types.ObjectId(), kind: 'invoice', number: 'KF/26-27/000001', fy: '2026-27', issueDate: new Date('2026-11-13T10:00:00Z'),
    seller: party, buyer: { legalName: 'Buyer Co', address: 'Delhi', country: 'India', state: 'Delhi', stateCode: '07' },
    placeOfSupply: { state: 'Delhi', stateCode: '07', country: 'India' }, supplyType: 'inter',
    lines: [{ description: 'KeywordsFly CRM — 10,000 emails add-on', sacCode: '998314', amountMinor: 1_000_000 }],
    currency: 'INR', taxableMinor: 1_000_000, totalMinor: 1_000_000, ...over,
  });
}

test('PDFs render for a GST-excluded invoice and for a GST-charged one', async () => {
  const noGst = await renderInvoicePdf(invoiceDoc({ notes: GST_EXCLUDED_NOTE }));
  const withGst = await renderInvoicePdf(invoiceDoc({ taxableMinor: 1_000_000, igstRate: 18, igstMinor: 180_000, totalMinor: 1_180_000 }));
  for (const pdf of [noGst, withGst]) { assert.equal(pdf.subarray(0, 5).toString(), '%PDF-'); assert.ok(pdf.length > 1500); }
});

// ── PAN is optional (the GSTIN carries it) ───────────────────────────────────────

test('PAN is not a required seller field, for domestic or export invoices', () => {
  const noPan: any = { legalName: 'KeywordsFly', gstin: '09AAAAA0000A1Z5', address: 'a', city: 'c', state: 's', stateCode: '09', postalCode: '201001', sacCode: '998314', signatoryName: 'x' };
  assert.deepEqual(missingSellerFields(noPan, 'inter'), []);
  assert.deepEqual(missingSellerFields(noPan, 'intra'), []);
  assert.deepEqual(missingSellerFields(noPan, 'export'), ['lutArn', 'lutFy']);
  assert.ok(!missingSellerFields(null).includes('pan'));
  assert.ok(missingSellerFields(null).includes('gstin'), 'the GSTIN is still required');
});

test('an invoice renders when the seller has no PAN', async () => {
  const pdf = await renderInvoicePdf(invoiceDoc({ seller: { ...invoiceDoc().seller.toObject(), pan: undefined } }));
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});
