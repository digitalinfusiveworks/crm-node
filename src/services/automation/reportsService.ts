import mongoose from 'mongoose';
import AutomationCommLog from '../../models/AutomationCommLog';
import AutomationExecution from '../../models/AutomationExecution';
import AutomationStepLog from '../../models/AutomationStepLog';
import AutomationSuppression from '../../models/AutomationSuppression';
import { liveSuppression } from '../suppressionRules';
import AutomationWorkflow from '../../models/AutomationWorkflow';
import AutomationTemplate from '../../models/AutomationTemplate';
import Deal from '../../models/Deal';
import Lead from '../../models/Lead';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingWhatsAppTemplate from '../../models/MarketingWhatsAppTemplate';
import { getEmailProvider } from '../emailProvider';
import { getCurrentAccount, remainingCredits } from '../emailCreditService';
import { creditSummary } from '../usageCreditService';
import { bad } from './errors';
import { UNIT_MS } from './rules';
import { paginate, parsePaging } from './paging';

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const OK_OUT = ['queued', 'sent', 'delivered', 'read'];
export const rangeStart = (days: unknown): Date => { const d = [7, 30, 90, 365].includes(Number(days)) ? Number(days) : 30; return new Date(Date.now() - d * UNIT_MS.days); };
const pct = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

