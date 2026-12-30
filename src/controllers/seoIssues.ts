import { Request, Response } from 'express';
import mongoose from 'mongoose';
import SeoIssue, { ISeoIssue } from '../models/SeoIssue';
import SeoPage from '../models/SeoPage';
import SeoCheckResult from '../models/SeoCheckResult';
import SeoAuditRun from '../models/SeoAuditRun';
import SeoIssueComment from '../models/SeoIssueComment';
import SeoIssueEvidence from '../models/SeoIssueEvidence';
import SeoVerificationLog from '../models/SeoVerificationLog';
import SeoNotification from '../models/SeoNotification';
import { Actor, CATEGORY_LABELS, IssueStatus, OPEN_ISSUE_STATUSES, PRIORITIES } from '../services/seo/constants';
import { SeoActor, getActor } from '../services/seo/access';
import { logActivity } from '../services/seo/activity';
import { ISSUE_SORTS, buildIssueFilter, paging } from '../services/seo/queries';
import { TransitionError, addComment, assertTransition, createIssueDoc, notifySubmitted } from '../services/seo/issues';
import { listAssignablePeople, personName, refreshPageIssueCounts } from '../services/seo/pages';
import { enqueueAudits } from '../services/seo/queue';
import { notify } from '../services/seo/notify';
import { badRequest, forbidden, handle, isId, notFound, text, toDate } from './seoCommon';

const OPENISH_NO_REVIEW = OPEN_ISSUE_STATUSES.filter((s) => s !== 'ready_for_review' && s !== 'awaiting_verification');

interface Ctx { issue: ISeoIssue; actor: SeoActor; isAssignee: boolean; reviewer: boolean }

/** Load an issue the caller may see. A developer (no "read all") only ever sees what is assigned to them — anything else is a 404, not a 403, so ids cannot be probed. */
async function load(req: Request, res: Response): Promise<Ctx | null> {
  const { issueId } = req.params;
  if (!isId(issueId)) { badRequest(res, 'Invalid issue id.'); return null; }
  const actor = await getActor(req);
  const issue = await SeoIssue.findById(issueId);
  const isAssignee = !!issue?.assignedTo && String(issue.assignedTo) === actor.id;
  if (!issue || (!actor.can.read && !isAssignee)) { notFound(res, 'Issue not found.'); return null; }
  return { issue, actor, isAssignee, reviewer: actor.can.manage };
}

/** May this person do hands-on work (comment, evidence, submit)? The assignee with developer access, or anyone who can run audits. */
const canWork = (c: Ctx) => c.actor.can.run || (c.actor.can.fixesWrite && c.isAssignee);
const workerRole = (c: Ctx): Actor => (c.reviewer ? 'reviewer' : 'developer');

const issueRow = (i: any, page?: any) => ({
  id: String(i._id), key: i.key, number: i.number, pageId: String(i.publicPageId), pageTitle: page?.title, pagePath: page?.path,
  ruleKey: i.ruleKey, title: i.title, category: i.category, categoryLabel: CATEGORY_LABELS[i.category as keyof typeof CATEGORY_LABELS], method: i.checkMethod,
  severity: i.severity, priority: i.priority, status: i.status, assignedTo: i.assignedTo ? String(i.assignedTo) : null, assignedToName: i.assignedToName || null,
  dueDate: i.dueDate || null, overdue: !!i.dueDate && new Date(i.dueDate) < new Date() && (OPENISH_NO_REVIEW as string[]).includes(i.status),
  recurrenceCount: i.recurrenceCount || 0, latestResultStatus: i.latestResultStatus || null, createdAt: i.createdAt, updatedAt: i.updatedAt, verifiedAt: i.verifiedAt || null,
});

async function pageMap(ids: unknown[]): Promise<Map<string, any>> {
  const rows = await SeoPage.find({ _id: { $in: [...new Set(ids.map(String))] } }).select('title path pageType').lean();
  return new Map(rows.map((p: any) => [String(p._id), p]));
}

