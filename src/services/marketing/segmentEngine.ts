import { MarketingError } from './errors';
import { escapeRegex } from './validate';

/**
 * Segment filter → MongoDB query (handover §5 `audiences`).
 *
 * A filter is DATA the user (or API client) supplies, so it is never passed to
 * Mongo as-is: every field and operator is checked against a whitelist and every
 * value is coerced to the field's type. There is no way to smuggle `$where` or an
 * operator of the caller's choosing into the query.
 */
export type FilterOp = 'eq' | 'ne' | 'in' | 'nin' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'exists' | 'not_exists' | 'has' | 'not_has' | 'within_days' | 'older_than_days';
export interface FilterRule { field: string; op: FilterOp; value?: any }
export interface FilterDefinition { match: 'all' | 'any'; rules: FilterRule[] }

type FieldType = 'string' | 'number' | 'date' | 'tags' | 'presence' | 'consent';
interface FieldDef { type: FieldType; label: string; ops: FilterOp[]; path?: string; enum?: string[] }

export const FILTER_FIELDS: Record<string, FieldDef> = {
  source:          { type: 'string', label: 'Source', ops: ['eq', 'ne', 'in', 'nin', 'contains'] },
  lifecycle:       { type: 'string', label: 'Lifecycle', ops: ['eq', 'ne', 'in'], enum: ['subscriber', 'lead', 'customer', 'other'] },
  status:          { type: 'string', label: 'Status', ops: ['eq', 'ne'], enum: ['active', 'archived'] },
  tags:            { type: 'tags', label: 'Tags', ops: ['has', 'not_has', 'in'] },
  leadScore:       { type: 'number', label: 'Lead score', ops: ['eq', 'gt', 'gte', 'lt', 'lte', 'exists', 'not_exists'] },
  createdAt:       { type: 'date', label: 'Created', ops: ['within_days', 'older_than_days'] },
  lastActivityAt:  { type: 'date', label: 'Last activity', ops: ['within_days', 'older_than_days', 'not_exists'] },
  email:           { type: 'presence', label: 'Has email', ops: ['exists', 'not_exists'], path: 'emailKey' },
  phone:           { type: 'presence', label: 'Has phone', ops: ['exists', 'not_exists'], path: 'phoneKey' },
  whatsappConsent: { type: 'consent', label: 'WhatsApp consent', ops: ['eq'], enum: ['opted_in', 'opted_out', 'unknown'] },
};
export const MAX_RULES = 20;

export interface ValidationProblem { path: string; message: string }

export function validateFilter(def: unknown): { ok: true; filter: FilterDefinition } | { ok: false; problems: ValidationProblem[] } {
  const problems: ValidationProblem[] = [];
  if (!def || typeof def !== 'object' || Array.isArray(def)) return { ok: false, problems: [{ path: 'filter', message: 'A filter is required.' }] };
  const d = def as any;
  const match = d.match === 'any' ? 'any' : d.match === 'all' || d.match === undefined ? 'all' : null;
  if (!match) problems.push({ path: 'filter.match', message: 'match must be "all" or "any".' });
  if (!Array.isArray(d.rules) || d.rules.length === 0) problems.push({ path: 'filter.rules', message: 'Add at least one rule.' });
  else if (d.rules.length > MAX_RULES) problems.push({ path: 'filter.rules', message: `At most ${MAX_RULES} rules.` });
  const rules: FilterRule[] = [];
  (Array.isArray(d.rules) ? d.rules : []).slice(0, MAX_RULES).forEach((r: any, i: number) => {
    const p = `filter.rules[${i}]`;
    const f = r && typeof r.field === 'string' ? FILTER_FIELDS[r.field] : undefined;
    if (!f || !Object.prototype.hasOwnProperty.call(FILTER_FIELDS, r.field)) return void problems.push({ path: `${p}.field`, message: `Unknown field "${r?.field}".` });
    if (!f.ops.includes(r.op)) return void problems.push({ path: `${p}.op`, message: `"${f.label}" does not support "${r.op}".` });
    const value = coerceValue(f, r.op, r.value);
    if (value instanceof Error) return void problems.push({ path: `${p}.value`, message: value.message });
    rules.push({ field: r.field, op: r.op, ...(value !== undefined ? { value } : {}) });
  });
  return problems.length ? { ok: false, problems } : { ok: true, filter: { match: match as 'all' | 'any', rules } };
}

