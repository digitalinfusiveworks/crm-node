import mongoose from 'mongoose';
import SeoAuditJob from '../models/SeoAuditJob';
import SeoPage from '../models/SeoPage';
import SeoChecklistTemplate from '../models/SeoChecklistTemplate';
import SeoChecklistRule from '../models/SeoChecklistRule';
import SeoAuditSchedule from '../models/SeoAuditSchedule';
import SeoActivity from '../models/SeoActivity';
import SeoAuditRun from '../models/SeoAuditRun';
import { detailsRemovedMessage } from '../services/seo/retention';
import { CATEGORIES, CATEGORY_LABELS, CHECK_METHODS, PAGE_TYPES, SEVERITIES, SEVERITY_WEIGHT, Severity } from '../services/seo/constants';
import { getActor } from '../services/seo/access';
import { logActivity } from '../services/seo/activity';
import { cancelJob, enqueueAudits, pagesForScope, retryJob } from '../services/seo/queue';
import { computeNextRun, sanitizeSchedule } from '../services/seo/schedule';
import { auditHosts, clearSettingsCache, getSettings, resolveBaseUrl, sanitizeSettingsUpdate } from '../services/seo/settings';
import SeoSettings from '../models/SeoSettings';
import { bumpTemplateVersion, ensureDefaultTemplate, resetTemplateCache } from '../services/seo/templates';
import { allowPrivateHosts } from '../services/seo/ssrf';
import { safeFetch } from '../services/seo/safeFetch';
import { friendlyPagespeedError, pagespeedConfigured } from '../services/seo/pagespeed';
import { renderingAvailable } from '../services/seo/render';
import { EXPORT_TYPES, ExportType, buildExport, buildWebsiteReport } from '../services/seo/reports';
import { paging } from '../services/seo/queries';
import { RULE_BY_KEY } from '../services/seo/ruleCatalog';
import { badRequest, forbidden, handle, isId, notFound, text } from './seoCommon';

// ── bulk audits and the job queue ──────────────────────────────────────────────────────────────
const MAX_BULK = 2000;

const jobRow = (j: any) => {
  const c: Record<string, number> = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, skipped: 0 };
  for (const i of j.items || []) c[i.status] = (c[i.status] || 0) + 1;
  const total = (j.items || []).length;
  return {
    id: String(j._id), type: j.type, trigger: j.trigger, scope: j.scopeLabel, status: j.status, mode: j.mode, total, counts: c,
    progress: total ? Math.round(((c.done + c.failed + c.cancelled + c.skipped) / total) * 100) : 0,
    requestedByName: j.requestedByName || null, createdAt: j.createdAt, startedAt: j.startedAt || null, finishedAt: j.finishedAt || null,
  };
};

// POST /api/seo-audit/bulk { scope: 'all'|'category'|'pages', category?, pageIds?, mode? }
export const startBulk = handle('startBulk', async (req, res) => {
  const b = req.body || {};
  if (!['all', 'category', 'pages'].includes(b.scope)) return badRequest(res, 'Choose all pages, a category or specific pages.');
  if (b.scope === 'category' && !text(b.category, 80)) return badRequest(res, 'Choose a category.');
  if (b.scope === 'pages' && !(Array.isArray(b.pageIds) && b.pageIds.length && b.pageIds.every(isId))) return badRequest(res, 'Choose at least one page.');
  const ids = await pagesForScope({ scope: b.scope, category: text(b.category, 80), pageIds: b.pageIds });
  if (!ids.length) return badRequest(res, 'No auditable pages match that selection.');
  if (ids.length > MAX_BULK) return badRequest(res, `That is ${ids.length} pages; audit at most ${MAX_BULK} at a time.`);
  const actor = await getActor(req);
  const label = b.scope === 'all' ? 'All public pages' : b.scope === 'category' ? `Category: ${text(b.category, 80)}` : `${ids.length} selected page${ids.length === 1 ? '' : 's'}`;
  const out = await enqueueAudits({ pageIds: ids, mode: b.mode === 'rendered' ? 'rendered' : 'html', trigger: 'bulk', type: 'bulk', scopeLabel: label, requestedBy: actor.id, requestedByName: actor.name });
  if (!out.job) return void res.status(409).json({ message: out.skipped[0]?.reason || 'Nothing could be queued.', skipped: out.skipped.slice(0, 20) });
  await logActivity(actor, { action: 'audit.bulk_started', entityType: 'job', entityId: String(out.job._id), summary: `Started a bulk audit: ${label} (${out.queued.length} pages)`, meta: { queued: out.queued.length, skipped: out.skipped.length } });
  res.status(202).json({ jobId: String(out.job._id), queued: out.queued.length, skipped: out.skipped.slice(0, 50), skippedCount: out.skipped.length });
});

