import { Request, Response } from 'express';
import AutomationCommLog from '../models/AutomationCommLog';
import AutomationExecution from '../models/AutomationExecution';
import AutomationSuppression from '../models/AutomationSuppression';
import AutomationTemplate from '../models/AutomationTemplate';
import AutomationWorkflow from '../models/AutomationWorkflow';
import AutomationCampaign from '../models/AutomationCampaign';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import { LEAD_SOURCE_OPTIONS, LEAD_STATUS_OPTIONS } from '../constants/leadOptions';
import { beginCsv, formatDate, timestampedFilename } from '../utils/csv';
import { sendErrorResponse } from '../utils/errorResponse';
import { cancelExecution } from '../services/automation/engine';
import { AutoError, bad, notFound } from '../services/automation/errors';
import { RECIPES, RECIPE_CATEGORIES, recipeCard } from '../services/automation/recipes';
import * as reports from '../services/automation/reportsService';
import { CONDITION_CHECKS, DEAL_STAGES, EXIT_STATUSES_DEFAULT, STEP_META, TRIGGERS, VARIABLES } from '../services/automation/rules';
import * as campaigns from '../services/automation/campaignService';
import * as templates from '../services/automation/templateService';
import * as wf from '../services/automation/workflowService';
import { paginate, parsePaging } from '../services/automation/paging';
import { MarketingError } from '../services/marketing/errors';
import { EMAIL_RE } from '../services/automation/rules';
import { InsufficientCreditsError } from '../services/usageCreditService';
import mongoose from 'mongoose';
import Form from '../models/Form';
import AppointmentForm from '../models/AppointmentForm';
import PopupForm from '../models/PopupForm';

type Handler = (req: Request, res: Response) => Promise<void>;
/** Wraps a handler: our validation errors become `{ message, code, ...details }`; everything else goes to the shared responder. */
const h = (tag: string, fn: Handler) => async (req: Request, res: Response): Promise<void> => {
  try { await fn(req, res); } catch (e: any) {
    if (e instanceof AutoError) { res.status(e.status).json({ message: e.message, code: e.code, ...e.details }); return; }
    if (e instanceof InsufficientCreditsError) { res.status(402).json({ message: e.message, code: 'INSUFFICIENT_CREDITS' }); return; }
    if (e instanceof MarketingError) { res.status(400).json({ message: e.message, code: e.code }); return; }
    sendErrorResponse(res, e, `[crmAutomation/${tag}]`);
  }
};

async function actor(req: Request): Promise<wf.Actor & { email: string }> {
  const r = req as any; const member = r.accountType === 'member';
  const u: any = member ? await TeamMember.findById(r.userId).select('name email').lean() : await User.findById(r.userId).select('name email').lean();
  return { workspaceId: String(r.workspaceId), userId: String(r.userId), userModel: member ? 'TeamMember' : 'User', userName: u?.name || 'Someone', email: u?.email || '' };
}
const ws = (req: Request) => String((req as any).workspaceId);
const idp = (req: Request) => String(req.params.id);

// ── Meta ────────────────────────────────────────────────────────────────────
export const meta = h('meta', async (req, res) => {
  res.json({
    triggers: TRIGGERS, steps: STEP_META, conditions: CONDITION_CHECKS, variables: VARIABLES, leadStatuses: LEAD_STATUS_OPTIONS, leadSources: LEAD_SOURCE_OPTIONS, dealStages: DEAL_STAGES,
    defaultExitStatuses: EXIT_STATUSES_DEFAULT, recipes: RECIPES.map(recipeCard), recipeCategories: RECIPE_CATEGORIES,
    limits: { maxSteps: 40, maxWaitDays: 365, dailyPerContact: Number(process.env.AUTOMATION_MAX_PER_LEAD_PER_DAY) > 0 ? Number(process.env.AUTOMATION_MAX_PER_LEAD_PER_DAY) : 5 },
  });
});