// ── Overview + analytics ────────────────────────────────────────────────────
export async function analytics(workspaceId: string, days: unknown) {
  const ws = oid(workspaceId); const from = rangeStart(days); const now = new Date();
  const [byStatus, execs, steps, perWorkflow, series, activeWorkflows, waiting, followUps, replies, skipReasons, reEngaged, deals] = await Promise.all([
    AutomationCommLog.aggregate([{ $match: { workspaceId: ws, direction: 'out', createdAt: { $gte: from } } }, { $group: { _id: { channel: '$channel', status: '$status' }, n: { $sum: 1 } } }]),
    AutomationExecution.aggregate([{ $match: { workspaceId: ws, startedAt: { $gte: from }, testRun: { $ne: true } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    AutomationStepLog.aggregate([{ $match: { workspaceId: ws, at: { $gte: from }, status: { $in: ['failed', 'retrying'] } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    AutomationExecution.aggregate([{ $match: { workspaceId: ws, startedAt: { $gte: from }, testRun: { $ne: true } } }, { $group: { _id: { w: '$workflowId', s: '$status' }, n: { $sum: 1 }, name: { $last: '$workflowName' } } }]),
    AutomationCommLog.aggregate([{ $match: { workspaceId: ws, createdAt: { $gte: from }, status: { $nin: ['skipped', 'failed'] } } }, { $group: { _id: { d: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } }, k: { $cond: [{ $eq: ['$direction', 'in'] }, 'replies', '$channel'] } }, n: { $sum: 1 } } }]),
    AutomationWorkflow.countDocuments({ workspaceId: ws, status: 'active' }),
    AutomationExecution.countDocuments({ workspaceId: ws, status: 'waiting', nextRunAt: { $gt: now } }),
    Promise.all([Lead.countDocuments({ workspaceId: ws, isDeleted: false, isSpam: false, followUpDate: { $ne: null, $lte: now }, status: { $nin: ['Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted'] } }), Deal.countDocuments({ workspaceId: ws, isDeleted: false, isSpam: false, followUpDate: { $ne: null, $lte: now }, stage: { $nin: ['won', 'lost'] } })]),
    AutomationCommLog.countDocuments({ workspaceId: ws, direction: 'in', createdAt: { $gte: from } }),
    AutomationCommLog.aggregate([{ $match: { workspaceId: ws, status: 'skipped', createdAt: { $gte: from } } }, { $group: { _id: { $arrayElemAt: [{ $split: [{ $ifNull: ['$skipReason', 'skipped'] }, ':'] }, 0] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]),
    // Re-engaged = a lead that replied after a workflow/campaign message went out in the period.
    AutomationCommLog.distinct('leadId', { workspaceId: ws, direction: 'in', createdAt: { $gte: from }, leadId: { $ne: null } }),
    // Association, NOT causation: deals that moved to Won while a workflow/campaign had messaged them.
    AutomationCommLog.distinct('dealId', { workspaceId: ws, direction: 'out', dealId: { $ne: null }, status: { $in: OK_OUT as any }, createdAt: { $gte: from } }),
  ]);
  const get = (ch: string, st: string[]) => byStatus.filter((r: any) => r._id.channel === ch && st.includes(r._id.status)).reduce((a: number, r: any) => a + r.n, 0);
  const emailSent = get('email', OK_OUT); const waSent = get('whatsapp', OK_OUT);
  const waDelivered = get('whatsapp', ['delivered', 'read']); const waRead = get('whatsapp', ['read']);
  const ex = Object.fromEntries(execs.map((r: any) => [r._id, r.n])) as Record<string, number>;
  const enrolled = Object.values(ex).reduce((a, b) => a + b, 0);
  const wfMap = new Map<string, any>();
  for (const r of perWorkflow as any[]) { const k = String(r._id.w); const o = wfMap.get(k) ?? { id: k, name: r.name, enrolled: 0, completed: 0, exited: 0, failed: 0, active: 0 }; o.enrolled += r.n; if (r._id.s === 'completed') o.completed += r.n; else if (r._id.s === 'exited') o.exited += r.n; else if (r._id.s === 'failed') o.failed += r.n; else if (['waiting', 'running'].includes(r._id.s)) o.active += r.n; wfMap.set(k, o); }
  const days_: Record<string, any> = {};
  for (const r of series as any[]) { const d = (days_[r._id.d] ??= { date: r._id.d, email: 0, whatsapp: 0, replies: 0 }); d[r._id.k] = r.n; }
  const wonDeals = deals.length ? await Deal.countDocuments({ workspaceId: ws, _id: { $in: deals }, stage: 'won' }) : 0;
  return {
    range: { days: Math.round((now.getTime() - from.getTime()) / UNIT_MS.days), from },
    cards: {
      activeWorkflows, enrolments: enrolled, completed: ex.completed ?? 0, exited: ex.exited ?? 0, failedExecutions: ex.failed ?? 0, inProgress: (ex.waiting ?? 0) + (ex.running ?? 0),
      messagesSent: emailSent + waSent, emailSent, whatsappSent: waSent, replies, reEngagedLeads: reEngaged.length, pendingFollowUps: followUps[0] + followUps[1], scheduledWaiting: waiting,
      failedSteps: (steps.find((s: any) => s._id === 'failed')?.n ?? 0), retries: (steps.find((s: any) => s._id === 'retrying')?.n ?? 0),
      dealsWonAfterMessages: wonDeals, dealsMessaged: deals.length,
    },
    rates: {
      completionRate: pct(ex.completed ?? 0, enrolled), replyRate: pct(replies, emailSent + waSent),
      whatsappDeliveredRate: pct(waDelivered, waSent), whatsappReadRate: pct(waRead, waSent),
      // The email provider (SMTP) does not report delivery, opens or clicks to us — so we do not show them.
      emailDeliveredRate: null as number | null,
    },
    notReported: ['Email delivered / opened / clicked are not reported by the current email provider and are not shown. “Sent” means the email was accepted for sending.', 'Deals Won is an association (the deal was messaged and later won), not proof the automation caused the sale.'],
    skipReasons: (skipReasons as any[]).map((r) => ({ reason: r._id, count: r.n })),
    workflows: [...wfMap.values()].map((w) => ({ ...w, completionRate: pct(w.completed, w.enrolled) })).sort((a, b) => b.enrolled - a.enrolled),
    series: Object.values(days_).sort((a: any, b: any) => a.date.localeCompare(b.date)),
  };
}

export async function recentActivity(workspaceId: string, limit = 8) {
  const rows: any[] = await AutomationCommLog.find({ workspaceId }).sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map(publicComm);
}

// ── History ─────────────────────────────────────────────────────────────────
export const publicComm = (l: any) => ({
  id: String(l._id), channel: l.channel, direction: l.direction, status: l.status, skipReason: l.skipReason ?? null, recordName: l.recordName ?? '', leadId: l.leadId ? String(l.leadId) : null, dealId: l.dealId ? String(l.dealId) : null,
  workflowId: l.workflowId ? String(l.workflowId) : null, workflowName: l.workflowName ?? null, campaignId: l.campaignId ? String(l.campaignId) : null, campaignName: l.campaignName ?? null, templateName: l.templateName ?? null,
  subject: l.subject ?? null, preview: l.preview ?? null, recipient: l.recipient ? (l.channel === 'whatsapp' ? `${'•'.repeat(Math.max(0, String(l.recipient).length - 4))}${String(l.recipient).slice(-4)}` : l.recipient) : null,
  errorCode: l.errorCode ?? null, errorMessage: l.errorMessage ?? null, retryCount: l.retryCount ?? 0, providerMessageId: l.providerMessageId ?? null,
  scheduledAt: l.scheduledAt ?? null, sentAt: l.sentAt ?? null, deliveredAt: l.deliveredAt ?? null, readAt: l.readAt ?? null, repliedAt: l.repliedAt ?? null, createdAt: l.createdAt,
});

export interface HistoryFilter { q?: string; channel?: string; status?: string; direction?: string; workflowId?: string; campaignId?: string; leadId?: string; dealId?: string; from?: string; to?: string; cursor?: string; limit?: number }
export function historyQuery(workspaceId: string, f: HistoryFilter): Record<string, any> {
  const q: Record<string, any> = { workspaceId: oid(workspaceId) };
  if (f.channel === 'email' || f.channel === 'whatsapp') q.channel = f.channel;
  if (f.status) q.status = String(f.status);
  if (f.direction === 'in' || f.direction === 'out') q.direction = f.direction;
  for (const k of ['workflowId', 'campaignId', 'leadId', 'dealId'] as const) if (f[k]) { if (!mongoose.isValidObjectId(f[k])) bad(`Invalid ${k}.`); q[k] = oid(f[k]); }
  if (f.q) q.$or = [{ recordName: { $regex: esc(String(f.q).slice(0, 80)), $options: 'i' } }, { workflowName: { $regex: esc(String(f.q).slice(0, 80)), $options: 'i' } }, { campaignName: { $regex: esc(String(f.q).slice(0, 80)), $options: 'i' } }, { subject: { $regex: esc(String(f.q).slice(0, 80)), $options: 'i' } }];
  const from = f.from ? new Date(f.from) : null; const to = f.to ? new Date(f.to) : null;
  if ((from && !Number.isNaN(+from)) || (to && !Number.isNaN(+to))) q.createdAt = { ...(from && !Number.isNaN(+from) ? { $gte: from } : {}), ...(to && !Number.isNaN(+to) ? { $lte: to } : {}) };
  return q;
}
export async function history(workspaceId: string, f: HistoryFilter & { page?: unknown }) {
  const limit = Math.min(Math.max(Number(f.limit) || 25, 1), 100);
  const q = historyQuery(workspaceId, f);
  // Page-number mode (?page=): used by the History screen. Without it the old cursor mode below still works.
  const pr = parsePaging(f as any, { defaultLimit: 25, maxLimit: 100 });
  if (pr.paged) { const { rows, meta } = await paginate<any>(AutomationCommLog, q, { _id: -1 }, pr, 0); return { items: rows.map(publicComm), nextCursor: null, ...meta }; }
  if (f.cursor) { if (!mongoose.isValidObjectId(f.cursor)) bad('Invalid cursor.'); q._id = { $lt: oid(f.cursor) }; }
  const rows: any[] = await AutomationCommLog.find(q).sort({ _id: -1 }).limit(limit + 1).lean();
  const more = rows.length > limit; const page = more ? rows.slice(0, limit) : rows;
  return { items: page.map(publicComm), nextCursor: more ? String(page[page.length - 1]._id) : null };
}

export const publicExecution = (e: any) => ({
  id: String(e._id), workflowId: String(e.workflowId), workflowName: e.workflowName, workflowVersion: e.workflowVersion, triggerType: e.triggerType, recordType: e.recordType, recordName: e.recordName, leadId: e.leadId ? String(e.leadId) : null, dealId: e.dealId ? String(e.dealId) : null,
  status: e.status, currentStepId: e.currentStepId ?? null, nextRunAt: e.status === 'waiting' ? e.nextRunAt : null, startedAt: e.startedAt, completedAt: e.completedAt ?? null, exitReason: e.exitReason ?? null, failureReason: e.failureReason ?? null, stepCount: e.stepCount, attempts: e.attempts,
});
export async function executions(workspaceId: string, f: { workflowId?: string; leadId?: string; dealId?: string; status?: string; cursor?: string; limit?: number; page?: unknown }) {
  const limit = Math.min(Math.max(Number(f.limit) || 25, 1), 100);
  const q: Record<string, any> = { workspaceId: oid(workspaceId), testRun: { $ne: true } };
  for (const k of ['workflowId', 'leadId', 'dealId'] as const) if (f[k]) { if (!mongoose.isValidObjectId(f[k])) bad(`Invalid ${k}.`); q[k] = oid(f[k]); }
  if (f.status) q.status = String(f.status);
  const pr = parsePaging(f as any, { defaultLimit: 25, maxLimit: 100 });
  if (pr.paged) { const { rows, meta } = await paginate<any>(AutomationExecution, q, { _id: -1 }, pr, 0); return { items: rows.map(publicExecution), nextCursor: null, ...meta }; }
  if (f.cursor) { if (!mongoose.isValidObjectId(f.cursor)) bad('Invalid cursor.'); q._id = { $lt: oid(f.cursor) }; }
  const rows: any[] = await AutomationExecution.find(q).sort({ _id: -1 }).limit(limit + 1).lean();
  const more = rows.length > limit; const page = more ? rows.slice(0, limit) : rows;
  return { items: page.map(publicExecution), nextCursor: more ? String(page[page.length - 1]._id) : null };
}
export async function executionDetail(workspaceId: string, id: string) {
  if (!mongoose.isValidObjectId(id)) bad('Invalid id.');
  const e: any = await AutomationExecution.findOne({ _id: id, workspaceId }).lean();
  if (!e) return null;
  const [steps, msgs] = await Promise.all([AutomationStepLog.find({ executionId: e._id }).sort({ seq: 1, at: 1 }).lean(), AutomationCommLog.find({ executionId: e._id }).sort({ createdAt: 1 }).lean()]);
  return { execution: publicExecution(e), steps: (steps as any[]).map((s) => ({ id: String(s._id), stepId: s.stepId, type: s.stepType, title: s.title, status: s.status, detail: s.detail, errorCode: s.errorCode, errorMessage: s.errorMessage, at: s.at, seq: s.seq })), messages: (msgs as any[]).map(publicComm) };
}

// ── Timeline on a lead / deal ───────────────────────────────────────────────
const MESSAGE_LABEL: Record<string, string> = { queued: 'queued', sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed', skipped: 'not sent', uncertain: 'uncertain', received: 'received', replied: 'replied', sending: 'sending' };
export async function timeline(workspaceId: string, ids: { leadId?: string; dealId?: string }, limit = 60) {
  const or: any[] = [];
  if (ids.leadId) { if (!mongoose.isValidObjectId(ids.leadId)) bad('Invalid leadId.'); or.push({ leadId: oid(ids.leadId) }); }
  if (ids.dealId) { if (!mongoose.isValidObjectId(ids.dealId)) bad('Invalid dealId.'); or.push({ dealId: oid(ids.dealId) }); }
  if (!or.length) bad('Provide leadId or dealId.');
  const ws = oid(workspaceId);
  const [comms, execs, steps] = await Promise.all([
    AutomationCommLog.find({ workspaceId: ws, $or: or }).sort({ createdAt: -1 }).limit(limit).lean(),
    AutomationExecution.find({ workspaceId: ws, testRun: { $ne: true }, $or: or }).sort({ startedAt: -1 }).limit(30).lean(),
    AutomationStepLog.find({ workspaceId: ws, $or: or, stepType: { $in: ['update_status', 'add_tag', 'remove_tag', 'create_followup', 'notify_owner', 'notify_manager', 'add_note'] }, status: { $in: ['success', 'failed'] } }).sort({ at: -1 }).limit(40).lean(),
  ]);
  const events: any[] = [];
  for (const c of comms as any[]) {
    const out = c.direction === 'out';
    events.push({ id: `m${c._id}`, kind: 'message', at: c.createdAt, channel: c.channel, status: c.status,
      title: out ? `${c.channel === 'email' ? 'Email' : 'WhatsApp'} ${MESSAGE_LABEL[c.status] ?? c.status}${c.subject ? `: ${c.subject}` : c.templateName ? `: ${c.templateName}` : ''}` : `WhatsApp reply received`,
      detail: c.status === 'skipped' || c.status === 'failed' || c.status === 'uncertain' ? (c.errorMessage || c.skipReason || null) : (c.preview || null), source: c.workflowName ? `Workflow: ${c.workflowName}` : c.campaignName ? `Campaign: ${c.campaignName}` : null, repliedAt: c.repliedAt ?? null });
  }
  for (const e of execs as any[]) {
    events.push({ id: `e${e._id}`, kind: 'workflow', at: e.startedAt, status: 'enrolled', title: `Enrolled in workflow “${e.workflowName}”`, detail: null, source: null });
    if (e.completedAt && e.status !== 'cancelled') events.push({ id: `x${e._id}`, kind: 'workflow', at: e.completedAt, status: e.status, title: e.status === 'completed' ? `Workflow “${e.workflowName}” completed` : e.status === 'exited' ? `Workflow “${e.workflowName}” stopped (${String(e.exitReason || '').replace(/_/g, ' ')})` : `Workflow “${e.workflowName}” failed`, detail: e.failureReason ?? null, source: null });
    if (e.status === 'waiting') events.push({ id: `w${e._id}`, kind: 'workflow', at: e.nextRunAt, status: 'scheduled', title: `Next step of “${e.workflowName}” scheduled`, detail: null, source: null, future: true });
  }
  for (const s of steps as any[]) events.push({ id: `s${s._id}`, kind: 'step', at: s.at, status: s.status, title: s.detail || s.title, detail: s.errorMessage ?? null, source: null });
  events.sort((a, b) => +new Date(b.at) - +new Date(a.at));
  return events.slice(0, limit);
}

// ── Integrations ────────────────────────────────────────────────────────────
export async function integrations(workspaceId: string) {
  const provider = getEmailProvider();
  const [acct, wa, supp, conns, tplCount] = await Promise.all([
    getCurrentAccount(workspaceId).catch(() => null), creditSummary(workspaceId, 'whatsappCredits').catch(() => null),
    AutomationSuppression.countDocuments({ workspaceId, ...liveSuppression() }),
    MarketingConnection.find({ workspaceId, provider: 'whatsapp', status: { $ne: 'disconnected' } }).sort({ displayName: 1 }).lean(),
    MarketingWhatsAppTemplate.aggregate([{ $match: { workspaceId: oid(workspaceId) } }, { $group: { _id: { c: '$connectionId', s: '$status' }, n: { $sum: 1 } } }]),
  ]);
  return {
    email: {
      provider: provider.name === 'log' ? 'Log only (development — nothing is delivered)' : 'Cubigent email service', connected: true, live: provider.name !== 'log',
      creditsRemaining: acct ? remainingCredits(acct as any) : null, suppressed: supp,
      notes: ['Emails go through Cubigent’s email service, sent in your workspace name with replies to the account owner.', 'Each email uses one email credit. Every automated email carries an unsubscribe link.', 'Addresses that bounce or report spam are blocked automatically. Opens and clicks are not tracked.'],
    },
    whatsapp: {
      credits: wa && (wa as any).metered ? { available: (wa as any).available } : null,
      connections: (conns as any[]).map((c) => ({ id: String(c._id), name: c.displayName, status: c.status, statusReason: c.statusReason ?? null, phone: c.metadata?.displayPhoneNumber ?? null, quality: c.metadata?.qualityRating ?? null, sandbox: !!c.sandbox, approvedTemplates: (tplCount as any[]).filter((t) => String(t._id.c) === String(c._id) && t._id.s === 'APPROVED').reduce((a, t) => a + t.n, 0), totalTemplates: (tplCount as any[]).filter((t) => String(t._id.c) === String(c._id)).reduce((a, t) => a + t.n, 0) })),
      manageIn: '/dashboard/marketing/integrations',
    },
  };
}

export async function listSuppressions(workspaceId: string, q?: string, query?: Record<string, unknown>) {
  const f: any = { workspaceId: oid(workspaceId), ...liveSuppression() }; if (q) f.address = { $regex: esc(String(q).slice(0, 80).toLowerCase()) };
  const { rows, meta } = await paginate<any>(AutomationSuppression, f, { createdAt: -1, _id: -1 }, parsePaging(query, { defaultLimit: 10, maxLimit: 100 }), 200);
  return { items: rows.map((s) => ({ id: String(s._id), address: s.address, reason: s.reason, source: s.source, createdAt: s.createdAt, expiresAt: s.expiresAt ?? null })), ...(meta || {}) };
}

export async function templateUsage(workspaceId: string) { return AutomationTemplate.countDocuments({ workspaceId, archived: false }); }