// GET /api/seo-audit/issues
export const listIssues = handle('listIssues', async (req, res) => {
  const actor = await getActor(req);
  const q = req.query as Record<string, any>;
  const filter = buildIssueFilter(q, actor);
  const { page, limit, skip } = paging(q, 25, 100);
  const [total, rows] = await Promise.all([SeoIssue.countDocuments(filter), SeoIssue.find(filter).sort(ISSUE_SORTS[String(q.sort)] || ISSUE_SORTS.priority).skip(skip).limit(limit).select('-detections').lean()]);
  const pages = await pageMap(rows.map((r) => r.publicPageId));
  res.json({ total, page, limit, issues: rows.map((r) => issueRow(r, pages.get(String(r.publicPageId)))) });
});

// GET /api/seo-audit/issues/dashboard — the developer / manager overview
export const dashboard = handle('dashboard', async (req, res) => {
  const actor = await getActor(req);
  const me = new mongoose.Types.ObjectId(actor.id);
  const scope: Record<string, any> = actor.can.read ? {} : { assignedTo: me };
  const now = new Date();
  const count = (f: Record<string, any>) => SeoIssue.countDocuments({ ...scope, ...f });
  const [mine, unassigned, open, inProgress, ready, overdue, verifiedTotal, recent, mineList] = await Promise.all([
    SeoIssue.countDocuments({ assignedTo: me, status: { $in: OPEN_ISSUE_STATUSES } }),
    actor.can.read ? SeoIssue.countDocuments({ assignedTo: { $exists: false }, status: { $in: OPEN_ISSUE_STATUSES } }) : Promise.resolve(0),
    count({ status: { $in: OPEN_ISSUE_STATUSES } }),
    count({ status: 'in_progress' }),
    count({ status: { $in: ['ready_for_review', 'awaiting_verification'] } }),
    count({ status: { $in: OPENISH_NO_REVIEW }, dueDate: { $lt: now } }),
    count({ status: 'verified' }),
    SeoIssue.find({ ...scope, status: 'verified', verifiedAt: { $gte: new Date(now.getTime() - 14 * 86400000) } }).sort({ verifiedAt: -1 }).limit(8).select('-detections').lean(),
    SeoIssue.find({ assignedTo: me, status: { $in: OPEN_ISSUE_STATUSES } }).sort({ priority: 1, dueDate: 1 }).limit(12).select('-detections').lean(),
  ]);
  const pages = await pageMap([...recent, ...mineList].map((r: any) => r.publicPageId));
  res.json({
    scope: actor.can.read ? 'all' : 'assigned',
    counts: { mine, unassigned, open, inProgress, readyForReview: ready, overdue, verified: verifiedTotal },
    recentlyVerified: recent.map((r) => issueRow(r, pages.get(String(r.publicPageId)))),
    myIssues: mineList.map((r) => issueRow(r, pages.get(String(r.publicPageId)))),
  });
});

// GET /api/seo-audit/people — who an issue can be assigned to
export const people = handle('people', async (_req, res) => { res.json({ people: await listAssignablePeople() }); });

