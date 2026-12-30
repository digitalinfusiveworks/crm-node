import { currencyExponent, decimalFraction, MICRO, rateUnits, roundDiv, fraction, addFractions, mulFractions, type Fraction } from './money';
import { rankOf } from './rank';
import {
  DEFAULT_ROUNDING, TAX_ENGINE_VERSION, TAXED_TREATMENTS, TaxEngineError,
  type ExemptionFact, type LineDecision, type LineFact, type RegistrationFact, type TaxBucket, type TaxEvaluation,
  type TaxFacts, type TaxRule, type TraceEntry, type Treatment, type RoundingMode,
} from './types';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TRACE_LIMIT = 40;

/** Step 2: the set of facts about the supply that rules may test. Derived from parties plus explicit additions. */
export function classifySupply(facts: TaxFacts): string[] {
  const set = new Set<string>(facts.transactionTypes ?? []);
  const status = facts.buyer.status;
  if (status === 'consumer') set.add('b2c');
  else if (status === 'government') set.add('b2g');
  else if (status === 'registered' || status === 'unregistered') set.add('b2b');
  const destination = facts.shipTo ?? facts.buyer;
  if (facts.seller.country && destination.country) {
    if (facts.seller.country !== destination.country) set.add('export');
    else if (facts.seller.region && destination.region) {
      set.add(facts.seller.region.toUpperCase() === destination.region.toUpperCase() ? 'intra_region' : 'inter_region');
    }
  }
  return [...set].sort();
}

interface Checked { rule: TaxRule; fails: string[]; missing: ('place' | 'region')[] }

function validFor(registration: RegistrationFact, date: string) {
  return registration.validFrom <= date && (!registration.validUntil || date < registration.validUntil);
}

function checkRule(rule: TaxRule, facts: TaxFacts, types: string[], line: LineFact, netMinor: number): Checked {
  const fails: string[] = [];
  const missing: Checked['missing'] = [];
  if (!(rule.effectiveFrom <= facts.date && (!rule.effectiveUntil || facts.date < rule.effectiveUntil))) fails.push('effective_dates');
  if (!facts.seller.registrations.some(r => r.id === rule.registrationId && validFor(r, facts.date))) fails.push('registration');
  const basis = rule.placeOfSupply ?? 'buyer';
  const party = basis === 'seller' ? facts.seller : basis === 'ship_to' ? facts.shipTo : facts.buyer;
  if (!party) missing.push('place');
  else if (party.country !== rule.country) fails.push('country');
  else if (rule.regions?.length) {
    if (!party.region) missing.push('region');
    else if (!rule.regions.includes(party.region.toUpperCase())) fails.push('region');
  }
  if (rule.transactionTypes?.length && !rule.transactionTypes.every(type => types.includes(type))) fails.push('transaction_type');
  if (rule.customerStatus?.length && !(facts.buyer.status && rule.customerStatus.includes(facts.buyer.status))) fails.push('customer_status');
  const serviceOk = !rule.serviceIds?.length || Boolean(line.serviceId && rule.serviceIds.includes(line.serviceId));
  const categoryOk = !rule.taxCategoryIds?.length || Boolean(line.taxCategoryId && rule.taxCategoryIds.includes(line.taxCategoryId));
  if (!serviceOk || !categoryOk) fails.push('item');
  if (rule.amountRange) {
    const { currency, minMinor, maxMinor } = rule.amountRange;
    if (currency !== facts.currency || (minMinor !== undefined && netMinor < minMinor) || (maxMinor !== undefined && netMinor > maxMinor)) fails.push('amount');
  }
  return { rule, fails, missing };
}

function lineAmounts(line: LineFact, factor: number, mode: RoundingMode) {
  const { quantity, unitPrice, discountType, discountValue } = line;
  if (!(quantity > 0) || !(unitPrice >= 0) || !(discountValue >= 0) ||
    ![quantity, unitPrice, discountValue].every(Number.isFinite)) {
    throw new TaxEngineError('TAX_INPUT_INVALID', 'Each line needs a positive quantity, a non-negative price and a non-negative discount.');
  }
  if (discountType === 'percentage' && discountValue > 100) {
    throw new TaxEngineError('TAX_INPUT_INVALID', 'Discount percentage cannot exceed 100.');
  }
  const gross = mulFractions(decimalFraction(quantity), decimalFraction(unitPrice));
  const grossMinor = roundDiv(gross.num * BigInt(factor), gross.den, mode);
  if (grossMinor > BigInt(Number.MAX_SAFE_INTEGER)) throw new TaxEngineError('TAX_INPUT_INVALID', 'A line amount is too large.');
  const discount = decimalFraction(discountValue);
  const calculated = discountType === 'percentage'
    ? roundDiv(grossMinor * discount.num, discount.den * 100n, mode)
    : roundDiv(discount.num * BigInt(factor), discount.den, mode);
  const discountMinor = calculated > grossMinor ? grossMinor : calculated;
  return { grossMinor: Number(grossMinor), discountMinor: Number(discountMinor), netMinor: Number(grossMinor - discountMinor) };
}

