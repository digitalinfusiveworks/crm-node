import test from 'node:test';
import assert from 'node:assert/strict';
import User from '../src/models/User';
import Subscription from '../src/models/Subscription';
import PaymentIntent from '../src/models/PaymentIntent';
import UsageAddOn from '../src/models/UsageAddOn';
import BillingAuditLog from '../src/models/BillingAuditLog';
import { sumAddOnUsage, applyAddOnLimits, NO_ADDON_USAGE } from '../src/services/addOnUsage';
import { applyPaymentEffect } from '../src/services/payments/paymentEffects';
import { NeedsReviewError } from '../src/services/payments/tx';

const catalogService = require('../src/services/payments/catalogService');
const gatewayRegistry = require('../src/services/payments/gatewayRegistry');
const paymentService = require('../src/services/payments/paymentService');
const emailCreditService = require('../src/services/emailCreditService');
const usageCreditService = require('../src/services/usageCreditService');
const entitlementService = require('../src/services/entitlementService');
const addOnPricing = require('../src/services/payments/addOnPricing');
const { listAddOns, startAddOnOrder, quoteAddOn } = require('../src/services/payments/addOnService');
const { resolveAddOn } = addOnPricing;
const { ADDON_DEFS } = require('../src/config/addOns');

/** Replace properties on objects for one test; always restored. */
async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([o, k]) => o[k]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { await fn(); } finally { stubs.forEach(([o, k], i) => { o[k] = originals[i]; }); }
}

// ─── pure helpers ────────────────────────────────────────────────────────────
test('sumAddOnUsage adds packs together and ignores junk', () => {
  const total = sumAddOnUsage([
    { usage: { aiCredits: 2500, emailCredits: 2500, storageBytes: 2, whatsappCredits: 100 } },
    { usage: { aiCredits: 500 } },
    { usage: { aiCredits: -50, emailCredits: Number.NaN } as any },
  ]);
  assert.deepEqual(total, { aiCredits: 3000, emailCredits: 2500, storageBytes: 2, whatsappCredits: 100 });
  assert.deepEqual(sumAddOnUsage([]), NO_ADDON_USAGE);
});

test('applyAddOnLimits raises storage / AI / WhatsApp but never email, and keeps unlimited unlimited', () => {
  const limits = { aiCredits: 1000, emailCredits: 1000, storageBytes: 1000, whatsappCredits: null, seats: 5 };
  const out = applyAddOnLimits(limits, { aiCredits: 2500, emailCredits: 2500, storageBytes: 500, whatsappCredits: 900 });
  assert.equal(out.aiCredits, 3500);
  assert.equal(out.storageBytes, 1500);
  assert.equal(out.emailCredits, 1000, 'emails go to the credit balance, not the monthly limit (would be granted twice)');
  assert.equal(out.whatsappCredits, null, 'unlimited stays unlimited');
  assert.equal(out.seats, 5);
  assert.equal(limits.aiCredits, 1000, 'input is not mutated');
});

// ─── the payment effect ──────────────────────────────────────────────────────
const PACK = { aiCredits: 2500, emailCredits: 2500, storageBytes: 2147483648, whatsappCredits: 2500 };
const intent = (over: any = {}) => ({
  _id: 'intent1', currency: 'INR', amountMinor: 29900, taxMinor: 5382, totalMinor: 35282,
  metadata: { packCode: 'starter', packName: 'Starter', usage: PACK, validMonths: 1 }, ...over,
});
const effectInput = (i: any = intent()) => ({
  workspaceId: 'ws1', gateway: 'razorpay', purpose: 'credit_topup', intent: i, paidAt: new Date('2026-11-12T10:00:00Z'),
  paymentIndex: 2, actor: 'system', payment: { amountMinor: 35282, currency: 'INR' },
} as any);

