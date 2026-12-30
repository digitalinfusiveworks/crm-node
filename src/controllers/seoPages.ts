import { Request, Response } from 'express';
import mongoose from 'mongoose';
import SeoPage from '../models/SeoPage';
import SeoAuditRun from '../models/SeoAuditRun';
import SeoCheckResult from '../models/SeoCheckResult';
import SeoIssue from '../models/SeoIssue';
import { AUDIT_MODES, CATEGORIES, CATEGORY_LABELS, CHECK_STATUSES, OPEN_ISSUE_STATUSES, PAGE_TYPES, PAGE_TYPE_LABELS } from '../services/seo/constants';
import { getActor } from '../services/seo/access';
import { logActivity } from '../services/seo/activity';
import { buildPageFilter, PAGE_SORTS, paging } from '../services/seo/queries';
import { resolvePageByPath, sanitizeStaticPages, syncContentPages, syncStaticPages } from '../services/seo/pages';
import { enqueueAudits } from '../services/seo/queue';
import { detailsRemovedMessage, keepDetailedRuns } from '../services/seo/retention';
import { reportDownloadUrl, reportFileName, REPORT_URL_TTL_SECONDS, storeRunReport } from '../services/seo/reportStore';
import { s3Configured } from '../services/s3Service';
import { buildOverview, compareRuns } from '../services/seo/reports';
import { ensureDefaultTemplate } from '../services/seo/templates';
import { getSettings, resolveBaseUrl } from '../services/seo/settings';
import { cleanQueryString } from '../services/blogRules';
import { badRequest, handle, isId, notFound, text } from './seoCommon';

const pageRow = (p: any) => ({
  id: String(p._id), path: p.path, title: p.title, category: p.category, source: p.source, pageType: p.pageType, pageTypeLabel: PAGE_TYPE_LABELS[p.pageType as keyof typeof PAGE_TYPE_LABELS],
  pageTypeConfirmed: !!p.pageTypeConfirmed, targetKeyword: p.targetKeyword || '', secondaryKeywords: p.secondaryKeywords || [], seoAuditEnabled: p.seoAuditEnabled, isActive: p.isActive,
  score: p.latestSeoScore ?? null, lastAuditedAt: p.lastAuditedAt || null, auditStatus: p.auditStatus, summary: p.latestSummary || null,
  openIssues: p.openIssueCount || 0, verifiedIssues: p.verifiedIssueCount || 0, totalIssues: p.totalIssueCount || 0, latestAuditRunId: p.latestAuditRunId ? String(p.latestAuditRunId) : null,
});

const runRow = (r: any) => ({
  id: String(r._id), pageId: String(r.publicPageId), url: r.url, finalUrl: r.finalUrl, trigger: r.triggerType, mode: r.auditMode, modeUsed: r.modeUsed || null, status: r.status,
  score: r.score ?? null, summary: r.summary || null, templateVersion: r.templateVersion ?? null, scoringPolicyVersion: r.scoringPolicyVersion ?? null,
  queuedAt: r.queuedAt, startedAt: r.startedAt || null, completedAt: r.completedAt || null, durationMs: r.durationMs ?? null,
  http: r.http || null, limitations: r.limitations || [], error: r.errorDetails || null, createdByName: r.createdByName || null,
  performance: r.performanceData ? { mobile: r.performanceData.mobile || null, desktop: r.performanceData.desktop || null, note: r.performanceData.note || null } : null,
  snapshot: r.snapshot || null, detailsPurged: !!r.detailsPurgedAt, reportStored: !!r.report?.key, reportAvailable: r.status === 'completed' && !r.detailsPurgedAt,
});

const resultRow = (r: any, issueKeys: Map<string, string>) => ({
  id: String(r._id), ruleId: r.ruleId ? String(r.ruleId) : null, ruleKey: r.ruleKey, name: r.name, category: r.category, categoryLabel: CATEGORY_LABELS[r.category as keyof typeof CATEGORY_LABELS],
  method: r.checkMethod, status: r.status, severity: r.severity, weight: r.weight, aliasOf: r.aliasOf || null, actual: r.actualValue ?? null, expected: r.expectedValue ?? null,
  finding: r.finding ?? null, recommendation: r.recommendation ?? null, evidence: r.evidence || null, evaluationMethod: r.evaluationMethod, limitations: r.limitations || null,
  checkedAt: r.checkedAt, issueId: r.issueId ? String(r.issueId) : null, issueKey: r.issueId ? issueKeys.get(String(r.issueId)) || null : null,
});