function exemptionApplies(claim: ExemptionFact, rule: TaxRule, date: string) {
  return claim.status === 'verified' && claim.validFrom <= date && (!claim.validUntil || date < claim.validUntil)
    && claim.taxTypes.includes(rule.taxType) && (!claim.countries?.length || claim.countries.includes(rule.country));
}

interface Work {
  line: LineFact; rule: TaxRule; treatment: Treatment; exemptionId?: string; reasonCode?: string;
  grossMinor: number; discountMinor: number; netMinor: number; baseMinor: bigint;
  mode: 'taxed' | 'recipient' | 'none';
  comps: { code: string; units: bigint; ratePercent: number; compound: boolean; exact: bigint; tax: bigint }[];
  trace: TraceEntry[];
}

/**
 * Evaluates tax for every line of a document. Pure: no I/O, no clocks, no country names.
 * Throws TaxEngineError (fail closed) whenever the outcome would otherwise be a guess.
 */
export function evaluateTax(rules: readonly TaxRule[], facts: TaxFacts): TaxEvaluation {
  if (!DAY.test(facts.date)) throw new TaxEngineError('TAX_INPUT_INVALID', 'Set a valid invoice date.');
  if (!facts.lines.length) throw new TaxEngineError('TAX_INPUT_INVALID', 'The document has no lines.');
  if (!facts.buyer.country) {
    throw new TaxEngineError('TAX_COUNTRY_REQUIRED', 'Edit the invoice and select its billing country before calculating tax.');
  }
  const exponent = currencyExponent(facts.currency);
  const factor = 10 ** exponent;
  const rounding = facts.rounding ?? DEFAULT_ROUNDING;
  const types = classifySupply(facts);
  const work: Work[] = [];

  for (const line of facts.lines) {
    const amounts = lineAmounts(line, factor, rounding.mode);
    const checked = rules.map(rule => checkRule(rule, facts, types, line, amounts.netMinor));

    // Missing information that could change the outcome blocks issuing.
    const needs = (kind: 'place' | 'region') => checked.find(c => c.missing.includes(kind) && c.fails.length === 0
      && (kind === 'region' || c.rule.country === facts.buyer.country || c.rule.country === facts.seller.country));
    const missingRegion = needs('region');
    if (missingRegion) {
      if (missingRegion.rule.placeOfSupply === 'ship_to') {
        throw new TaxEngineError('TAX_SHIP_TO_REGION_REQUIRED', 'Set the invoice ship-to region before calculating tax.');
      }
      if (missingRegion.rule.placeOfSupply === 'seller') {
        throw new TaxEngineError('TAX_SELLER_REGION_REQUIRED', 'Set the seller region in the workspace business settings or tax registration.');
      }
      throw new TaxEngineError('TAX_REGION_REQUIRED', 'Set the invoice billing region before calculating tax.');
    }
    if (needs('place')) {
      throw new TaxEngineError('TAX_PLACE_OF_SUPPLY_REQUIRED', 'Set the ship-to country and region before calculating tax.');
    }

    const full = checked.filter(c => c.fails.length === 0 && c.missing.length === 0);
    if (!full.length) {
      if (checked.some(c => c.fails.length === 1 && c.fails[0] === 'registration' && !c.missing.length)) {
        throw new TaxEngineError('TAX_REGISTRATION_MISSING', 'No valid tax registration covers this sale on the tax date.');
      }
      throw new TaxEngineError('TAX_RULE_UNRESOLVED', 'A unique active sales tax rule is required for every invoice line.');
    }
    const ranked = full.map(c => ({ ...c, rank: rankOf(c.rule) }))
      .sort((a, b) => b.rank - a.rank || b.rule.priority - a.rule.priority);
    const [best, next] = ranked;
    if (next && next.rank === best.rank && next.rule.priority === best.rule.priority) {
      throw new TaxEngineError('TAX_RULE_UNRESOLVED', 'A unique active sales tax rule is required for every invoice line.');
    }
    const rule = best.rule;
    if (rule.requireBuyerTaxId && !facts.buyer.taxId?.trim()) {
      throw new TaxEngineError('TAX_BUYER_ID_REQUIRED', 'Add the customer\'s tax ID before issuing this invoice.');
    }

    // Step 4: exemption certificates apply to taxed supplies only.
    let treatment: Treatment = rule.treatment;
    let exemptionId: string | undefined;
    let reasonCode = rule.reasonCode;
    const taxable = TAXED_TREATMENTS.includes(rule.treatment) && rule.components.some(c => c.ratePercent > 0);
    if (taxable) {
      const claims = facts.exemptions ?? [];
      const explicit = facts.exemptionId ? claims.find(c => c.id === facts.exemptionId) : undefined;
      if (facts.exemptionId && (!explicit || !exemptionApplies(explicit, rule, facts.date))) {
        throw new TaxEngineError('TAX_EXEMPTION_INVALID',
          'The selected exemption certificate is not verified, has expired, or does not cover this tax on the invoice date.');
      }
      const claim = explicit ?? claims.filter(c => exemptionApplies(c, rule, facts.date)).sort((a, b) => a.id.localeCompare(b.id))[0];
      if (claim) { treatment = 'exempt'; exemptionId = claim.id; reasonCode = claim.reasonCode; }
    }

    const trace: TraceEntry[] = [];
    for (const c of checked) {
      if (c.fails.includes('country')) continue;
      if (trace.length >= TRACE_LIMIT) break;
      if (c.rule.id === rule.id) trace.push({ ruleId: rule.id, outcome: 'selected', detail: `rank ${best.rank}, priority ${rule.priority}${exemptionId ? `, exempt by certificate ${exemptionId}` : ''}` });
      else if (c.fails.length || c.missing.length) trace.push({ ruleId: c.rule.id, outcome: 'rejected', detail: [...c.fails, ...c.missing.map(m => `${m}_missing`)].join(', ') });
      else trace.push({ ruleId: c.rule.id, outcome: 'lost_on_rank', detail: `rank ${rankOf(c.rule)}, priority ${c.rule.priority}` });
    }

    const mode: Work['mode'] = treatment === 'reverse_charge' ? 'recipient'
      : TAXED_TREATMENTS.includes(treatment) ? 'taxed' : 'none';
    const comps = rule.components.map(c => ({
      code: c.code, ratePercent: c.ratePercent, units: rateUnits(c.ratePercent), compound: c.base === 'taxable_plus_prior',
      exact: 0n, tax: 0n,
    }));
    let base = BigInt(amounts.netMinor);
    if (mode === 'taxed' && facts.priceBasis === 'inclusive') {
      let multiplier: Fraction = fraction(1n);
      for (const comp of comps) {
        const rate = fraction(comp.units, MICRO);
        multiplier = addFractions(multiplier, comp.compound ? mulFractions(rate, multiplier) : rate);
      }
      base = roundDiv(BigInt(amounts.netMinor) * multiplier.den, multiplier.num, rounding.mode);
    }
    if (mode !== 'none') {
      let prior = 0n;
      for (const comp of comps) {
        comp.exact = (comp.compound ? base + prior : base) * comp.units;
        comp.tax = roundDiv(comp.exact, MICRO, rounding.mode);
        prior += comp.tax;
      }
    }
    work.push({ line, rule, treatment, exemptionId, reasonCode, ...amounts, baseMinor: base, mode, comps, trace });
  }

  // Step 7: rounding above line level pools exact amounts per group, rounds once, then hands the result back by largest remainder.
  if (rounding.level !== 'line') {
    const groups = new Map<string, { work: Work; comp: Work['comps'][number] }[]>();
    for (const w of work) {
      if (w.mode !== 'taxed') continue;
      for (const comp of w.comps) {
        const key = rounding.level === 'rate' ? `${w.rule.taxType}|${comp.code}|${comp.units}` : `${w.rule.taxType}|${comp.code}`;
        groups.set(key, [...(groups.get(key) ?? []), { work: w, comp }]);
      }
    }
    for (const members of groups.values()) {
      const total = roundDiv(members.reduce((sum, m) => sum + m.comp.exact, 0n), MICRO, rounding.mode);
      const floors = members.map(m => m.comp.exact / MICRO);
      let remaining = total - floors.reduce((sum, v) => sum + v, 0n);
      const order = members.map((m, index) => ({ index, rest: m.comp.exact % MICRO }))
        .sort((a, b) => (a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1));
      members.forEach((m, index) => { m.comp.tax = floors[index]; });
      for (const { index } of order) {
        if (remaining <= 0n) break;
        members[index].comp.tax += 1n;
        remaining -= 1n;
      }
    }
  }

  const lines: LineDecision[] = work.map(w => {
    const taxed = w.mode === 'taxed';
    let lineTax = taxed ? w.comps.reduce((sum, c) => sum + c.tax, 0n) : 0n;
    if (taxed && facts.priceBasis === 'inclusive' && w.comps.length) {
      // The entered price stays the line total; the residual is applied without letting any component become negative.
      const residual = BigInt(w.netMinor) - w.baseMinor - lineTax;
      if (residual > 0n) {
        const target = w.comps.reduce((a, b) => (b.exact > a.exact ? b : a));
        target.tax += residual;
      } else if (residual < 0n) {
        let surplus = -residual;
        for (const component of [...w.comps].sort((a, b) => a.tax === b.tax ? 0 : a.tax > b.tax ? -1 : 1)) {
          const remove = component.tax < surplus ? component.tax : surplus;
          component.tax -= remove;
          surplus -= remove;
          if (surplus === 0n) break;
        }
      }
      lineTax += residual;
    }
    const recipient = w.mode === 'recipient' ? w.comps.reduce((sum, c) => sum + c.tax, 0n) : 0n;
    const base = Number(w.baseMinor);
    return {
      lineId: w.line.id, ruleId: w.rule.id, taxType: w.rule.taxType, treatment: w.treatment,
      ratePercent: taxed ? w.comps.reduce((sum, c) => sum + c.ratePercent, 0) : 0,
      ...(w.reasonCode ? { reasonCode: w.reasonCode } : {}),
      ...(w.rule.invoiceWording ? { invoiceWording: w.rule.invoiceWording } : {}),
      ...(w.exemptionId ? { exemptionId: w.exemptionId } : {}),
      grossMinor: w.grossMinor, discountMinor: w.discountMinor, baseMinor: base,
      taxMinor: Number(lineTax), recipientTaxMinor: Number(recipient),
      totalMinor: base + Number(lineTax),
      components: w.comps.map(c => ({
        code: c.code, ratePercent: c.ratePercent,
        taxMinor: taxed ? Number(c.tax) : 0,
        ...(w.mode === 'recipient' ? { recipientTaxMinor: Number(c.tax) } : {}),
      })),
      trace: w.trace,
    };
  });

  const buckets = new Map<string, TaxBucket>();
  for (const l of lines) {
    const parts = l.components.length ? l.components : [{ code: '', ratePercent: 0, taxMinor: 0 } as LineDecision['components'][number]];
    parts.forEach((c, index) => {
      const key = `${l.taxType}|${c.code}|${c.ratePercent}|${l.treatment}`;
      const bucket = buckets.get(key) ?? { taxType: l.taxType, component: c.code, ratePercent: c.ratePercent, treatment: l.treatment, baseMinor: 0, taxMinor: 0, recipientTaxMinor: 0 };
      if (index === 0) bucket.baseMinor += l.baseMinor;
      bucket.taxMinor += c.taxMinor;
      bucket.recipientTaxMinor += c.recipientTaxMinor ?? 0;
      buckets.set(key, bucket);
    });
  }
  const sum = (pick: (l: LineDecision) => number) => lines.reduce((total, l) => total + pick(l), 0);
  return {
    engineVersion: TAX_ENGINE_VERSION, date: facts.date, currency: facts.currency, priceBasis: facts.priceBasis,
    transactionTypes: types, rounding, lines,
    totals: {
      grossMinor: sum(l => l.grossMinor), discountMinor: sum(l => l.discountMinor), baseMinor: sum(l => l.baseMinor),
      taxMinor: sum(l => l.taxMinor), recipientTaxMinor: sum(l => l.recipientTaxMinor), totalMinor: sum(l => l.totalMinor),
    },
    buckets: [...buckets.values()],
  };
}
