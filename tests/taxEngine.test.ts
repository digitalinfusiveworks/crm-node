import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertNoAmbiguity, buildSnapshot, classifySupply, evaluateTax, validateRule,
  TaxEngineError, type ExemptionFact, type TaxFacts, type TaxRule,
} from '../src/services/finance/tax';

const reg = { id: 'reg1', validFrom: '2000-01-01' };
const rule = (over: Record<string, unknown> = {}): TaxRule => validateRule({
  id: 'r1', country: 'IN', registrationId: 'reg1', taxType: 'SALES', treatment: 'standard',
  components: [{ code: 'SALES', ratePercent: 10, base: 'taxable' }], effectiveFrom: '2020-01-01', priority: 0, ...over,
});
const facts = (over: Partial<TaxFacts> = {}): TaxFacts => ({
  date: '2026-06-01', currency: 'INR', priceBasis: 'exclusive',
  seller: { country: 'IN', region: 'KA', registrations: [reg] }, buyer: { country: 'IN', region: 'KA' },
  lines: [{ id: 'l1', quantity: 1, unitPrice: 100, discountType: 'percentage', discountValue: 0 }], ...over,
});
const fails = (fn: () => unknown, code: string) => assert.throws(fn, (e: unknown) => e instanceof TaxEngineError && e.code === code);

test('calculates published rules from decimal prices, rates and discounts', () => {
  for (const ratePercent of [5, 7.25, 12.5, 18]) {
    const published = rule({ components: [{ code: 'SALES', ratePercent, base: 'taxable' }] });
    for (let i = 0; i < 60; i++) {
      const halfUnits = 2 + i % 7;
      const unitMinor = 1999 + i * 1337;
      const quantity = halfUnits / 2, unitPrice = unitMinor / 100;
      const discountValue = (i % 3) * 5;
      const discountType = i % 2 ? 'percentage' as const : 'amount' as const;
      const grossMinor = Math.floor((halfUnits * unitMinor + 1) / 2);
      const discountMinor = discountType === 'percentage'
        ? Math.floor((grossMinor * discountValue + 50) / 100)
        : Math.min(discountValue * 100, grossMinor);
      const expectedBase = grossMinor - discountMinor;
      // Rates in this test have at most two decimals, so the integer scale is 10,000.
      const expectedTax = Math.floor((expectedBase * Math.round(ratePercent * 100) + 5000) / 10000);
      const now = evaluateTax([published], facts({
        lines: [{ id: 'a', quantity, unitPrice, discountType, discountValue }],
      }));
      assert.equal(now.totals.taxMinor, expectedTax, `tax @${ratePercent}% #${i}`);
      assert.equal(now.totals.totalMinor, expectedBase + expectedTax, `total @${ratePercent}% #${i}`);
    }
  }
});

test('more specific rules win; ties are refused; priority breaks ties', () => {
  const general = rule();
  const regional = rule({ id: 'r2', regions: ['KA'], components: [{ code: 'SALES', ratePercent: 12, base: 'taxable' }] });
  const typed = rule({ id: 'r3', transactionTypes: ['b2b'], components: [{ code: 'SALES', ratePercent: 14, base: 'taxable' }] });
  assert.equal(evaluateTax([general, regional], facts()).lines[0].ratePercent, 12);
  assert.equal(evaluateTax([general, regional], facts({ buyer: { country: 'IN', region: 'MH' } })).lines[0].ratePercent, 10);
  assert.equal(evaluateTax([general, regional, typed], facts({ buyer: { country: 'IN', region: 'KA', status: 'registered' } })).lines[0].ratePercent, 14);
  const twin = rule({ id: 'r4', components: [{ code: 'SALES', ratePercent: 9, base: 'taxable' }] });
  fails(() => evaluateTax([general, twin], facts()), 'TAX_RULE_UNRESOLVED');
  assert.equal(evaluateTax([general, { ...twin, priority: 5 }], facts()).lines[0].ratePercent, 9);
});

test('dates: until is exclusive and expired rules never apply', () => {
  const dated = rule({ effectiveFrom: '2026-01-01', effectiveUntil: '2026-06-01' });
  assert.equal(evaluateTax([dated], facts({ date: '2026-05-31' })).totals.taxMinor, 1000);
  fails(() => evaluateTax([dated], facts({ date: '2026-06-01' })), 'TAX_RULE_UNRESOLVED');
});

