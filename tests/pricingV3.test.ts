/**
 * Pricing v3 (BILLING_V3_PRICING.md) — the pure parts: seats + modules +
 * usage tier quotes, itemised lines, GST by buyer, term comparison, invoice
 * lines, pricing versions, seat validation, entitlements (seats bought,
 * Base-tier usage during a trial), the strict module lock, module renames,
 * calculator input parsing and configuration session tokens.
 * DB-backed flows (catalogue reads, configurations, checkout) need MongoDB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQuote, quoteLines, termComparison, invoiceLinesFor, gstApplies, snapshotGst, taxFor, monthlyChargeFor,
} from '../src/services/payments/pricing';
import { nextPricingVersion, activeSeatPrice } from '../src/services/payments/pricingSettings';
import { validateSeats } from '../src/services/payments/catalogService';
import { applyPurchase, modulesOf } from '../src/services/entitlementService';
import { gateDecision } from '../src/middleware/planGate';
import { normaliseModules, canonicalModuleKey, MODULE_KEYS, moduleForPath } from '../src/config/billingModules';
import { PLAN_SEEDS, PAID_TIERS, BASE_TIER, FEATURES } from '../src/config/plans';
import { parseCalcInput, newSessionToken, tokenMatches, hashToken } from '../src/services/payments/pricingConfigurations';
import { snapshotFromQuote } from '../src/services/payments/subscriptionCommon';
import { BillingError } from '../src/services/payments/billingSupport';
import { rateLimit } from '../src/middleware/rateLimit';

const seat = { count: 5, unitMinor: 499_00, version: 2 };
const crm = { key: 'crm', monthlyMinor: 999_00, version: 1 };
const hrms = { key: 'hrms', monthlyMinor: 799_00, version: 1 };
const base = { code: 'base', monthlyMinor: 0 };
const growth = { code: 'growth', monthlyMinor: 1_500_00, version: 3 };

// ─── quotes ────────────────────────────────────────────────────────────────

test('Quote: seats × seat price + Σ modules + tier; Base tier adds nothing', () => {
  const q = buildQuote({ currency: 'INR', seats: seat, tier: base, modules: [crm, hrms], termMonths: 1, gst: true, pricingVersion: '2026.10.1' });
  assert.equal(q.seatsMonthlyMinor, 2_495_00);
  assert.equal(q.monthlyMinor, 2_495_00 + 999_00 + 799_00);
  assert.equal(q.tierMonthlyMinor, 0);
  assert.equal(q.taxMinor, Math.round(q.monthlyMinor * 0.18));
  assert.equal(q.totalMinor, q.monthlyMinor + q.taxMinor);
  assert.equal(q.seats, 5);
  assert.equal(q.seatPriceMinor, 499_00);
  assert.equal(q.pricingVersion, '2026.10.1');
  assert.equal(q.gst, true);
  const g = buildQuote({ currency: 'INR', seats: seat, tier: growth, modules: [crm], termMonths: 1, gst: true });
  assert.equal(g.monthlyMinor, 2_495_00 + 999_00 + 1_500_00);
});

test('Minimum paid plan = one seat + one module on Base', () => {
  const q = buildQuote({ currency: 'INR', seats: { count: 1, unitMinor: 499_00 }, tier: base, modules: [crm], termMonths: 1, gst: true });
  assert.equal(q.monthlyMinor, 499_00 + 999_00);
});

test('Prepaid = monthly × term; one coupon comes off the whole term before GST', () => {
  const q = buildQuote({ currency: 'INR', seats: seat, tier: base, modules: [crm], termMonths: 12, coupon: { code: 'YEAR10', type: 'percent', value: 10 }, gst: true });
  assert.equal(q.grossMinor, (2_495_00 + 999_00) * 12);
  assert.equal(q.discountMinor, Math.round(q.grossMinor * 0.1));
  assert.equal(q.taxableMinor, q.grossMinor - q.discountMinor);
  assert.equal(q.recurring, undefined);
});

test('GST follows the buyer: India pays 18% in any currency, abroad is an export; unknown country → INR = GST', () => {
  assert.equal(gstApplies('INR', 'India'), true);
  assert.equal(gstApplies('USD', 'IN'), true);
  assert.equal(gstApplies('INR', 'United States'), false);
  assert.equal(gstApplies('INR'), true);
  assert.equal(gstApplies('USD'), false);
  const usdIndian = buildQuote({ currency: 'USD', seats: { count: 2, unitMinor: 10_00 }, tier: base, modules: [{ key: 'crm', monthlyMinor: 20_00 }], termMonths: 1, gst: true });
  assert.equal(usdIndian.taxMinor, Math.round(40_00 * 0.18));
  const inrExport = buildQuote({ currency: 'INR', seats: seat, tier: base, modules: [crm], termMonths: 1, gst: false });
  assert.equal(inrExport.taxMinor, 0);
  assert.equal(taxFor(1000, false).taxMinor, 0);
  assert.equal(taxFor(1000, true).taxMinor, 180);
  assert.equal(taxFor(1000, 'INR').taxMinor, 180);               // v2 callers still work
  assert.equal(monthlyChargeFor(1000, false, 100).totalMinor, 900);
});

test('Stored snapshots: the gst flag wins; v2 snapshots without it use INR = GST', () => {
  assert.equal(snapshotGst({ currency: 'USD', gst: true }), true);
  assert.equal(snapshotGst({ currency: 'INR', gst: false }), false);
  assert.equal(snapshotGst({ currency: 'INR' }), true);
  assert.equal(snapshotGst({ currency: 'USD' }), false);
  const snap = snapshotFromQuote(buildQuote({ currency: 'INR', seats: seat, tier: base, modules: [crm], termMonths: 1, gst: false, pricingVersion: '2026.10.4' }), { configurationId: 'cfg1' });
  assert.equal(snap.seats, 5);
  assert.equal(snap.seatPriceMinor, 499_00);
  assert.equal(snap.gst, false);
  assert.equal(snap.pricingVersion, '2026.10.4');
  assert.equal(snap.configurationId, 'cfg1');
});

test('Itemised lines: SEAT, MODULE…, TIER, DISCOUNT, TAX — they add up to the total', () => {
  const q = buildQuote({ currency: 'INR', seats: seat, tier: growth, modules: [crm, hrms], termMonths: 24, coupon: { code: 'X', type: 'fixed', value: 1_000_00 }, gst: true });
  const lines = quoteLines(q, { modules: { crm: 'CRM', hrms: 'HRMS' }, tier: 'Growth usage tier' });
  assert.deepEqual(lines.map((l) => l.type), ['SEAT', 'MODULE', 'MODULE', 'TIER', 'DISCOUNT', 'TAX']);
  assert.equal(lines[0].quantity, 5);
  assert.equal(lines[0].amountMinor, 5 * 499_00 * 24);
  assert.equal(lines[1].label, 'CRM');
  assert.equal(lines.reduce((s, l) => s + l.amountMinor, 0), q.totalMinor);
  const plain = quoteLines(buildQuote({ currency: 'INR', seats: seat, tier: base, modules: [crm], termMonths: 1, gst: true }));
  assert.ok(!plain.some((l) => l.type === 'DISCOUNT'));
  assert.equal(plain.find((l) => l.type === 'TIER')!.amountMinor, 0);
});

test('Term comparison: monthly and each prepaid term, no coupon', () => {
  const rows = termComparison({ currency: 'INR', seats: seat, tier: base, modules: [crm], gst: true });
  assert.deepEqual(rows.map((r) => r.termMonths), [1, 12, 24, 36]);
  assert.equal(rows[0].billingType, 'recurring');
  assert.equal(rows[2].grossMinor, rows[0].monthlyMinor * 24);
});

test('Invoice lines add up to the taxable value, else null (one summary line is used)', () => {
  const snap = { seats: 5, seatPriceMinor: 499_00, modules: [crm, hrms], tierCode: 'growth', tierMonthlyMinor: 1_500_00, couponCode: 'X' };
  const taxable = (5 * 499_00 + 999_00 + 799_00 + 1_500_00) * 12 - 500_00;
  const lines = invoiceLinesFor(snap, { termMonths: 12, discountMinor: 500_00, taxableMinor: taxable, moduleNames: { crm: 'CRM', hrms: 'HRMS' }, tierName: 'Growth' })!;
  assert.equal(lines.length, 5);
  assert.match(lines[0].description, /Seats × 5 \(12 months\)/);
  assert.equal(lines[4].amountMinor, -500_00);
  assert.equal(invoiceLinesFor(snap, { termMonths: 12, discountMinor: 500_00, taxableMinor: taxable + 1 }), null);
  const baseOnly = invoiceLinesFor({ ...snap, tierCode: 'base', tierMonthlyMinor: 0 }, { termMonths: 1, discountMinor: 0, taxableMinor: 5 * 499_00 + 999_00 + 799_00 })!;
  assert.equal(baseOnly.length, 3);                              // a ₹0 Base tier isn't a line
});

// ─── settings ──────────────────────────────────────────────────────────────

test('Pricing version is YYYY.MM.N — counts up within a month, restarts in a new month', () => {
  const oct = new Date('2026-10-15T10:00:00Z');
  assert.equal(nextPricingVersion('', oct), '2026.10.1');
  assert.equal(nextPricingVersion('2026.10.1', oct), '2026.10.2');
  assert.equal(nextPricingVersion('2026.10.9', oct), '2026.10.10');
  assert.equal(nextPricingVersion('2026.09.7', oct), '2026.10.1');
  assert.equal(nextPricingVersion('garbage', oct), '2026.10.1');
});

test('Seat price: newest active version for the currency', () => {
  const s = { seatPrices: [
    { priceId: 'a', currency: 'INR', amountMinor: 1, version: 1, isActive: false, createdAt: new Date() },
    { priceId: 'b', currency: 'INR', amountMinor: 2, version: 2, isActive: true, createdAt: new Date() },
    { priceId: 'c', currency: 'USD', amountMinor: 3, version: 1, isActive: true, createdAt: new Date() },
  ] } as any;
  assert.equal(activeSeatPrice(s, 'INR')!.amountMinor, 2);
  assert.equal(activeSeatPrice(s, 'USD')!.amountMinor, 3);
  assert.equal(activeSeatPrice({ seatPrices: [] } as any, 'INR'), undefined);
});

test('Seats: whole number between min and max; above max points to sales', () => {
  const lim = { minSeats: 1, maxSeats: 500 };
  assert.equal(validateSeats(1, lim), 1);
  assert.equal(validateSeats('25', lim), 25);
  const code = (v: unknown) => { try { validateSeats(v, lim); return 'ok'; } catch (e) { return (e as BillingError).code; } };
  assert.equal(code(undefined), 'SEATS_REQUIRED');
  assert.equal(code(2.5), 'SEATS_REQUIRED');
  assert.equal(code(0), 'SEATS_BELOW_MINIMUM');
  assert.equal(code(501), 'SEATS_ABOVE_MAXIMUM');
  try { validateSeats(501, lim); } catch (e) { assert.equal((e as BillingError).details?.salesContact, true); }
});

// ─── catalogue / modules ───────────────────────────────────────────────────

test('Tiers: Base is a sellable ₹0 tier with its own usage; paid tiers carry no seat limit', () => {
  assert.ok(PAID_TIERS.includes(BASE_TIER));
  const b = PLAN_SEEDS.find((p) => p.code === 'base')!;
  assert.deepEqual(b.prices, []);
  assert.ok(b.limits.aiCredits! > 0 && b.limits.emailCredits! > 0 && b.limits.storageBytes! > 0);
  for (const code of ['base', 'starter', 'growth', 'business']) assert.equal(PLAN_SEEDS.find((p) => p.code === code)!.limits.seats, null);
  const order = PLAN_SEEDS.map((p) => p.code);
  assert.ok(order.indexOf('base') < order.indexOf('starter'));
});

test('Modules: hr is now hrms, ai is retired, availability can come from the DB', () => {
  assert.ok(!(MODULE_KEYS as readonly string[]).includes('hr') && !(MODULE_KEYS as readonly string[]).includes('ai'));
  assert.equal(canonicalModuleKey('hr'), 'hrms');
  assert.equal(canonicalModuleKey('HRMS'), 'hrms');
  assert.equal(canonicalModuleKey('ai'), null);
  assert.deepEqual(modulesOf({ modules: ['crm', 'hr', 'ai'] }, true), ['crm', 'hrms']);
  // The SuperAdmin made Support live:
  const live = normaliseModules(['support', 'crm'], (k) => (k === 'support' ? 'live' : undefined));
  assert.deepEqual(live.modules, ['crm', 'support']);
  assert.deepEqual(live.unavailable, []);
  // …and switched Finance off:
  assert.deepEqual(normaliseModules(['finance'], (k) => (k === 'finance' ? 'coming_soon' : undefined)).unavailable, ['finance']);
  for (const f of FEATURES) assert.notEqual(f.module, 'hr');
});

// ─── entitlements & the gate ───────────────────────────────────────────────

test('Entitlements: paid seats bought replace the tier seat limit, the owner included (10 seats = you + 9); a trial gets Base-tier usage', () => {
  const growthLimits = { ...PLAN_SEEDS.find((p) => p.code === 'growth')!.limits, seats: 10 };
  const baseLimits = PLAN_SEEDS.find((p) => p.code === 'base')!.limits;
  const active = applyPurchase(growthLimits, { seats: 7, status: 'active' }, baseLimits, true);
  assert.equal(active.seats, 7);   // the seats bought, the owner among them
  assert.equal(active.aiCredits, growthLimits.aiCredits);
  const trial = applyPurchase(growthLimits, { seats: 7, status: 'trialing' }, baseLimits, true);
  assert.equal(trial.seats, 7);
  assert.equal(trial.aiCredits, baseLimits.aiCredits);
  assert.equal(trial.emailCredits, baseLimits.emailCredits);
  assert.equal(trial.storageBytes, baseLimits.storageBytes);
  assert.equal(trial.maxProjects, growthLimits.maxProjects);   // other tier limits stay on the tier
  assert.equal(applyPurchase(growthLimits, { status: 'active' }, baseLimits, true).seats, 10);   // v2 row: tier seats
  assert.deepEqual(applyPurchase(growthLimits, { seats: 7, status: 'active' }, baseLimits, false), growthLimits);
});

test('Strict module lock: a paid workspace only reaches the modules it bought; Free keeps its allowances', () => {
  const paidCrm = { features: ['clients', 'globalSearch'], modules: ['crm'] as any, paid: true, state: 'active' as const, tier: 'base' as const, planName: 'Base' };
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/leads' }, paidCrm), { allow: true });
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/team' }, paidCrm), { allow: true });           // core
  const emp = gateDecision({ method: 'GET', path: '/api/employees' }, paidCrm);                               // HRMS, not a paid feature
  assert.equal(emp.allow, false);
  assert.equal((emp as any).body.code, 'MODULE_NOT_IN_PLAN');
  assert.equal((emp as any).body.module, 'hrms');
  assert.equal((gateDecision({ method: 'GET', path: '/API/Tasks' }, paidCrm) as any).body.module, 'projects'); // case-insensitive
  const free = { features: [], modules: [], paid: false, state: 'free' as const, tier: 'free' as const, planName: 'Free Forever' };
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/employees' }, free), { allow: true });
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/tasks' }, free), { allow: true });
  assert.equal(moduleForPath('/api/v1/popup-forms/abc'), 'crm');
  assert.equal(moduleForPath('/api/holidays'), 'hrms');
  // A v2 / legacy plan (no seats on the subscription) keeps the v2 rule: only paid features are locked.
  const v2Crm = { ...paidCrm, tier: 'growth' as const, planName: 'Growth', strictModules: false };
  assert.deepEqual(gateDecision({ method: 'GET', path: '/api/employees' }, v2Crm), { allow: true });
  assert.equal((gateDecision({ method: 'GET', path: '/api/payroll/runs' }, v2Crm) as any).body.code, 'MODULE_NOT_IN_PLAN');
});

// ─── calculator input & sessions ───────────────────────────────────────────

test('Calculator input: defaults INR / Base / monthly; bad currency, type or term are 400s', () => {
  const d = parseCalcInput({ seats: 3, modules: ['crm'] });
  assert.equal(d.currency, 'INR');
  assert.equal(d.tierCode, 'base');
  assert.equal(d.billingType, 'recurring');
  assert.equal(d.termMonths, 1);
  assert.equal(parseCalcInput({ seats: 3, modules: ['crm'], billingType: 'prepaid', termMonths: 24, currency: 'usd' }).termMonths, 24);
  const code = (b: any) => { try { parseCalcInput(b); return 'ok'; } catch (e) { return (e as BillingError).code; } };
  assert.equal(code({ currency: 'EUR', modules: [] }), 'INVALID_CURRENCY');
  assert.equal(code({ billingType: 'weekly', modules: [] }), 'INVALID_BILLING_TYPE');
  assert.equal(code({ billingType: 'prepaid', termMonths: 1000, modules: [] }), 'INVALID_TERM');
  assert.equal(code({ modules: 'crm' }), 'INVALID_INPUT');
  // Updating keeps what wasn't sent:
  const u = parseCalcInput({ seats: 9 }, { currency: 'USD', seats: 2, modules: ['crm'], tierCode: 'growth', billingType: 'prepaid', termMonths: 36 });
  assert.deepEqual([u.currency, u.seats, u.modules, u.tierCode, u.billingType, u.termMonths], ['USD', 9, ['crm'], 'growth', 'prepaid', 36]);
});

test('Configuration session tokens: only the hash is stored; constant-time match', () => {
  const { token, hash } = newSessionToken();
  assert.equal(hash, hashToken(token));
  assert.notEqual(hash, token);
  assert.ok(token.length >= 40);
  assert.equal(tokenMatches(hash, token), true);
  assert.equal(tokenMatches(hash, token + 'x'), false);
  assert.equal(tokenMatches(hash, undefined), false);
  assert.equal(tokenMatches(hash, 123 as any), false);
});

test('Public rate limit: 429 RATE_LIMITED with Retry-After once the window is used up', () => {
  const mw = rateLimit({ windowMs: 60_000, max: 2, code: 'RATE_LIMITED' });
  const statuses: number[] = [];
  let body: any = null;
  for (let i = 0; i < 3; i += 1) {
    let status = 200;
    const res: any = { setHeader() {}, status(s: number) { status = s; return res; }, json(b: any) { body = b; return res; } };
    mw({ ip: '1.2.3.4', method: 'POST' } as any, res, () => undefined);
    statuses.push(status);
  }
  assert.deepEqual(statuses, [200, 200, 429]);
  assert.equal(body.code, 'RATE_LIMITED');
  assert.ok(body.retryAfterSeconds > 0);
});
