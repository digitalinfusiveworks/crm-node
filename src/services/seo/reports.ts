import mongoose from 'mongoose';
import SeoPage from '../../models/SeoPage';
import SeoIssue from '../../models/SeoIssue';
import SeoAuditRun from '../../models/SeoAuditRun';
import SeoAuditJob from '../../models/SeoAuditJob';
import SeoCheckResult from '../../models/SeoCheckResult';
import SeoVerificationLog from '../../models/SeoVerificationLog';
import { CATEGORY_LABELS, OPEN_ISSUE_STATUSES } from './constants';
import { buildIssueFilter, buildPageFilter } from './queries';
import { SeoActor } from './access';

const OPENISH_NO_REVIEW = OPEN_ISSUE_STATUSES.filter((s) => s !== 'ready_for_review' && s !== 'awaiting_verification');

/** Website-wide numbers for the SEO Audit Center (spec §3.2). Filters narrow both the pages and the issues counted. */
export async function buildOverview(q: Record<string, any>) {
  const pageFilter = await buildPageFilter(q);
  const [pageAgg, issueAgg, last, jobs] = await Promise.all([
    SeoPage.aggregate([
      { $match: { ...pageFilter, seoAuditEnabled: true } },
      { $group: { _id: null, total: { $sum: 1 }, audited: { $sum: { $cond: [{ $ifNull: ['$lastAuditedAt', false] }, 1, 0] } }, scoreSum: { $sum: { $ifNull: ['$latestSeoScore', 0] } }, scored: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$latestSeoScore', null] }, null] }, 1, 0] } }, failedAudits: { $sum: { $cond: [{ $eq: ['$auditStatus', 'failed'] }, 1, 0] } }, lastAudit: { $max: '$lastAuditedAt' } } },
    ]),
    (async () => {
      const ids = (await SeoPage.find({ ...pageFilter, seoAuditEnabled: true }).select('_id').lean()).map((p) => p._id);
      return SeoIssue.aggregate([
        { $match: { publicPageId: { $in: ids } } },
        { $group: { _id: { status: '$status', severity: '$severity' }, n: { $sum: 1 } } },
      ]);
    })(),
    SeoPage.findOne({ ...pageFilter, lastAuditedAt: { $exists: true } }).sort({ lastAuditedAt: -1 }).select('title path lastAuditedAt').lean(),
    SeoAuditJob.aggregate([{ $match: { status: { $in: ['queued', 'running'] } } }, { $count: 'n' }]),
  ]);
  const p = pageAgg[0] || { total: 0, audited: 0, scoreSum: 0, scored: 0, failedAudits: 0 };
  const sev = { critical: 0, high: 0, medium: 0, low: 0 } as Record<string, number>;
  const status: Record<string, number> = {};
  let open = 0;
  for (const r of issueAgg) {
    status[r._id.status] = (status[r._id.status] || 0) + r.n;
    if ((OPEN_ISSUE_STATUSES as string[]).includes(r._id.status)) { open += r.n; sev[r._id.severity] = (sev[r._id.severity] || 0) + r.n; }
  }
  return {
    pages: { total: p.total, audited: p.audited, notAudited: p.total - p.audited, failedAudits: p.failedAudits, averageScore: p.scored ? Math.round(p.scoreSum / p.scored) : null },
    issues: {
      open, critical: sev.critical, high: sev.high, medium: sev.medium, low: sev.low,
      inProgress: status.in_progress || 0, readyForReview: (status.ready_for_review || 0) + (status.awaiting_verification || 0),
      verified: status.verified || 0, byStatus: status,
    },
    lastActivity: last ? { at: (last as any).lastAuditedAt, page: (last as any).title, path: (last as any).path } : null,
    activeJobs: jobs[0]?.n || 0,
  };
}

/** The website-level report (spec §14). */
export async function buildWebsiteReport(q: Record<string, any>) {
  const overview = await buildOverview(q);
  const pageFilter = await buildPageFilter(q);
  const pageIds = (await SeoPage.find({ ...pageFilter, seoAuditEnabled: true }).select('_id').lean()).map((p) => p._id);
  const issueMatch = { publicPageId: { $in: pageIds } };
  const now = new Date();

  const [byCategory, bySeverity, workload, recurring, attention, pageTypes] = await Promise.all([
    SeoIssue.aggregate([{ $match: issueMatch }, { $group: { _id: '$category', total: { $sum: 1 }, open: { $sum: { $cond: [{ $in: ['$status', OPEN_ISSUE_STATUSES] }, 1, 0] } }, verified: { $sum: { $cond: [{ $eq: ['$status', 'verified'] }, 1, 0] } } } }]),
    SeoIssue.aggregate([{ $match: { ...issueMatch, status: { $in: OPEN_ISSUE_STATUSES } } }, { $group: { _id: '$severity', n: { $sum: 1 } } }]),
    SeoIssue.aggregate([
      { $match: { ...issueMatch, assignedTo: { $exists: true } } },
      { $group: { _id: '$assignedTo', name: { $last: '$assignedToName' }, assigned: { $sum: 1 }, open: { $sum: { $cond: [{ $in: ['$status', OPEN_ISSUE_STATUSES] }, 1, 0] } }, inProgress: { $sum: { $cond: [{ $eq: ['$status', 'in_progress'] }, 1, 0] } }, readyForReview: { $sum: { $cond: [{ $in: ['$status', ['ready_for_review', 'awaiting_verification']] }, 1, 0] } }, verified: { $sum: { $cond: [{ $eq: ['$status', 'verified'] }, 1, 0] } }, overdue: { $sum: { $cond: [{ $and: [{ $in: ['$status', OPENISH_NO_REVIEW] }, { $lt: ['$dueDate', now] }] }, 1, 0] } } } },
      { $sort: { open: -1 } },
    ]),
    SeoIssue.find({ ...issueMatch, recurrenceCount: { $gt: 0 } }).sort({ recurrenceCount: -1 }).limit(20).select('key title publicPageId recurrenceCount status').lean(),
    SeoPage.find({ ...pageFilter, seoAuditEnabled: true, lastAuditedAt: { $exists: true } }).sort({ latestSeoScore: 1, openIssueCount: -1 }).limit(20).select('title path latestSeoScore openIssueCount pageType').lean(),
    SeoPage.aggregate([{ $match: { ...pageFilter, seoAuditEnabled: true } }, { $group: { _id: '$pageType', pages: { $sum: 1 }, avg: { $avg: '$latestSeoScore' } } }, { $sort: { pages: -1 } }]),
  ]);

  const totalIssues = overview.issues.open + overview.issues.verified;
  const pagesById = new Map((await SeoPage.find({ _id: { $in: (recurring as any[]).map((r) => r.publicPageId) } }).select('title path').lean()).map((p) => [String(p._id), p]));
  return {
    generatedAt: now.toISOString(),
    overview,
    categoryIssues: byCategory.map((c) => ({ category: c._id, label: CATEGORY_LABELS[c._id as keyof typeof CATEGORY_LABELS] || c._id, total: c.total, open: c.open, verified: c.verified })),
    severityDistribution: bySeverity.reduce((o: Record<string, number>, r) => ({ ...o, [r._id]: r.n }), {}),
    developerWorkload: workload.map((w) => ({ id: String(w._id), name: w.name || 'Unknown', assigned: w.assigned, open: w.open, inProgress: w.inProgress, readyForReview: w.readyForReview, verified: w.verified, overdue: w.overdue })),
    fixCompletionRate: totalIssues ? Math.round((overview.issues.verified / totalIssues) * 100) : null,
    recurringIssues: (recurring as any[]).map((r) => ({ key: r.key, title: r.title, count: r.recurrenceCount, status: r.status, pageId: String(r.publicPageId), page: (pagesById.get(String(r.publicPageId)) as any)?.title, path: (pagesById.get(String(r.publicPageId)) as any)?.path })),
    pagesNeedingAttention: (attention as any[]).map((p) => ({ id: String(p._id), title: p.title, path: p.path, score: p.latestSeoScore, openIssues: p.openIssueCount, pageType: p.pageType })),
    pageTypes: pageTypes.map((t) => ({ pageType: t._id, pages: t.pages, averageScore: t.avg === null || t.avg === undefined ? null : Math.round(t.avg) })),
  };
}

const statusRank: Record<string, number> = { pass: 0, not_applicable: 1, not_checked: 1, manual_review: 2, warning: 3, fail: 4 };

/** Compare two audit runs of one page (spec §13): what is new, what was fixed, what keeps failing, and what changed in the page itself. */
export async function compareRuns(pageId: string, fromId: string, toId: string) {
  const [from, to] = await Promise.all([SeoAuditRun.findOne({ _id: fromId, publicPageId: pageId }).lean(), SeoAuditRun.findOne({ _id: toId, publicPageId: pageId }).lean()]);
  if (!from || !to) return null;
  if (from.detailsPurgedAt || to.detailsPurgedAt) return { detailsRemoved: true as const };
  const [a, b] = await Promise.all([SeoCheckResult.find({ auditRunId: from._id }).lean(), SeoCheckResult.find({ auditRunId: to._id }).lean()]);
  const before = new Map(a.map((r) => [r.ruleKey, r]));
  const after = new Map(b.map((r) => [r.ruleKey, r]));
  const bad = (s?: string) => s === 'fail' || s === 'warning';
  const row = (r: any, prev?: any) => ({ ruleKey: r.ruleKey, name: r.name, category: r.category, severity: r.severity, from: prev?.status, to: r.status, actual: r.actualValue, finding: r.finding });

  const newIssues: any[] = []; const resolved: any[] = []; const recurring: any[] = []; const changed: any[] = [];
  for (const [key, r] of after) {
    const p = before.get(key);
    if (bad(r.status) && !bad(p?.status)) newIssues.push(row(r, p));
    else if (bad(r.status) && bad(p?.status)) recurring.push(row(r, p));
    else if (!bad(r.status) && bad(p?.status)) resolved.push(row(r, p));
    else if (p && p.status !== r.status && (statusRank[p.status] ?? 0) !== (statusRank[r.status] ?? 0)) changed.push(row(r, p));
  }
  const metaKeys = ['title', 'metaDescription', 'canonical', 'robots', 'h1', 'lang', 'wordCount', 'statusCode'] as const;
  const fs: any = from.snapshot || {}; const ts: any = to.snapshot || {};
  const metadataChanges = metaKeys.filter((k) => fs[k] !== ts[k]).map((k) => ({ field: k, from: fs[k] ?? null, to: ts[k] ?? null }));
  const perf = (r: any, s: 'mobile' | 'desktop') => r.performanceData?.[s];
  const performanceChanges = (['mobile', 'desktop'] as const).map((s) => ({
    strategy: s,
    score: { from: perf(from, s)?.score ?? null, to: perf(to, s)?.score ?? null },
    lcpMs: { from: perf(from, s)?.lab?.lcpMs ?? null, to: perf(to, s)?.lab?.lcpMs ?? null },
    cls: { from: perf(from, s)?.lab?.cls ?? null, to: perf(to, s)?.lab?.cls ?? null },
  }));
  return {
    from: { id: String(from._id), at: from.completedAt || from.createdAt, score: from.score, templateVersion: from.templateVersion, scoringPolicyVersion: from.scoringPolicyVersion, mode: from.modeUsed || from.auditMode },
    to: { id: String(to._id), at: to.completedAt || to.createdAt, score: to.score, templateVersion: to.templateVersion, scoringPolicyVersion: to.scoringPolicyVersion, mode: to.modeUsed || to.auditMode },
    scoreChange: from.score !== null && to.score !== null && from.score !== undefined && to.score !== undefined ? to.score - from.score : null,
    // Scores from different checklists or scoring rules are not like-for-like — the UI says so.
    comparable: from.templateVersion === to.templateVersion && from.scoringPolicyVersion === to.scoringPolicyVersion,
    templateChanged: from.templateVersion !== to.templateVersion,
    newIssues, resolved, recurring, changed, metadataChanges, performanceChanges,
    canonicalChanged: fs.canonical !== ts.canonical, robotsChanged: fs.robots !== ts.robots,
  };
}

// ── CSV ─────────────────────────────────────────────────────────────────────────────────────────
// A cell starting with = + - @ would be run as a formula by Excel/Sheets; a leading apostrophe defuses it.
export const csvCell = (v: unknown): string => {
  const text = v === undefined || v === null ? '' : v instanceof Date ? v.toISOString() : String(v);
  const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${guarded.replace(/"/g, '""')}"`;
};
export const toCsv = (rows: unknown[][]): string => rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
const MAX_EXPORT = 50_000;

export type ExportType = 'pages' | 'checks' | 'issues' | 'verification' | 'audits';
export const EXPORT_TYPES: ExportType[] = ['pages', 'checks', 'issues', 'verification', 'audits'];

/** CSV for one of the five exports, built from the same filters (and the same permission limits) as the screens. */
export async function buildExport(type: ExportType, q: Record<string, any>, actor: SeoActor): Promise<{ filename: string; csv: string; rows: number }> {
  const stamp = new Date().toISOString().slice(0, 10);
  const id = (v: any) => (v ? String(v) : '');

  if (type === 'pages') {
    const pages = await SeoPage.find({ ...(await buildPageFilter(q)), seoAuditEnabled: true }).sort({ title: 1 }).limit(MAX_EXPORT).lean();
    const rows: unknown[][] = [['Page', 'Path', 'Category', 'Page type', 'Source', 'SEO score', 'Checks passed', 'Checks failed', 'Warnings', 'Manual reviews', 'Open issues', 'Verified issues', 'Last audited', 'Audit status']];
    for (const p of pages as any[]) rows.push([p.title, p.path, p.category, p.pageType, p.source, p.latestSeoScore ?? 'Not audited', p.latestSummary?.passed ?? '', p.latestSummary?.failed ?? '', p.latestSummary?.warnings ?? '', p.latestSummary?.manualReviews ?? '', p.openIssueCount, p.verifiedIssueCount, p.lastAuditedAt, p.auditStatus]);
    return { filename: `seo-pages-${stamp}.csv`, csv: toCsv(rows), rows: rows.length - 1 };
  }

  if (type === 'checks') {
    const pageId = q.pageId && mongoose.Types.ObjectId.isValid(String(q.pageId)) ? String(q.pageId) : undefined;
    let runFilter: Record<string, any>;
    if (q.runId && mongoose.Types.ObjectId.isValid(String(q.runId))) runFilter = { auditRunId: q.runId };
    else {
      const pages = await SeoPage.find({ ...(pageId ? { _id: pageId } : await buildPageFilter(q)), latestAuditRunId: { $exists: true } }).select('latestAuditRunId').limit(2000).lean();
      runFilter = { auditRunId: { $in: pages.map((p: any) => p.latestAuditRunId) } };
    }
    const status = typeof q.checkStatus === 'string' ? q.checkStatus : undefined;
    const checkFilter: Record<string, any> = { ...runFilter, ...(status ? { status } : {}), ...(pageId ? { publicPageId: pageId } : {}) };
    const results: any[] = await SeoCheckResult.find(checkFilter).sort({ publicPageId: 1, category: 1, ruleKey: 1 }).limit(MAX_EXPORT).lean();
    const pages = new Map((await SeoPage.find({ _id: { $in: [...new Set(results.map((r) => String(r.publicPageId)))] } }).select('title path').lean()).map((p) => [String(p._id), p]));
    const issueKeys = new Map((await SeoIssue.find({ _id: { $in: results.map((r) => r.issueId).filter(Boolean) } }).select('key').lean()).map((i: any) => [String(i._id), i.key]));
    const rows: unknown[][] = [['Page', 'Path', 'Check ID', 'Check', 'Category', 'Method', 'Status', 'Severity', 'Actual value', 'Expected', 'Finding', 'Recommended fix', 'Limitations', 'Evaluated', 'Issue']];
    for (const r of results as any[]) { const p: any = pages.get(String(r.publicPageId)) || {}; rows.push([p.title, p.path, r.ruleKey, r.name, CATEGORY_LABELS[r.category as keyof typeof CATEGORY_LABELS] || r.category, r.checkMethod, r.status, r.severity, r.actualValue, r.expectedValue, r.finding, r.recommendation, r.limitations, r.checkedAt, issueKeys.get(id(r.issueId))]); }
    return { filename: `seo-checks-${stamp}.csv`, csv: toCsv(rows), rows: rows.length - 1 };
  }

  if (type === 'issues') {
    const issues = await SeoIssue.find(buildIssueFilter(q, actor)).sort({ number: -1 }).limit(MAX_EXPORT).lean();
    const pages = new Map((await SeoPage.find({ _id: { $in: [...new Set(issues.map((i) => String(i.publicPageId)))] } }).select('title path').lean()).map((p) => [String(p._id), p]));
    const rows: unknown[][] = [['Issue', 'Page', 'Path', 'Check', 'Category', 'Severity', 'Priority', 'Status', 'Assigned to', 'Due', 'Created', 'Updated', 'Verified', 'Recurrences', 'Finding', 'Actual', 'Expected', 'Recommended fix']];
    for (const i of issues as any[]) { const p: any = pages.get(String(i.publicPageId)) || {}; rows.push([i.key, p.title, p.path, i.title, CATEGORY_LABELS[i.category as keyof typeof CATEGORY_LABELS] || i.category, i.severity, i.priority, i.status, i.assignedToName, i.dueDate, i.createdAt, i.updatedAt, i.verifiedAt, i.recurrenceCount, i.finding, i.actualValue, i.expectedValue, i.recommendedFix]); }
    return { filename: `seo-issues-${stamp}.csv`, csv: toCsv(rows), rows: rows.length - 1 };
  }

  if (type === 'verification') {
    const scope = buildIssueFilter(q, actor);
    const issueIds = await SeoIssue.find(scope).select('_id').limit(MAX_EXPORT).lean();
    const logs = await SeoVerificationLog.find({ issueId: { $in: issueIds.map((i) => i._id) } }).sort({ createdAt: -1 }).limit(MAX_EXPORT).lean();
    const issues = new Map((await SeoIssue.find({ _id: { $in: [...new Set(logs.map((l) => String(l.issueId)))] } }).select('key title').lean()).map((i: any) => [String(i._id), i]));
    const pages = new Map((await SeoPage.find({ _id: { $in: [...new Set(logs.map((l) => String(l.publicPageId)))] } }).select('title path').lean()).map((p) => [String(p._id), p]));
    const rows: unknown[][] = [['When', 'Issue', 'Check', 'Page', 'From', 'To', 'Result', 'Method', 'By', 'Value found', 'Notes']];
    for (const l of logs as any[]) { const i: any = issues.get(String(l.issueId)) || {}; const p: any = pages.get(String(l.publicPageId)) || {}; rows.push([l.createdAt, i.key, i.title, p.path, l.previousStatus, l.newStatus, l.verificationResult, l.method, l.verifiedByName, l.actualValue, l.notes]); }
    return { filename: `seo-verification-${stamp}.csv`, csv: toCsv(rows), rows: rows.length - 1 };
  }

  const pageId = q.pageId && mongoose.Types.ObjectId.isValid(String(q.pageId)) ? String(q.pageId) : undefined;
  const runs = await SeoAuditRun.find(pageId ? { publicPageId: pageId } : {}).sort({ createdAt: -1 }).limit(MAX_EXPORT).lean();
  const pages = new Map((await SeoPage.find({ _id: { $in: [...new Set(runs.map((r) => String(r.publicPageId)))] } }).select('title path').lean()).map((p) => [String(p._id), p]));
  const rows: unknown[][] = [['Started', 'Page', 'Path', 'Trigger', 'Mode', 'Checklist version', 'Status', 'SEO score', 'Passed', 'Failed', 'Warnings', 'Manual', 'Not checked', 'Seconds', 'Error']];
  for (const r of runs as any[]) { const p: any = pages.get(String(r.publicPageId)) || {}; rows.push([r.startedAt || r.queuedAt, p.title, p.path, r.triggerType, r.modeUsed || r.auditMode, r.templateVersion, r.status, r.score ?? '', r.summary?.passed, r.summary?.failed, r.summary?.warnings, r.summary?.manualReviews, r.summary?.notChecked, r.durationMs ? Math.round(r.durationMs / 1000) : '', r.errorDetails?.message]); }
  return { filename: `seo-audits-${stamp}.csv`, csv: toCsv(rows), rows: rows.length - 1 };
}