/** Things the builder needs to pick from: the workspace's own forms / appointment forms / popups, and its people. */
export const options = h('options', async (req, res) => {
  const w = ws(req);
  const [forms, appts, popups, members, owner] = await Promise.all([
    Form.find({ workspaceId: w, isDeleted: { $ne: true } }).select('name status').sort({ name: 1 }).limit(300).lean(),
    AppointmentForm.find({ workspaceId: w, isDeleted: { $ne: true } }).select('name status').sort({ name: 1 }).limit(300).lean(),
    PopupForm.find({ workspaceId: w, isDeleted: { $ne: true } }).select('name status').sort({ name: 1 }).limit(300).lean(),
    TeamMember.find({ invitedBy: w, status: 'active' }).select('name email').sort({ name: 1 }).limit(500).lean(),
    User.findById(w).select('name').lean(),
  ]);
  const pick = (kind: string) => (r: any) => ({ id: String(r._id), name: r.name || 'Untitled', kind, status: r.status ?? null });
  res.json({
    origins: { form: forms.map(pick('form')), appointment: appts.map(pick('appointment')), popup: popups.map(pick('popup')) },
    members: [{ id: w, name: `${(owner as any)?.name || 'Workspace owner'} (owner)` }, ...members.map((m: any) => ({ id: String(m._id), name: m.name }))],
  });
});

// ── Overview / analytics ────────────────────────────────────────────────────
export const overview = h('overview', async (req, res) => {
  const [a, recent, workflows] = await Promise.all([
    reports.analytics(ws(req), req.query.days), reports.recentActivity(ws(req)),
    AutomationWorkflow.find({ workspaceId: ws(req), status: { $in: ['active', 'paused'] } }).sort({ updatedAt: -1 }).limit(6).lean(),
  ]);
  res.json({ ...a, recent, workflowsPreview: workflows.map(wf.publicWorkflow) });
});
export const analytics = h('analytics', async (req, res) => { res.json(await reports.analytics(ws(req), req.query.days)); });

