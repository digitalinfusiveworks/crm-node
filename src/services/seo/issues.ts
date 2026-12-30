import mongoose from 'mongoose';
import SeoIssue, { ISeoIssue } from '../../models/SeoIssue';
import SeoCheckResult, { ISeoCheckResult } from '../../models/SeoCheckResult';
import SeoIssueComment from '../../models/SeoIssueComment';
import SeoVerificationLog from '../../models/SeoVerificationLog';
import SeoSettings, { ISeoSettings } from '../../models/SeoSettings';
import { ISeoAuditRun } from '../../models/SeoAuditRun';
import {
  Actor, IssueStatus, OPEN_ISSUE_STATUSES, SEVERITY_PRIORITY, Severity, canTransition,
} from './constants';
import { notify, reviewerIds } from './notify';
import { refreshPageIssueCounts } from './pages';
import { clearSettingsCache } from './settings';

export const issueKeyFor = (n: number): string => `SEO-${String(n).padStart(3, '0')}`;

/** Next issue number — one atomic increment, so two simultaneous audits can never hand out the same one. */
export async function nextIssueNumber(): Promise<number> {
  const s = await SeoSettings.findOneAndUpdate({ key: 'default' }, { $inc: { issueSeq: 1 }, $setOnInsert: { key: 'default' } }, { upsert: true, returnDocument: 'after' });
  clearSettingsCache();
  return (s as ISeoSettings).issueSeq;
}

export async function addComment(issueId: mongoose.Types.ObjectId | string, authorId: string | undefined, authorName: string, kind: 'comment' | 'review' | 'system', text: string): Promise<void> {
  try {
    await SeoIssueComment.create({ issueId, authorId: authorId && mongoose.Types.ObjectId.isValid(authorId) ? authorId : undefined, authorName, kind, comment: text.slice(0, 4000) });
  } catch (err) { console.error('[seo/issues] could not write comment', err); }
}

const DETECTION_CAP = 30;
const detection = (run: ISeoAuditRun, r: Pick<ISeoCheckResult, 'status' | 'actualValue' | 'finding'>) => ({ runId: run._id, at: new Date(), status: r.status, actual: r.actualValue, finding: r.finding });

function issueFields(r: ISeoCheckResult) {
  return { finding: r.finding, actualValue: r.actualValue, expectedValue: r.expectedValue, recommendedFix: r.recommendation };
}

export interface SyncResult { created: number; updated: number; reopened: number; skipped: number }

/**
 * Turn a finished audit's results into developer issues (spec §9).
 *  - fail (and warning, if the setting is on) → an issue; manual-review rows are never auto-ticketed
 *  - one open issue per page + rule: a repeat finding is appended to that issue's history, not duplicated
 *  - a verified issue that fails again is reopened (or, by setting, a fresh linked issue is raised)
 *  - a rule an admin marked "won't fix" is left alone
 *  - alias rows reuse the primary rule's issue
 */
