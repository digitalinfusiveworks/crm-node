import { Request, Response } from 'express';
import mongoose from 'mongoose';
import PopupSubmission from '../models/PopupSubmission';
import PopupForm from '../models/PopupForm';
import PopupEvent from '../models/PopupEvent';
import Lead from '../models/Lead';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import { sendErrorResponse } from '../utils/errorResponse';
import { beginCsv, timestampedFilename } from '../utils/csv';
import { CRM_STATUSES, LIMITS, normalizeTags } from '../config/popupForms';
import { actorFromReq, audit, loadCampaignMap, processSubmissionCrm } from '../services/popupFormService';
import { createActivityNotification } from '../services/notificationService';

const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Shared by list + export so a CSV always matches what was on screen. */
function buildFilter(workspaceId: string, q: Record<string, any>) {
  const filter: any = { workspaceId, isDeleted: { $ne: true } };
  const popupId = q.popup_id || q.popupId;
  const campaignId = q.campaign_id || q.campaignId;
  if (popupId && mongoose.isValidObjectId(popupId)) filter.popupId = popupId;
  if (campaignId === 'none') filter.campaignId = null;
  else if (campaignId && mongoose.isValidObjectId(campaignId)) filter.campaignId = campaignId;
  const from = q.start_date || q.from || q.dateFrom;
  const to = q.end_date || q.to || q.dateTo;
  if (from || to) {
    filter.submittedAt = {};
    if (from && !isNaN(new Date(from).getTime())) filter.submittedAt.$gte = new Date(from);
    if (to && !isNaN(new Date(to).getTime())) {
      const end = new Date(to);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) end.setHours(23, 59, 59, 999);
      filter.submittedAt.$lte = end;
    }
    if (!Object.keys(filter.submittedAt).length) delete filter.submittedAt;
  }
  if (q.source) filter.referrerHost = q.source === 'direct' ? '' : String(q.source);
  if (q.utm_source || q.utmSource) {
    const u = String(q.utm_source || q.utmSource);
    filter.utmSource = u === '(none)' ? '' : u;
  }
  if (q.device) filter.device = String(q.device);
  const crmStatus = q.crm_status || q.crmStatus;
  if (crmStatus === 'with_lead') filter.leadId = { $ne: null };
  else if (crmStatus === 'without_lead') filter.leadId = null;
  else if (crmStatus && (CRM_STATUSES as readonly string[]).includes(crmStatus)) filter.crmStatus = crmStatus;
  if (q.tag) filter.tags = String(q.tag);
  const search = String(q.search || q.q || '').trim();
  if (search) {
    const rx = new RegExp(escapeRx(search), 'i');
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }, { company: rx }];
  }
  return filter;
}

async function peopleMap(ids: Array<{ id: any; model: any }>) {
  const userIds = ids.filter((x) => x.id && x.model === 'User').map((x) => x.id);
  const memberIds = ids.filter((x) => x.id && x.model === 'TeamMember').map((x) => x.id);
  const [users, members] = await Promise.all([
    userIds.length ? User.find({ _id: { $in: userIds } }).select('name').lean() : [],
    memberIds.length ? TeamMember.find({ _id: { $in: memberIds } }).select('name').lean() : [],
  ]);
  return new Map([...users, ...members].map((p: any) => [String(p._id), p.name]));
}

function serialize(s: any, popupName: Map<string, string>, campaigns: Map<string, any>, people: Map<string, string>) {
  return {
    _id: s._id,
    popupId: s.popupId,
    popupName: popupName.get(String(s.popupId)) || 'Deleted popup',
    popupVersion: s.popupVersion,
    campaignId: s.campaignId,
    campaignName: s.campaignId ? campaigns.get(String(s.campaignId))?.name || null : null,
    name: s.name || '',
    email: s.email || '',
    phone: s.phone || '',
    company: s.company || '',
    data: s.data || {},
    fields: [...(s.fieldsSnapshot || [])].sort((a: any, b: any) => a.order - b.order),
    sourceUrl: s.sourceUrl,
    landingPage: s.landingPage,
    referrer: s.referrer,
    source: s.referrerHost || 'direct',
    utmSource: s.utmSource,
    utmMedium: s.utmMedium,
    utmCampaign: s.utmCampaign,
    utmTerm: s.utmTerm,
    utmContent: s.utmContent,
    device: s.device,
    browser: s.browser,
    visitorType: s.visitorType,
    ipAddress: s.ipAddress || '',
    leadId: s.leadId,
    dealId: s.dealId,
    crmStatus: s.crmStatus,
    crmError: s.crmError || '',
    tags: s.tags || [],
    assignedTo: s.assignedToId ? { id: s.assignedToId, model: s.assignedToModel, name: people.get(String(s.assignedToId)) || '' } : null,
    submittedAt: s.submittedAt,
  };
}