test('credit_topup records the pack for one month, credits the emails and invoices the taxable amount', async () => {
  let created: any; let granted: any; let invalidated: string | undefined;
  await withStubs([
    [UsageAddOn, 'exists', () => ({ session: () => Promise.resolve(null) })],
    [UsageAddOn, 'create', async (docs: any[]) => { created = docs[0]; return docs; }],
    [emailCreditService, 'grantPurchasedCredits', async (...a: any[]) => { granted = a; }],
    [usageCreditService, 'grantPurchasedCredits', async () => undefined],
    [entitlementService, 'invalidateEntitlements', (id: string) => { invalidated = id; }],
  ], async () => {
    const res = await applyPaymentEffect(effectInput());
    assert.equal(created.packCode, 'starter');
    assert.deepEqual(created.usage, PACK);
    assert.equal(created.status, 'active');
    assert.equal(created.workspaceId, 'ws1');
    assert.equal(created.paymentIntentId, 'intent1');
    assert.equal(created.startsAt.toISOString(), '2026-11-12T10:00:00.000Z');
    assert.equal(created.expiresAt.toISOString(), '2026-12-12T10:00:00.000Z');
    assert.equal(created.totalMinor, 35282);
    assert.deepEqual(granted.slice(0, 2), ['ws1', 2500]);
    assert.match(granted[2], /Starter/);
    // Invoice lines must add up to the taxable amount.
    assert.equal(res.lines!.reduce((s, l) => s + l.amountMinor, 0), 29900);
    assert.equal(res.notify[0].title, 'Your add-on is active');
    assert.equal(res.partner.length, 0);
    for (const step of res.afterCommit) await step();
    assert.equal(invalidated, 'ws1', 'entitlements are refreshed after commit so the pack counts at once');
  });
});

test('credit_topup is idempotent: the same order never grants a pack or emails twice', async () => {
  let creates = 0; let grants = 0;
  await withStubs([
    [UsageAddOn, 'exists', () => ({ session: () => Promise.resolve({ _id: 'already' }) })],
    [UsageAddOn, 'create', async () => { creates++; }],
    [emailCreditService, 'grantPurchasedCredits', async () => { grants++; }],
    [usageCreditService, 'grantPurchasedCredits', async () => undefined],
  ], async () => {
    const res = await applyPaymentEffect(effectInput());
    assert.equal(creates, 0);
    assert.equal(grants, 0);
    assert.equal(res.lines!.length, 1, 'the invoice is still produced');
  });
});

test('credit_topup grants no emails when the pack has none', async () => {
  let grants = 0;
  await withStubs([
    [UsageAddOn, 'exists', () => ({ session: () => Promise.resolve(null) })],
    [UsageAddOn, 'create', async (d: any) => d],
    [emailCreditService, 'grantPurchasedCredits', async () => { grants++; }],
    [usageCreditService, 'grantPurchasedCredits', async () => undefined],
  ], async () => {
    await applyPaymentEffect(effectInput(intent({ metadata: { packCode: 'x', packName: 'X', usage: { ...PACK, emailCredits: 0 } } })));
    assert.equal(grants, 0);
  });
});

test('credit_topup sends a payment with no pack details to review instead of guessing', async () => {
  await assert.rejects(applyPaymentEffect(effectInput(intent({ metadata: {} }))), NeedsReviewError);
  await assert.rejects(applyPaymentEffect({ ...effectInput(), intent: null }), NeedsReviewError);
});

// ─── buying a pack ───────────────────────────────────────────────────────────
const indiaOwner = { _id: 'ws1', name: 'Tushar', email: 't@acme.test', company: { name: 'Acme' }, business: { legalEntity: 'Acme LLC', country: 'India', address: '1 Main', state: 'UP', zip: '201301' } };
const usOwner = { _id: 'ws1', name: 'Sam', email: 's@acme.test', company: { name: 'Acme' }, business: { legalEntity: 'Acme Inc', country: 'United States', address: '5 Elm', zip: '94107' } };
const sub = (over: any = {}) => ({ _id: 's1', status: 'active', currency: 'INR', cancelAtPeriodEnd: false, ...over });
const TIERS = (cur: string) => ({
  tiers: [
    { code: 'base', name: 'Base', isBase: true, monthlyMinor: 0, usage: { aiCredits: 1000, emailCredits: 1000, storageBytes: 1, whatsappCredits: 1000 } },
    { code: 'starter', name: 'Starter', isBase: false, monthlyMinor: 29900, description: 'More room', usage: PACK },
    { code: 'growth', name: 'Growth', isBase: false, monthlyMinor: null, usage: PACK },
    { code: 'business', name: 'Business', isBase: false, monthlyMinor: 99900, usage: PACK, _cur: cur },
  ],
});