export async function syncIssuesForRun(run: ISeoAuditRun, results: ISeoCheckResult[], settings: Pick<ISeoSettings, 'issuesFromWarnings' | 'recurrenceMode'>): Promise<SyncResult> {
  const out: SyncResult = { created: 0, updated: 0, reopened: 0, skipped: 0 };
  const issueByRule = new Map<string, mongoose.Types.ObjectId>();
  const pageId = run.publicPageId;

  for (const r of results) {
    if (r.aliasOf) continue;
    const eligible = r.status === 'fail' || (r.status === 'warning' && settings.issuesFromWarnings);
    const open = await SeoIssue.findOne({ publicPageId: pageId, ruleKey: r.ruleKey, status: { $in: OPEN_ISSUE_STATUSES } });

    if (open) {
      open.latestDetectedAuditRunId = run._id as mongoose.Types.ObjectId;
      open.latestResultStatus = r.status;
      if (eligible) Object.assign(open, issueFields(r), { severity: r.severity, priority: open.priority });
      open.detections = [...(open.detections || []), detection(run, r)].slice(-DETECTION_CAP);
      await open.save();
      issueByRule.set(r.ruleKey, open._id as mongoose.Types.ObjectId);
      out.updated++;
      continue;
    }
    if (!eligible) continue;

    const last = await SeoIssue.findOne({ publicPageId: pageId, ruleKey: r.ruleKey }).sort({ createdAt: -1 });
    if (last?.status === 'wont_fix') { out.skipped++; continue; }

    if (last?.status === 'verified' && settings.recurrenceMode === 'reopen') {
      last.status = 'reopened';
      last.recurrenceCount = (last.recurrenceCount || 0) + 1;
      last.verifiedAt = undefined; last.verifiedBy = undefined; last.verificationAuditRunId = undefined;
      last.latestDetectedAuditRunId = run._id as mongoose.Types.ObjectId;
      last.latestResultStatus = r.status;
      Object.assign(last, issueFields(r));
      last.detections = [...(last.detections || []), detection(run, r)].slice(-DETECTION_CAP);
      await last.save();
      await addComment(last._id as any, undefined, 'System', 'system', `Reopened: the check failed again in a later audit. ${r.finding || ''}`.trim());
      await notify(last.assignedTo, { type: 'issue_reassigned', title: `${last.key} reopened`, body: 'A fix that was verified is failing again.', issueId: last._id as any, publicPageId: pageId });
      issueByRule.set(r.ruleKey, last._id as mongoose.Types.ObjectId);
      out.reopened++;
      continue;
    }

    const created = await createIssueDoc({
      pageId, run, result: r, via: 'audit', recurrenceCount: last ? (last.recurrenceCount || 0) + 1 : 0, linkedFrom: last?.key,
    });
    if (created) { issueByRule.set(r.ruleKey, created._id as mongoose.Types.ObjectId); out.created++; }
    else { // lost a race to an identical audit — the issue exists now
      const existing = await SeoIssue.findOne({ publicPageId: pageId, ruleKey: r.ruleKey, status: { $in: OPEN_ISSUE_STATUSES } });
      if (existing) { issueByRule.set(r.ruleKey, existing._id as mongoose.Types.ObjectId); out.updated++; }
    }
  }

  // Link every result row (including aliases) to the issue raised for its rule.
  for (const r of results) {
    const key = r.aliasOf || r.ruleKey;
    const issueId = issueByRule.get(key);
    if (issueId) await SeoCheckResult.updateOne({ _id: r._id }, { $set: { issueId } });
  }
  await refreshPageIssueCounts(pageId);
  return out;
}

interface CreateIssueArgs {
  pageId: mongoose.Types.ObjectId; run: ISeoAuditRun; result: ISeoCheckResult; via: 'audit' | 'manual';
  createdBy?: string; recurrenceCount?: number; linkedFrom?: string;
  priority?: ISeoIssue['priority']; assignedTo?: string; assignedToName?: string; assignedBy?: string; dueDate?: Date; guidance?: string;
}

/** Create the issue, or return null if an open one for the same page and rule already exists (the database refuses duplicates). */
export async function createIssueDoc(a: CreateIssueArgs): Promise<ISeoIssue | null> {
  const n = await nextIssueNumber();
  const r = a.result;
  try {
    const issue = await SeoIssue.create({
      number: n, key: issueKeyFor(n), publicPageId: a.pageId, ruleId: r.ruleId, ruleKey: r.ruleKey, category: r.category, checkMethod: r.checkMethod,
      title: r.name, ...issueFields(r), guidance: a.guidance,
      severity: r.severity, priority: a.priority || SEVERITY_PRIORITY[r.severity as Severity] || 'P3',
      status: a.assignedTo ? 'assigned' : 'open',
      assignedTo: a.assignedTo, assignedToName: a.assignedToName, assignedBy: a.assignedBy, assignedAt: a.assignedTo ? new Date() : undefined, dueDate: a.dueDate,
      firstDetectedAuditRunId: a.run._id, latestDetectedAuditRunId: a.run._id, latestResultStatus: r.status,
      detections: [detection(a.run, r)], recurrenceCount: a.recurrenceCount || 0, createdVia: a.via, createdBy: a.createdBy,
    });
    await addComment(issue._id as any, undefined, 'System', 'system',
      a.via === 'manual' ? `Created from a ${r.status.replace('_', ' ')} check by a reviewer.` : `Raised by an audit: ${r.finding || r.name}${a.linkedFrom ? ` (this problem was fixed before as ${a.linkedFrom} and has returned)` : ''}`);
    await refreshPageIssueCounts(a.pageId);
    return issue;
  } catch (err: any) {
    if (err?.code === 11000 && /one_open_issue_per_page_rule/.test(String(err.message)) /* matches the _v2 name too */) return null;
    throw err;
  }
}

