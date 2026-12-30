/**
 * Plan catalog defaults — the seed for the `Plan` collection (models/Plan.ts)
 * and the single place that says which features exist and which API paths
 * each one covers.
 *
 * Numbers come from the pricing sheet (see PAYMENT_GATEWAY_PLAN.md §4.1).
 * Once seeded, the SuperAdmin edits plans in the database; this file only
 * fills in plans that don't exist yet, so editing a number here does NOT
 * change a live plan.
 *
 * Pricing v3 (BILLING_V3_PRICING.md) — three building blocks, all prices
 * SuperAdmin-only and versioned:
 *   SEATS    paid seats × seat price. The seats chosen are the TOTAL, the owner's own seat included (10 seats = the owner + 9 teammates, charged for 10)
 *   MODULES  Σ flat monthly price of each module bought (at least one)
 *   TIER     usage tier — AI credits, email credits, storage (+ the other
 *            quotas). 'base' is ₹0, auto-selected, always included; only a
 *            higher tier adds its own monthly price.
 * monthly = seats + modules + tier; prepaid = monthly × 12 / 24 / 36.
 * One seat + one module on the Base tier is the minimum paid plan.
 * 'free' is the separate Free Forever plan (no purchase).
 */
import type { ModuleKey } from './billingModules';

/** The tiers that ship with the product. The SuperAdmin can create more (any slug), so a tier code is a plain string. */
export const PLAN_TIERS = ['free', 'base', 'starter', 'growth', 'business', 'enterprise'] as const;
export type PlanTier = string;

/** Codes the SuperAdmin cannot reuse or sell as a usage tier. */
export const RESERVED_TIER_CODES: readonly string[] = ['free', 'enterprise'];

/** A tier code the SuperAdmin may create: lowercase slug, 2–30 characters. */
export const TIER_CODE_RE = /^[a-z][a-z0-9_-]{1,29}$/;

/** Can customers choose this tier when buying? (public, and not Free / Enterprise) */
export function isSellableTier(plan: { code: string; isPublic?: boolean } | undefined | null): boolean {
  return !!plan && plan.isPublic !== false && !RESERVED_TIER_CODES.includes(plan.code);
}

/** The ₹0 usage tier included with every paid plan (and the usage of every trial). */
/** Seats added on top of the seats bought. Zero: the owner takes one of the seats chosen (10 seats = the owner + 9 teammates). Kept as a constant so every seat check reads the same rule. */
export const FREE_OWNER_SEATS = 0;
/** A workspace with no plan at all has just the owner's own seat. */
export const OWNER_ONLY_SEATS = 1;

export const BASE_TIER: PlanTier = 'base';

/** The usage tiers that ship with the product (more can be created in the SuperAdmin console — see isSellableTier). */
export const PAID_TIERS: PlanTier[] = ['base', 'starter', 'growth', 'business'];

/** The tier limits shown as "usage" in the calculator; a trial gets the BASE tier's values for these. */
export const USAGE_LIMIT_KEYS = ['aiCredits', 'emailCredits', 'storageBytes', 'whatsappCredits'] as const;
export type UsageLimitKey = typeof USAGE_LIMIT_KEYS[number];

/** 'year' only exists on legacy (v1) subscriptions; new recurring billing is monthly. */
export const BILLING_INTERVALS = ['month', 'year'] as const;
export type BillingInterval = typeof BILLING_INTERVALS[number];

export const BILLING_TYPES = ['recurring', 'prepaid'] as const;
export type BillingType = typeof BILLING_TYPES[number];

/** The built-in prepaid terms in months (1, 2 or 3 years, paid upfront, no trial); the SuperAdmin can create more. */
export const PREPAID_TERMS = [12, 24, 36] as const;
export type PrepaidTerm = typeof PREPAID_TERMS[number];

export function isBillingType(v: unknown): v is BillingType {
  return typeof v === 'string' && (BILLING_TYPES as readonly string[]).includes(v);
}

/** A prepaid term is a whole number of months from 2 to 120. Which ones are actually on sale is the SuperAdmin's list (PricingSettings.termOffers). */
export function isPrepaidTerm(v: unknown): v is PrepaidTerm {
  const n = Number(v);
  return Number.isInteger(n) && n >= 2 && n <= 120;
}

export const BILLING_CURRENCIES = ['INR', 'USD'] as const;
export type BillingCurrency = typeof BILLING_CURRENCIES[number];
/** The calculator and a first purchase default to INR; the customer may pick another. */
export const DEFAULT_BILLING_CURRENCY: BillingCurrency = 'INR';