// POST /api/seo-audit/issues { resultId, assignedTo?, priority?, dueDate?, guidance? } — raise an issue from a checklist row (e.g. a manual review)
export const createIssue = handle('createIssue', async (req, res) => {
  const b = req.body || {};
  if (!isId(b.resultId)) return badRequest(res, 'Choose the checklist result to raise an issue from.');
  const result = await SeoCheckResult.findById(b.resultId);
  if (!result) return notFound(res, 'Checklist result not found.');
  if (!['fail', 'warning', 'manual_review'].includes(result.status)) return badRequest(res, 'Only failed, warning and manual-review checks can become issues.');
  if (result.aliasOf) return badRequest(res, 'This row repeats another check; raise the issue from the original check.');
  const existing = await SeoIssue.findOne({ publicPageId: result.publicPageId, ruleKey: result.ruleKey, status: { $in: OPEN_ISSUE_STATUSES } });
  if (existing) return void res.status(409).json({ message: `${existing.key} is already open for this check.`, issueId: String(existing._id) });
  const run = await SeoAuditRun.findById(result.auditRunId);
  if (!run) return notFound(res, 'The audit this result belongs to no longer exists.');
  const actor = await getActor(req);

  let assignedTo: string | undefined; let assignedToName: string | undefined;
  if (b.assignedTo) {
    if (!isId(b.assignedTo)) return badRequest(res, 'Invalid assignee.');
    assignedTo = b.assignedTo; assignedToName = await personName(b.assignedTo);
    if (assignedToName === 'Unknown') return badRequest(res, 'That person was not found.');
  }
  const priority = (PRIORITIES as readonly string[]).includes(b.priority) ? b.priority : undefined;
  const due = toDate(b.dueDate);
  if (due === undefined && b.dueDate !== undefined) return badRequest(res, 'The due date is not valid.');
  const issue = await createIssueDoc({ pageId: result.publicPageId, run, result, via: 'manual', createdBy: actor.id, priority, assignedTo, assignedToName, assignedBy: assignedTo ? actor.id : undefined, dueDate: due || undefined, guidance: text(b.guidance, 4000) || undefined });
  if (!issue) return void res.status(409).json({ message: 'An issue for this check was just created.' });
  await SeoCheckResult.updateOne({ _id: result._id }, { $set: { issueId: issue._id } });
  if (assignedTo) await notify(assignedTo, { type: 'issue_assigned', title: `${issue.key} assigned to you`, body: issue.title, issueId: issue._id as any, publicPageId: issue.publicPageId });
  await logActivity(actor, { action: 'issue.created', entityType: 'issue', entityId: String(issue._id), publicPageId: issue.publicPageId, summary: `Created ${issue.key} (${issue.title})`, meta: { assignedTo } });
  res.status(201).json({ issue: issueRow(issue) });
});

// GET /api/seo-audit/issues/:issueId
export const getIssue = handle('getIssue', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  const { issue } = c;
  const [page, comments, evidence, logs, runs] = await Promise.all([
    SeoPage.findById(issue.publicPageId).select('title path pageType').lean(),
    SeoIssueComment.find({ issueId: issue._id }).sort({ createdAt: 1 }).limit(500).lean(),
    SeoIssueEvidence.find({ issueId: issue._id }).sort({ createdAt: 1 }).limit(200).lean(),
    SeoVerificationLog.find({ issueId: issue._id }).sort({ createdAt: -1 }).limit(100).lean(),
    SeoAuditRun.find({ _id: { $in: [issue.firstDetectedAuditRunId, issue.latestDetectedAuditRunId, issue.verificationAuditRunId].filter((x): x is mongoose.Types.ObjectId => !!x) } }).select('completedAt score triggerType').lean(),
  ]);
  const runInfo = new Map(runs.map((r: any) => [String(r._id), { at: r.completedAt, score: r.score, trigger: r.triggerType }]));
  const status = issue.status as IssueStatus;
  const can = {
    work: canWork(c),
    start: canWork(c) && ['assigned', 'rejected', 'reopened'].includes(status),
    submit: canWork(c) && ['assigned', 'in_progress', 'rejected', 'reopened'].includes(status),
    assign: c.reviewer, edit: c.reviewer,
    verify: c.reviewer && ['ready_for_review', 'awaiting_verification'].includes(status) && issue.checkMethod === 'automated',
    approveManual: c.reviewer && ['ready_for_review', 'awaiting_verification'].includes(status) && (issue.checkMethod === 'manual' || status === 'awaiting_verification'),
    reject: c.reviewer && ['ready_for_review', 'awaiting_verification'].includes(status),
    reopen: c.reviewer && ['verified', 'wont_fix'].includes(status),
    wontFix: c.reviewer && !['verified', 'wont_fix'].includes(status),
  };
  res.json({
    issue: {
      ...issueRow(issue, page),
      finding: issue.finding || null, actualValue: issue.actualValue || null, expectedValue: issue.expectedValue || null, recommendedFix: issue.recommendedFix || null, guidance: issue.guidance || null,
      developerNotes: issue.developerNotes || null, rejectionReason: issue.rejectionReason || null, resolutionSummary: issue.resolutionSummary || null, submittedAt: issue.submittedAt || null,
      assignedAt: issue.assignedAt || null, firstRun: runInfo.get(String(issue.firstDetectedAuditRunId)) || null, latestRun: runInfo.get(String(issue.latestDetectedAuditRunId)) || null, verificationRun: runInfo.get(String(issue.verificationAuditRunId)) || null,
      detections: (issue.detections || []).slice(-15),
    },
    comments: comments.map((x: any) => ({ id: String(x._id), kind: x.kind, author: x.authorName, comment: x.comment, at: x.createdAt })),
    evidence: evidence.map((x: any) => ({ id: String(x._id), type: x.evidenceType, url: x.url || null, description: x.description, by: x.uploadedByName, at: x.createdAt })),
    verification: logs.map((x: any) => ({ id: String(x._id), at: x.createdAt, from: x.previousStatus, to: x.newStatus, result: x.verificationResult, method: x.method, by: x.verifiedByName, notes: x.notes || null, actual: x.actualValue || null })),
    can,
  });
});