async function hydrate(items: any[], workspaceId: string) {
  const popupIds = [...new Set(items.map((s) => String(s.popupId)))];
  const [popups, campaigns, people] = await Promise.all([
    PopupForm.find({ _id: { $in: popupIds }, workspaceId }).select('name').lean(),
    loadCampaignMap(workspaceId, items.map((s) => s.campaignId)),
    peopleMap(items.map((s) => ({ id: s.assignedToId, model: s.assignedToModel }))),
  ]);
  const popupName = new Map(popups.map((p: any) => [String(p._id), p.name]));
  return items.map((s) => serialize(s, popupName, campaigns, people));
}

export async function listSubmissions(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId);
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const filter = buildFilter(workspaceId, req.query as any);
    const [items, total, sources, utmSources] = await Promise.all([
      PopupSubmission.find(filter).sort({ submittedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PopupSubmission.countDocuments(filter),
      // Facets for the filter dropdowns (workspace-wide, not just this page).
      PopupSubmission.distinct('referrerHost', { workspaceId, isDeleted: { $ne: true } }),
      PopupSubmission.distinct('utmSource', { workspaceId, isDeleted: { $ne: true } }),
    ]);
    res.json({
      submissions: await hydrate(items, workspaceId),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      facets: {
        sources: ['direct', ...sources.filter(Boolean).sort()].slice(0, 100),
        utmSources: utmSources.filter(Boolean).sort().slice(0, 100),
      },
    });
  } catch (err) {
    sendErrorResponse(res, err, '[popupSubmissions/list]');
  }
}

export async function getSubmission(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId);
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Submission not found' }); return; }
    const s = await PopupSubmission.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } }).lean();
    if (!s) { res.status(404).json({ message: 'Submission not found' }); return; }
    // Lifecycle (popup_submission_events): what this visitor's session did
    // with this popup leading up to THIS submit — bounded below by any
    // earlier submission in the same session, so two submits in one session
    // each get their own timeline.
    let events: any[] = [];
    if (s.sessionId) {
      const submittedAt = new Date(s.submittedAt);
      const sessionEvents = await PopupEvent.find({ popupId: s.popupId, sessionId: s.sessionId })
        .sort({ eventAt: 1 }).limit(300).select('eventType eventAt pagePath metadata submissionId').lean();
      const prevSubmit = sessionEvents
        .filter((e: any) => e.eventType === 'submitted' && String(e.submissionId) !== String(s._id) && new Date(e.eventAt) < submittedAt)
        .map((e: any) => new Date(e.eventAt).getTime())
        .pop() || 0;
      events = sessionEvents.filter((e: any) => {
        const t = new Date(e.eventAt).getTime();
        if (t <= prevSubmit || t > submittedAt.getTime() + 2000) return false;
        return e.eventType !== 'submitted' || String(e.submissionId) === String(s._id);
      });
    } else {
      events = await PopupEvent.find({ submissionId: s._id }).select('eventType eventAt pagePath metadata').lean();
    }
    const [submission] = await hydrate([s], workspaceId);
    const lead = s.leadId ? await Lead.findOne({ _id: s.leadId, workspaceId }).select('name status isDeleted').lean() : null;
    res.json({ submission: { ...submission, lead: lead && !(lead as any).isDeleted ? { _id: lead._id, name: (lead as any).name, status: (lead as any).status } : null }, events });
  } catch (err) {
    sendErrorResponse(res, err, '[popupSubmissions/get]');
  }
}