// ── Workflows ───────────────────────────────────────────────────────────────
export const listWorkflows = h('workflows/list', async (req, res) => {
  const f: any = { workspaceId: ws(req) };
  const status = String(req.query.status || '');
  f.status = ['draft', 'active', 'paused', 'archived'].includes(status) ? status : { $ne: 'archived' };
  if (req.query.q) f.name = { $regex: String(req.query.q).slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const { rows, meta } = await paginate<any>(AutomationWorkflow, f, { updatedAt: -1, _id: -1 }, parsePaging(req.query, { defaultLimit: 12, maxLimit: 60 }), 200);
  const ids = rows.map((r) => r._id);
  const counts = await AutomationExecution.aggregate([{ $match: { workflowId: { $in: ids }, testRun: { $ne: true } } }, { $group: { _id: { w: '$workflowId', s: '$status' }, n: { $sum: 1 } } }]);
  const by = (id: any) => { const o = { runs: 0, active: 0, completed: 0, failed: 0 }; for (const c of counts) if (String(c._id.w) === String(id)) { o.runs += c.n; if (['waiting', 'running'].includes(c._id.s)) o.active += c.n; if (c._id.s === 'completed') o.completed += c.n; if (c._id.s === 'failed') o.failed += c.n; } return o; };
  res.json({ items: rows.map((r) => ({ ...wf.publicWorkflow(r), stats: by(r._id) })), ...(meta || {}) });
});
export const getWorkflow = h('workflows/get', async (req, res) => { res.json({ workflow: wf.publicWorkflow(await wf.loadWorkflow(ws(req), idp(req))) }); });
export const createWorkflow = h('workflows/create', async (req, res) => { res.status(201).json({ workflow: wf.publicWorkflow(await wf.createWorkflow(await actor(req), req.body)) }); });
export const updateWorkflow = h('workflows/update', async (req, res) => { res.json({ workflow: wf.publicWorkflow(await wf.updateWorkflow(await actor(req), idp(req), req.body)) }); });
export const validateWorkflow = h('workflows/validate', async (req, res) => {
  const w = await wf.loadWorkflow(ws(req), idp(req));
  const issues = await wf.validateDefinition(ws(req), w.name, w as any);
  res.json({ valid: issues.length === 0, issues });
});
export const activateWorkflow = h('workflows/activate', async (req, res) => { const r = await wf.activateWorkflow(await actor(req), idp(req)); res.json({ workflow: wf.publicWorkflow(r.workflow), version: r.version }); });
export const pauseWorkflow = h('workflows/pause', async (req, res) => { res.json({ workflow: wf.publicWorkflow(await wf.pauseWorkflow(await actor(req), idp(req))) }); });
export const archiveWorkflow = h('workflows/archive', async (req, res) => { const r = await wf.archiveWorkflow(await actor(req), idp(req)); res.json({ workflow: wf.publicWorkflow(r.workflow), cancelledExecutions: r.cancelled }); });
export const duplicateWorkflow = h('workflows/duplicate', async (req, res) => { res.status(201).json({ workflow: wf.publicWorkflow(await wf.duplicateWorkflow(await actor(req), idp(req))) }); });
export const useRecipe = h('recipes/use', async (req, res) => {
  const b = req.body ?? {};
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)).slice(0, 50) : undefined);
  const w = await wf.createFromRecipe(await actor(req), String(req.params.key), { name: typeof b.name === 'string' ? b.name : undefined, originIds: list(b.originIds), sources: list(b.sources), includeWhatsApp: b.includeWhatsApp === true });
  const issues = await wf.validateDefinition(ws(req), w.name, w as any);
  res.status(201).json({ workflow: wf.publicWorkflow(w), ready: issues.length === 0, issues });
});
export const testWorkflow = h('workflows/test', async (req, res) => {
  const w = await wf.loadWorkflow(ws(req), idp(req));
  const type = req.body?.recordType === 'deal' ? 'deal' : 'lead';
  const rid = String(req.body?.recordId || '');
  if (!mongoose.isValidObjectId(rid)) bad('Choose a lead or deal to test with.', { field: 'recordId' });
  res.json(await wf.simulate(ws(req), w as any, type, rid));
});
export const searchRecords = h('records/search', async (req, res) => {
  // Small picker for "test with a record": name search over leads and deals the caller can already see in the CRM.
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q.length < 2) { res.json({ items: [] }); return; }
  const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const { default: Lead } = await import('../models/Lead'); const { default: Deal } = await import('../models/Deal');
  const [leads, deals] = await Promise.all([Lead.find({ workspaceId: ws(req), isDeleted: false, name: rx }).select('name company').limit(8).lean(), Deal.find({ workspaceId: ws(req), isDeleted: false, dealName: rx }).select('dealName company').limit(8).lean()]);
  res.json({ items: [...(leads as any[]).map((l) => ({ type: 'lead', id: String(l._id), name: l.name, sub: l.company || '' })), ...(deals as any[]).map((d) => ({ type: 'deal', id: String(d._id), name: d.dealName, sub: d.company || '' }))] });
});

// ── Executions / history / timeline ─────────────────────────────────────────
export const listExecutions = h('executions/list', async (req, res) => { res.json(await reports.executions(ws(req), req.query as any)); });
export const getExecution = h('executions/get', async (req, res) => { const d = await reports.executionDetail(ws(req), idp(req)); if (!d) notFound('Run'); res.json(d); });
export const stopExecution = h('executions/stop', async (req, res) => {
  if (!mongoose.isValidObjectId(idp(req))) bad('Invalid id.');
  if (!(await cancelExecution(ws(req), idp(req)))) throw new AutoError(409, 'This run has already finished.', 'NOT_ACTIVE');
  res.json({ message: 'Run stopped' });
});
export const listHistory = h('history', async (req, res) => { res.json(await reports.history(ws(req), req.query as any)); });
export const exportHistory = h('history/export', async (req, res) => {
  const q = reports.historyQuery(ws(req), req.query as any);
  const write = beginCsv(res, { filename: timestampedFilename('automation-messages'), headers: ['Date', 'Contact', 'Channel', 'Direction', 'Status', 'Workflow / Campaign', 'Template', 'Subject / preview', 'Reason', 'Provider message id'] });
  const cur = AutomationCommLog.find(q).sort({ _id: -1 }).limit(20_000).lean().cursor();
  for await (const l of cur as any) write([formatDate(l.createdAt), l.recordName, l.channel, l.direction, l.status, l.workflowName || l.campaignName || '', l.templateName || '', l.subject || l.preview || '', l.errorMessage || l.skipReason || '', l.providerMessageId || '']);
  res.end();
});
export const getTimeline = h('timeline', async (req, res) => { res.json({ events: await reports.timeline(ws(req), { leadId: req.query.leadId as string, dealId: req.query.dealId as string }) }); });