// PATCH /api/seo-audit/issues/:issueId { priority, dueDate, guidance, developerNotes }
export const updateIssue = handle('updateIssue', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  const b = req.body || {};
  const set: Record<string, any> = {}; const unset: Record<string, 1> = {};
  const touchesManagerFields = ['priority', 'dueDate', 'guidance'].some((k) => k in b);
  if (touchesManagerFields && !c.reviewer) return forbidden(res, 'Only an SEO manager can change priority, due date or guidance.');
  if ('priority' in b) { if (!(PRIORITIES as readonly string[]).includes(b.priority)) return badRequest(res, 'Unknown priority.'); set.priority = b.priority; }
  if ('dueDate' in b) { const d = toDate(b.dueDate); if (d === undefined) return badRequest(res, 'The due date is not valid.'); if (d === null) unset.dueDate = 1; else { set.dueDate = d; set.dueSoonNotifiedAt = undefined; } }
  if ('guidance' in b) set.guidance = text(b.guidance, 4000);
  if ('developerNotes' in b) { if (!canWork(c)) return forbidden(res); set.developerNotes = text(b.developerNotes, 4000); }
  if (!Object.keys(set).length && !Object.keys(unset).length) return badRequest(res, 'Nothing to update.');
  const upd: any = {}; if (Object.keys(set).length) upd.$set = set; if (Object.keys(unset).length) upd.$unset = { ...unset, dueSoonNotifiedAt: 1, overdueNotifiedAt: 1 };
  if ('dueDate' in b && upd.$set) upd.$unset = { overdueNotifiedAt: 1, ...(upd.$unset || {}) };
  const issue = await SeoIssue.findByIdAndUpdate(c.issue._id, upd, { returnDocument: 'after' });
  await logActivity(c.actor, { action: 'issue.updated', entityType: 'issue', entityId: String(c.issue._id), publicPageId: c.issue.publicPageId, summary: `Updated ${c.issue.key}`, meta: { fields: [...Object.keys(set), ...Object.keys(unset)] } });
  res.json({ issue: issueRow(issue) });
});

