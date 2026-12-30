/**
 * Coupon rules that need no database — shared by the SuperAdmin controller,
 * couponService and tests/coupons.test.ts (COUPONS_PLAN.md rev 2).
 */
import { COUPON_SCOPES, CouponScope, COUPON_TERM_FIELDS } from '../../models/Coupon';
import { BILLING_CURRENCIES, BillingCurrency } from '../../config/plans';

export const COUPON_CODE_RE = /^[A-Z0-9_-]{3,32}$/;

export function normaliseCode(code: unknown): string {
  return String(code ?? '').trim().toUpperCase();
}

export interface CouponDraft {
  code?: string;
  description?: string;
  type?: 'percent' | 'fixed';
  value?: number;
  currency?: BillingCurrency | null;
  appliesTo?: CouponScope;
  isActive?: boolean;
  validFrom?: Date | null;
  validUntil?: Date | null;
  maxRedemptions?: number | null;
  maxDiscountMinor?: number | null;
  allowedTerms?: number[];
}

export const COUPON_TERM_CHOICES = [1, 12, 24, 36] as const;

/** Empty / absent = every term. */
export function couponAllowsTerm(allowed: number[] | null | undefined, termMonths: number): boolean {
  return !allowed || allowed.length === 0 || allowed.includes(termMonths);
}

export function describeTerms(allowed: number[] | null | undefined): string {
  const names = (allowed || []).slice().sort((a, b) => a - b).map((t) => (t === 1 ? 'monthly plans' : `${t}-month prepaid plans`));
  return names.join(', ') || 'some plans';
}

export type CouponParse = { ok: true; fields: CouponDraft } | { ok: false; field: string; message: string };

/**
 * Validate a create (partial = false) or update (partial = true) body.
 * `current` is the stored coupon on update, so cross-field checks (fixed needs a
 * currency, from < until) see the merged result.
 */
export function parseCouponInput(b: any, partial: boolean, current?: Partial<CouponDraft>): CouponParse {
  const out: CouponDraft = {};
  const fail = (field: string, message: string): CouponParse => ({ ok: false, field, message });
  b = b || {};

  if (!partial || b.code !== undefined) {
    const code = normaliseCode(b.code);
    if (!COUPON_CODE_RE.test(code)) return fail('code', 'Code must be 3–32 letters, digits, - or _');
    out.code = code;
  }
  if (!partial || b.type !== undefined) {
    if (!['percent', 'fixed'].includes(b.type)) return fail('type', 'Type must be percent or fixed');
    out.type = b.type;
  }
  const type = out.type ?? current?.type;
  if (!partial || b.value !== undefined) {
    const v = Number(b.value);
    if (!Number.isFinite(v) || Math.round(v) !== v || v < 1) {
      return fail('value', type === 'fixed' ? 'Amount must be a whole number of paise / cents, at least 1' : 'Percent must be a whole number from 1 to 100');
    }
    if (type === 'percent' && v > 100) return fail('value', 'Percent must be a whole number from 1 to 100');
    out.value = v;
  } else if (out.type && current?.value !== undefined && out.type === 'percent' && current.value > 100) {
    return fail('value', 'Percent must be a whole number from 1 to 100');
  }
  if (b.currency !== undefined) {
    if (b.currency !== null && b.currency !== '' && !(BILLING_CURRENCIES as readonly string[]).includes(b.currency)) return fail('currency', 'Currency must be INR or USD');
    out.currency = b.currency || null;
  }
  const currency = out.currency !== undefined ? out.currency : current?.currency;
  if (type === 'fixed' && !currency) return fail('currency', 'A fixed-amount coupon needs a currency');
  if (type === 'percent' && out.currency === undefined && !partial) out.currency = null; // percent works in any currency
  if (!partial || b.appliesTo !== undefined) {
    const scope = b.appliesTo ?? 'both';
    if (!(COUPON_SCOPES as readonly string[]).includes(scope)) return fail('appliesTo', 'Applies to must be prepaid, monthly or both');
    out.appliesTo = scope;
  }
  for (const k of ['validFrom', 'validUntil'] as const) {
    if (b[k] === undefined) continue;
    if (b[k] === null || b[k] === '') { out[k] = null; continue; }
    const d = new Date(b[k]);
    if (Number.isNaN(d.getTime())) return fail(k, `${k === 'validFrom' ? 'Start' : 'End'} date is not a valid date`);
    out[k] = d;
  }
  const from = out.validFrom !== undefined ? out.validFrom : current?.validFrom;
  const until = out.validUntil !== undefined ? out.validUntil : current?.validUntil;
  if (from && until && from.getTime() >= until.getTime()) return fail('validUntil', 'End date must be after the start date');
  if (b.maxRedemptions !== undefined) {
    if (b.maxRedemptions === null || b.maxRedemptions === '') out.maxRedemptions = null;
    else {
      const n = Number(b.maxRedemptions);
      if (!Number.isInteger(n) || n < 1) return fail('maxRedemptions', 'Usage limit must be a whole number, at least 1 (or empty for unlimited)');
      out.maxRedemptions = n;
    }
  }
  if (b.maxDiscountMinor !== undefined) {
    if (b.maxDiscountMinor === null || b.maxDiscountMinor === '') out.maxDiscountMinor = null;
    else {
      const n = Number(b.maxDiscountMinor);
      if (!Number.isInteger(n) || n < 1) return fail('maxDiscountMinor', 'Maximum discount must be a whole number of paise / cents, at least 1 (or empty for no cap)');
      out.maxDiscountMinor = n;
    }
  }
  if (b.allowedTerms !== undefined) {
    const list: number[] | null = Array.isArray(b.allowedTerms) ? (b.allowedTerms as unknown[]).map(Number) : null;
    if (!list || list.some((t: number) => !(COUPON_TERM_CHOICES as readonly number[]).includes(t))) return fail('allowedTerms', 'Allowed terms must be from 1 (monthly), 12, 24 or 36');
    out.allowedTerms = Array.from(new Set<number>(list)).sort((a: number, b2: number) => a - b2);
  }
  if (b.description !== undefined) out.description = String(b.description ?? '').trim().slice(0, 500);
  if (b.isActive !== undefined) out.isActive = !!b.isActive;
  return { ok: true, fields: out };
}