test('components: additive, split by transaction type, and compound', () => {
  const split = [
    rule({ id: 'intra', transactionTypes: ['intra_region'], components: [{ code: 'CENTRAL', ratePercent: 9, base: 'taxable' }, { code: 'STATE', ratePercent: 9, base: 'taxable' }] }),
    rule({ id: 'inter', transactionTypes: ['inter_region'], components: [{ code: 'INTEGRATED', ratePercent: 18, base: 'taxable' }] }),
  ];
  const same = evaluateTax(split, facts());
  assert.deepEqual(same.lines[0].components.map(c => [c.code, c.taxMinor]), [['CENTRAL', 900], ['STATE', 900]]);
  const across = evaluateTax(split, facts({ buyer: { country: 'IN', region: 'MH' } }));
  assert.deepEqual(across.lines[0].components.map(c => [c.code, c.taxMinor]), [['INTEGRATED', 1800]]);
  const compound = rule({ components: [{ code: 'A', ratePercent: 10, base: 'taxable' }, { code: 'B', ratePercent: 5, base: 'taxable_plus_prior' }] });
  const result = evaluateTax([compound], facts());
  assert.deepEqual(result.lines[0].components.map(c => c.taxMinor), [1000, 550]);
  assert.equal(result.totals.totalMinor, 11550);
});

test('inclusive prices keep the entered total exactly, additive and compound', () => {
  for (const components of [
    [{ code: 'A', ratePercent: 18, base: 'taxable' as const }],
    [{ code: 'A', ratePercent: 10, base: 'taxable' as const }, { code: 'B', ratePercent: 5, base: 'taxable_plus_prior' as const }],
    [{ code: 'A', ratePercent: 7.25, base: 'taxable' as const }, { code: 'B', ratePercent: 2.5, base: 'taxable' as const }],
  ]) {
    for (let cents = 1; cents <= 2500; cents += 37) {
      const price = cents / 100;
      const out = evaluateTax([rule({ components })], facts({ priceBasis: 'inclusive', lines: [{ id: 'l', quantity: 1, unitPrice: price, discountType: 'amount', discountValue: 0 }] }));
      assert.equal(out.totals.totalMinor, cents);
      assert.equal(out.totals.baseMinor + out.totals.taxMinor, cents);
      assert.ok(out.lines[0].components.every(c => c.taxMinor >= 0));
    }
  }
});

test('rounding above line level pools tax and hands it back without losing a minor unit', () => {
  const lines = Array.from({ length: 7 }, (_, i) => ({ id: `l${i}`, quantity: 1, unitPrice: 0.05 + i * 0.01, discountType: 'amount' as const, discountValue: 0 }));
  const taxed = [rule({ components: [{ code: 'SALES', ratePercent: 7.5, base: 'taxable' }] })];
  const perLine = evaluateTax(taxed, facts({ lines }));
  const perDoc = evaluateTax(taxed, facts({ lines, rounding: { level: 'document', mode: 'half_up' } }));
  const perRate = evaluateTax(taxed, facts({ lines, rounding: { level: 'rate', mode: 'half_up' } }));
  const exact = lines.reduce((s, l) => s + Math.round(l.unitPrice * 100) * 0.075, 0);
  assert.equal(perDoc.totals.taxMinor, Math.round(exact));
  assert.equal(perRate.totals.taxMinor, perDoc.totals.taxMinor);
  assert.equal(perDoc.lines.reduce((s, l) => s + l.taxMinor, 0), perDoc.totals.taxMinor);
  assert.notEqual(perLine.totals.taxMinor, perDoc.totals.taxMinor);
});

test('half-even rounds exact halves to the even minor unit', () => {
  const half = rule({ components: [{ code: 'SALES', ratePercent: 50, base: 'taxable' }] });
  const at = (price: number, mode: 'half_up' | 'half_even') => evaluateTax([half], facts({ rounding: { level: 'line', mode }, lines: [{ id: 'l', quantity: 1, unitPrice: price, discountType: 'amount', discountValue: 0 }] })).totals.taxMinor;
  assert.equal(at(0.03, 'half_up'), 2);
  assert.equal(at(0.03, 'half_even'), 2);
  assert.equal(at(0.05, 'half_up'), 3);
  assert.equal(at(0.05, 'half_even'), 2);
});