export function isBillingCurrency(v: unknown): v is BillingCurrency {
  return typeof v === 'string' && (BILLING_CURRENCIES as readonly string[]).includes(v);
}

/**
 * Features that are NOT on Free. Anything not listed here (leads, deals,
 * attendance, employee directory, core platform …) is available on every
 * tier, subject only to count limits.
 *
 * `paths` are matched against the request path by middleware/planGate.ts.
 * A string matches as a path prefix; a RegExp is tested against the path.
 */
export interface FeatureDef {
  key: string;
  label: string;
  /** The module that unlocks it, or 'any' = included with every paid plan. */
  module: ModuleKey | 'any';
  paths: Array<string | RegExp>;
  /** Optional narrower rule once a path matched (e.g. only some methods or body values). */
  appliesTo?: (req: GateRequest) => boolean;
}

export interface GateRequest {
  method: string;
  path: string;
  body?: any;
}

/** File modules that stay usable on Free (profile photo, logo, employee ID docs, support tickets). */
const CORE_FILE_MODULES = ['avatar', 'companyLogo', 'identityDocument', 'supportTicketAttachment', 'formSubmissionFile'];

export const FEATURES: FeatureDef[] = [
  { key: 'globalSearch',       label: 'Global Search',          module: 'any', paths: ['/api/search'] },
  { key: 'roles',              label: 'Role-Based Access',      module: 'any', paths: ['/api/roles'] },
  { key: 'clients',            label: 'Client Management',      module: 'clients', paths: ['/api/clients'] },
  { key: 'catalog',            label: 'Product Catalogue',      module: 'finance', paths: ['/api/catalog'] },
  { key: 'quotations',         label: 'Quotations & E-Signature', module: 'finance', paths: ['/api/quotations'] },
  { key: 'invoicing',          label: 'Invoicing',              module: 'finance', paths: ['/api/invoices'] },
  {
    // Only NEW uploads are gated — existing files stay downloadable, and core
    // uploads (avatar, logo, employee ID documents) work on every plan.
    key: 'attachments', label: 'File Attachments', module: 'any',
    paths: ['/api/files/upload-url', '/api/comments/upload-url', /\/attachments\/upload-url$/, /\/documents\/upload-url$/],
    appliesTo: (req) => req.method === 'POST'
      && !(req.path === '/api/files/upload-url' && CORE_FILE_MODULES.includes(String(req.body?.module || ''))),
  },
  { key: 'leave',              label: 'Leave',                  module: 'hrms', paths: ['/api/leaves'] },
  { key: 'expenses',           label: 'Expense',                module: 'finance', paths: ['/api/expenses', '/api/expense-categories', '/api/expense-vendors', '/api/expense-policies'] },
  { key: 'employeeOnboarding', label: 'Employee Onboarding',    module: 'hrms', paths: ['/api/onboarding'] },
  {
    key: 'payroll', label: 'Payroll', module: 'hrms',
    paths: [
      '/api/payroll', '/api/salary-components', '/api/salary-structures', '/api/payslips', '/api/loans',
      '/api/tax-declarations', '/api/form16', '/api/reports/payroll', '/api/employee-salaries',
      '/api/salary-revisions', /^\/api\/employees\/[^/]+\/salary/,
    ],
  },
  { key: 'followUps',          label: 'Follow-up Manager',      module: 'crm', paths: [/\/follow-ups(\/|$)/] },
  { key: 'importExport',       label: 'Import / Export',        module: 'any', paths: [/\/(export|import|bulk-import)(\/|$)/] },
];

export const FEATURE_KEYS = FEATURES.map((f) => f.key);

export interface PlanLimitsDoc {
  seats: number | null;            // null = unlimited · paid plans: the seats BOUGHT (Subscription.seats) win
  storageBytes: number | null;
  emailCredits: number | null;     // per month
  whatsappCredits: number | null;  // per month (enforced once the module exists)
  aiCredits: number | null;        // per month (enforced once the module exists)
  maxProjects: number | null;
  maxActiveTasks: number | null;
  maxDealPipelines: number | null;
  maxForms: number | null;         // per form type (website / appointment / popup / QR)
  timeTracking: boolean;
  exportEnabled: boolean;
}

export interface PlanPriceSeed {
  currency: BillingCurrency;
  monthlyMinor: number;            // GST-exclusive tier price per month, paise / cents
}