export const listJobs = handle('listJobs', async (req, res) => {
  const { page, limit, skip } = paging(req.query as any, 15, 50);
  const filter: Record<string, any> = {};
  const st = String(req.query.status || '');
  if (st === 'active') filter.status = { $in: ['queued', 'running'] };
  else if (st) filter.status = st;
  const [total, rows] = await Promise.all([SeoAuditJob.countDocuments(filter), SeoAuditJob.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean()]);
  res.json({ total, page, limit, jobs: rows.map(jobRow) });
});

export const getJob = handle('getJob', async (req, res) => {
  const { jobId } = req.params;
  if (!isId(jobId)) return badRequest(res, 'Invalid job id.');
  const job = await SeoAuditJob.findById(jobId).lean();
  if (!job) return notFound(res, 'Job not found.');
  const pages = new Map((await SeoPage.find({ _id: { $in: job.items.map((i) => i.publicPageId) } }).select('title path latestSeoScore').lean()).map((p: any) => [String(p._id), p]));
  res.json({
    job: jobRow(job),
    items: job.items.map((i: any) => ({ id: String(i._id), pageId: String(i.publicPageId), title: (pages.get(String(i.publicPageId)) as any)?.title, path: (pages.get(String(i.publicPageId)) as any)?.path, score: (pages.get(String(i.publicPageId)) as any)?.latestSeoScore ?? null, status: i.status, attempts: i.attempts, runId: i.runId ? String(i.runId) : null, error: i.error || null, finishedAt: i.finishedAt || null })),
  });
});

export const retryJobHandler = handle('retryJob', async (req, res) => {
  const { jobId } = req.params;
  if (!isId(jobId)) return badRequest(res, 'Invalid job id.');
  const out = await retryJob(jobId);
  if (!out.job) return notFound(res, 'Job not found.');
  if (!out.retried) return badRequest(res, 'Nothing to retry: no failed or cancelled pages (or they are already being audited).');
  await logActivity(await getActor(req), { action: 'job.retried', entityType: 'job', entityId: jobId, summary: `Retried ${out.retried} page(s)` });
  res.status(202).json({ retried: out.retried, skipped: out.skipped, job: jobRow(out.job) });
});

export const cancelJobHandler = handle('cancelJob', async (req, res) => {
  const { jobId } = req.params;
  if (!isId(jobId)) return badRequest(res, 'Invalid job id.');
  const job = await cancelJob(jobId);
  if (!job) return notFound(res, 'Job not found.');
  await logActivity(await getActor(req), { action: 'job.cancelled', entityType: 'job', entityId: jobId, summary: 'Cancelled queued audits' });
  res.json({ job: jobRow(job) });
});

// ── checklist templates and rules ──────────────────────────────────────────────────────────────
const ruleRow = (r: any) => ({
  id: String(r._id), templateId: String(r.templateId), key: r.ruleKey, name: r.name, category: r.category, categoryLabel: CATEGORY_LABELS[r.category as keyof typeof CATEGORY_LABELS],
  description: r.description, method: r.checkMethod, severity: r.severity, weight: r.weight, appliesTo: r.applicabilityConditions || [], config: r.evaluationConfiguration || {},
  expected: r.expectedValue, fix: r.recommendedFixTemplate, aliasOf: r.aliasOf || null, enabled: r.isEnabled, custom: r.isCustom, version: r.version,
  builtInDefaults: RULE_BY_KEY.get(r.ruleKey)?.config || null,
});
const templateRow = (t: any, ruleCount?: number, enabled?: number) => ({
  id: String(t._id), name: t.name, description: t.description || '', version: t.version, isActive: t.isActive, isDefault: t.isDefault, pageTypes: t.pageTypes || [], updatedAt: t.updatedAt,
  ...(ruleCount !== undefined ? { ruleCount, enabledRules: enabled } : {}),
});