async function issueKeyMap(ids: Array<unknown>): Promise<Map<string, string>> {
  const valid = ids.filter(Boolean) as any[];
  if (!valid.length) return new Map();
  const rows = await SeoIssue.find({ _id: { $in: valid } }).select('key').lean();
  return new Map(rows.map((i: any) => [String(i._id), i.key]));
}

// GET /api/seo-audit/overview
export const overview = handle('overview', async (req, res) => { res.json(await buildOverview(req.query as any)); });

// GET /api/seo-audit/meta — vocabulary the screens need, plus the distinct page categories
export const meta = handle('meta', async (_req, res) => {
  const categories = await SeoPage.distinct('category', { isActive: true });
  const template = await ensureDefaultTemplate();
  res.json({
    pageTypes: PAGE_TYPES.map((v) => ({ value: v, label: PAGE_TYPE_LABELS[v] })),
    checkCategories: CATEGORIES.map((v) => ({ value: v, label: CATEGORY_LABELS[v] })),
    checkStatuses: CHECK_STATUSES, auditModes: AUDIT_MODES, pageCategories: categories.sort(), templateVersion: template.version,
  });
});

// GET /api/seo-audit/pages
export const listPages = handle('listPages', async (req, res) => {
  const q = req.query as Record<string, any>;
  const { page, limit, skip } = paging(q, 25, 200);
  const filter = { ...(await buildPageFilter(q)), seoAuditEnabled: true };
  const sort = PAGE_SORTS[String(q.sort)] || PAGE_SORTS.title;
  const [total, rows] = await Promise.all([SeoPage.countDocuments(filter), SeoPage.find(filter).sort(sort).skip(skip).limit(limit).lean()]);
  res.json({ total, page, limit, pages: rows.map(pageRow) });
});

// GET /api/seo-audit/pages/lookup — a light list for the Public Pages screen (path → score, issues)
export const lookupPages = handle('lookupPages', async (_req, res) => {
  const rows = await SeoPage.find({ isActive: true }).select('path latestSeoScore latestSummary openIssueCount lastAuditedAt auditStatus').limit(10000).lean();
  res.json({ pages: rows.map((p: any) => ({ id: String(p._id), path: p.path, score: p.latestSeoScore ?? null, failed: p.latestSummary?.failed ?? null, warnings: p.latestSummary?.warnings ?? null, openIssues: p.openIssueCount || 0, lastAuditedAt: p.lastAuditedAt || null, auditStatus: p.auditStatus })) });
});

// POST /api/seo-audit/pages/sync { pages: [{ path, title, category, kind }] }
export const syncPages = handle('syncPages', async (req, res) => {
  const { pages, rejected } = sanitizeStaticPages(req.body?.pages);
  const stat = await syncStaticPages(pages);
  const content = await syncContentPages();
  res.json({ static: stat, content, rejected: rejected.slice(0, 20) });
});

// POST /api/seo-audit/pages/resolve { path } — find (registering a live blog post / term if needed) the SEO page for an address
export const resolvePage = handle('resolvePage', async (req, res) => {
  const path = text(req.body?.path, 300);
  if (!path.startsWith('/')) return badRequest(res, 'Give the page path, starting with "/".');
  const page = await resolvePageByPath(path);
  if (!page) return notFound(res, 'That address is not a known public page, or the post is not published.');
  res.json({ page: pageRow(page) });
});

// GET /api/seo-audit/pages/:pageId
export const getPage = handle('getPage', async (req, res) => {
  const { pageId } = req.params;
  if (!isId(pageId)) return badRequest(res, 'Invalid page id.');
  const page = await SeoPage.findById(pageId).lean();
  if (!page) return notFound(res, 'Page not found.');
  const [latest, active, issues, template, settings] = await Promise.all([
    page.latestAuditRunId ? SeoAuditRun.findById(page.latestAuditRunId).lean() : null,
    SeoAuditRun.findOne({ publicPageId: pageId, status: { $in: ['queued', 'running'] } }).lean(),
    SeoIssue.find({ publicPageId: pageId }).sort({ number: -1 }).limit(200).lean(),
    ensureDefaultTemplate(),
    getSettings(),
  ]);
  const results = latest ? await SeoCheckResult.find({ auditRunId: latest._id }).sort({ category: 1, ruleKey: 1 }).lean() : [];
  const keys = new Map(issues.map((i: any) => [String(i._id), i.key]));
  res.json({
    page: pageRow(page),
    latestRun: latest ? runRow(latest) : null,
    activeRun: active ? runRow(active) : null,
    results: results.map((r) => resultRow(r, keys)),
    issues: issues.map((i: any) => ({ id: String(i._id), key: i.key, ruleKey: i.ruleKey, title: i.title, category: i.category, severity: i.severity, priority: i.priority, status: i.status, assignedTo: i.assignedTo ? String(i.assignedTo) : null, assignedToName: i.assignedToName || null, dueDate: i.dueDate || null, openStatus: (OPEN_ISSUE_STATUSES as string[]).includes(i.status) })),
    templateVersion: template.version,
    keepDetailedRuns: keepDetailedRuns(),
    websiteConfigured: !!resolveBaseUrl(settings),
  });
});