test('currencies without two decimals use their own exponent', () => {
  const yen = evaluateTax([rule()], facts({ currency: 'JPY', lines: [{ id: 'l', quantity: 3, unitPrice: 1234, discountType: 'amount', discountValue: 0 }] }));
  assert.equal(yen.totals.baseMinor, 3702);
  assert.equal(yen.totals.taxMinor, 370);
  const dinar = evaluateTax([rule()], facts({ currency: 'KWD', lines: [{ id: 'l', quantity: 1, unitPrice: 12.345, discountType: 'amount', discountValue: 0 }] }));
  assert.equal(dinar.totals.baseMinor, 12345);
  assert.equal(dinar.totals.taxMinor, 1235);
});

test('exemption certificates apply only when verified, in date and covering the tax', () => {
  const claim: ExemptionFact = { id: 'c1', taxTypes: ['SALES'], reasonCode: 'RESALE', validFrom: '2026-01-01', validUntil: '2027-01-01', status: 'verified' };
  const out = evaluateTax([rule()], facts({ exemptions: [claim] }));
  assert.equal(out.lines[0].treatment, 'exempt');
  assert.equal(out.lines[0].exemptionId, 'c1');
  assert.equal(out.totals.taxMinor, 0);
  assert.equal(evaluateTax([rule()], facts({ exemptions: [{ ...claim, status: 'pending' }] })).totals.taxMinor, 1000);
  assert.equal(evaluateTax([rule()], facts({ exemptions: [{ ...claim, validUntil: '2026-03-01' }] })).totals.taxMinor, 1000);
  assert.equal(evaluateTax([rule()], facts({ exemptions: [{ ...claim, taxTypes: ['OTHER'] }] })).totals.taxMinor, 1000);
  fails(() => evaluateTax([rule()], facts({ exemptions: [{ ...claim, status: 'revoked' }], exemptionId: 'c1' })), 'TAX_EXEMPTION_INVALID');
  fails(() => evaluateTax([rule()], facts({ exemptions: [], exemptionId: 'missing' })), 'TAX_EXEMPTION_INVALID');
});

test('reverse charge puts no tax on the invoice but reports the recipient amount, and needs a buyer tax ID', () => {
  const rc = rule({ treatment: 'reverse_charge', transactionTypes: ['b2b'], invoiceWording: 'Customer accounts for the tax.' });
  const buyer = { country: 'IN', region: 'KA', status: 'registered', taxId: 'TAX-123' };
  const out = evaluateTax([rc], facts({ buyer }));
  assert.equal(out.totals.taxMinor, 0);
  assert.equal(out.totals.recipientTaxMinor, 1000);
  assert.equal(out.lines[0].invoiceWording, 'Customer accounts for the tax.');
  fails(() => evaluateTax([rc], facts({ buyer: { ...buyer, taxId: '' } })), 'TAX_BUYER_ID_REQUIRED');
});

test('zero-rated, exempt and outside-scope lines carry no tax but are classified', () => {
  for (const treatment of ['zero_rated', 'exempt', 'outside_scope']) {
    const r = rule({ treatment, reasonCode: 'X', components: [{ code: 'SALES', ratePercent: 0, base: 'taxable' }] });
    const out = evaluateTax([r], facts());
    assert.equal(out.totals.taxMinor, 0);
    assert.equal(out.lines[0].treatment, treatment);
    assert.equal(out.buckets[0].baseMinor, 10000);
  }
});