export const listTemplates = handle('listTemplates', async (_req, res) => {
  await ensureDefaultTemplate();
  const [templates, counts] = await Promise.all([
    SeoChecklistTemplate.find().sort({ isDefault: -1, name: 1 }).lean(),
    SeoChecklistRule.aggregate([{ $group: { _id: '$templateId', n: { $sum: 1 }, enabled: { $sum: { $cond: ['$isEnabled', 1, 0] } } } }]),
  ]);
  const c = new Map(counts.map((x) => [String(x._id), x]));
  res.json({ templates: templates.map((t) => templateRow(t, c.get(String(t._id))?.n || 0, c.get(String(t._id))?.enabled || 0)) });
});

export const getTemplate = handle('getTemplate', async (req, res) => {
  const { templateId } = req.params;
  if (!isId(templateId)) return badRequest(res, 'Invalid template id.');
  const t = await SeoChecklistTemplate.findById(templateId).lean();
  if (!t) return notFound(res, 'Template not found.');
  const rules = await SeoChecklistRule.find({ templateId }).sort({ category: 1, ruleKey: 1 }).lean();
  res.json({ template: templateRow(t, rules.length, rules.filter((r) => r.isEnabled).length), rules: rules.map(ruleRow) });
});

// POST /api/seo-audit/templates { name, description?, pageTypes?, cloneFrom? }
export const createTemplate = handle('createTemplate', async (req, res) => {
  const b = req.body || {};
  const name = text(b.name, 120);
  if (!name) return badRequest(res, 'Give the template a name.');
  const pageTypes = Array.isArray(b.pageTypes) ? b.pageTypes.filter((p: unknown) => (PAGE_TYPES as readonly string[]).includes(p as string)) : [];
  const source = isId(b.cloneFrom) ? await SeoChecklistTemplate.findById(b.cloneFrom) : await ensureDefaultTemplate();
  if (!source) return notFound(res, 'The template to copy was not found.');
  const actor = await getActor(req);
  const t = await SeoChecklistTemplate.create({ name, description: text(b.description, 1000), pageTypes, isActive: true, isDefault: false, version: 1, catalogVersion: source.catalogVersion, createdBy: actor.id, updatedBy: actor.id });
  const rules = await SeoChecklistRule.find({ templateId: source._id }).lean();
  if (rules.length) await SeoChecklistRule.insertMany(rules.map(({ _id, createdAt, updatedAt, ...r }: any) => ({ ...r, templateId: t._id, version: 1 })));
  await logActivity(actor, { action: 'template.created', entityType: 'template', entityId: String(t._id), summary: `Created checklist template "${name}"` });
  res.status(201).json({ template: templateRow(t, rules.length, rules.filter((r) => r.isEnabled).length) });
});

export const updateTemplate = handle('updateTemplate', async (req, res) => {
  const { templateId } = req.params;
  if (!isId(templateId)) return badRequest(res, 'Invalid template id.');
  const t = await SeoChecklistTemplate.findById(templateId);
  if (!t) return notFound(res, 'Template not found.');
  const b = req.body || {};
  const actor = await getActor(req);
  if ('name' in b) { const n = text(b.name, 120); if (!n) return badRequest(res, 'Give the template a name.'); t.name = n; }
  if ('description' in b) t.description = text(b.description, 1000);
  if ('pageTypes' in b) { if (!Array.isArray(b.pageTypes)) return badRequest(res, 'Page types must be a list.'); t.pageTypes = b.pageTypes.filter((p: unknown) => (PAGE_TYPES as readonly string[]).includes(p as string)); }
  if ('isActive' in b) { if (!b.isActive && t.isDefault) return badRequest(res, 'The default template cannot be switched off. Make another template the default first.'); t.isActive = !!b.isActive; }
  if (b.isDefault === true && !t.isDefault) { await SeoChecklistTemplate.updateMany({ isDefault: true }, { $set: { isDefault: false } }); t.isDefault = true; t.isActive = true; }
  else if (b.isDefault === false && t.isDefault) return badRequest(res, 'Choose another template as the default instead.');
  t.updatedBy = new mongoose.Types.ObjectId(actor.id);
  t.version += 1;
  await t.save();
  resetTemplateCache();
  await logActivity(actor, { action: 'template.updated', entityType: 'template', entityId: templateId, summary: `Updated checklist template "${t.name}" (now version ${t.version})` });
  res.json({ template: templateRow(t) });
});

