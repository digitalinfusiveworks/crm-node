/**
 * Shared vocabulary for the SEO audit module. Everything that more than one file needs to agree on
 * (statuses, severities, weights, workflow transitions) lives here so the engine, the issue workflow,
 * the reports and the admin UI cannot drift apart.
 */

export const CHECK_STATUSES = ['pass', 'fail', 'warning', 'manual_review', 'not_applicable', 'not_checked'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Spec §8.2 — used for the weighted score and as each rule's default weight. */
export const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 5, high: 4, medium: 2, low: 1 };

export const PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const SEVERITY_PRIORITY: Record<Severity, Priority> = { critical: 'P1', high: 'P2', medium: 'P3', low: 'P4' };

export const CATEGORIES = ['technical', 'onpage', 'html', 'content', 'images', 'links', 'schema'] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_LABELS: Record<Category, string> = {
  technical: 'Technical SEO',
  onpage: 'On-Page SEO',
  html: 'HTML & Metadata',
  content: 'Content & Keywords',
  images: 'Images & Media',
  links: 'Internal & External Links',
  schema: 'Structured Data & Schema',
};

export const CHECK_METHODS = ['automated', 'manual'] as const;
export type CheckMethod = (typeof CHECK_METHODS)[number];

export const PAGE_TYPES = [
  'homepage', 'product', 'service', 'industry', 'feature', 'pricing', 'blog', 'glossary', 'category',
  'resource', 'faq', 'contact', 'campaign', 'legal', 'company', 'custom',
] as const;
export type PageType = (typeof PAGE_TYPES)[number];
export const PAGE_TYPE_LABELS: Record<PageType, string> = {
  homepage: 'Homepage', product: 'Product page', service: 'Service page', industry: 'Industry landing page',
  feature: 'Feature page', pricing: 'Pricing page', blog: 'Blog article', glossary: 'Glossary term',
  category: 'Category page', resource: 'Resource page', faq: 'FAQ page', contact: 'Contact page',
  campaign: 'Campaign landing page', legal: 'Legal page', company: 'Company page', custom: 'Custom page',
};

export const AUDIT_MODES = ['html', 'rendered'] as const;
export type AuditMode = (typeof AUDIT_MODES)[number];
export const TRIGGERS = ['manual', 'bulk', 'scheduled', 'verification'] as const;
export type Trigger = (typeof TRIGGERS)[number];
export const RUN_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const ACTIVE_RUN_STATUSES: RunStatus[] = ['queued', 'running'];

// ── Issue workflow (spec §10) ───────────────────────────────────────────────────────────────────
export const ISSUE_STATUSES = [
  'open', 'assigned', 'in_progress', 'ready_for_review', 'awaiting_verification',
  'verified', 'rejected', 'reopened', 'wont_fix',
] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
/** An issue in any of these is still "open" for the purposes of de-duplication and the dashboards. */
export const OPEN_ISSUE_STATUSES: IssueStatus[] = ['open', 'assigned', 'in_progress', 'ready_for_review', 'awaiting_verification', 'rejected', 'reopened'];
export const CLOSED_ISSUE_STATUSES: IssueStatus[] = ['verified', 'wont_fix'];

/** Who may perform a transition. 'developer' = the assignee (or anyone with seoAudit write); 'reviewer' = seoAudit update. */
export type Actor = 'developer' | 'reviewer';
export interface Transition { to: IssueStatus; by: Actor[] }

export const ISSUE_TRANSITIONS: Record<IssueStatus, Transition[]> = {
  open: [{ to: 'assigned', by: ['reviewer'] }, { to: 'wont_fix', by: ['reviewer'] }],
  assigned: [{ to: 'in_progress', by: ['developer', 'reviewer'] }, { to: 'open', by: ['reviewer'] }, { to: 'wont_fix', by: ['reviewer'] }],
  in_progress: [{ to: 'ready_for_review', by: ['developer', 'reviewer'] }, { to: 'wont_fix', by: ['reviewer'] }],
  ready_for_review: [
    { to: 'in_progress', by: ['reviewer'] }, { to: 'rejected', by: ['reviewer'] },
    { to: 'awaiting_verification', by: ['reviewer'] }, { to: 'verified', by: ['reviewer'] },
  ],
  awaiting_verification: [{ to: 'verified', by: ['reviewer'] }, { to: 'rejected', by: ['reviewer'] }, { to: 'in_progress', by: ['reviewer'] }],
  rejected: [{ to: 'in_progress', by: ['developer', 'reviewer'] }, { to: 'wont_fix', by: ['reviewer'] }],
  reopened: [{ to: 'in_progress', by: ['developer', 'reviewer'] }, { to: 'assigned', by: ['reviewer'] }, { to: 'wont_fix', by: ['reviewer'] }],
  verified: [{ to: 'reopened', by: ['reviewer'] }],
  wont_fix: [{ to: 'reopened', by: ['reviewer'] }],
};

export function canTransition(from: IssueStatus, to: IssueStatus, actor: Actor): boolean {
  return (ISSUE_TRANSITIONS[from] || []).some((t) => t.to === to && t.by.includes(actor));
}

export const JOB_STATUSES = ['queued', 'running', 'completed', 'completed_with_errors', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const JOB_ITEM_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled', 'skipped'] as const;
export type JobItemStatus = (typeof JOB_ITEM_STATUSES)[number];

export const MAX_ITEM_ATTEMPTS = 3;
/** A running job item untouched for this long belonged to a crashed worker; it is put back in the queue. */
export const STALE_ITEM_MS = 10 * 60 * 1000;
/** Bump when the scoring policy changes, so old runs are never compared to new ones silently. */
export const SCORING_POLICY_VERSION = 1;
/** A warning earns this share of its weight in the score (documented in the UI; pass = 1, fail = 0). */
export const WARNING_CREDIT = 0.5;

export const isObjectId = (v: unknown): boolean => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