test('missing information blocks instead of guessing', () => {
  const regional = rule({ regions: ['KA'] });
  const general = rule({ id: 'r2', components: [{ code: 'SALES', ratePercent: 3, base: 'taxable' }] });
  fails(() => evaluateTax([general, regional], facts({ buyer: { country: 'IN' } })), 'TAX_REGION_REQUIRED');
  fails(() => evaluateTax([general], facts({ buyer: { country: '' } })), 'TAX_COUNTRY_REQUIRED');
  fails(() => evaluateTax([general], facts({ seller: { country: 'IN', registrations: [] } })), 'TAX_REGISTRATION_MISSING');
  fails(() => evaluateTax([general], facts({ seller: { country: 'IN', registrations: [{ ...reg, validUntil: '2026-01-01' }] } })), 'TAX_REGISTRATION_MISSING');
  const destination = rule({ id: 'r3', placeOfSupply: 'ship_to' });
  fails(() => evaluateTax([destination], facts()), 'TAX_PLACE_OF_SUPPLY_REQUIRED');
  assert.equal(evaluateTax([destination], facts({ shipTo: { country: 'IN' } })).totals.taxMinor, 1000);
  fails(() => evaluateTax([rule()], facts({ buyer: { country: 'FR' } })), 'TAX_RULE_UNRESOLVED');
});

test('thresholds and item conditions narrow a rule', () => {
  const reduced = rule({ id: 'low', treatment: 'reduced', amountRange: { currency: 'INR', maxMinor: 5000 }, components: [{ code: 'SALES', ratePercent: 5, base: 'taxable' }] });
  const standard = rule();
  const price = (unitPrice: number) => evaluateTax([standard, reduced], facts({ lines: [{ id: 'l', quantity: 1, unitPrice, discountType: 'amount', discountValue: 0 }] })).lines[0].ratePercent;
  assert.equal(price(40), 5);
  assert.equal(price(80), 10);
  const category = rule({ id: 'cat', taxCategoryIds: ['a'.repeat(24)], components: [{ code: 'SALES', ratePercent: 1, base: 'taxable' }] });
  const line = { id: 'l', quantity: 1, unitPrice: 100, discountType: 'amount' as const, discountValue: 0 };
  assert.equal(evaluateTax([standard, category], facts({ lines: [{ ...line, taxCategoryId: 'a'.repeat(24) }] })).lines[0].ratePercent, 1);
  assert.equal(evaluateTax([standard, category], facts({ lines: [line] })).lines[0].ratePercent, 10);
});

test('supply classification is derived from the parties and extended by explicit types', () => {
  assert.deepEqual(classifySupply(facts()), ['intra_region']);
  assert.deepEqual(classifySupply(facts({ buyer: { country: 'FR', status: 'consumer' } })), ['b2c', 'export']);
  assert.deepEqual(classifySupply(facts({ buyer: { country: 'IN', region: 'MH', status: 'registered' }, transactionTypes: ['import'] })), ['b2b', 'import', 'inter_region']);
});

test('validation refuses unsupported or inconsistent rules', () => {
  const base = { country: 'IN', registrationId: 'reg1', taxType: 'SALES', components: [{ code: 'S', ratePercent: 5, base: 'taxable' }], effectiveFrom: '2020-01-01' };
  const bad = (over: Record<string, unknown>, pattern: RegExp) => assert.throws(() => validateRule({ ...base, treatment: 'standard', ...over }), pattern);
  bad({ treatment: 'withholding' }, /Withholding/);
  bad({ treatment: 'exempt', components: [{ code: 'S', ratePercent: 5, base: 'taxable' }] }, /0% rate/);
  bad({ treatment: 'exempt', components: [] }, /reason code/);
  bad({ treatment: 'reverse_charge' }, /wording/);
  bad({ components: [] }, /at least one component/);
  bad({ components: [{ code: 'S', ratePercent: 5.00001, base: 'taxable' }] }, /4 decimals/);
  bad({ components: [{ code: 'S', ratePercent: 5, base: 'taxable_plus_prior' }] }, /first component/);
  bad({ effectiveFrom: '2026-02-30' }, /effective dates/);
  bad({ effectiveFrom: '2026-02-01', effectiveUntil: '2026-02-01' }, /effective dates/);
  bad({ country: 'Nowhere' }, /country/);
  bad({ transactionTypes: ['nope'] }, /unsupported/);
  assert.equal(validateRule({ ...base, treatment: 'standard', country: 'India' }).country, 'IN');
  assert.equal(validateRule({ ...base, treatment: 'reverse_charge', invoiceWording: 'x' }).requireBuyerTaxId, true);
});