const PRIMITIVE = (v: unknown) => ['string', 'number', 'boolean'].includes(typeof v);
function cleanConfig(input: any): Record<string, any> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(input).slice(0, 20)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k) || !PRIMITIVE(v)) return null;
    out[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  return out;
}
const OPS = ['exists', 'absent', 'count_gte', 'count_lte', 'text_contains'];

export const listRules = handle('listRules', async (req, res) => {
  const filter: Record<string, any> = {};
  if (isId(String(req.query.templateId || ''))) filter.templateId = req.query.templateId;
  else filter.templateId = (await ensureDefaultTemplate())._id;
  const cat = String(req.query.category || ''); if ((CATEGORIES as readonly string[]).includes(cat)) filter.category = cat;
  const rules = await SeoChecklistRule.find(filter).sort({ category: 1, ruleKey: 1 }).lean();
  res.json({ rules: rules.map(ruleRow) });
});

// POST /api/seo-audit/rules — add a custom check (a manual checklist item, or a simple selector check)
export const createRule = handle('createRule', async (req, res) => {
  const b = req.body || {};
  const templateId = isId(b.templateId) ? b.templateId : String((await ensureDefaultTemplate())._id);
  const t = await SeoChecklistTemplate.findById(templateId);
  if (!t) return notFound(res, 'Template not found.');
  const name = text(b.name, 160);
  if (!name) return badRequest(res, 'Give the check a name.');
  if (!(CATEGORIES as readonly string[]).includes(b.category)) return badRequest(res, 'Choose a category.');
  const method = (CHECK_METHODS as readonly string[]).includes(b.method) ? b.method : 'manual';
  const severity: Severity = (SEVERITIES as readonly string[]).includes(b.severity) ? b.severity : 'medium';
  let config: Record<string, any> = {};
  if (method === 'automated') {
    config = cleanConfig(b.config) || {};
    if (!text(config.selector, 200)) return badRequest(res, 'An automated custom check needs a CSS selector.');
    if (config.op && !OPS.includes(String(config.op))) return badRequest(res, `Operation must be one of: ${OPS.join(', ')}.`);
  }
  const applies = Array.isArray(b.appliesTo) ? b.appliesTo.filter((p: unknown) => (PAGE_TYPES as readonly string[]).includes(p as string)) : [];
  const weight = Number.isFinite(Number(b.weight)) ? Math.min(20, Math.max(0, Number(b.weight))) : SEVERITY_WEIGHT[severity];
  const key = `custom.${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'check'}-${Math.random().toString(36).slice(2, 6)}`;
  const rule = await SeoChecklistRule.create({ templateId, ruleKey: key, name, category: b.category, description: text(b.description, 2000), checkMethod: method, severity, weight, applicabilityConditions: applies, evaluationConfiguration: config, expectedValue: text(b.expected, 500), recommendedFixTemplate: text(b.fix, 2000), isEnabled: true, isCustom: true, version: 1 });
  const version = await bumpTemplateVersion(templateId, (await getActor(req)).id);
  await logActivity(await getActor(req), { action: 'rule.created', entityType: 'rule', entityId: String(rule._id), summary: `Added custom check "${name}" (checklist version ${version})` });
  res.status(201).json({ rule: ruleRow(rule), templateVersion: version });
});