// PATCH /api/seo-audit/pages/:pageId { pageType, pageTypeConfirmed, targetKeyword, secondaryKeywords, seoAuditEnabled, notes }
export const updatePage = handle('updatePage', async (req, res) => {
  const { pageId } = req.params;
  if (!isId(pageId)) return badRequest(res, 'Invalid page id.');
  const b = req.body || {};
  const set: Record<string, any> = {};
  if ('pageType' in b) { if (!(PAGE_TYPES as readonly string[]).includes(b.pageType)) return badRequest(res, 'Unknown page type.'); set.pageType = b.pageType; set.pageTypeConfirmed = true; }
  if ('targetKeyword' in b) set.targetKeyword = text(b.targetKeyword, 120);
  if ('secondaryKeywords' in b) {
    if (!Array.isArray(b.secondaryKeywords)) return badRequest(res, 'Secondary keywords must be a list.');
    set.secondaryKeywords = [...new Set<string>(b.secondaryKeywords.map((k: unknown) => text(k, 120)).filter(Boolean))].slice(0, 20);
  }
  if ('seoAuditEnabled' in b) set.seoAuditEnabled = !!b.seoAuditEnabled;
  if ('notes' in b) set.notes = text(b.notes, 2000);
  if (!Object.keys(set).length) return badRequest(res, 'Nothing to update.');
  const page = await SeoPage.findByIdAndUpdate(pageId, { $set: set }, { returnDocument: 'after' });
  if (!page) return notFound(res, 'Page not found.');
  await logActivity(await getActor(req), { action: 'page.updated', entityType: 'page', entityId: pageId, publicPageId: pageId, summary: `Updated SEO settings for ${page.path}`, meta: { fields: Object.keys(set) } });
  res.json({ page: pageRow(page) });
});