test('ambiguous published rules are detected on save', () => {
  const a = rule(), b = rule({ id: 'r2', components: [{ code: 'SALES', ratePercent: 9, base: 'taxable' }] });
  assert.throws(() => assertNoAmbiguity([a, b]), /equal specificity/);
  assert.doesNotThrow(() => assertNoAmbiguity([a, { ...b, regions: ['KA'] }]));
  assert.doesNotThrow(() => assertNoAmbiguity([a, { ...b, priority: 1 }]));
  assert.doesNotThrow(() => assertNoAmbiguity([{ ...a, effectiveUntil: '2050-01-01' }, { ...b, effectiveFrom: '2099-01-01' }]));
  assert.doesNotThrow(() => assertNoAmbiguity([{ ...a, regions: ['KA'] }, { ...b, regions: ['MH'] }]));
});

test('the snapshot digest is stable and changes with rules, facts or the invoice version', () => {
  const rules = [rule()], f = facts();
  const make = (r: TaxRule[], ff: TaxFacts, version = 1) => buildSnapshot(r, ff, evaluateTax(r, ff), 3, { invoiceId: 'i', version }).digest;
  assert.equal(make(rules, f), make([rule()], facts()));
  assert.notEqual(make(rules, f), make([rule({ components: [{ code: 'SALES', ratePercent: 11, base: 'taxable' }] })], f));
  assert.notEqual(make(rules, f), make(rules, facts({ date: '2026-06-02' })));
  assert.notEqual(make(rules, f), make(rules, f, 2));
});

test('every line records why a rule was chosen or rejected', () => {
  const out = evaluateTax([rule(), rule({ id: 'r2', regions: ['MH'] }), rule({ id: 'r3', effectiveFrom: '2030-01-01' })], facts());
  const byRule = Object.fromEntries(out.lines[0].trace.map(t => [t.ruleId, t]));
  assert.equal(byRule.r1.outcome, 'selected');
  assert.match(byRule.r2.detail, /region/);
  assert.match(byRule.r3.detail, /effective_dates/);
});

test('uses decimal half-up for an exact fractional minor unit', () => {
  const out = evaluateTax([rule()], facts({
    lines: [{ id: 'one', quantity: 1, unitPrice: 1.005, discountType: 'amount', discountValue: 0 }],
  }));
  assert.equal(out.totals.grossMinor, 101);
});

test('never assigns a negative component when reconciling inclusive rounding', () => {
  const components = ['A', 'B', 'C', 'D'].map(code => ({ code, ratePercent: 50, base: 'taxable' }));
  const out = evaluateTax([rule({ components })], facts({
    priceBasis: 'inclusive',
    lines: [{ id: 'one', quantity: 1, unitPrice: 0.02, discountType: 'amount', discountValue: 0 }],
  }));
  assert.equal(out.totals.totalMinor, 2);
  assert.ok(out.lines[0].components.every(component => component.taxMinor >= 0));
  assert.equal(out.lines[0].components.reduce((total, component) => total + component.taxMinor, 0), out.totals.taxMinor);
});

test('publishes overlapping rules for different tax types independently', () => {
  const standard = rule({ taxType: 'CUSTOM' });
  const reverse = rule({ id: 'r2', taxType: 'CM_TEST', treatment: 'reverse_charge', invoiceWording: 'Recipient accounts for tax.' });
  const input = facts({ buyer: { country: 'IN', taxId: 'BUYER-TEST' } });
  assert.doesNotThrow(() => assertNoAmbiguity([standard, reverse]));
  assert.equal(evaluateTax([standard], input).totals.taxMinor, 1000);
  const reverseTotals = evaluateTax([reverse], input).totals;
  assert.equal(reverseTotals.taxMinor, 0);
  assert.equal(reverseTotals.recipientTaxMinor, 1000);
  fails(() => evaluateTax([standard, reverse], input), 'TAX_RULE_UNRESOLVED');
});

test('rejects competing equally ranked rules of the same type across registrations at publish time', () => {
  assert.throws(() => assertNoAmbiguity([rule(), rule({ id: 'r2', registrationId: 'reg2' })]), /equal specificity/);
});