export const updateRule = handle('updateRule', async (req, res) => {
  const { ruleId } = req.params;
  if (!isId(ruleId)) return badRequest(res, 'Invalid rule id.');
  const r = await SeoChecklistRule.findById(ruleId);
  if (!r) return notFound(res, 'Rule not found.');
  const b = req.body || {};
  const before = { severity: r.severity, weight: r.weight, enabled: r.isEnabled, name: r.name };
  if ('name' in b) { const n = text(b.name, 160); if (!n) return badRequest(res, 'The name cannot be empty.'); r.name = n; }
  if ('description' in b) r.description = text(b.description, 2000);
  if ('expected' in b) r.expectedValue = text(b.expected, 500);
  if ('fix' in b) r.recommendedFixTemplate = text(b.fix, 2000);
  if ('isEnabled' in b) r.isEnabled = !!b.isEnabled;
  if ('severity' in b) {
    if (!(SEVERITIES as readonly string[]).includes(b.severity)) return badRequest(res, 'Unknown severity.');
    // If the weight was still the old severity's default and no weight was given, follow the new severity.
    if (!('weight' in b) && r.weight === SEVERITY_WEIGHT[r.severity as Severity]) r.weight = SEVERITY_WEIGHT[b.severity as Severity];
    r.severity = b.severity;
  }
  if ('weight' in b) { const w = Number(b.weight); if (!Number.isFinite(w) || w < 0 || w > 20) return badRequest(res, 'Weight must be between 0 and 20.'); r.weight = w; }
  if ('appliesTo' in b) { if (!Array.isArray(b.appliesTo)) return badRequest(res, 'appliesTo must be a list.'); r.applicabilityConditions = b.appliesTo.filter((p: unknown) => (PAGE_TYPES as readonly string[]).includes(p as string)); }
  if ('config' in b) {
    const cfg = cleanConfig(b.config);
    if (!cfg) return badRequest(res, 'Configuration must be simple name/value pairs.');
    if (r.isCustom && r.checkMethod === 'automated' && cfg.op && !OPS.includes(String(cfg.op))) return badRequest(res, `Operation must be one of: ${OPS.join(', ')}.`);
    r.evaluationConfiguration = cfg;
  }
  if (r.isCustom && 'method' in b) { if (!(CHECK_METHODS as readonly string[]).includes(b.method)) return badRequest(res, 'Unknown method.'); r.checkMethod = b.method; }
  r.version += 1;
  r.markModified('evaluationConfiguration');
  await r.save();
  const actor = await getActor(req);
  const version = await bumpTemplateVersion(r.templateId, actor.id);
  await logActivity(actor, { action: 'rule.updated', entityType: 'rule', entityId: ruleId, summary: `Changed check "${r.name}" (checklist version ${version})`, meta: { before, after: { severity: r.severity, weight: r.weight, enabled: r.isEnabled, name: r.name } } });
  res.json({ rule: ruleRow(r), templateVersion: version });
});

export const deleteRule = handle('deleteRule', async (req, res) => {
  const { ruleId } = req.params;
  if (!isId(ruleId)) return badRequest(res, 'Invalid rule id.');
  const r = await SeoChecklistRule.findById(ruleId);
  if (!r) return notFound(res, 'Rule not found.');
  if (!r.isCustom) return badRequest(res, 'Built-in checks cannot be deleted; switch them off instead.');
  await r.deleteOne();
  const actor = await getActor(req);
  const version = await bumpTemplateVersion(r.templateId, actor.id);
  await logActivity(actor, { action: 'rule.deleted', entityType: 'rule', entityId: ruleId, summary: `Deleted custom check "${r.name}"` });
  res.json({ ok: true, templateVersion: version });
});

// ── schedules ──────────────────────────────────────────────────────────────────────────────────
const scheduleRow = (s: any) => ({
  id: String(s._id), name: s.name, scope: s.scope, category: s.category || null, pageIds: (s.pageIds || []).map(String), frequency: s.frequency, dayOfWeek: s.dayOfWeek, dayOfMonth: s.dayOfMonth,
  intervalDays: s.intervalDays, hour: s.hour, timezone: s.timezone, mode: s.mode, enabled: s.isEnabled, nextRunAt: s.isEnabled ? s.nextRunAt || null : null, lastRunAt: s.lastRunAt || null, runCount: s.runCount || 0,
  lastJobId: s.lastJobId ? String(s.lastJobId) : null,
});

export const listSchedules = handle('listSchedules', async (_req, res) => {
  const rows = await SeoAuditSchedule.find().sort({ createdAt: -1 }).lean();
  const jobIds = rows.map((r) => r.lastJobId).filter((x): x is mongoose.Types.ObjectId => !!x);
  const jobs = await SeoAuditJob.find({ _id: { $in: jobIds } }).lean();
  const byId = new Map(jobs.map((j) => [String(j._id), jobRow(j)]));
  res.json({ schedules: rows.map((s) => ({ ...scheduleRow(s), lastJob: s.lastJobId ? byId.get(String(s.lastJobId)) || null : null })) });
});

export const createSchedule = handle('createSchedule', async (req, res) => {
  const parsed = sanitizeSchedule(req.body);
  if ('error' in parsed) return badRequest(res, parsed.error);
  const actor = await getActor(req);
  const s = new SeoAuditSchedule({ ...parsed.value, createdBy: actor.id });
  s.nextRunAt = computeNextRun(s, new Date());
  await s.save();
  await logActivity(actor, { action: 'schedule.created', entityType: 'schedule', entityId: String(s._id), summary: `Created schedule "${s.name}"` });
  res.status(201).json({ schedule: scheduleRow(s) });
});