function buyStubs(opts: { owner?: any; sub?: any; gateways?: any[] } = {}) {
  const log: any = { orders: [], cancelled: [], audits: [] };
  const live = opts.sub === undefined ? sub() : opts.sub;
  const stubs: Array<[any, string, any]> = [
    [User, 'findById', () => Promise.resolve(opts.owner ?? indiaOwner)],
    [Subscription, 'findOne', () => ({ sort: () => Promise.resolve(live) })],
    [catalogService, 'catalogueFor', async (c: string) => TIERS(c)],
    [gatewayRegistry, 'eligibleGateways', async () => opts.gateways ?? [{ code: 'razorpay', label: 'Razorpay', isDefault: true }, { code: 'cashfree', label: 'Cashfree', isDefault: false }]],
    [paymentService, 'startOrder', async (i: any) => { log.orders.push(i); return { intent: { _id: 'intent1' }, checkout: { gateway: i.gateway, mode: 'sdk' } }; }],
    [PaymentIntent, 'updateMany', async (...a: any[]) => { log.cancelled.push(a); return {}; }],
    [BillingAuditLog, 'create', async (e: any) => { log.audits.push(e); return e; }],
    [entitlementService, 'getEntitlements', async () => ({ addOns: [], limits: {} })],
    [gatewayRegistry, 'gatewayChoices', async () => []],
    [addOnPricing, 'getAddOnPricing', async () => new Map()],
  ];
  return { stubs, log };
}

test('buying a pack: the server prices it (tier price + 18% GST in India) and starts a credit_topup order', async () => {
  const { stubs, log } = buyStubs();
  await withStubs(stubs, async () => {
    const out = await startAddOnOrder('ws1', 'owner:1', { packCode: 'Starter' });
    assert.equal(log.orders.length, 1);
    const o = log.orders[0];
    assert.equal(o.purpose, 'credit_topup');
    assert.equal(o.gateway, 'razorpay', 'default gateway when none is named');
    assert.equal(o.currency, 'INR');
    assert.equal(o.amountMinor, 29900);
    assert.equal(o.taxMinor, 5382);
    assert.deepEqual(o.metadata.usage, PACK);
    assert.equal(o.metadata.packCode, 'starter');
    assert.equal(out.quote.totalMinor, 35282);
    assert.equal(out.intentId, 'intent1');
    assert.equal(out.checkoutSession.mode, 'sdk');
    assert.equal(log.audits[0].action, 'addon.order_started');
    assert.ok(log.cancelled.length === 1, 'an older open add-on order is replaced');
  });
});

test('a buyer outside India pays no GST and is billed in the plan currency', async () => {
  const { stubs, log } = buyStubs({ owner: usOwner, sub: sub({ currency: 'USD' }) });
  await withStubs(stubs, async () => {
    await startAddOnOrder('ws1', 'owner:1', { packCode: 'business' });
    assert.equal(log.orders[0].currency, 'USD');
    assert.equal(log.orders[0].amountMinor, 99900);
    assert.equal(log.orders[0].taxMinor, 0);
  });
});

test('no browser-supplied amount is ever used, only the pack code', async () => {
  const { stubs, log } = buyStubs();
  await withStubs(stubs, async () => {
    await startAddOnOrder('ws1', 'owner:1', { packCode: 'starter', amountMinor: 1, totalMinor: 1, usage: { aiCredits: 999999 } } as any);
    assert.equal(log.orders[0].amountMinor, 29900);
    assert.deepEqual(log.orders[0].metadata.usage, PACK);
  });
});

