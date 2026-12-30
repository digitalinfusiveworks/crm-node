import mongoose from 'mongoose';
import SeoIssue from '../../models/SeoIssue';
import { escapeRegex, cleanQueryString, clampInt } from '../blogRules';
import { CATEGORIES, ISSUE_STATUSES, IssueStatus, OPEN_ISSUE_STATUSES, PAGE_TYPES, PRIORITIES, SEVERITIES } from './constants';
import { SeoActor } from './access';

const oid = (v: string | undefined) => (v && mongoose.Types.ObjectId.isValid(v) ? new mongoose.Types.ObjectId(v) : null);
const oneOf = <T extends string>(v: string | undefined, allowed: readonly T[]): T | undefined => (v && (allowed as readonly string[]).includes(v) ? (v as T) : undefined);
const date = (v: string | undefined, endOfDay = false): Date | undefined => {
  if (!v) return undefined;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) && endOfDay ? `${v}T23:59:59.999Z` : v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};
const num = (v: string | undefined): number | undefined => { if (v === undefined || v === '') return undefined; const n = Number(v); return Number.isFinite(n) ? n : undefined; };

export const paging = (q: Record<string, any>, def = 25, max = 100) => {
  const limit = clampInt(q.limit, def, 1, max);
  const page = clampInt(q.page, 1, 1, 100000);
  return { page, limit, skip: (page - 1) * limit };
};

/** Filter for the page list. `assignedTo` needs an extra lookup, so it is resolved here. */
export async function buildPageFilter(q: Record<string, any>): Promise<Record<string, any>> {
  const f: Record<string, any> = {};
  if (q.includeInactive !== '1') f.isActive = true;
  const search = cleanQueryString(q.search);
  if (search) { const re = { $regex: escapeRegex(search), $options: 'i' }; f.$or = [{ title: re }, { path: re }, { category: re }]; }
  const category = cleanQueryString(q.category); if (category) f.category = category;
  const pageType = oneOf(cleanQueryString(q.pageType), PAGE_TYPES); if (pageType) f.pageType = pageType;
  const source = oneOf(cleanQueryString(q.source), ['static', 'blog', 'glossary'] as const); if (source) f.source = source;
  const st = cleanQueryString(q.auditStatus);
  if (st === 'never') f.lastAuditedAt = { $exists: false };
  else if (st === 'audited') f.lastAuditedAt = { $exists: true };
  else if (st && ['failed', 'queued', 'running'].includes(st)) f.auditStatus = st;
  const min = num(q.scoreMin); const max = num(q.scoreMax);
  if (min !== undefined || max !== undefined) f.latestSeoScore = { ...(min !== undefined ? { $gte: min } : {}), ...(max !== undefined ? { $lte: max } : {}) };
  if (q.hasOpenIssues === '1') f.openIssueCount = { $gt: 0 };
  const from = date(cleanQueryString(q.auditedFrom)); const to = date(cleanQueryString(q.auditedTo), true);
  if (from || to) f.lastAuditedAt = { ...(f.lastAuditedAt || {}), ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  const sev = oneOf(cleanQueryString(q.severity), SEVERITIES);
  const dev = cleanQueryString(q.assignedTo);
  if (sev || dev) {
    const ids = await SeoIssue.find({ status: { $in: OPEN_ISSUE_STATUSES }, ...(sev ? { severity: sev } : {}), ...(oid(dev) ? { assignedTo: oid(dev) } : {}) }).distinct('publicPageId');
    f._id = { $in: ids };
  }
  return f;
}

export const PAGE_SORTS: Record<string, Record<string, 1 | -1>> = {
  title: { title: 1 }, score_asc: { latestSeoScore: 1, title: 1 }, score_desc: { latestSeoScore: -1, title: 1 },
  recent: { lastAuditedAt: -1 }, issues: { openIssueCount: -1, title: 1 }, path: { path: 1 },
};

/** Filter for the issue list. A developer (no "read all") is always limited to what is assigned to them — enforced here, not in the browser. */
export function buildIssueFilter(q: Record<string, any>, actor: SeoActor): Record<string, any> {
  const f: Record<string, any> = {};
  const status = cleanQueryString(q.status);
  if (status === 'open') f.status = { $in: OPEN_ISSUE_STATUSES };
  else if (status === 'closed') f.status = { $in: ['verified', 'wont_fix'] };
  else if (status) {
    const list = status.split(',').map((s) => s.trim()).filter((s): s is IssueStatus => (ISSUE_STATUSES as readonly string[]).includes(s));
    if (list.length) f.status = { $in: list };
  }
  const sev = oneOf(cleanQueryString(q.severity), SEVERITIES); if (sev) f.severity = sev;
  const pri = oneOf(cleanQueryString(q.priority), PRIORITIES); if (pri) f.priority = pri;
  const cat = oneOf(cleanQueryString(q.category), CATEGORIES); if (cat) f.category = cat;
  const page = oid(cleanQueryString(q.pageId)); if (page) f.publicPageId = page;
  const search = cleanQueryString(q.search);
  if (search) { const re = { $regex: escapeRegex(search), $options: 'i' }; f.$or = [{ key: re }, { title: re }, { ruleKey: re }]; }
  const created: Record<string, Date> = {};
  const cf = date(cleanQueryString(q.createdFrom)); const ct = date(cleanQueryString(q.createdTo), true);
  if (cf) created.$gte = cf; if (ct) created.$lte = ct;
  if (Object.keys(created).length) f.createdAt = created;
  const due: Record<string, Date> = {};
  const df = date(cleanQueryString(q.dueFrom)); const dt = date(cleanQueryString(q.dueTo), true);
  if (df) due.$gte = df; if (dt) due.$lte = dt;
  if (q.overdue === '1') { due.$lte = new Date(); f.status = { $in: OPEN_ISSUE_STATUSES.filter((s) => s !== 'ready_for_review' && s !== 'awaiting_verification') }; }
  if (Object.keys(due).length) f.dueDate = due;

  const who = cleanQueryString(q.assignedTo);
  if (!actor.can.read) {
    // A developer is confined to their own issues. A filter can only narrow that, never widen it: asking for
    // "unassigned" or for somebody else's issues therefore matches nothing, and anything else means "mine".
    const me = oid(actor.id);
    const wantsOthers = who === 'unassigned' || (!!oid(who) && who !== actor.id);
    f.assignedTo = wantsOthers || !me ? { $in: [] } : me;
    return f;
  }
  if (who === 'unassigned') f.assignedTo = { $exists: false };
  else if (who === 'me') f.assignedTo = oid(actor.id);
  else if (oid(who)) f.assignedTo = oid(who);
  return f;
}

export const ISSUE_SORTS: Record<string, Record<string, 1 | -1>> = {
  newest: { createdAt: -1 }, oldest: { createdAt: 1 }, priority: { priority: 1, createdAt: -1 },
  due: { dueDate: 1, priority: 1 }, updated: { updatedAt: -1 }, number: { number: -1 },
};