export const updateSchedule = handle('updateSchedule', async (req, res) => {
  const { scheduleId } = req.params;
  if (!isId(scheduleId)) return badRequest(res, 'Invalid schedule id.');
  const s = await SeoAuditSchedule.findById(scheduleId);
  if (!s) return notFound(res, 'Schedule not found.');
  const parsed = sanitizeSchedule(req.body, true);
  if ('error' in parsed) return badRequest(res, parsed.error);
  const wasEnabled = s.isEnabled;
  Object.assign(s, parsed.value);
  if (parsed.value.scope === 'category') s.pageIds = [];
  if (parsed.value.scope === 'pages' || parsed.value.scope === 'all') s.category = undefined;
  // Re-compute when the timing changed or the schedule was switched back on (never fire for a missed past time).
  const timingChanged = ['frequency', 'dayOfWeek', 'dayOfMonth', 'intervalDays', 'hour', 'timezone'].some((k) => k in parsed.value);
  if (timingChanged || (!wasEnabled && s.isEnabled) || !s.nextRunAt) s.nextRunAt = computeNextRun(s, new Date());
  await s.save();
  await logActivity(await getActor(req), { action: 'schedule.updated', entityType: 'schedule', entityId: scheduleId, summary: `Updated schedule "${s.name}"${'isEnabled' in parsed.value ? (s.isEnabled ? ' (enabled)' : ' (disabled)') : ''}` });
  res.json({ schedule: scheduleRow(s) });
});

export const deleteSchedule = handle('deleteSchedule', async (req, res) => {
  const { scheduleId } = req.params;
  if (!isId(scheduleId)) return badRequest(res, 'Invalid schedule id.');
  const s = await SeoAuditSchedule.findByIdAndDelete(scheduleId);
  if (!s) return notFound(res, 'Schedule not found.');
  await logActivity(await getActor(req), { action: 'schedule.deleted', entityType: 'schedule', entityId: scheduleId, summary: `Deleted schedule "${s.name}"` });
  res.json({ ok: true });
});

// ── settings and integration health ────────────────────────────────────────────────────────────
function settingsPayload(s: any) {
  const base = resolveBaseUrl(s);
  return {
    settings: {
      baseUrl: s.baseUrl || '', allowedHosts: s.allowedHosts || [], userAgent: s.userAgent, respectRobotsTxt: s.respectRobotsTxt, requestTimeoutMs: s.requestTimeoutMs, maxHtmlBytes: s.maxHtmlBytes,
      concurrency: s.concurrency, requestDelayMs: s.requestDelayMs, checkInternalLinks: s.checkInternalLinks, checkExternalLinks: s.checkExternalLinks,
      maxInternalLinksChecked: s.maxInternalLinksChecked, maxExternalLinksChecked: s.maxExternalLinksChecked, maxImagesChecked: s.maxImagesChecked, pagespeedEnabled: s.pagespeedEnabled,
      pagespeedStrategies: s.pagespeedStrategies, renderedModeEnabled: s.renderedModeEnabled, issuesFromWarnings: s.issuesFromWarnings, recurrenceMode: s.recurrenceMode, dueSoonHours: s.dueSoonHours,
    },
    effective: { baseUrl: base, hosts: base ? auditHosts(s) : [], baseUrlSource: s.baseUrl ? 'settings' : process.env.SEO_AUDIT_BASE_URL ? 'SEO_AUDIT_BASE_URL' : process.env.SITE_URL ? 'SITE_URL' : process.env.PUBLIC_APP_URL ? 'PUBLIC_APP_URL' : null },
    integrations: {
      pagespeed: { configured: pagespeedConfigured(), note: pagespeedConfigured() ? 'API key set' : 'No PAGESPEED_API_KEY set; Google allows a small number of unauthenticated requests.', lastSuccessAt: s.integrations?.pagespeed?.lastSuccessAt || null, lastErrorAt: s.integrations?.pagespeed?.lastErrorAt || null, lastError: s.integrations?.pagespeed?.lastError ? friendlyPagespeedError(s.integrations.pagespeed.lastError) : null },
      rendering: { available: renderingAvailable(), enabledByEnv: process.env.SEO_RENDER_ENABLED === 'true', lastSuccessAt: s.integrations?.rendering?.lastSuccessAt || null, lastErrorAt: s.integrations?.rendering?.lastErrorAt || null, lastError: s.integrations?.rendering?.lastError || null },
    },
    environment: { allowPrivateHosts: allowPrivateHosts(), workerEnabled: process.env.SEO_AUDIT_WORKER_DISABLED !== 'true' && process.env.NODE_ENV !== 'test' },
  };
}

