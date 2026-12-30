import { EvalContext, Outcome } from './types';

export const pass = (actual: string, finding?: string, extra: Partial<Outcome> = {}): Outcome => ({ status: 'pass', actual, finding, ...extra });
export const fail = (actual: string, finding: string, extra: Partial<Outcome> = {}): Outcome => ({ status: 'fail', actual, finding, ...extra });
export const warn = (actual: string, finding: string, extra: Partial<Outcome> = {}): Outcome => ({ status: 'warning', actual, finding, ...extra });
export const manual = (finding: string, actual?: string, extra: Partial<Outcome> = {}): Outcome => ({ status: 'manual_review', actual, finding, ...extra });
export const notChecked = (finding: string, extra: Partial<Outcome> = {}): Outcome => ({ status: 'not_checked', finding, ...extra });
export const na = (finding: string): Outcome => ({ status: 'not_applicable', finding });

export function cfg<T extends number | string | boolean>(ctx: EvalContext, key: string, fallback: T): T {
  const v = ctx.config?.[key];
  return (typeof v === typeof fallback ? v : fallback) as T;
}

export const kwOf = (ctx: EvalContext): string => (ctx.page.targetKeyword || '').trim().toLowerCase();

export function list(items: string[], max = 5): string {
  const shown = items.slice(0, max).join(', ');
  return items.length > max ? `${shown} (+${items.length - max} more)` : shown;
}

/** How many page paths a "duplicates" evidence list keeps. The full count is stored next to them. */
export const EVIDENCE_LIST_CAP = 10;

/**
 * Bound a list of other pages for storage. Without this, a page that shares its title with 600 others stored all
 * 600 paths on every audit row (about 40 KB each) and the cost grew with the square of the page count.
 */
export function capList(items: string[], max = EVIDENCE_LIST_CAP): { count: number; sample: string[] } {
  return { count: items.length, sample: items.slice(0, max) };
}

export const seconds = (ms: number): string => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const JS_NOTE = 'This page is built by JavaScript, so a tag added in the browser would not appear in the server HTML. Run a rendered audit to be certain.';

/**
 * A tag that should exist is not in the HTML. On an ordinary page that is a failure. On a page whose
 * content is filled in by JavaScript it may simply have been added later, so it is "not checked" instead.
 */
export function absent(ctx: EvalContext, actual: string, finding: string): Outcome {
  if (ctx.jsDependent) return { status: 'not_checked', actual, finding: `${finding}. ${JS_NOTE}`, limitation: 'Server HTML only; JavaScript-added tags are not seen.' };
  return fail(actual, finding);
}

export const stripWww = (h: string) => h.replace(/^www\./i, '').toLowerCase();

export function pathOf(url: string): string {
  try { const u = new URL(url); return u.pathname + u.search; } catch { return url; }
}

export function normalizeWords(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
}