test('Base (already included), unpriced and unknown packs cannot be bought', async () => {
  const { stubs, log } = buyStubs();
  await withStubs(stubs, async () => {
    for (const code of ['base', 'growth', 'enterprise', '', undefined]) {
      await assert.rejects(startAddOnOrder('ws1', 'o', { packCode: code }), (e: any) => e.code === 'PACK_NOT_FOUND', String(code));
    }
    assert.equal(log.orders.length, 0);
  });
});

test('only a running plan can buy: none, past due and ending plans are refused before any order', async () => {
  const cases: Array<[any, string]> = [
    [null, 'NO_ACTIVE_PLAN'],
    [sub({ status: 'past_due' }), 'PAYMENT_DUE'],
    [sub({ cancelAtPeriodEnd: true }), 'PLAN_ENDING'],
  ];
  for (const [live, code] of cases) {
    const { stubs, log } = buyStubs({ sub: live });
    await withStubs(stubs, async () => {
      await assert.rejects(startAddOnOrder('ws1', 'o', { packCode: 'starter' }), (e: any) => e.code === code && e.status === 409, code);
      assert.equal(log.orders.length, 0);
    });
  }
});

test('a trial plan can buy', async () => {
  const { stubs, log } = buyStubs({ sub: sub({ status: 'trialing' }) });
  await withStubs(stubs, async () => { await startAddOnOrder('ws1', 'o', { packCode: 'starter' }); assert.equal(log.orders.length, 1); });
});

test('asking for the other currency is a CURRENCY_LOCKED error, not a silent switch', async () => {
  const { stubs, log } = buyStubs();
  await withStubs(stubs, async () => {
    await assert.rejects(startAddOnOrder('ws1', 'o', { packCode: 'starter', currency: 'USD' }), (e: any) => e.code === 'CURRENCY_LOCKED');
    assert.equal(log.orders.length, 0);
  });
});

test('incomplete billing details and unavailable gateways are refused', async () => {
  let s = buyStubs({ owner: { _id: 'ws1', name: 'X', email: 'x@y.test' } });
  await withStubs(s.stubs, async () => {
    await assert.rejects(startAddOnOrder('ws1', 'o', { packCode: 'starter' }), (e: any) => e.code === 'BILLING_DETAILS_INCOMPLETE' && e.status === 422);
  });
  s = buyStubs();
  await withStubs(s.stubs, async () => {
    await assert.rejects(startAddOnOrder('ws1', 'o', { packCode: 'starter', gateway: 'paypal' }), (e: any) => e.code === 'GATEWAY_NOT_AVAILABLE');
  });
  s = buyStubs({ gateways: [] });
  await withStubs(s.stubs, async () => {
    await assert.rejects(startAddOnOrder('ws1', 'o', { packCode: 'starter' }), (e: any) => e.code === 'NO_GATEWAY');
    assert.equal(s.log.orders.length, 0);
  });
});

// ─── listing ─────────────────────────────────────────────────────────────────
test('the pack list leaves out Base and unpriced tiers and shows GST-inclusive totals', async () => {
  const { stubs } = buyStubs();
  await withStubs(stubs, async () => {
    const out = await listAddOns('ws1');
    assert.equal(out.eligible, true);
    assert.equal(out.currency, 'INR');
    assert.equal(out.gst, true);
    assert.deepEqual(out.packs.map((p: any) => p.code), ['starter', 'business']);
    assert.equal(out.packs[0].totalMinor, 35282);
    assert.equal(out.packs[0].validMonths, 1);
    assert.equal(out.gateways.length, 2);
  });
});

test('the pack list says why a workspace cannot buy yet', async () => {
  const { stubs } = buyStubs({ sub: null });
  await withStubs(stubs, async () => {
    const out = await listAddOns('ws1');
    assert.equal(out.eligible, false);
    assert.equal(out.reason.code, 'NO_ACTIVE_PLAN');
    assert.ok(out.packs.length > 0, 'still lists them so the page can show what exists');
  });
});

// ─── pick-your-amount add-ons: price of one, range discount, GST on / off ───