export interface PlanSeed {
  code: PlanTier;
  name: string;
  sortOrder: number;
  isPublic: boolean;
  trialDays: number;
  limits: PlanLimitsDoc;
  features: string[];
  prices: PlanPriceSeed[];
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

const ALL_FEATURES = [...FEATURE_KEYS];

// Usage-tier monthly prices (flat per workspace, on top of seats + modules) are NOT seeded:
// the v2 prices included seats and don't apply any more. The SuperAdmin sets them with
// PUT /api/superadmin/billing/plans/:code/prices; until then only the Base tier (always ₹0)
// is on sale.
// Paid tiers carry seats: null — the seats a customer buys are on the subscription.
export const PLAN_SEEDS: PlanSeed[] = [
  {
    code: 'free', name: 'Free Forever', sortOrder: 0, isPublic: true, trialDays: 0,
    limits: {
      seats: 1, storageBytes: 500 * MB, emailCredits: 500, whatsappCredits: 500, aiCredits: 500,
      maxProjects: 1, maxActiveTasks: 100, maxDealPipelines: 10, maxForms: 1,
      timeTracking: false, exportEnabled: false,
    },
    features: [],
    prices: [],
  },
  {
    // Included with every paid plan at ₹0. The SuperAdmin edits its credits / storage.
    code: 'base', name: 'Base', sortOrder: 1, isPublic: true, trialDays: 30,
    limits: {
      seats: null, storageBytes: 1 * GB, emailCredits: 1000, whatsappCredits: 1000, aiCredits: 1000,
      maxProjects: null, maxActiveTasks: null, maxDealPipelines: null, maxForms: null,
      timeTracking: true, exportEnabled: true,
    },
    features: ALL_FEATURES,
    prices: [],
  },
  {
    code: 'starter', name: 'Starter', sortOrder: 2, isPublic: true, trialDays: 30,
    limits: {
      seats: null, storageBytes: 2 * GB, emailCredits: 2500, whatsappCredits: 2500, aiCredits: 2500,
      maxProjects: null, maxActiveTasks: null, maxDealPipelines: null, maxForms: null,
      timeTracking: true, exportEnabled: true,
    },
    features: ALL_FEATURES,
    prices: [],   // v3 usage-tier price — set by the SuperAdmin
  },
  {
    code: 'growth', name: 'Growth', sortOrder: 3, isPublic: true, trialDays: 30,
    limits: {
      seats: null, storageBytes: 10 * GB, emailCredits: 10_000, whatsappCredits: 10_000, aiCredits: 10_000,
      maxProjects: null, maxActiveTasks: null, maxDealPipelines: null, maxForms: null,
      timeTracking: true, exportEnabled: true,
    },
    features: ALL_FEATURES,
    prices: [],   // v3 usage-tier price — set by the SuperAdmin
  },
  {
    code: 'business', name: 'Business', sortOrder: 4, isPublic: true, trialDays: 30,
    limits: {
      seats: null, storageBytes: 50 * GB, emailCredits: 25_000, whatsappCredits: 25_000, aiCredits: 25_000,
      maxProjects: null, maxActiveTasks: null, maxDealPipelines: null, maxForms: null,
      timeTracking: true, exportEnabled: true,
    },
    features: ALL_FEATURES,
    prices: [],   // v3 usage-tier price — set by the SuperAdmin
  },
  {
    // Custom per customer — limits come from Subscription.customLimits.
    code: 'enterprise', name: 'Enterprise', sortOrder: 5, isPublic: false, trialDays: 0,
    limits: {
      seats: null, storageBytes: null, emailCredits: null, whatsappCredits: null, aiCredits: null,
      maxProjects: null, maxActiveTasks: null, maxDealPipelines: null, maxForms: null,
      timeTracking: true, exportEnabled: true,
    },
    features: ALL_FEATURES,
    prices: [],
  },
];

export const FREE_PLAN_SEED = PLAN_SEEDS[0];

export function isPlanTier(v: unknown): v is PlanTier {
  return typeof v === 'string' && TIER_CODE_RE.test(v);
}

export function isBillingInterval(v: unknown): v is BillingInterval {
  return typeof v === 'string' && (BILLING_INTERVALS as readonly string[]).includes(v);
}

/** Which feature (if any) gates this request. First match wins. */
export function featureFor(req: GateRequest): FeatureDef | null {
  const path = req.path.toLowerCase();
  for (const f of FEATURES) {
    const hit = f.paths.some((p) => typeof p === 'string'
      ? path === p || path.startsWith(p + '/') || path.startsWith(p + '?')
      : p.test(path));
    if (hit && (!f.appliesTo || f.appliesTo(req))) return f;
  }
  return null;
}

/** Path-only form (GET semantics) — kept for tests and simple callers. */
export function featureForPath(path: string, method = 'GET', body?: any): FeatureDef | null {
  return featureFor({ method, path, body });
}