function coerceValue(f: FieldDef, op: FilterOp, raw: any): any | Error | undefined {
  if (op === 'exists' || op === 'not_exists') return undefined;
  if (op === 'within_days' || op === 'older_than_days') {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : new Error('Enter a whole number of days (1–3650).');
  }
  if (op === 'in' || op === 'nin') {
    if (!Array.isArray(raw) || !raw.length || raw.length > 50) return new Error('Provide 1–50 values.');
    const vals = raw.map((x) => String(x).trim()).filter(Boolean);
    if (f.enum && vals.some((v) => !f.enum!.includes(v))) return new Error(`Allowed values: ${f.enum.join(', ')}.`);
    return vals.length ? vals : new Error('Provide at least one value.');
  }
  if (f.type === 'number') { const n = Number(raw); return Number.isFinite(n) ? n : new Error('Enter a number.'); }
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.length > 200) return new Error('Enter a value (up to 200 characters).');
  if (f.enum && !f.enum.includes(s)) return new Error(`Allowed values: ${f.enum.join(', ')}.`);
  return s;
}

/** Pre-resolved consent sets: the compiler stays pure; the service looks these up and passes them in. */
export type ConsentKeySets = Partial<Record<'opted_in' | 'opted_out' | 'unknown', string[]>>;

export function compileFilter(filter: FilterDefinition, consent: ConsentKeySets = {}, now: Date = new Date()): Record<string, any> {
  const clauses: Record<string, any>[] = [];
  for (const r of filter.rules) {
    const f = FILTER_FIELDS[r.field];
    const path = f.path ?? r.field;
    switch (r.op) {
      case 'eq': {
        if (f.type === 'consent') {
          if (r.value === 'unknown') { clauses.push({ phoneKey: { $type: 'string', $nin: [...(consent.opted_in ?? []), ...(consent.opted_out ?? [])] } }); break; }
          clauses.push({ phoneKey: { $in: consent[r.value as 'opted_in' | 'opted_out'] ?? [] } });
        } else clauses.push({ [path]: r.value });
        break;
      }
      case 'ne': clauses.push({ [path]: { $ne: r.value } }); break;
      case 'in': clauses.push({ [path]: { $in: r.value } }); break;
      case 'nin': clauses.push({ [path]: { $nin: r.value } }); break;
      case 'gt': case 'gte': case 'lt': case 'lte': clauses.push({ [path]: { [`$${r.op}`]: r.value } }); break;
      case 'contains': clauses.push({ [path]: { $regex: escapeRegex(String(r.value)), $options: 'i' } }); break;
      case 'exists': clauses.push(f.type === 'presence' ? { [path]: { $type: 'string' } } : { [path]: { $ne: null, $exists: true } }); break;
      case 'not_exists': clauses.push({ $or: [{ [path]: null }, { [path]: { $exists: false } }] }); break;
      case 'has': clauses.push({ [path]: r.value }); break;
      case 'not_has': clauses.push({ [path]: { $ne: r.value } }); break;
      case 'within_days': clauses.push({ [path]: { $gte: new Date(now.getTime() - r.value * 86_400_000) } }); break;
      case 'older_than_days': clauses.push({ $or: [{ [path]: { $lt: new Date(now.getTime() - r.value * 86_400_000) } }, { [path]: null }] }); break;
      default: throw new MarketingError('VALIDATION_ERROR', 'Unsupported filter operator.');
    }
  }
  if (!clauses.length) return {};
  return filter.match === 'any' ? { $or: clauses } : { $and: clauses };
}

/** Which consent sets does this filter need the service to look up first? */
export function consentStatusesNeeded(filter: FilterDefinition): Array<'opted_in' | 'opted_out' | 'unknown'> {
  const s = new Set<'opted_in' | 'opted_out' | 'unknown'>();
  for (const r of filter.rules) if (r.field === 'whatsappConsent') {
    if (r.value === 'unknown') { s.add('opted_in'); s.add('opted_out'); } else s.add(r.value);
  }
  return [...s];
}

const OP_TEXT: Record<FilterOp, string> = { eq: '=', ne: '≠', in: 'is any of', nin: 'is none of', gt: '>', gte: '≥', lt: '<', lte: '≤', contains: 'contains', exists: 'is set', not_exists: 'is empty', has: 'has', not_has: 'does not have', within_days: 'within last', older_than_days: 'older than' };
export function describeFilter(filter: FilterDefinition): string {
  const parts = filter.rules.map((r) => {
    const f = FILTER_FIELDS[r.field]?.label ?? r.field;
    const v = r.value === undefined ? '' : Array.isArray(r.value) ? r.value.join(' / ') : r.op.endsWith('_days') ? `${r.value} days` : String(r.value);
    return `${f} ${OP_TEXT[r.op]}${v ? ` ${v}` : ''}`;
  });
  return parts.join(filter.match === 'any' ? ' · or · ' : ' · ');
}
