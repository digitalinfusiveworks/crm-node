import { normalizeTaxCountry } from '../countries';
import { rankOf } from './rank';
import {
  COMPONENT_BASES, CUSTOMER_STATUSES, PLACE_BASES, SUPPORTED_TREATMENTS, TAXED_TREATMENTS, TRANSACTION_TYPES, TREATMENTS,
  TaxEngineError, type TaxComponent, type TaxRule, type Treatment,
} from './types';

const invalid = (message: string) => new TaxEngineError('TAX_RULE_INVALID', message);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CODE = /^[A-Z][A-Z0-9_]{1,23}$/;
const COMPONENT_CODE = /^[A-Z][A-Z0-9_]{0,23}$/;
const OBJECT_ID = /^[a-fA-F0-9]{24}$/;

export function isDayKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function text(value: unknown, label: string, max: number, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw invalid(`${label} is required.`);
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length > max) throw invalid(`${label} must be text of at most ${max} characters.`);
  return value.trim();
}

function list(value: unknown, label: string, allowed: readonly string[] | RegExp, max: number, transform = (v: string) => v) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > max) throw invalid(`${label} must be a list of at most ${max} items.`);
  const items = [...new Set(value.map(v => {
    if (typeof v !== 'string') throw invalid(`${label} contains an invalid value.`);
    return transform(v.trim());
  }))];
  for (const item of items) {
    const ok = Array.isArray(allowed) ? (allowed as readonly string[]).includes(item) : (allowed as RegExp).test(item);
    if (!ok) throw invalid(`${label} contains an unsupported value "${item}".`);
  }
  return items.length ? items.sort() : undefined;
}

function component(input: unknown): TaxComponent {
  if (!input || typeof input !== 'object') throw invalid('Each component needs a code, a rate and a base.');
  const c = input as Record<string, unknown>;
  const code = typeof c.code === 'string' ? c.code.trim().toUpperCase() : '';
  const rate = c.ratePercent;
  if (!COMPONENT_CODE.test(code)) throw invalid('Component codes use 1 to 24 capital letters, digits or underscores.');
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100 || Math.abs(rate * 10000 - Math.round(rate * 10000)) > 1e-6) {
    throw invalid('Component rates must be between 0 and 100 with at most 4 decimals.');
  }
  const base = c.base ?? 'taxable';
  if (!(COMPONENT_BASES as readonly string[]).includes(base as string)) throw invalid('Component base must be taxable or taxable_plus_prior.');
  return { code, ratePercent: rate, base: base as TaxComponent['base'] };
}