async function softDelete(workspaceId: string, ids: string[]) {
  const subs = await PopupSubmission.find({ _id: { $in: ids }, workspaceId, isDeleted: { $ne: true } }).select('popupId').lean();
  if (!subs.length) return 0;
  await PopupSubmission.updateMany({ _id: { $in: subs.map((s) => s._id) } }, { $set: { isDeleted: true, deletedAt: new Date() } });
  const perPopup = new Map<string, number>();
  for (const s of subs) perPopup.set(String(s.popupId), (perPopup.get(String(s.popupId)) || 0) + 1);
  await Promise.all([...perPopup.entries()].map(([pid, n]) => PopupForm.updateOne({ _id: pid }, { $inc: { 'stats.submissions': -n } })));
  return subs.length;
}

export async function deleteSubmission(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Submission not found' }); return; }
    const n = await softDelete(actor.workspaceId, [String(req.params.id)]);
    if (!n) { res.status(404).json({ message: 'Submission not found' }); return; }
    void audit({ workspaceId: actor.workspaceId, action: 'delete', entityType: 'submission', entityId: String(req.params.id), actor });
    res.json({ message: 'Submission deleted' });
  } catch (err) {
    sendErrorResponse(res, err, '[popupSubmissions/delete]');
  }
}

function idList(body: any): string[] {
  return (Array.isArray(body?.ids) ? body.ids : Array.isArray(body?.submissionIds) ? body.submissionIds : [])
    .filter((id: any) => mongoose.isValidObjectId(id)).slice(0, 500).map(String);
}

export async function bulkDelete(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const ids = idList(req.body);
    if (!ids.length) { res.status(400).json({ message: 'ids is required' }); return; }
    const n = await softDelete(actor.workspaceId, ids);
    void audit({ workspaceId: actor.workspaceId, action: 'bulk_delete', entityType: 'submission', actor, details: { count: n } });
    res.json({ message: `${n} submission(s) deleted`, deleted: n });
  } catch (err) {
    sendErrorResponse(res, err, '[popupSubmissions/bulkDelete]');
  }
}

async function validateAssignee(workspaceId: string, id: string, model: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(id)) return false;
  if (model === 'User') return String(id) === String(workspaceId);
  return !!(await TeamMember.exists({ _id: id, invitedBy: workspaceId, isDeleted: { $ne: true } }));
}

/** Assign submission(s) — and, when they have a lead, the lead too. */
export async function assignSubmissions(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const ids = req.params.id ? [String(req.params.id)] : idList(req.body);
    const { assigneeId, assigneeModel } = req.body || {};
    if (!ids.length) { res.status(400).json({ message: 'ids is required' }); return; }
    const model = assigneeModel === 'User' ? 'User' : 'TeamMember';
    if (!(await validateAssignee(actor.workspaceId, assigneeId, model))) { res.status(400).json({ message: 'Assignee not found in this workspace' }); return; }
    const subs = await PopupSubmission.find({ _id: { $in: ids }, workspaceId: actor.workspaceId, isDeleted: { $ne: true } });
    const leadIds: any[] = subs.map((s) => s.leadId).filter(Boolean);
    await PopupSubmission.updateMany({ _id: { $in: subs.map((s) => s._id) } }, { $set: { assignedToId: assigneeId, assignedToModel: model } });
    if (leadIds.length) {
      const now = new Date();
      await Lead.updateMany(
        { _id: { $in: leadIds }, workspaceId: actor.workspaceId },
        { $set: { assignedToId: assigneeId, assignedToModel: model, lastActivityAt: now }, $push: { activity: { $each: [{ at: now, text: 'Assigned from Popup Forms submissions', type: 'assigned', actor: 'Popup Forms' }], $position: 0 } } },
      );
    }
    if (String(assigneeId) !== actor.id) {
      void createActivityNotification({
        workspaceId: actor.workspaceId,
        actorId: actor.id,
        baseRecipientIds: [String(assigneeId)],
        module: 'lead',
        event: 'assigned',
        title: subs.length > 1 ? `${subs.length} popup submissions assigned to you` : 'Popup submission assigned to you',
        message: subs.length === 1 ? `${subs[0].name || subs[0].email || 'A visitor'} — assigned from Popup Forms` : 'Assigned from Popup Forms',
        link: subs.length === 1 && subs[0].leadId ? `/dashboard/leads?openId=${subs[0].leadId}` : '/dashboard/popup-forms?tab=submissions',
      }).catch(() => {});
    }
    void audit({ workspaceId: actor.workspaceId, action: 'assign', entityType: 'submission', actor, details: { count: subs.length, assigneeId } });
    res.json({ message: `${subs.length} submission(s) assigned`, updated: subs.length, leadsUpdated: leadIds.length });
  } catch (err) {
    sendErrorResponse(res, err, '[popupSubmissions/assign]');
  }
}