/** Term fields an update would actually change (A2). */
export function changedTermFields(current: Record<string, any>, fields: CouponDraft): string[] {
  return COUPON_TERM_FIELDS.filter((k) => {
    if (!(k in fields)) return false;
    const norm = (v: unknown) => (Array.isArray(v) ? (v.length ? JSON.stringify([...v].sort()) : null) : (v ?? null));
    return norm((fields as any)[k]) !== norm(current[k]);
  });
}

export type CouponState = 'active' | 'inactive' | 'scheduled' | 'expired' | 'exhausted';

/** One label for lists: why a coupon can or can't be used right now. */
export function couponState(c: { isActive: boolean; validFrom?: Date | null; validUntil?: Date | null; maxRedemptions?: number | null; redemptionCount: number; heldCount?: number }, now = new Date()): CouponState {
  if (!c.isActive) return 'inactive';
  if (c.validUntil && c.validUntil.getTime() < now.getTime()) return 'expired';
  if (c.maxRedemptions && c.redemptionCount + (c.heldCount || 0) >= c.maxRedemptions) return 'exhausted';
  if (c.validFrom && c.validFrom.getTime() > now.getTime()) return 'scheduled';
  return 'active';
}

/** Customer-facing one-liner, e.g. "20% off" / "₹500 off" — used when the coupon has no description. */
export function couponLabel(c: { type: 'percent' | 'fixed'; value: number; currency?: string | null }): string {
  if (c.type === 'percent') return `${c.value}% off`;
  const sym = c.currency === 'USD' ? '$' : '₹';
  const major = c.value / 100;
  return `${sym}${Number.isInteger(major) ? major.toLocaleString('en-IN') : major.toFixed(2)} off`;
}

// ─── guessing guard (A5) ───────────────────────────────────────────────────

/** Unknown codes allowed per workspace per window before lookups are refused. */
export const COUPON_GUESS_LIMIT = 10;
export const COUPON_GUESS_WINDOW_MS = 10 * 60_000;

export class CouponGuessGuard {
  private misses = new Map<string, number[]>();
  constructor(private limit = COUPON_GUESS_LIMIT, private windowMs = COUPON_GUESS_WINDOW_MS) {}
  private recent(key: string, now: number): number[] {
    const list = (this.misses.get(key) || []).filter((t) => now - t < this.windowMs);
    if (list.length) this.misses.set(key, list); else this.misses.delete(key);
    return list;
  }
  /** Seconds until another lookup is allowed, or 0 when allowed now. */
  retryAfter(key: string, now = Date.now()): number {
    const list = this.recent(key, now);
    if (list.length < this.limit) return 0;
    return Math.max(1, Math.ceil((list[0] + this.windowMs - now) / 1000));
  }
  miss(key: string, now = Date.now()): void {
    const list = this.recent(key, now);
    list.push(now);
    this.misses.set(key, list);
    if (this.misses.size > 10_000) {
      // Bound memory: drop the oldest keys.
      for (const k of Array.from(this.misses.keys()).slice(0, 1000)) this.misses.delete(k);
    }
  }
}