// POST /api/seo-audit/issues/:issueId/assign { assignedTo | null, dueDate?, priority?, guidance? }
export const assignIssue = handle('assignIssue', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  const { issue } = c;
  if (!c.reviewer) return forbidden(res, 'Only an SEO manager can assign issues.');
  if (['verified', 'wont_fix'].includes(issue.status)) return badRequest(res, 'Reopen the issue before assigning it.');
  const b = req.body || {};
  const prev = issue.assignedTo ? String(issue.assignedTo) : null;
  let next: string | null = null; let name: string | undefined;
  if (b.assignedTo) {
    if (!isId(b.assignedTo)) return badRequest(res, 'Invalid assignee.');
    name = await personName(b.assignedTo);
    if (name === 'Unknown') return badRequest(res, 'That person was not found.');
    next = b.assignedTo;
  }
  if ('priority' in b) { if (!(PRIORITIES as readonly string[]).includes(b.priority)) return badRequest(res, 'Unknown priority.'); issue.priority = b.priority; }
  if ('dueDate' in b) { const d = toDate(b.dueDate); if (d === undefined) return badRequest(res, 'The due date is not valid.'); issue.dueDate = d || undefined; issue.dueSoonNotifiedAt = undefined; issue.overdueNotifiedAt = undefined; }
  if ('guidance' in b) issue.guidance = text(b.guidance, 4000);
  if (next) {
    issue.assignedTo = new mongoose.Types.ObjectId(next); issue.assignedToName = name; issue.assignedBy = new mongoose.Types.ObjectId(c.actor.id); issue.assignedAt = new Date();
    if (issue.status === 'open' || issue.status === 'reopened') issue.status = 'assigned';
  } else {
    issue.assignedTo = undefined; issue.assignedToName = undefined; issue.assignedAt = undefined;
    if (['assigned', 'in_progress'].includes(issue.status)) issue.status = 'open';
  }
  await issue.save();
  if (next && next !== prev) {
    await notify(next, { type: prev ? 'issue_reassigned' : 'issue_assigned', title: `${issue.key} ${prev ? 'reassigned to' : 'assigned to'} you`, body: issue.title, issueId: issue._id as any, publicPageId: issue.publicPageId });
    if (prev) await notify(prev, { type: 'issue_reassigned', title: `${issue.key} was reassigned`, body: `Now with ${name}.`, issueId: issue._id as any, publicPageId: issue.publicPageId });
  }
  await addComment(issue._id as any, undefined, 'System', 'system', next ? `${c.actor.name} assigned this to ${name}.` : `${c.actor.name} unassigned this issue.`);
  await refreshPageIssueCounts(issue.publicPageId);
  await logActivity(c.actor, { action: next ? (prev ? 'issue.reassigned' : 'issue.assigned') : 'issue.unassigned', entityType: 'issue', entityId: String(issue._id), publicPageId: issue.publicPageId, summary: `${issue.key} ${next ? `→ ${name}` : 'unassigned'}`, meta: { from: prev, to: next } });
  res.json({ issue: issueRow(issue) });
});

// POST /api/seo-audit/issues/:issueId/status { status: 'in_progress' | 'wont_fix', note? }
// Verified is deliberately NOT available here: automated checks are verified only by a re-scan, manual checks by an approval with evidence.
export const changeStatus = handle('changeStatus', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  const to = String(req.body?.status || '') as IssueStatus;
  if (!['in_progress', 'wont_fix'].includes(to)) return badRequest(res, 'Use Submit for review, Verify or Approve for that change.');
  if (to === 'wont_fix' && !c.reviewer) return forbidden(res, 'Only an SEO manager can mark an issue "won\'t fix".');
  if (to === 'in_progress' && !canWork(c)) return forbidden(res);
  try { assertTransition(c.issue, to, workerRole(c)); } catch (e) { if (e instanceof TransitionError) return badRequest(res, e.message); throw e; }
  const note = text(req.body?.note, 2000);
  if (to === 'wont_fix' && note.length < 5) return badRequest(res, 'Say why this will not be fixed.');
  const prev = c.issue.status;
  c.issue.status = to;
  if (to === 'wont_fix') c.issue.resolutionSummary = note;
  if (to === 'in_progress') c.issue.rejectionReason = undefined;
  await c.issue.save();
  await addComment(c.issue._id as any, c.actor.id, c.actor.name, 'system', `${c.actor.name} changed the status from ${prev.replace(/_/g, ' ')} to ${to.replace(/_/g, ' ')}.${note ? ` ${note}` : ''}`);
  await refreshPageIssueCounts(c.issue.publicPageId);
  await logActivity(c.actor, { action: 'issue.status', entityType: 'issue', entityId: String(c.issue._id), publicPageId: c.issue.publicPageId, summary: `${c.issue.key}: ${prev} → ${to}` });
  res.json({ issue: issueRow(c.issue) });
});

// POST /api/seo-audit/issues/:issueId/comments { comment }
export const addIssueComment = handle('addComment', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  if (!canWork(c) && !c.reviewer) return forbidden(res);
  const comment = text(req.body?.comment, 4000);
  if (!comment) return badRequest(res, 'Write a comment first.');
  const doc = await SeoIssueComment.create({ issueId: c.issue._id, authorId: c.actor.id, authorName: c.actor.name, kind: c.reviewer && !c.isAssignee ? 'review' : 'comment', comment });
  await logActivity(c.actor, { action: 'issue.commented', entityType: 'issue', entityId: String(c.issue._id), publicPageId: c.issue.publicPageId, summary: `Commented on ${c.issue.key}` });
  const other = c.isAssignee ? c.issue.assignedBy : c.issue.assignedTo;
  await notify(other, { type: 'issue_reassigned', title: `New comment on ${c.issue.key}`, body: comment.slice(0, 200), issueId: c.issue._id as any, publicPageId: c.issue.publicPageId });
  res.status(201).json({ comment: { id: String(doc._id), kind: doc.kind, author: doc.authorName, comment: doc.comment, at: doc.createdAt } });
});