export async function bulkTag(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const ids = idList(req.body);
    const tags = normalizeTags(Array.isArray(req.body?.tags) ? req.body.tags : [req.body?.tag]);
    if (!ids.length || !tags.length) { res.status(400).json({ message: 'ids and tags are required' }); return; }
    const subs = await PopupSubmission.find({ _id: { $in: ids }, workspaceId: actor.workspaceId, isDeleted: { $ne: true } }).select('leadId').lean();
    await PopupSubmission.updateMany({ _id: { $in: subs.map((s) => s._id) } }, { $addToSet: { tags: { $each: tags } } });
    const leadIds: any[] = subs.map((s) => s.leadId).filter(Boolean);
    if (leadIds.length) await Lead.updateMany({ _id: { $in: leadIds }, workspaceId: actor.workspaceId }, { $addToSet: { tags: { $each: tags } } });
    void audit({ workspaceId: actor.workspaceId, action: 'tag', entityType: 'submission', actor, details: { count: subs.length, tags } });
    res.json({ message: `Tagged ${subs.length} submission(s)`, updated: subs.length, leadsUpdated: leadIds.length });
  } catch (err) {
    sendErrorResponse(res, err, '[popupSubmissions/tag]');
  }
}

/** Create (or re-link) the CRM lead for one submission on demand. */
export async function createLeadFromSubmission(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Submission not found' }); return; }
    const s = await PopupSubmission.findOne({ _id: req.params.id, workspaceId: actor.workspaceId, isDeleted: { $ne: true } });
    if (!s) { res.status(404).json({ message: 'Submission not found' }); return; }
    if (s.leadId && (await Lead.exists({ _id: s.leadId, isDeleted: { $ne: true } }))) {
      res.status(409).json({ message: 'This submission already has a lead', leadId: s.leadId });
      return;
    }
    const popup = await PopupForm.findOne({ _id: s.popupId, workspaceId: actor.workspaceId }).lean();
    const crm = (popup as any)?.publishedConfig?.crm || (popup as any)?.crm || {};
    const { assigneeId, assigneeModel } = req.body || {};
    let assigneeOverride = null;
    if (assigneeId) {
      const model = assigneeModel === 'User' ? 'User' : 'TeamMember';
      if (!(await validateAssignee(actor.workspaceId, assigneeId, model))) { res.status(400).json({ message: 'Assignee not found in this workspace' }); return; }
      assigneeOverride = { id: String(assigneeId), model: model as 'User' | 'TeamMember' };
    }
    // Rebuild field definitions from the snapshot so a since-edited popup
    // still maps this submission's answers correctly.
    const liveFields: any[] = (popup as any)?.publishedConfig?.fields || (popup as any)?.fields || [];
    const fields = (s.fieldsSnapshot || []).map((snap: any) => ({ ...(liveFields.find((f) => f.id === snap.id) || {}), ...snap, crmField: liveFields.find((f) => f.id === snap.id)?.crmField || snap.crmField || 'custom' }));
    const result = await processSubmissionCrm({
      workspaceId: actor.workspaceId,
      popup: { _id: s.popupId, name: (popup as any)?.name || 'Popup' },
      crm: { ...crm, enabled: true, createLead: true, contactAction: 'create_or_update' },
      fields,
      data: s.data,
      tracking: { sourceUrl: s.sourceUrl, referrerHost: s.referrerHost, utmSource: s.utmSource, utmMedium: s.utmMedium, utmCampaign: s.utmCampaign },
      followUpDays: 0,
      assigneeOverride,
    });
    if (!result.leadId) { res.status(400).json({ message: result.error || 'Could not create a lead from this submission', status: result.status }); return; }
    s.leadId = result.leadId as any;
    s.dealId = (result.dealId as any) || s.dealId;
    s.crmStatus = result.status as any;
    s.crmError = '';
    if (result.assignee) { s.assignedToId = result.assignee.id as any; s.assignedToModel = result.assignee.model; }
    await s.save();
    void audit({ workspaceId: actor.workspaceId, action: 'create_lead', entityType: 'submission', entityId: s._id as any, actor, details: { leadId: result.leadId, status: result.status } });
    res.status(201).json({ message: result.status === 'lead_updated' ? 'Linked to the existing lead with the same email/phone' : 'Lead created', leadId: result.leadId, crmStatus: result.status });
  } catch (err) {
    sendErrorResponse(res, err, '[popupSubmissions/createLead]');
  }
}