/** Validates and normalises one rule. Throws TaxEngineError('TAX_RULE_INVALID') with a message the owner can act on. */
export function validateRule(input: unknown): TaxRule {
  if (!input || typeof input !== 'object') throw invalid('Invalid tax rule.');
  const r = input as Record<string, unknown>;
  const country = normalizeTaxCountry(String(r.country ?? ''));
  if (!country) throw invalid('Enter a recognised country code or name.');
  const registrationId = text(r.registrationId, 'Registration', 80, true)!;
  const taxType = typeof r.taxType === 'string' ? r.taxType.trim().toUpperCase() : '';
  if (!CODE.test(taxType)) throw invalid('Tax type codes use 2 to 24 capital letters, digits or underscores.');
  const treatment = r.treatment as Treatment;
  if (!(TREATMENTS as readonly string[]).includes(treatment)) throw invalid('Choose a supported treatment.');
  if (!(SUPPORTED_TREATMENTS as readonly string[]).includes(treatment)) {
    throw invalid('Withholding rules are not available yet. They need ledger support that ships in a later release.');
  }
  const effectiveFrom = r.effectiveFrom;
  const effectiveUntil = r.effectiveUntil === '' || r.effectiveUntil === undefined || r.effectiveUntil === null ? undefined : r.effectiveUntil;
  if (!isDayKey(effectiveFrom) || (effectiveUntil !== undefined && (!isDayKey(effectiveUntil) || effectiveUntil <= effectiveFrom))) {
    throw invalid('Check the effective dates: use YYYY-MM-DD, and make the end date later than the start.');
  }
  const components = Array.isArray(r.components) ? r.components.map(component) : [];
  if (components.length > 6) throw invalid('A rule can have at most 6 components.');
  const codes = new Set(components.map(c => c.code));
  if (codes.size !== components.length) throw invalid('Component codes must be unique within a rule.');
  if (components[0]?.base === 'taxable_plus_prior') throw invalid('The first component cannot be calculated on prior components.');
  if (TAXED_TREATMENTS.includes(treatment) && !components.length) throw invalid('A taxed rule needs at least one component.');
  if (treatment === 'reverse_charge' && !components.length) throw invalid('A reverse-charge rule needs at least one component, so the recipient\'s tax can be reported.');
  if (['zero_rated', 'exempt', 'outside_scope'].includes(treatment) && components.some(c => c.ratePercent !== 0)) {
    throw invalid('Zero-rated, exempt and outside-scope rules must have a 0% rate.');
  }
  const reasonCode = text(r.reasonCode, 'Reason code', 40);
  if (treatment === 'exempt' && !reasonCode) throw invalid('Exempt rules need a reason code.');
  const invoiceWording = text(r.invoiceWording, 'Invoice wording', 300);
  if (treatment === 'reverse_charge' && !invoiceWording) throw invalid('Reverse-charge rules need the wording to print on the invoice.');
  const placeOfSupply = r.placeOfSupply ?? undefined;
  if (placeOfSupply !== undefined && !(PLACE_BASES as readonly string[]).includes(placeOfSupply as string)) throw invalid('Choose a supported place-of-supply basis.');
  let amountRange: TaxRule['amountRange'];
  if (r.amountRange) {
    const a = r.amountRange as Record<string, unknown>;
    const ints = [a.minMinor, a.maxMinor].filter(v => v !== undefined && v !== null && v !== '');
    if (typeof a.currency !== 'string' || !/^[A-Z]{3}$/.test(a.currency) || !ints.length || ints.some(v => !Number.isSafeInteger(v) || (v as number) < 0)) {
      throw invalid('An amount condition needs a currency and a whole minimum or maximum in minor units.');
    }
    const min = a.minMinor === undefined || a.minMinor === null || a.minMinor === '' ? undefined : (a.minMinor as number);
    const max = a.maxMinor === undefined || a.maxMinor === null || a.maxMinor === '' ? undefined : (a.maxMinor as number);
    if (min !== undefined && max !== undefined && min > max) throw invalid('The minimum amount cannot exceed the maximum.');
    amountRange = { currency: a.currency, ...(min !== undefined ? { minMinor: min } : {}), ...(max !== undefined ? { maxMinor: max } : {}) };
  }
  const priority = r.priority === undefined ? 0 : r.priority;
  if (!Number.isInteger(priority) || (priority as number) < -1000 || (priority as number) > 1000) throw invalid('Priority is a whole number from -1000 to 1000.');
  const rule: TaxRule = {
    id: typeof r.id === 'string' && r.id ? r.id : '',
    country, registrationId, taxType, treatment, components,
    effectiveFrom, ...(effectiveUntil ? { effectiveUntil: effectiveUntil as string } : {}),
    priority: priority as number,
  };
  const regions = list(r.regions, 'Regions', /^.{1,80}$/, 50, v => v.toUpperCase());
  if (regions) rule.regions = regions;
  const types = list(r.transactionTypes, 'Transaction types', TRANSACTION_TYPES, 7);
  if (types) rule.transactionTypes = types;
  const status = list(r.customerStatus, 'Customer status', CUSTOMER_STATUSES, 4);
  if (status) rule.customerStatus = status;
  const categories = list(r.taxCategoryIds, 'Tax categories', OBJECT_ID, 100);
  if (categories) rule.taxCategoryIds = categories;
  const services = list(r.serviceIds, 'Catalogue services', OBJECT_ID, 100);
  if (services) rule.serviceIds = services;
  if (placeOfSupply) rule.placeOfSupply = placeOfSupply as TaxRule['placeOfSupply'];
  if (amountRange) rule.amountRange = amountRange;
  if (reasonCode) rule.reasonCode = reasonCode;
  if (invoiceWording) rule.invoiceWording = invoiceWording;
  const legalReference = text(r.legalReference, 'Legal reference', 200);
  if (legalReference) rule.legalReference = legalReference;
  if (treatment === 'reverse_charge' || r.requireBuyerTaxId === true) rule.requireBuyerTaxId = true;
  return rule;
}

const intersects = (a?: string[], b?: string[]) => !a?.length || !b?.length || a.some(v => b.includes(v));
const windowsOverlap = (a: TaxRule, b: TaxRule) =>
  (!a.effectiveUntil || b.effectiveFrom < a.effectiveUntil) && (!b.effectiveUntil || a.effectiveFrom < b.effectiveUntil);

/** True when one transaction could satisfy both rules' conditions at the same moment. */
export function rulesCoMatch(a: TaxRule, b: TaxRule): boolean {
  const samePlaceBasis = (a.placeOfSupply ?? 'buyer') === (b.placeOfSupply ?? 'buyer');
  if (samePlaceBasis && (a.country !== b.country || !intersects(a.regions, b.regions))) return false;
  if (!windowsOverlap(a, b)) return false;
  if (!intersects(a.customerStatus, b.customerStatus)) return false;
  if (!intersects(a.serviceIds, b.serviceIds) || !intersects(a.taxCategoryIds, b.taxCategoryIds)) return false;
  if (a.amountRange && b.amountRange) {
    if (a.amountRange.currency !== b.amountRange.currency) return false;
    const lo = Math.max(a.amountRange.minMinor ?? 0, b.amountRange.minMinor ?? 0);
    const hi = Math.min(a.amountRange.maxMinor ?? Infinity, b.amountRange.maxMinor ?? Infinity);
    if (lo > hi) return false;
  }
  return true;
}

/** A sale with a selected tax type is ambiguous when two overlapping rules of that type tie. */
export function findAmbiguousPair(rules: readonly TaxRule[]): [TaxRule, TaxRule] | null {
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const a = rules[i], b = rules[j];
      if (a.taxType !== b.taxType) continue;
      if (rankOf(a) === rankOf(b) && a.priority === b.priority && rulesCoMatch(a, b)) return [a, b];
    }
  }
  return null;
}

export function assertNoAmbiguity(rules: readonly TaxRule[]) {
  const pair = findAmbiguousPair(rules);
  if (pair) {
    throw invalid(`Rules ${pair[0].id || '(new)'} and ${pair[1].id || '(new)'} for tax type ${pair[0].taxType} can both match the same sale with equal specificity. Narrow one of them or give one a higher priority.`);
  }
}