// ── workflow ───────────────────────────────────────────────────────────────────────────────────
export class TransitionError extends Error { constructor(msg: string) { super(msg); this.name = 'TransitionError'; } }

/** Move an issue to a new status if the workflow and the actor's role allow it. Throws TransitionError otherwise. */
export function assertTransition(issue: ISeoIssue, to: IssueStatus, actor: Actor): void {
  if (issue.status === to) throw new TransitionError(`The issue is already ${to.replace(/_/g, ' ')}.`);
  if (!canTransition(issue.status as IssueStatus, to, actor)) {
    throw new TransitionError(`An issue that is ${issue.status.replace(/_/g, ' ')} cannot be moved to ${to.replace(/_/g, ' ')} by ${actor === 'reviewer' ? 'a reviewer' : 'a developer'}.`);
  }
}

// ── verification after a re-scan (spec §10.4) ──────────────────────────────────────────────────
export interface VerifyOutcome { verified: number; returned: number; awaiting: number }

/**
 * After an audit finishes, settle every issue on that page that a developer submitted for review (or that is
 * waiting on verification). The fresh result — never the developer's say-so — decides:
 *   pass                      → verified (automated checks only)
 *   fail / warning            → back to In Progress with the new finding
 *   could not be checked, or a manual-only check → Awaiting verification (a reviewer must approve it)
 */
export async function verifyIssuesForRun(run: ISeoAuditRun, results: ISeoCheckResult[], fetchFailed?: string): Promise<VerifyOutcome> {
  const out: VerifyOutcome = { verified: 0, returned: 0, awaiting: 0 };
  const issues = await SeoIssue.find({ publicPageId: run.publicPageId, status: { $in: ['ready_for_review', 'awaiting_verification'] } });
  if (!issues.length) return out;
  const byKey = new Map(results.map((r) => [r.ruleKey, r]));

  for (const issue of issues) {
    const prev = issue.status;
    const r = byKey.get(issue.ruleKey);
    const log = (verificationResult: 'passed' | 'failed' | 'inconclusive', newStatus: IssueStatus, notes: string, actualValue?: string) =>
      SeoVerificationLog.create({ issueId: issue._id, publicPageId: issue.publicPageId, auditRunId: run._id, previousStatus: prev, newStatus, verificationResult, method: 'automated', verifiedByName: 'System (re-scan)', actualValue, notes });

    if (fetchFailed || !r || ['not_checked', 'manual_review', 'not_applicable'].includes(r.status) || issue.checkMethod === 'manual') {
      const why = fetchFailed ? `the page could not be fetched (${fetchFailed})` : !r ? 'the check did not run' : issue.checkMethod === 'manual' ? 'this is a manual check' : `the check came back "${r.status.replace('_', ' ')}"`;
      issue.status = 'awaiting_verification';
      issue.latestDetectedAuditRunId = run._id as mongoose.Types.ObjectId;
      await issue.save();
      await log('inconclusive', 'awaiting_verification', `Could not verify automatically: ${why}.`);
      await addComment(issue._id as any, undefined, 'System', 'system', `Re-scan could not verify this fix: ${why}. A reviewer needs to confirm it.`);
      out.awaiting++;
      continue;
    }

    issue.latestDetectedAuditRunId = run._id as mongoose.Types.ObjectId;
    issue.latestResultStatus = r.status;
    if (r.status === 'pass') {
      issue.status = 'verified';
      issue.verifiedAt = new Date();
      issue.verificationAuditRunId = run._id as mongoose.Types.ObjectId;
      issue.verifiedBy = undefined;
      await issue.save();
      await log('passed', 'verified', 'The re-scan passes this check.', r.actualValue);
      await addComment(issue._id as any, undefined, 'System', 'system', `Verified by re-scan: ${r.finding || 'the check now passes'}.`);
      await SeoCheckResult.updateOne({ _id: r._id }, { $set: { issueId: issue._id } });
      await notify(issue.assignedBy ? issue.assignedBy : undefined, { type: 'fix_verified', title: `${issue.key} verified`, body: issue.title, issueId: issue._id as any, publicPageId: issue.publicPageId });
      await notify(issue.assignedTo, { type: 'fix_verified', title: `${issue.key} verified`, body: 'Your fix passed the re-scan.', issueId: issue._id as any, publicPageId: issue.publicPageId });
      out.verified++;
    } else {
      Object.assign(issue, issueFields(r));
      issue.status = 'in_progress';
      issue.rejectionReason = `The re-scan still reports "${r.status}": ${r.finding || r.actualValue || ''}`.slice(0, 2000);
      issue.detections = [...(issue.detections || []), detection(run, r)].slice(-DETECTION_CAP);
      await issue.save();
      await log('failed', 'in_progress', `Still ${r.status} after the fix: ${r.finding || ''}`, r.actualValue);
      await addComment(issue._id as any, undefined, 'System', 'system', `Re-scan: this check is still ${r.status}. ${r.finding || ''}`.trim());
      await notify(issue.assignedTo, { type: 'fix_rejected', title: `${issue.key}: the fix did not pass the re-scan`, body: r.finding, issueId: issue._id as any, publicPageId: issue.publicPageId });
      out.returned++;
    }
  }
  await refreshPageIssueCounts(run.publicPageId);
  return out;
}