/**
 * CSV column names for the form's own fields, made unique so a spreadsheet
 * never shows two identical headers: a field that shares a name with a fixed
 * column becomes "Company (form)", and same-named fields from different
 * popups become "Email (form 2)", "Email (form 3)"…
 */
export function uniqueFieldHeaders(labels: string[], reserved: string[]): string[] {
  const used = new Set(reserved.map((h) => h.trim().toLowerCase()));
  return labels.map((raw) => {
    const label = String(raw || 'Field').trim() || 'Field';
    let name = label;
    for (let n = 1; used.has(name.toLowerCase()); n++) name = n === 1 ? `${label} (form)` : `${label} (form ${n})`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** POST /submissions/export — CSV of the filtered set (or explicit ids). */
export async function exportSubmissions(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const body = req.body || {};
    const ids = idList(body);
    const filter = ids.length ? { workspaceId: actor.workspaceId, isDeleted: { $ne: true }, _id: { $in: ids } } : buildFilter(actor.workspaceId, { ...(body.filters || {}), ...(req.query || {}) });
    const total = await PopupSubmission.countDocuments(filter);
    if (total > LIMITS.exportRowCap) {
      res.status(413).json({ message: `That's ${total} rows — narrow the filters to under ${LIMITS.exportRowCap}` });
      return;
    }
    const items = await PopupSubmission.find(filter).sort({ submittedAt: -1 }).lean();
    const rows = await hydrate(items, actor.workspaceId);

    // Field columns = union across popups, keyed by popup + field key so two
    // popups' "Email" fields share a column only when their keys match.
    const fieldCols: Array<{ key: string; label: string }> = [];
    const seen = new Set<string>();
    for (const r of rows) {
      for (const f of r.fields) {
        if (seen.has(f.key)) continue;
        seen.add(f.key);
        fieldCols.push({ key: f.key, label: f.label });
      }
    }
    const fixedStart = ['Submitted At', 'Popup', 'Campaign', 'Name', 'Email', 'Phone', 'Company'];
    const fixedEnd = [
      'Source URL', 'Landing Page', 'Referrer', 'UTM Source', 'UTM Medium', 'UTM Campaign', 'UTM Term', 'UTM Content',
      'Device', 'Browser', 'Visitor Type', 'CRM Status', 'Lead ID', 'Assigned To', 'Tags',
    ];
    const headers = [...fixedStart, ...uniqueFieldHeaders(fieldCols.map((c) => c.label), [...fixedStart, ...fixedEnd]), ...fixedEnd];
    const write = beginCsv(res, { filename: timestampedFilename('popup-submissions'), headers });
    for (const r of rows) {
      const byKey = new Map(r.fields.map((f: any) => [f.key, f.id]));
      write([
        new Date(r.submittedAt).toISOString(), r.popupName, r.campaignName || '', r.name, r.email, r.phone, r.company,
        ...fieldCols.map((c) => {
          const id = byKey.get(c.key);
          const v = id ? r.data[id as string] : '';
          return Array.isArray(v) ? v.join(', ') : v ?? '';
        }),
        r.sourceUrl, r.landingPage, r.referrer, r.utmSource, r.utmMedium, r.utmCampaign, r.utmTerm, r.utmContent,
        r.device, r.browser, r.visitorType, r.crmStatus, r.leadId ? String(r.leadId) : '', r.assignedTo?.name || '', (r.tags || []).join(', '),
      ]);
    }
    res.end();
    void audit({ workspaceId: actor.workspaceId, action: 'export', entityType: 'submission', actor, details: { rows: rows.length, ids: ids.length || undefined, filters: body.filters || undefined } });
  } catch (err) {
    sendErrorResponse(res, err, '[popupSubmissions/export]');
  }
}