// ── Templates ───────────────────────────────────────────────────────────────
export const listTemplates = h('templates/list', async (req, res) => {
  const f: any = { workspaceId: ws(req), archived: req.query.archived === 'true' };
  if (req.query.channel === 'email' || req.query.channel === 'whatsapp') f.channel = req.query.channel;
  if (req.query.q) f.name = { $regex: String(req.query.q).slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const { rows, meta } = await paginate<any>(AutomationTemplate, f, { updatedAt: -1, _id: -1 }, parsePaging(req.query, { defaultLimit: 12, maxLimit: 60 }), 300);
  res.json({ items: rows.map(templates.publicTemplate), ...(meta || {}) });
});
export const createTemplate = h('templates/create', async (req, res) => { res.status(201).json({ template: templates.publicTemplate(await templates.createTemplate(await actor(req), req.body)) }); });
export const updateTemplate = h('templates/update', async (req, res) => { res.json({ template: templates.publicTemplate(await templates.updateTemplate(await actor(req), idp(req), req.body)) }); });
export const archiveTemplate = h('templates/archive', async (req, res) => { const r = await templates.archiveTemplate(await actor(req), idp(req)); res.json({ template: templates.publicTemplate(r.template) }); });
export const duplicateTemplate = h('templates/duplicate', async (req, res) => { res.status(201).json({ template: templates.publicTemplate(await templates.duplicateTemplate(await actor(req), idp(req))) }); });
export const previewTemplate = h('templates/preview', async (req, res) => {
  const rec = req.body?.recordId && mongoose.isValidObjectId(req.body.recordId) ? { type: req.body.recordType === 'deal' ? 'deal' as const : 'lead' as const, id: String(req.body.recordId) } : undefined;
  res.json(await templates.previewTemplate(ws(req), idp(req), rec));
});
export const starterTemplates = h('templates/starter', async (req, res) => { res.json({ items: await templates.listStarterTemplates(ws(req)) }); });
export const installStarters = h('templates/starter/install', async (req, res) => {
  const keys = Array.isArray(req.body?.keys) ? req.body.keys.map((k: unknown) => String(k)).slice(0, 100) : undefined;
  const ids = await templates.installStarterTemplates(await actor(req), keys);
  res.status(201).json({ installed: ids.size, items: await templates.listStarterTemplates(ws(req)) });
});
export const whatsappSources = h('templates/wa-sources', async (req, res) => { res.json({ items: await templates.listWhatsAppSources(ws(req)) }); });
export const testTemplateEmail = h('templates/test-email', async (req, res) => {
  const a = await actor(req);
  const r = await campaigns.testEmailTemplate(a, idp(req));
  if (r.status === 'sent') res.json({ message: `A test email is on its way to ${a.email}.` });
  else res.status(422).json({ message: r.message || `The test email was not sent (${r.reason}).`, code: r.reason });
});

// ── Campaigns ───────────────────────────────────────────────────────────────
export const listCampaigns = h('campaigns/list', async (req, res) => {
  const f: any = { workspaceId: ws(req) };
  if (req.query.channel === 'email' || req.query.channel === 'whatsapp') f.channel = req.query.channel;
  if (req.query.status) f.status = String(req.query.status);
  if (req.query.q) f.name = { $regex: String(req.query.q).slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const { rows, meta } = await paginate<any>(AutomationCampaign, f, { createdAt: -1, _id: -1 }, parsePaging(req.query, { defaultLimit: 12, maxLimit: 60 }), 200);
  res.json({ items: rows.map(campaigns.publicCampaign), ...(meta || {}) });
});
export const getCampaign = h('campaigns/get', async (req, res) => { res.json({ campaign: campaigns.publicCampaign(await campaigns.loadCampaign(ws(req), idp(req))) }); });
export const createCampaign = h('campaigns/create', async (req, res) => { res.status(201).json({ campaign: campaigns.publicCampaign(await campaigns.createCampaign(await actor(req), req.body)) }); });
export const updateCampaign = h('campaigns/update', async (req, res) => { res.json({ campaign: campaigns.publicCampaign(await campaigns.updateCampaign(await actor(req), idp(req), req.body)) }); });
export const deleteCampaign = h('campaigns/delete', async (req, res) => { await campaigns.deleteCampaign(await actor(req), idp(req)); res.json({ message: 'Campaign deleted' }); });
export const previewCampaign = h('campaigns/preview', async (req, res) => { res.json(await campaigns.previewAudience(ws(req), await campaigns.loadCampaign(ws(req), idp(req)))); });
export const previewAudience = h('campaigns/preview-audience', async (req, res) => {
  const channel = req.body?.channel === 'whatsapp' ? 'whatsapp' : 'email';
  res.json(await campaigns.previewAudience(ws(req), { channel, audience: campaigns.cleanAudience(req.body?.audience), requireOptIn: req.body?.requireOptIn !== false, templateId: req.body?.templateId && mongoose.isValidObjectId(req.body.templateId) ? new mongoose.Types.ObjectId(req.body.templateId) : null } as any));
});
export const sendCampaign = h('campaigns/send', async (req, res) => { res.json({ campaign: campaigns.publicCampaign(await campaigns.sendCampaign(await actor(req), idp(req), req.body?.scheduledAt)) }); });
export const cancelCampaign = h('campaigns/cancel', async (req, res) => { res.json({ campaign: campaigns.publicCampaign(await campaigns.cancelCampaign(await actor(req), idp(req))) }); });

// ── Integrations & suppressions ─────────────────────────────────────────────
export const getIntegrations = h('integrations', async (req, res) => { res.json(await reports.integrations(ws(req))); });
export const listSuppressions = h('suppressions/list', async (req, res) => { res.json(await reports.listSuppressions(ws(req), req.query.q as string, req.query)); });
export const addSuppression = h('suppressions/add', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) bad('Enter a valid email address.', { field: 'email' });
  const a = await actor(req);
  const key = { workspaceId: a.workspaceId, channel: 'email' as const, address: email };
  const entry = { reason: 'manual' as const, source: `added by ${a.userName}`, createdBy: a.userId };
  // Adding by hand makes a temporary undeliverable block permanent; any other entry stays as it is.
  await AutomationSuppression.updateOne({ ...key, reason: 'validation' }, { $set: { ...entry, expiresAt: null } });
  await AutomationSuppression.updateOne(key, { $setOnInsert: entry }, { upsert: true });
  res.status(201).json({ message: 'Added to the suppression list' });
});
export const removeSuppression = h('suppressions/remove', async (req, res) => {
  if (!mongoose.isValidObjectId(idp(req))) bad('Invalid id.');
  const r = await AutomationSuppression.deleteOne({ _id: idp(req), workspaceId: ws(req), reason: { $in: ['manual', 'validation'] } });
  if (!r.deletedCount) throw new AutoError(409, 'Only addresses you added manually, or ones that looked undeliverable, can be removed. People who unsubscribed themselves stay suppressed.', 'NOT_REMOVABLE');
  res.json({ message: 'Removed' });
});
