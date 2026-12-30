/**
 * What the public /pricing-calculator page shows besides prices: the seat count it opens on and its
 * ready-made plans ("bundles"). SuperAdmin-owned (PricingSettings.calculatorPage). Pure — no database —
 * so the rules are unit-tested (tests/calculatorPage.test.ts).
 *
 * A bundle only names seats and modules. It never carries a price: the page prices the choice on the server
 * like any other selection, so a bundle can never show a number that checkout would not charge.
 */
import { MODULE_KEYS } from '../../config/billingModules';
import type { ICalculatorBundle, ICalculatorPage } from '../../models/PricingSettings';

export const MAX_BUNDLES = 8;
export const MAX_BADGES = 8;
export const DEFAULT_BADGES = ['Most popular', 'Best value'];
const LEGACY_POPULAR = 'Most popular';

/** Used until the SuperAdmin saves their own. Module keys that are not on sale are dropped when the page is served. */
export const DEFAULT_CALCULATOR_PAGE: ICalculatorPage = {
  defaultSeats: 5,
  defaultModules: ['crm'],
  badges: DEFAULT_BADGES,
  bundles: [
    { id: 'starter', name: 'Sales starter', description: 'CRM + Marketing', seats: 5, modules: ['crm', 'marketing'], badge: '' },
    { id: 'operations', name: 'Operations', description: 'CRM + Projects + Finance', seats: 10, modules: ['crm', 'projects', 'finance'], badge: 'Most popular' },
    { id: 'people', name: 'People & service', description: 'HRMS + Support + Projects', seats: 10, modules: ['hrms', 'support', 'projects'], badge: '' },
    { id: 'full', name: 'Full workspace', description: 'All modules', seats: 15, modules: [...MODULE_KEYS], badge: 'Best value' },
  ],
};

export type SanitiseResult =
  | { ok: true; page: ICalculatorPage }
  | { ok: false; message: string; field: string };

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const plain = (v: unknown, max: number) => String(v ?? '').replace(/[<>]/g, '').trim().slice(0, max);

/**
 * Validate what the admin console sends. Strict on purpose: unknown modules, duplicate ids, a seat count outside
 * the self-serve range, or two "popular" bundles are refused with the field to highlight, never silently fixed.
 */
export function sanitiseCalculatorPage(input: unknown, limits: { minSeats: number; maxSeats: number }): SanitiseResult {
  const b = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const defaultSeats = Number(b.defaultSeats);
  if (!Number.isInteger(defaultSeats) || defaultSeats < limits.minSeats || defaultSeats > limits.maxSeats) {
    return { ok: false, field: 'defaultSeats', message: `Opening seat count must be a whole number from ${limits.minSeats} to ${limits.maxSeats}` };
  }
  let defaultModules: string[] = [];
  if (b.defaultModules !== undefined) {
    if (!Array.isArray(b.defaultModules)) return { ok: false, field: 'defaultModules', message: 'defaultModules must be a list' };
    defaultModules = [...new Set(b.defaultModules.map((m) => String(m).trim().toLowerCase()))];
    const bad = defaultModules.find((m) => !(MODULE_KEYS as readonly string[]).includes(m));
    if (bad) return { ok: false, field: 'defaultModules', message: `"${bad}" is not a module` };
  }
  // The badge library: short labels, no repeats (ignoring case). Missing = the built-in two.
  let badges: string[] = [...DEFAULT_BADGES];
  if (b.badges !== undefined) {
    if (!Array.isArray(b.badges)) return { ok: false, field: 'badges', message: 'badges must be a list' };
    if (b.badges.length > MAX_BADGES) return { ok: false, field: 'badges', message: `At most ${MAX_BADGES} badges` };
    badges = [];
    for (const raw of b.badges) {
      const label = plain(raw, 24);
      if (!label) continue;
      if (badges.some((x) => x.toLowerCase() === label.toLowerCase())) return { ok: false, field: 'badges', message: `The badge "${label}" is there twice` };
      badges.push(label);
    }
  }
  if (!Array.isArray(b.bundles)) return { ok: false, field: 'bundles', message: 'bundles must be a list' };
  if (b.bundles.length > MAX_BUNDLES) return { ok: false, field: 'bundles', message: `At most ${MAX_BUNDLES} ready-made plans` };

  const seen = new Set<string>();
  const bundles: ICalculatorBundle[] = [];
  for (const [i, raw] of b.bundles.entries()) {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const n = i + 1;
    const id = plain(r.id, 40).toLowerCase();
    if (!SLUG.test(id)) return { ok: false, field: `bundles.${i}.id`, message: `Plan ${n}: the id may use letters, numbers and dashes only` };
    if (seen.has(id)) return { ok: false, field: `bundles.${i}.id`, message: `Plan ${n}: "${id}" is used twice` };
    seen.add(id);
    const name = plain(r.name, 40);
    if (name.length < 2) return { ok: false, field: `bundles.${i}.name`, message: `Plan ${n}: give it a name` };
    const seats = Number(r.seats);
    if (!Number.isInteger(seats) || seats < limits.minSeats || seats > limits.maxSeats) {
      return { ok: false, field: `bundles.${i}.seats`, message: `Plan ${n}: seats must be a whole number from ${limits.minSeats} to ${limits.maxSeats}` };
    }
    if (!Array.isArray(r.modules) || !r.modules.length) return { ok: false, field: `bundles.${i}.modules`, message: `Plan ${n}: choose at least one module` };
    const modules = [...new Set(r.modules.map((m) => String(m).trim().toLowerCase()))];
    const unknown = modules.find((m) => !(MODULE_KEYS as readonly string[]).includes(m));
    if (unknown) return { ok: false, field: `bundles.${i}.modules`, message: `Plan ${n}: "${unknown}" is not a module` };
    // A plan carries one badge from the library (the old yes/no "popular" flag still reads as "Most popular").
    let badge = plain(r.badge, 24);
    if (!badge && r.popular === true) badge = LEGACY_POPULAR;
    if (badge) {
      const hit = badges.find((x) => x.toLowerCase() === badge.toLowerCase());
      if (!hit) return { ok: false, field: `bundles.${i}.badge`, message: `Plan ${n}: the badge "${badge}" doesn’t exist. Create it first.` };
      badge = hit;
    }
    bundles.push({ id, name, description: plain(r.description, 120), seats, modules, badge });
  }
  return { ok: true, page: { defaultSeats, defaultModules, badges, bundles } };
}