// GET /api/seo-audit/pages/:pageId/audits
export const listAudits = handle('listAudits', async (req, res) => {
  const { pageId } = req.params;
  if (!isId(pageId)) return badRequest(res, 'Invalid page id.');
  const { page, limit, skip } = paging(req.query as any, 20, 100);
  // History lists the audits that still have their report (the last few). Audits whose details were removed are not
  // shown, and neither are failed or cancelled attempts older than the oldest audit that is shown.
  const kept: Record<string, any> = { publicPageId: pageId, detailsPurgedAt: { $exists: false } };
  const oldestKept = await SeoAuditRun.findOne({ ...kept, status: 'completed' }).sort({ createdAt: 1 }).select('createdAt').lean();
  const filter = oldestKept ? { ...kept, createdAt: { $gte: oldestKept.createdAt } } : kept;
  const [total, runs] = await Promise.all([SeoAuditRun.countDocuments(filter), SeoAuditRun.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-snapshot').lean()]);
  const openIssues = await SeoIssue.countDocuments({ publicPageId: pageId, status: { $in: OPEN_ISSUE_STATUSES } });
  res.json({ total, page, limit, openIssues, keepDetailedRuns: keepDetailedRuns(), runs: runs.map(runRow) });
});

// POST /api/seo-audit/pages/:pageId/audits { mode }   (also used by /re-audit)
export function startAudit(trigger: 'manual') {
  return handle('startAudit', async (req, res) => {
    const { pageId } = req.params;
    if (!isId(pageId)) return badRequest(res, 'Invalid page id.');
    const mode = req.body?.mode === 'rendered' ? 'rendered' : 'html';
    const actor = await getActor(req);
    const out = await enqueueAudits({ pageIds: [pageId], mode, trigger, type: 'single', scopeLabel: 'Single page audit', requestedBy: actor.id, requestedByName: actor.name });
    if (!out.queued.length) {
      const why = out.skipped[0];
      const status = why?.runId ? 409 : 400;
      return void res.status(status).json({ message: why?.reason || 'The audit could not be started.', runId: why?.runId });
    }
    await logActivity(actor, { action: 'audit.started', entityType: 'audit', entityId: out.queued[0].runId, publicPageId: pageId, summary: `Started a ${mode} audit`, meta: { mode } });
    res.status(202).json({ runId: out.queued[0].runId, jobId: out.job ? String(out.job._id) : null });
  });
}

// GET /api/seo-audit/pages/:pageId/audits/:runId
export const getAudit = handle('getAudit', async (req, res) => {
  const { pageId, runId } = req.params;
  if (!isId(pageId) || !isId(runId)) return badRequest(res, 'Invalid id.');
  const run = await SeoAuditRun.findOne({ _id: runId, publicPageId: pageId }).lean();
  if (!run) return notFound(res, 'Audit not found.');
  res.json({ run: runRow(run) });
});

// GET /api/seo-audit/pages/:pageId/audits/:runId/results?category=&status=
export const getAuditResults = handle('getAuditResults', async (req, res) => {
  const { pageId, runId } = req.params;
  if (!isId(pageId) || !isId(runId)) return badRequest(res, 'Invalid id.');
  const run = await SeoAuditRun.findOne({ _id: runId, publicPageId: pageId }).select('detailsPurgedAt').lean();
  if (!run) return notFound(res, 'Audit not found.');
  if (run.detailsPurgedAt) return void res.json({ results: [], detailsPurged: true, message: detailsRemovedMessage() });
  const filter: Record<string, any> = { auditRunId: runId, publicPageId: pageId };
  const category = cleanQueryString(req.query.category); if (category && (CATEGORIES as readonly string[]).includes(category)) filter.category = category;
  const status = cleanQueryString(req.query.status); if (status && (CHECK_STATUSES as readonly string[]).includes(status)) filter.status = status;
  const rows = await SeoCheckResult.find(filter).sort({ category: 1, ruleKey: 1 }).lean();
  res.json({ results: rows.map((r) => resultRow(r, new Map())) });
});

// GET /api/seo-audit/pages/:pageId/audits/:runId/report-file?inline=1 — a short-lived link to the report PDF saved in S3.
// An audit that still has its results but no saved PDF yet (it ran before this existed) gets its PDF made now.
export const getAuditReportFile = handle('getAuditReportFile', async (req, res) => {
  const { pageId, runId } = req.params;
  if (!isId(pageId) || !isId(runId)) return badRequest(res, 'Invalid id.');
  const run = await SeoAuditRun.findOne({ _id: runId, publicPageId: pageId }).lean();
  if (!run) return notFound(res, 'Audit not found.');
  if (run.detailsPurgedAt) return void res.status(409).json({ message: detailsRemovedMessage() });
  if (run.status !== 'completed') return void res.status(404).json({ message: 'This audit did not finish, so there is no report.' });
  const page = await SeoPage.findById(pageId).select('path title').lean();
  let key = run.report?.key;
  if (!key) {
    if (!s3Configured()) return void res.status(503).json({ message: 'Report storage is not configured on this server, so reports cannot be saved or opened.' });
    const rows = await SeoCheckResult.find({ auditRunId: runId, publicPageId: pageId }).sort({ category: 1, ruleKey: 1 }).lean();
    if (!rows.length) return void res.status(404).json({ message: 'This audit has no results to put in a report.' });
    key = (await storeRunReport(run, { _id: pageId, path: page?.path, title: page?.title }, rows))?.key;
    if (!key) return void res.status(503).json({ message: 'The report could not be saved. Please try again.' });
  }
  const fileName = reportFileName(page?.path, run.completedAt, key.endsWith('.pdf') ? 'pdf' : 'json');
  const inline = String(req.query.inline || '') === '1';
  res.json({ url: await reportDownloadUrl(key, fileName, inline), fileName, expiresInSeconds: REPORT_URL_TTL_SECONDS });
});

// GET /api/seo-audit/pages/:pageId/compare?from=&to=
export const compareAudits = handle('compareAudits', async (req, res) => {
  const { pageId } = req.params;
  const from = String(req.query.from || ''); const to = String(req.query.to || '');
  if (!isId(pageId) || !isId(from) || !isId(to)) return badRequest(res, 'Choose two audits to compare.');
  const out = await compareRuns(pageId, from, to);
  if (!out) return notFound(res, 'One of the audits was not found for this page.');
  if ('detailsRemoved' in out) return void res.status(409).json({ message: detailsRemovedMessage() });
  res.json(out);
});

export { mongoose };