// POST /api/seo-audit/issues/:issueId/evidence { type, url?, description }
export const addEvidence = handle('addEvidence', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  if (!canWork(c) && !c.reviewer) return forbidden(res);
  const type = ['url', 'screenshot', 'pull_request', 'note'].includes(req.body?.type) ? req.body.type : 'url';
  const description = text(req.body?.description, 2000);
  let url = text(req.body?.url, 2000);
  if (type !== 'note') {
    try { const u = new URL(url); if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(); url = u.toString(); } catch { return badRequest(res, 'Give a valid http(s) link as evidence.'); }
  } else { url = ''; if (description.length < 5) return badRequest(res, 'Describe what you changed.'); }
  const doc = await SeoIssueEvidence.create({ issueId: c.issue._id, uploadedBy: c.actor.id, uploadedByName: c.actor.name, evidenceType: type, url: url || undefined, description });
  await logActivity(c.actor, { action: 'issue.evidence', entityType: 'issue', entityId: String(c.issue._id), publicPageId: c.issue.publicPageId, summary: `Added evidence to ${c.issue.key}`, meta: { type } });
  res.status(201).json({ evidence: { id: String(doc._id), type: doc.evidenceType, url: doc.url || null, description: doc.description, by: doc.uploadedByName, at: doc.createdAt } });
});

// POST /api/seo-audit/issues/:issueId/submit-review { notes }
export const submitReview = handle('submitReview', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  const { issue } = c;
  if (!canWork(c)) return forbidden(res, 'Only the assignee can submit this fix.');
  if (!['assigned', 'in_progress', 'rejected', 'reopened'].includes(issue.status)) return badRequest(res, `An issue that is ${issue.status.replace(/_/g, ' ')} cannot be submitted.`);
  const notes = text(req.body?.notes, 4000);
  const evidenceCount = await SeoIssueEvidence.countDocuments({ issueId: issue._id });
  if (notes.length < 5 && evidenceCount === 0) return badRequest(res, 'Add a short note about what you changed, or attach evidence, before submitting.');
  const prev = issue.status;
  issue.status = 'ready_for_review'; issue.submittedAt = new Date(); issue.rejectionReason = undefined;
  if (notes) issue.developerNotes = notes;
  await issue.save();
  await addComment(issue._id as any, c.actor.id, c.actor.name, 'comment', notes ? `Submitted for review: ${notes}` : 'Submitted for review.');

  let verification: 'queued' | 'pending' | 'manual' = 'manual';
  if (issue.checkMethod === 'automated') {
    const q = await enqueueAudits({ pageIds: [issue.publicPageId], mode: 'html', trigger: 'verification', type: 'single', scopeLabel: `Verify ${issue.key}`, requestedBy: c.actor.id, requestedByName: c.actor.name, verifyIssueIds: [issue._id] });
    verification = q.queued.length ? 'queued' : 'pending';
    if (!q.queued.length) await addComment(issue._id as any, undefined, 'System', 'system', 'An audit of this page is already running. A reviewer can request a fresh verification when it has finished.');
  }
  await notifySubmitted(issue);
  await refreshPageIssueCounts(issue.publicPageId);
  await logActivity(c.actor, { action: 'issue.submitted', entityType: 'issue', entityId: String(issue._id), publicPageId: issue.publicPageId, summary: `${issue.key} submitted for review (from ${prev})`, meta: { verification } });
  res.json({ issue: issueRow(issue), verification });
});