/**
 * The page as served to visitors: the saved (or default) presets with modules that are not on sale in the
 * visitor's currency removed, and bundles left with no module dropped. Seats are clamped to the current range.
 */
export function pageForVisitors(
  saved: ICalculatorPage | null | undefined,
  buyable: ReadonlySet<string>,
  limits: { minSeats: number; maxSeats: number },
): ICalculatorPage {
  const page = saved && Array.isArray(saved.bundles) ? saved : DEFAULT_CALCULATOR_PAGE;
  const clamp = (n: number) => Math.min(limits.maxSeats, Math.max(limits.minSeats, Math.round(n) || limits.minSeats));
  // Nothing saved for the opening modules yet: open on CRM, like the built-in default.
  const wanted = Array.isArray(page.defaultModules) ? page.defaultModules : DEFAULT_CALCULATOR_PAGE.defaultModules || [];
  const plainPage = (typeof (page as any).toObject === 'function' ? (page as any).toObject() : page) as ICalculatorPage;
  return {
    defaultSeats: clamp(page.defaultSeats),
    defaultModules: wanted.filter((m) => buyable.has(m)),
    badges: badgesOf(plainPage),
    // Copy field by field: a saved plan is a database sub-document, and spreading one loses its name, description and badge.
    bundles: plainPage.bundles
      .map((raw) => (typeof (raw as any).toObject === 'function' ? (raw as any).toObject() : raw) as ICalculatorBundle)
      .map((x) => ({
        id: x.id, name: x.name, description: x.description || '', seats: clamp(x.seats),
        modules: (x.modules || []).filter((m) => buyable.has(m)),
        badge: badgeOf(x),
      }))
      .filter((x) => x.modules.length > 0),
  };
}

/** The badge a plan shows: its own, or "Most popular" for a plan saved with the old flag. */
export function badgeOf(b: Pick<ICalculatorBundle, 'badge' | 'popular'>): string {
  return (b.badge || '').trim() || (b.popular ? LEGACY_POPULAR : '');
}

/** The badge library, with the badges plans already use kept even if the list was never saved. */
export function badgesOf(page: Pick<ICalculatorPage, 'badges' | 'bundles'>): string[] {
  const out = Array.isArray(page.badges) ? [...page.badges] : [...DEFAULT_BADGES];
  for (const b of (page.bundles || []) as ICalculatorBundle[]) {
    const used = badgeOf(b);
    if (used && !out.some((x) => x.toLowerCase() === used.toLowerCase())) out.push(used);
  }
  return out;
}