import AddOnPricingModel from '../src/models/AddOnPricing';
import PricingSettingsModel from '../src/models/PricingSettings';
import { invalidatePricingSettings } from '../src/services/payments/pricingSettings';

// Stub the stored row (the price lookup reads it inside its own module, so the model is what to fake).
const pricingStubs = (over: any = {}): Array<[any, string, any]> => {
  addOnPricing.invalidateAddOnPricing();
  invalidatePricingSettings();
  const row = {
    resource: 'emailCredits', isActive: true, gstApplicable: true, minQty: 1000, maxQty: 100000, stepQty: 1000,
    unitPrices: [{ currency: 'INR', unitPrice: 1 }, { currency: 'USD', unitPrice: 0.02 }],
    discounts: [{ fromQty: 1, toQty: 1000, percent: 5 }, { fromQty: 1000, toQty: 2000, percent: 10 }],
    ...over,
  };
  return [[AddOnPricingModel, 'find', () => ({ lean: async () => [row] })], [PricingSettingsModel, 'findOne', async () => ({ termOffers: [] })]];
};

test('a quote is price of one × quantity, less the range discount, plus GST for an Indian buyer', async () => {
  const { stubs } = buyStubs();
  stubs.push(...pricingStubs());
  await withStubs(stubs, async () => {
    const q = await quoteAddOn('ws1', { resource: 'emailCredits', quantity: 1000 });
    // Graduated (F09): units 1–999 at 5%, unit 1,000 (the shared boundary) at the higher 10%.
    assert.equal(q.grossMinor, 100000);       // 1,000 × ₹1
    assert.equal(q.discountMinor, 5005);
    assert.equal(q.discountPercent, 5.01);    // effective percent off the whole order
    assert.equal(q.priceMinor, 94995);
    assert.deepEqual(q.slabs.map((s: any) => [s.fromUnit, s.toUnit, s.percent]), [[1, 999, 5], [1000, 1000, 10]]);
    assert.equal(q.taxMinor, 17099);          // 18% of ₹949.95
    assert.equal(q.totalMinor, 112094);
    const small = await quoteAddOn('ws1', { resource: 'emailCredits', quantity: 5000 });
    assert.equal(small.discountMinor, 15005, 'units beyond the last range are undiscounted, the ones inside still are');
    assert.ok(small.priceMinor >= q.priceMinor, 'a bigger order never costs less');
  });
});

test('with the GST box unticked for the add-on, no GST is charged even to an Indian buyer', async () => {
  const { stubs } = buyStubs();
  stubs.push(...pricingStubs({ gstApplicable: false }));
  await withStubs(stubs, async () => {
    const q = await quoteAddOn('ws1', { resource: 'emailCredits', quantity: 1000 });
    assert.equal(q.taxMinor, 0);
    assert.equal(q.totalMinor, 94995);
  });
});

test('an order from a quote uses the same server-side price and rejects bad quantities', async () => {
  const { stubs, log } = buyStubs();
  stubs.push(...pricingStubs());
  await withStubs(stubs, async () => {
    await startAddOnOrder('ws1', 'owner:1', { resource: 'emailCredits', quantity: 2000 });
    const o = log.orders[0];
    assert.equal(o.amountMinor, 184995);   // 2,000 × ₹1 less 5% on units 1–999 and 10% on units 1,000–2,000
    assert.equal(o.taxMinor, 33299);
    assert.equal(o.metadata.usage.emailCredits, 2000);
    assert.equal(o.metadata.packCode, 'addon_emailCredits');
    await assert.rejects(quoteAddOn('ws1', { resource: 'emailCredits', quantity: 1500 }), (e: any) => e.code === 'ADDON_QUANTITY_INVALID');
    await assert.rejects(quoteAddOn('ws1', { resource: 'emailCredits', quantity: 999999999 }), (e: any) => e.code === 'ADDON_QUANTITY_INVALID');
    await assert.rejects(quoteAddOn('ws1', { resource: 'aiCredits', quantity: 1000 }), (e: any) => e.code === 'ADDON_NOT_AVAILABLE');
  });
});