// POST /api/seo-audit/issues/:issueId/verify — reviewer asks for a fresh re-scan to verify an automated fix
export const verifyIssue = handle('verifyIssue', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  if (!c.reviewer) return forbidden(res, 'Only an SEO manager can request verification.');
  const { issue } = c;
  if (issue.checkMethod !== 'automated') return badRequest(res, 'This is a manual check. Review the evidence and use Approve.');
  if (!['ready_for_review', 'awaiting_verification'].includes(issue.status)) return badRequest(res, 'Only a fix that has been submitted can be verified.');
  const q = await enqueueAudits({ pageIds: [issue.publicPageId], mode: 'html', trigger: 'verification', type: 'single', scopeLabel: `Verify ${issue.key}`, requestedBy: c.actor.id, requestedByName: c.actor.name, verifyIssueIds: [issue._id] });
  if (!q.queued.length) return void res.status(409).json({ message: q.skipped[0]?.reason || 'The re-scan could not be started.', runId: q.skipped[0]?.runId });
  await logActivity(c.actor, { action: 'issue.verify_requested', entityType: 'issue', entityId: String(issue._id), publicPageId: issue.publicPageId, summary: `Re-scan requested to verify ${issue.key}` });
  res.status(202).json({ runId: q.queued[0].runId });
});

// POST /api/seo-audit/issues/:issueId/approve-manual { notes }
export const approveManual = handle('approveManual', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  if (!c.reviewer) return forbidden(res, 'Only an SEO manager can approve a manual check.');
  const { issue } = c;
  const eligible = ['ready_for_review', 'awaiting_verification'].includes(issue.status) && (issue.checkMethod === 'manual' || issue.status === 'awaiting_verification');
  if (!eligible) return badRequest(res, issue.checkMethod === 'automated' ? 'An automated fix is verified by a re-scan, not by approval. Use Verify.' : 'Only a submitted fix can be approved.');
  const notes = text(req.body?.notes, 2000);
  const evidenceCount = await SeoIssueEvidence.countDocuments({ issueId: issue._id });
  if (evidenceCount === 0 && notes.length < 10) return badRequest(res, 'Manual approval needs evidence on the issue, or a written review note of at least 10 characters.');
  const prev = issue.status;
  issue.status = 'verified'; issue.verifiedAt = new Date(); issue.verifiedBy = new mongoose.Types.ObjectId(c.actor.id); issue.resolutionSummary = notes || issue.resolutionSummary;
  await issue.save();
  await SeoVerificationLog.create({ issueId: issue._id, publicPageId: issue.publicPageId, previousStatus: prev, newStatus: 'verified', verificationResult: 'manual_approved', method: 'manual', verifiedBy: c.actor.id, verifiedByName: c.actor.name, notes });
  await addComment(issue._id as any, c.actor.id, c.actor.name, 'review', `Approved manually${notes ? `: ${notes}` : '.'}`);
  await notify(issue.assignedTo, { type: 'fix_verified', title: `${issue.key} approved`, body: 'A reviewer approved your fix.', issueId: issue._id as any, publicPageId: issue.publicPageId });
  await refreshPageIssueCounts(issue.publicPageId);
  await logActivity(c.actor, { action: 'issue.approved_manual', entityType: 'issue', entityId: String(issue._id), publicPageId: issue.publicPageId, summary: `${issue.key} approved manually` });
  res.json({ issue: issueRow(issue) });
});

// POST /api/seo-audit/issues/:issueId/reject { reason }
export const rejectFix = handle('rejectFix', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  if (!c.reviewer) return forbidden(res, 'Only an SEO manager can reject a fix.');
  const reason = text(req.body?.reason, 2000);
  if (reason.length < 5) return badRequest(res, 'Explain what is still wrong so the developer can act on it.');
  try { assertTransition(c.issue, 'rejected', 'reviewer'); } catch (e) { if (e instanceof TransitionError) return badRequest(res, e.message); throw e; }
  const prev = c.issue.status;
  c.issue.status = 'rejected'; c.issue.rejectionReason = reason;
  await c.issue.save();
  await SeoVerificationLog.create({ issueId: c.issue._id, publicPageId: c.issue.publicPageId, previousStatus: prev, newStatus: 'rejected', verificationResult: 'manual_rejected', method: 'manual', verifiedBy: c.actor.id, verifiedByName: c.actor.name, notes: reason });
  await addComment(c.issue._id as any, c.actor.id, c.actor.name, 'review', `Fix rejected: ${reason}`);
  await notify(c.issue.assignedTo, { type: 'fix_rejected', title: `${c.issue.key}: fix rejected`, body: reason.slice(0, 200), issueId: c.issue._id as any, publicPageId: c.issue.publicPageId });
  await refreshPageIssueCounts(c.issue.publicPageId);
  await logActivity(c.actor, { action: 'issue.rejected', entityType: 'issue', entityId: String(c.issue._id), publicPageId: c.issue.publicPageId, summary: `${c.issue.key} fix rejected` });
  res.json({ issue: issueRow(c.issue) });
});

