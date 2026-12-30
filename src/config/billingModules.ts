/**
 * Sellable product modules (BILLING_V3_PRICING.md). A purchase is three
 * blocks: SEATS (× seat price) + MODULES (flat per workspace each) + a usage
 * TIER (Base is ₹0 and always included). Module PRICES and AVAILABILITY live
 * in the BillingModule collection and are set only by the SuperAdmin — this
 * file only holds the keys, default names and which API paths each covers.
 *
 * How the plan gate uses this (middleware/planGate.ts):
 *   - Core paths (auth, billing, team, roles, settings …) are never a module.
 *   - PAID workspace: every path of a module it did NOT buy is locked
 *     (strict module lock — "the selected seats can only use the selected
 *     modules"). Trial = the modules chosen at checkout.
 *   - FREE workspace: unchanged — a PAID feature (config/plans.ts › FEATURES)
 *     is locked, everything else under a module is a Free allowance capped
 *     by the Free limits.
 */
import type { PlanLimitsDoc } from './plans';

export const MODULE_KEYS = ['crm', 'marketing', 'support', 'projects', 'hrms', 'finance', 'clients', 'meetings'] as const;
/** Keys renamed or retired since billing v2 — mapped (or dropped) wherever stored data is read. */
export const RENAMED_MODULE_KEYS: Record<string, ModuleKey> = { hr: 'hrms' };
export const RETIRED_MODULE_KEYS = ['ai'];
export type ModuleKey = typeof MODULE_KEYS[number];

export type ModuleAvailability = 'live' | 'coming_soon';

export interface ModuleDef {
  key: ModuleKey;
  name: string;
  description: string;
  sortOrder: number;
  availability: ModuleAvailability;
  /** Path prefixes (string) or patterns this module covers. Informational for the UI; FEATURES decide what is paid. */
  routes: Array<string | RegExp>;
}

export const MODULE_DEFS: ModuleDef[] = [
  {
    key: 'crm', name: 'CRM', sortOrder: 1, availability: 'live',
    description: 'Leads, deals, follow-ups and website / appointment / popup forms.',
    routes: ['/api/field-sales', '/api/sales-targets', '/api/leads', '/api/deals', '/api/crm-automation', /\/follow-ups(\/|$)/, '/api/forms', '/api/appointment-forms', '/api/popup-forms', '/api/v1/popup-forms'],
  },
  {
    key: 'marketing', name: 'Marketing', sortOrder: 2, availability: 'live',
    description: 'Blog, internal links, glossary and campaigns.',
    routes: ['/api/blog', '/api/internal-links', '/api/glossary', '/api/campaigns', '/api/v1/marketing'],
  },
  {
    key: 'support', name: 'Support', sortOrder: 3, availability: 'coming_soon',
    description: 'Customer support desk (coming soon).',
    routes: [],
  },
  {
    key: 'projects', name: 'Projects', sortOrder: 4, availability: 'live',
    description: 'Projects, boards, tasks, sprints, time tracking and saved views.',
    routes: ['/api/projects', '/api/tasks', '/api/sprints', '/api/time-logs', '/api/views'],
  },
  {
    key: 'hrms', name: 'HRMS', sortOrder: 5, availability: 'live',
    description: 'Employees, attendance, shifts, leave, WFH, policies, onboarding and payroll.',
    routes: [
      '/api/performance', '/api/recruitment', '/api/employees', '/api/attendance', '/api/shifts', '/api/leaves', '/api/holidays', '/api/policies', '/api/onboarding',
      '/api/performance', '/api/recruitment', '/api/employees', '/api/attendance', '/api/shifts', '/api/leaves', '/api/holidays', '/api/policies', '/api/onboarding',
      '/api/payroll', '/api/salary-components', '/api/salary-structures', '/api/payslips', '/api/loans',
      '/api/tax-declarations', '/api/form16', '/api/reports/payroll', '/api/employee-salaries', '/api/salary-revisions',
    ],
  },
  {
    key: 'finance', name: 'Finance', sortOrder: 6, availability: 'live',
    description: 'Product catalogue, quotations, client invoicing and expenses.',
    routes: ['/api/client-documents', '/api/catalog', '/api/quotations', '/api/invoices', '/api/expenses', '/api/expense-categories', '/api/expense-vendors', '/api/expense-policies'],
  },
  {
    key: 'clients', name: 'Clients', sortOrder: 7, availability: 'live',
    description: 'Client directory, contracts and proposals, and brand assets.',
    routes: ['/api/clients', '/api/brand-assets'],
  },
  {
    key: 'meetings', name: 'Meetings', sortOrder: 8, availability: 'live',
    description: 'Scheduling pages, availability and calendar connections.',
    routes: ['/api/v1/meetings'],
  },
];

/** Modules that are live by DEFAULT (the SuperAdmin can switch availability in the DB). */
export const LIVE_MODULE_KEYS: ModuleKey[] = MODULE_DEFS.filter((m) => m.availability === 'live').map((m) => m.key);

export function isModuleKey(v: unknown): v is ModuleKey {
  return typeof v === 'string' && (MODULE_KEYS as readonly string[]).includes(v);
}

/** A stored module key in today's vocabulary ('hr' → 'hrms'), or null if retired / unknown. */
export function canonicalModuleKey(v: unknown): ModuleKey | null {
  const k = String(v ?? '').trim().toLowerCase();
  if (isModuleKey(k)) return k;
  return RENAMED_MODULE_KEYS[k] || null;
}

export function moduleDef(key: string): ModuleDef | undefined {
  return MODULE_DEFS.find((m) => m.key === key);
}

function matches(path: string, p: string | RegExp): boolean {
  return typeof p === 'string' ? path === p || path.startsWith(p + '/') || path.startsWith(p + '?') : p.test(path);
}

/** Which module a request path belongs to, or null for core / unknown paths. */
export function moduleForPath(path: string): ModuleKey | null {
  for (const m of MODULE_DEFS) if (m.routes.some((p) => matches(path, p))) return m.key;
  return null;
}

/**
 * Tier limits that only apply in full when the workspace owns the module.
 * Without it, the Free value of that limit is used (e.g. 1 project on a
 * Growth workspace that bought CRM + HR but not Projects).
 */
export const MODULE_SCOPED_LIMITS: Partial<Record<ModuleKey, Array<keyof PlanLimitsDoc>>> = {
  projects: ['maxProjects', 'maxActiveTasks', 'timeTracking'],
  crm: ['maxDealPipelines', 'maxForms'],
};

/**
 * Normalise a module list from user input: known, available, de-duplicated,
 * catalogue order. `availability` is the DB view (BillingModule.availability,
 * SuperAdmin-controlled); without it the defaults in MODULE_DEFS are used.
 * The old key 'hr' is accepted and read as 'hrms'.
 */
export function normaliseModules(input: unknown, availability?: (key: ModuleKey) => ModuleAvailability | undefined): { modules: ModuleKey[]; unknown: string[]; unavailable: string[] } {
  const raw = Array.isArray(input) ? input.map((x) => String(x).trim().toLowerCase()).filter(Boolean) : [];
  const avail = (k: ModuleKey) => availability?.(k) ?? moduleDef(k)!.availability;
  const unknown = raw.filter((k) => !canonicalModuleKey(k));
  const known = raw.map(canonicalModuleKey).filter((k): k is ModuleKey => !!k);
  const unavailable = [...new Set(known.filter((k) => avail(k) !== 'live'))];
  const set = new Set(known.filter((k) => avail(k) === 'live'));
  const modules = MODULE_DEFS.filter((m) => set.has(m.key)).map((m) => m.key);
  return { modules, unknown, unavailable };
}