export const getSettingsHandler = handle('getSettings', async (_req, res) => { res.json(settingsPayload(await getSettings(true))); });

export const updateSettingsHandler = handle('updateSettings', async (req, res) => {
  const parsed = sanitizeSettingsUpdate(req.body);
  if ('error' in parsed) return badRequest(res, parsed.error);
  const actor = await getActor(req);
  const s = await SeoSettings.findOneAndUpdate({ key: 'default' }, { $set: { ...parsed.set, updatedBy: actor.id } }, { upsert: true, returnDocument: 'after' });
  clearSettingsCache();
  await logActivity(actor, { action: 'settings.updated', entityType: 'settings', summary: `Changed audit settings: ${Object.keys(parsed.set).join(', ')}`, meta: { fields: Object.keys(parsed.set) } });
  res.json(settingsPayload(s));
});

// POST /api/seo-audit/settings/test — can the server reach the configured website?
export const testConnection = handle('testConnection', async (_req, res) => {
  const s = await getSettings(true);
  const base = resolveBaseUrl(s);
  if (!base) return badRequest(res, 'No website address is configured yet.');
  const r = await safeFetch(`${base}/`, { allowedHosts: auditHosts(s), userAgent: s.userAgent, timeoutMs: s.requestTimeoutMs, maxBytes: 256 * 1024 });
  res.json({ ok: r.ok && r.status >= 200 && r.status < 400, url: `${base}/`, status: r.status, finalUrl: r.finalUrl, timeMs: r.timeMs, redirects: r.redirects.length, error: r.error?.message || null });
});

// ── reports and activity ───────────────────────────────────────────────────────────────────────
export const websiteReport = handle('websiteReport', async (req, res) => { res.json(await buildWebsiteReport(req.query as any)); });

// GET /api/seo-audit/reports/export?type=pages|checks|issues|verification|audits (+ the same filters as the screens)
export const exportCsv = handle('exportCsv', async (req, res) => {
  const type = String(req.query.type || '') as ExportType;
  if (!EXPORT_TYPES.includes(type)) return badRequest(res, `type must be one of: ${EXPORT_TYPES.join(', ')}.`);
  const actor = await getActor(req);
  // A developer may export only their own issues and verification history; everything else needs full SEO read access.
  if (!actor.can.read && !['issues', 'verification'].includes(type)) return forbidden(res, 'You can export only the issues assigned to you.');
  if (type === 'checks' && mongoose.Types.ObjectId.isValid(String(req.query.runId || ''))) {
    const run = await SeoAuditRun.findById(String(req.query.runId)).select('detailsPurgedAt').lean();
    if (run?.detailsPurgedAt) return void res.status(409).json({ message: detailsRemovedMessage() });
  }
  const out = await buildExport(type, req.query as any, actor);
  await logActivity(actor, { action: 'report.exported', entityType: 'audit', summary: `Exported ${out.rows} ${type} rows`, meta: { type, rows: out.rows } });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
  res.send(`\uFEFF${out.csv}`);
});

export const listActivity = handle('listActivity', async (req, res) => {
  const { page, limit, skip } = paging(req.query as any, 30, 100);
  const filter: Record<string, any> = {};
  if (isId(String(req.query.pageId || ''))) filter.publicPageId = req.query.pageId;
  const et = String(req.query.entityType || ''); if (et) filter.entityType = et;
  if (isId(String(req.query.entityId || ''))) filter.entityId = req.query.entityId;
  const [total, rows] = await Promise.all([SeoActivity.countDocuments(filter), SeoActivity.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean()]);
  res.json({ total, page, limit, activity: rows.map((a: any) => ({ id: String(a._id), at: a.createdAt, actor: a.actorName, actorType: a.actorType, action: a.action, entityType: a.entityType, entityId: a.entityId || null, pageId: a.publicPageId ? String(a.publicPageId) : null, summary: a.summary })) });
});