// POST /api/seo-audit/issues/:issueId/reopen { reason }
export const reopenIssue = handle('reopenIssue', async (req, res) => {
  const c = await load(req, res); if (!c) return;
  if (!c.reviewer) return forbidden(res, 'Only an SEO manager can reopen an issue.');
  const reason = text(req.body?.reason, 2000);
  if (reason.length < 5) return badRequest(res, 'Say why the issue is being reopened.');
  const existing = await SeoIssue.findOne({ _id: { $ne: c.issue._id }, publicPageId: c.issue.publicPageId, ruleKey: c.issue.ruleKey, status: { $in: OPEN_ISSUE_STATUSES } });
  if (existing) return void res.status(409).json({ message: `${existing.key} is already open for this check.`, issueId: String(existing._id) });
  try { assertTransition(c.issue, 'reopened', 'reviewer'); } catch (e) { if (e instanceof TransitionError) return badRequest(res, e.message); throw e; }
  const prev = c.issue.status;
  c.issue.status = 'reopened'; c.issue.recurrenceCount = (c.issue.recurrenceCount || 0) + 1; c.issue.verifiedAt = undefined; c.issue.verifiedBy = undefined; c.issue.verificationAuditRunId = undefined;
  await c.issue.save();
  await SeoVerificationLog.create({ issueId: c.issue._id, publicPageId: c.issue.publicPageId, previousStatus: prev, newStatus: 'reopened', verificationResult: 'reopened', method: 'manual', verifiedBy: c.actor.id, verifiedByName: c.actor.name, notes: reason });
  await addComment(c.issue._id as any, c.actor.id, c.actor.name, 'review', `Reopened: ${reason}`);
  await notify(c.issue.assignedTo, { type: 'issue_reassigned', title: `${c.issue.key} was reopened`, body: reason.slice(0, 200), issueId: c.issue._id as any, publicPageId: c.issue.publicPageId });
  await refreshPageIssueCounts(c.issue.publicPageId);
  await logActivity(c.actor, { action: 'issue.reopened', entityType: 'issue', entityId: String(c.issue._id), publicPageId: c.issue.publicPageId, summary: `${c.issue.key} reopened` });
  res.json({ issue: issueRow(c.issue) });
});

// GET /api/seo-audit/notifications — the caller's own feed
export const listNotifications = handle('listNotifications', async (req, res) => {
  const actor = await getActor(req);
  const me = new mongoose.Types.ObjectId(actor.id);
  const [rows, unread] = await Promise.all([
    SeoNotification.find({ recipientId: me }).sort({ createdAt: -1 }).limit(50).lean(),
    SeoNotification.countDocuments({ recipientId: me, readAt: { $exists: false } }),
  ]);
  res.json({ unread, notifications: rows.map((n: any) => ({ id: String(n._id), type: n.type, title: n.title, body: n.body || null, issueId: n.issueId ? String(n.issueId) : null, pageId: n.publicPageId ? String(n.publicPageId) : null, jobId: n.jobId ? String(n.jobId) : null, read: !!n.readAt, at: n.createdAt })) });
});

// POST /api/seo-audit/notifications/read { ids?: string[] }  (no ids = mark all read)
export const markNotificationsRead = handle('markRead', async (req, res) => {
  const actor = await getActor(req);
  const filter: Record<string, any> = { recipientId: new mongoose.Types.ObjectId(actor.id), readAt: { $exists: false } };
  if (Array.isArray(req.body?.ids) && req.body.ids.length) filter._id = { $in: req.body.ids.filter(isId) };
  const r = await SeoNotification.updateMany(filter, { $set: { readAt: new Date() } });
  res.json({ updated: r.modifiedCount || 0 });
});