/** Tell reviewers (or the person who assigned it) that a fix is waiting. */
export async function notifySubmitted(issue: ISeoIssue): Promise<void> {
  const ids = issue.assignedBy ? [String(issue.assignedBy)] : await reviewerIds();
  await Promise.all(ids.map((id) => notify(id, { type: 'fix_submitted', title: `${issue.key} is ready for review`, body: issue.title, issueId: issue._id as any, publicPageId: issue.publicPageId })));
}

/** Hourly: remind assignees of issues that are due soon or overdue — each at most once. */
export async function notifyDueIssues(dueSoonHours: number): Promise<{ dueSoon: number; overdue: number }> {
  const now = new Date();
  const soon = new Date(now.getTime() + dueSoonHours * 3600_000);
  const openish = OPEN_ISSUE_STATUSES.filter((s) => s !== 'ready_for_review' && s !== 'awaiting_verification');
  const dueSoon = await SeoIssue.find({ status: { $in: openish }, assignedTo: { $exists: true }, dueDate: { $gt: now, $lte: soon }, dueSoonNotifiedAt: { $exists: false } }).limit(200);
  for (const i of dueSoon) {
    await notify(i.assignedTo, { type: 'issue_due_soon', title: `${i.key} is due soon`, body: i.title, issueId: i._id as any, publicPageId: i.publicPageId });
    await SeoIssue.updateOne({ _id: i._id }, { $set: { dueSoonNotifiedAt: new Date() } });
  }
  const overdue = await SeoIssue.find({ status: { $in: openish }, assignedTo: { $exists: true }, dueDate: { $lte: now }, overdueNotifiedAt: { $exists: false } }).limit(200);
  for (const i of overdue) {
    await notify(i.assignedTo, { type: 'issue_overdue', title: `${i.key} is overdue`, body: i.title, issueId: i._id as any, publicPageId: i.publicPageId });
    if (i.assignedBy) await notify(i.assignedBy, { type: 'issue_overdue', title: `${i.key} is overdue`, body: `${i.assignedToName || 'The assignee'} has not finished it.`, issueId: i._id as any, publicPageId: i.publicPageId });
    await SeoIssue.updateOne({ _id: i._id }, { $set: { overdueNotifiedAt: new Date() } });
  }
  return { dueSoon: dueSoon.length, overdue: overdue.length };
}

