import { emitCrmEvent } from '../services/automation/events';
import { Request, Response } from 'express';
import Lead from '../models/Lead';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { getAssigneeAccessFilter } from '../utils/recordVisibility';
import { createActivityNotification } from '../services/notificationService';
import { isLeadAutoAssignEnabled, pickNextAssignee } from '../services/leadAssignmentService';
import { validatePhone } from '../utils/phone';
import { applyFollowUp } from '../utils/followUpSchedule';
import { sendErrorResponse } from '../utils/errorResponse';
import { hasModulePermission } from '../middleware/auth';
import { LEAD_STATUS_OPTIONS, LEAD_SOURCE_OPTIONS, LEAD_TEMPERATURE_OPTIONS } from '../constants/leadOptions';
// ─── Helpers ──────────────────────────────────────────────────────────────────

function parseValue(v?: string): number {
  if (!v) return 0;
  const clean = v.replace(/[$,\s]/g, '').toUpperCase();
  if (clean.endsWith('K')) return parseFloat(clean) * 1000;
  if (clean.endsWith('M')) return parseFloat(clean) * 1_000_000;
  return parseFloat(clean) || 0;
}

/** Format a Date as "DD MMM YYYY, HH:MM" e.g. "14 Jun 2025, 09:32" */
function fmtDateTime(d: Date): string {
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())} ${months[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The "— None —" option in the Communication preferences form submits
 * preferredContactMethod as an empty string. Mongoose enums reject '' (it's
 * neither undefined nor a listed value), so this strips it to undefined —
 * same fix as the Lead.source bug this mirrors.
 */
function sanitizeCommPrefs(commPrefs: any) {
  if (!commPrefs) return commPrefs;
  return {
    ...commPrefs,
    preferredContactMethod: commPrefs.preferredContactMethod || undefined,
  };
}

export async function resolveOwnerName(
  ownerId?: any,
  ownerModel?: string
): Promise<{ _id: any; name: string; role?: string } | null> {
  if (!ownerId || !ownerModel) return null;
  if (ownerModel === 'User') {
    const u = await User.findById(ownerId).select('name jobTitle').lean();
    return u ? { _id: u._id, name: u.name, role: u.jobTitle } : null;
  }
  const m = await TeamMember.findById(ownerId).select('name role').populate('role', 'name').lean();
  return m ? { _id: m._id, name: m.name, role: (m.role as any)?.name } : null;
}

async function resolvePersonByName(
  name: string,
  workspaceId: string
): Promise<{ id: any; model: 'User' | 'TeamMember' } | null> {
  if (!name) return null;
  const user = await User.findOne({ _id: workspaceId, name }).select('_id').lean();
  if (user) return { id: user._id, model: 'User' };
  const member = await TeamMember.findOne({ invitedBy: workspaceId, name }).select('_id').lean();
  if (member) return { id: member._id, model: 'TeamMember' };
  return null;
}



async function validateOwner(
  ownerId: string,
  ownerModel: string,
  workspaceId: string
): Promise<{ ok: boolean; msg?: string }> {
  if (!ownerId || ownerId === 'undefined' || ownerId === 'null') {
    return { ok: false, msg: 'ownerId is required and must be a valid ID' };
  }
  if (!['User', 'TeamMember'].includes(ownerModel)) {
    return { ok: false, msg: 'ownerModel must be "User" or "TeamMember"' };
  }
  if (ownerModel === 'User') {
    const exists = await User.exists({ _id: ownerId });
    if (!exists) return { ok: false, msg: 'User not found' };
    return { ok: true };
  }
  const exists = await TeamMember.exists({ _id: ownerId, invitedBy: workspaceId });
  if (!exists) return { ok: false, msg: 'Team member not found in your workspace' };
  return { ok: true };
}

async function validateAssignedTo(
  assignedToId: string,
  assignedToModel: string,
  workspaceId: string
): Promise<{ ok: boolean; msg?: string }> {
  return validateOwner(assignedToId, assignedToModel, workspaceId);
}

// ─── Converted-lead → live deal summary ──────────────────────────────────────
// A converted lead keeps status 'Converted' forever, but the thing people
// actually want to see in the Leads list is where its DEAL is right now
// (Hot Leads / Qualified / Proposal / Negotiation / Closed Won / Lost).
// Deal.fromLeadId is the source of truth for that link (the lead's own
// dealId is only a cache), so we look deals up by it, never trusting lead.dealId.
export interface LeadDealSummary {
  _id:             any;
  stage:           string;
  dealName:        string;
  isSpam:          boolean;
  stageEnteredAt?: Date;
}

async function buildDealSummaryMap(
  workspaceId: any,
  leadIds: any[],
): Promise<Map<string, LeadDealSummary>> {
  const map = new Map<string, LeadDealSummary>();
  if (leadIds.length === 0) return map;
  const Deal = (await import('../models/Deal')).default;
  const deals = await Deal.find({
    workspaceId,
    fromLeadId: { $in: leadIds },
    isDeleted:  { $ne: true },
  })
    .select('_id fromLeadId stage dealName isSpam stageEnteredAt')
    .lean();
  for (const d of deals as any[]) {
    map.set(String(d.fromLeadId), {
      _id:            d._id,
      stage:          d.stage,
      dealName:       d.dealName,
      isSpam:         !!d.isSpam,
      stageEnteredAt: d.stageEnteredAt,
    });
  }
  return map;
}

// dealMap is passed by list endpoints (one query for the whole page). Single-lead
// callers omit it and get one small lookup — and only when the lead is converted.
async function enrichLead(lead: any, dealMap?: Map<string, LeadDealSummary>) {
  const owner      = await resolveOwnerName(lead.ownerId,      lead.ownerModel);
  const assignedTo = await resolveOwnerName(lead.assignedToId, lead.assignedToModel);

  let deal: LeadDealSummary | null = null;
  if (lead.convertedToDeal) {
    const map = dealMap ?? await buildDealSummaryMap(lead.workspaceId, [lead._id]);
    deal = map.get(String(lead._id)) ?? null;
  }
  return { ...lead, owner, assignedTo, deal };
}

// ─── Lead visibility ─────────────────────────────────────────────────────────
// Who can see a given lead: the workspace owner, an Admin-accessLevel team member,
// or a team member if the lead is assignedTo themselves or someone in their
// reporting chain. See ../utils/recordVisibility for the shared logic.
export async function getLeadAccessFilter(req: Request, workspaceId: string): Promise<Record<string, any>> {
  return getAssigneeAccessFilter(req, workspaceId, 'assignedToId', 'assignedToModel');
}

// ─── CREATE ───────────────────────────────────────────────────────────────────
export async function createLead(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    if (!workspaceId) {
      res.status(401).json({ message: 'Unauthorized: workspace not identified' });
      return;
    }
    const {
      name, email, phone, countryIso, whatsapp, whatsappCountryIso, title, company, socialMedia,
      address, preferredLanguage, companyWebsite, industry, department, commPrefs,
      status, source, value, temperature,
      ownerId, ownerModel,
      assignedToId, assignedToModel,
      ownerName, assignedToName,
      tags, notes, customFields,
    } = req.body;

    if (!name) {
      res.status(400).json({ message: 'name is required' });
      return;
    }
    if (status === 'Converted') { res.status(400).json({ message: CONVERTED_BY_HAND }); return; }

    // Phone is optional for a lead (unlike account registration), so only
    // validate the length-against-country rule when a number was actually given.
    if (phone) {
      const phoneCheck = validatePhone(countryIso, phone);
      if (!phoneCheck.valid) {
        res.status(400).json({ message: phoneCheck.message });
        return;
      }
    }
    // Same rule for WhatsApp — a separate, independently-editable number
    // that can (deliberately) belong to a different country than phone.
    if (whatsapp) {
      const whatsappCheck = validatePhone(whatsappCountryIso, whatsapp);
      if (!whatsappCheck.valid) {
        res.status(400).json({ message: `WhatsApp: ${whatsappCheck.message}` });
        return;
      }
    }

    let resolvedOwnerId    = ownerId    || null;
    let resolvedOwnerModel = ownerModel || null;

    if (!resolvedOwnerId && ownerName) {
      const found = await resolvePersonByName(ownerName, String(workspaceId));
      if (found) { resolvedOwnerId = found.id; resolvedOwnerModel = found.model; }
    }
    if (!resolvedOwnerId) {
      // "Defaults to you if left blank" means the actual creator — for a team
      // member that's themselves, NOT the workspace owner. Defaulting to the
      // workspace owner here made a member's own self-created lead invisible
      // to both the member and their manager (neither ID matched the
      // visibility filter), leaving only the real owner able to see it —
      // the opposite of "the person handling a lead controls it, and their
      // reporting manager gains visibility."
      if ((req as any).accountType === 'member') {
        resolvedOwnerId    = (req as any).userId;
        resolvedOwnerModel = 'TeamMember';
      } else {
        resolvedOwnerId    = workspaceId;
        resolvedOwnerModel = 'User';
      }
    }

    const ownerCheck = await validateOwner(String(resolvedOwnerId), resolvedOwnerModel!, String(workspaceId));
    if (!ownerCheck.ok) { res.status(400).json({ message: ownerCheck.msg }); return; }

    let resolvedAssignedToId    = assignedToId    || null;
    let resolvedAssignedToModel = assignedToModel || null;

    if (!resolvedAssignedToId && assignedToName) {
      const found = await resolvePersonByName(assignedToName, String(workspaceId));
      if (found) { resolvedAssignedToId = found.id; resolvedAssignedToModel = found.model; }
    }
    if (resolvedAssignedToId) {
      if (!resolvedAssignedToModel) {
        res.status(400).json({ message: 'assignedToModel is required when assignedToId is set' });
        return;
      }
      const check = await validateAssignedTo(String(resolvedAssignedToId), resolvedAssignedToModel, String(workspaceId));
      if (!check.ok) { res.status(400).json({ message: check.msg }); return; }
    }

    // Lead auto-assign (tier 1 of the two-tier handoff): only kicks in when the
    // caller gave neither an explicit owner nor an explicit assignee. Round-robins
    // to a Manager-access team member; that Manager then hands it off to a specific
    // teammate manually via PATCH /:id/assign. Off by default per workspace.
    // Skipped entirely when a team member is creating their own lead with no
    // explicit owner/assignee — that lead is theirs by default (see the owner
    // default above), so there's nothing to route away from them. Auto-assign
    // is for the unassigned-inbound-lead case (owner-created, nobody picked yet).
    let autoAssignedManager: { _id: any; name: string } | null = null;
    let autoAssignFallback = false;
    // The Add-lead form pre-fills the workspace owner, so that alone doesn't mean someone was picked.
    const ownerExplicitlyGiven    = ownerId ? String(ownerId) !== String(workspaceId) : !!ownerName;
    const assigneeExplicitlyGiven = !!(assignedToId || assignedToName);
    const creatorIsMember = (req as any).accountType === 'member';
    if (!creatorIsMember && !resolvedAssignedToId && !ownerExplicitlyGiven && !assigneeExplicitlyGiven) {
      if (await isLeadAutoAssignEnabled(String(workspaceId))) {
        autoAssignedManager = await pickNextAssignee(String(workspaceId));
        if (autoAssignedManager) {
          resolvedAssignedToId    = autoAssignedManager._id;
          resolvedAssignedToModel = 'TeamMember';
        } else {
          autoAssignFallback = true;
        }
      }
    }

    const now = new Date();

    const effectiveAssignedToId    = resolvedAssignedToId    ?? resolvedOwnerId;
    const effectiveAssignedToModel = resolvedAssignedToModel ?? resolvedOwnerModel;

    const ownerInfo    = await resolveOwnerName(resolvedOwnerId, resolvedOwnerModel!);
    const assignedInfo = resolvedAssignedToId
      ? await resolveOwnerName(resolvedAssignedToId, resolvedAssignedToModel!)
      : null;

    const activityText = autoAssignedManager
      ? `Lead created and auto-assigned to ${autoAssignedManager.name} (Manager) — pending team assignment`
      : autoAssignFallback
        ? `Lead created — no eligible manager available for auto-assign, defaulted to ${ownerInfo?.name || 'workspace owner'}`
        : assignedInfo && assignedInfo.name !== ownerInfo?.name
          ? `Lead created and assigned to ${assignedInfo.name} (owner: ${ownerInfo?.name})`
          : `Lead created and assigned to ${ownerInfo?.name || 'owner'}`;

    const lead = await Lead.create({
      temperature: temperature || null,
      workspaceId,
      name, email, phone, countryIso: phone ? countryIso : undefined,
      whatsapp, whatsappCountryIso: whatsapp ? whatsappCountryIso : undefined,
      title, company, socialMedia,
      address, preferredLanguage, companyWebsite, industry, department, commPrefs: sanitizeCommPrefs(commPrefs),

status:   status || undefined,
source:   source || undefined,
      value,

      ownerId:    resolvedOwnerId,
      ownerModel: resolvedOwnerModel,
      assignedToId:    effectiveAssignedToId,
      assignedToModel: effectiveAssignedToModel,
      tags:         tags         ?? [],
      notes:        notes        ?? '',
      customFields: customFields ?? [],
      lastActivityAt: now,
      activity: [{
        at:    now,
        text:  `${activityText} on ${fmtDateTime(now)}`,
        actor: (autoAssignedManager || autoAssignFallback) ? 'Auto-assign' : (ownerInfo?.name || 'owner'),
        type:  'created',
      }],
    });
    const firstFollowUp = req.body.followUpDate ? new Date(req.body.followUpDate) : null;
    if (firstFollowUp && !Number.isNaN(firstFollowUp.getTime())) {
      const creatorId = (req as any).userId ?? workspaceId;
      const creatorType = (req as any).accountType;
      const creator = await resolveOwnerName(creatorId, creatorType === 'member' ? 'TeamMember' : 'User');
      applyFollowUp(lead, firstFollowUp, { id: creatorId, type: creatorType, name: creator?.name || 'Someone' });
      await lead.save();
    }

    if (effectiveAssignedToId) {
      await createActivityNotification({
        workspaceId: String(workspaceId),
        actorId: String((req as any).userId),
        baseRecipientIds: [String(effectiveAssignedToId)],
        module: 'lead',
        entityId: String(lead._id),
        event: 'assigned',
        title: 'Lead assigned to you',
        message: `${lead.name} (${lead.company}) was assigned to you`,
        link: `/dashboard/leads?openId=${lead._id}`,
      });
    }

    emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_created', recordType: 'lead', recordId: String(lead._id) });
    if (lead.source) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_source', recordType: 'lead', recordId: String(lead._id), data: { source: lead.source } });
    if (lead.assignedToId) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_assigned', recordType: 'lead', recordId: String(lead._id), eventKey: `lead_assigned:${lead._id}:${Date.now()}` });

    const enriched = await enrichLead(lead.toObject());
    res.status(201).json({ message: 'Lead created', lead: enriched });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/create]');
  }
}

/** "Converted" means a deal exists, so it is never accepted as a typed or picked value. */
const CONVERTED_BY_HAND = 'Use "Convert to deal" to mark a lead as Converted';

// ─── LIST ─────────────────────────────────────────────────────────────────────
export async function listLeads(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const {
      status, source, ownerId, ownerModel,
      assignedToId, assignedToModel,
       enterprise, stale, q,
      spam,
      page = '1', limit = '50',
    } = req.query as Record<string, string | undefined>;

    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const restricted    = Array.isArray(accessFilter.assignedToId?.$in);
    const visibleIds     = restricted ? (accessFilter.assignedToId.$in as string[]) : null;

    const filter: Record<string, any> = { ...accessFilter, isDeleted: { $ne: true } };
// Spam is excluded by default — only included when explicitly requested with spam=true.
// (Previously this only excluded spam when spam==='false' was passed; if the param was
// omitted entirely no isSpam filter was applied at all, so spam leads leaked into the
// default/main list. That silent-default bug is what's fixed here.)
if (spam === 'true') filter.isSpam = true;
else                 filter.isSpam = { $ne: true };

    if (status)   filter.status = status;
    if (source)   filter.source = source;
    if (ownerId)  { filter.ownerId = ownerId; if (ownerModel) filter.ownerModel = ownerModel; }
    if (assignedToId) {
      // Explicit assignee filter narrows the result — but a restricted viewer
      // can't use it to look outside their own visibility scope.
      if (restricted && !visibleIds!.includes(String(assignedToId))) {
        filter.assignedToId = '__none__'; // guaranteed no match
      } else {
        filter.assignedToId = assignedToId;
      }
      if (assignedToModel) filter.assignedToModel = assignedToModel;
    }
   
    if (stale === 'true') {
      filter.lastActivityAt = { $lte: new Date(Date.now() - 3 * 86_400_000) };
    }
    if (q) filter.$text = { $search: q };

    const pageNum  = Math.max(1, parseInt(page));
    const limitNum = Math.min(200, Math.max(1, parseInt(limit)));

    let leads = await Lead.find(filter)
      .sort({ lastActivityAt: -1, _id: -1 }) // the id keeps pages stable when times are equal
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .lean();

    if (enterprise === 'true') {
      leads = leads.filter((l) => parseValue(l.value) >= 50_000);
    }

    // One query for every converted lead on this page, instead of one per row.
    const dealMap = await buildDealSummaryMap(
      workspaceId,
      leads.filter((l: any) => l.convertedToDeal).map((l: any) => l._id),
    );
    const enriched = await Promise.all(leads.map((l) => enrichLead(l, dealMap)));
    const total = await Lead.countDocuments(filter);

    const countsBaseFilter = { ...accessFilter, isSpam: { $ne: true }, isDeleted: { $ne: true } };
    const statusCounts = await Lead.aggregate([
      { $match: countsBaseFilter },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    const counts: Record<string, number> = { All: 0, Spam: 0 };
    for (const s of LEAD_STATUS_OPTIONS) counts[s] = 0;
    for (const s of statusCounts) counts[s._id] = s.count;
    counts.All = await Lead.countDocuments(countsBaseFilter);
    counts.Spam = await Lead.countDocuments({ ...accessFilter, isSpam: true, isDeleted: { $ne: true } });

    res.json({ total, page: pageNum, limit: limitNum, counts, leads: enriched });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/list]');
  }
}

// ─── GET SINGLE ───────────────────────────────────────────────────────────────
export async function getLead(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter, isDeleted: { $ne: true } }).lean();
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }
    res.json({ lead: await enrichLead(lead) });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/get]');
  }
}

// ─── DEAL CHAT HISTORY (read-only) ───────────────────────────────────────────
// GET /api/leads/:id/deal-history
// Mirror of GET /api/deals/:id/lead-history. For a lead that was converted to a
// deal: the deal's own comments, so the lead screen can show one shared thread
// (lead comments before conversion → "converted" divider → everything since,
// from both sides). Returns { dealHistory: null } when the lead isn't converted,
// the deal is gone/not visible to the caller, or the caller lacks deals:read.
export async function getDealHistory(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter, isDeleted: { $ne: true } })
      .select('_id convertedToDeal')
      .lean();
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }
    if (!lead.convertedToDeal) { res.json({ dealHistory: null }); return; }

    if (!(await hasModulePermission(req, 'deals', 'read'))) { res.json({ dealHistory: null }); return; }

    const { getDealAccessFilter } = await import('./deals');
    const dealAccess = await getDealAccessFilter(req, String(workspaceId));
    const Deal = (await import('../models/Deal')).default;
    const deal = await Deal.findOne({
      fromLeadId: lead._id,
      workspaceId,
      ...dealAccess,
      isDeleted: { $ne: true },
    })
      .select('dealName createdAt comments')
      .lean();
    if (!deal) { res.json({ dealHistory: null }); return; }

    const comments = ((deal as any).comments ?? [])
      .slice()
      .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    res.json({
      dealHistory: {
        dealId:      (deal as any)._id,
        dealName:    (deal as any).dealName,
        convertedAt: (deal as any).createdAt,
        comments,
      },
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/dealHistory]');
  }
}

// ─── UPDATE ───────────────────────────────────────────────────────────────────
export async function updateLead(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const {
      name, email,  phone, countryIso, whatsapp, whatsappCountryIso, title, company, socialMedia,
      address, preferredLanguage, companyWebsite, industry, department, commPrefs,
      status, source, value, temperature,
      ownerId, ownerModel,
      assignedToId, assignedToModel,
      ownerName, assignedToName,
      tags, notes, customFields,
    } = req.body;

    // Same as create: phone is optional, so only validate when a non-empty
    // number was sent in this update.
    if (phone) {
      const phoneCheck = validatePhone(countryIso, phone);
      if (!phoneCheck.valid) {
        res.status(400).json({ message: phoneCheck.message });
        return;
      }
    }
    if (whatsapp) {
      const whatsappCheck = validatePhone(whatsappCountryIso, whatsapp);
      if (!whatsappCheck.valid) {
        res.status(400).json({ message: `WhatsApp: ${whatsappCheck.message}` });
        return;
      }
    }

const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter });
if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }

// resolve actor name for activity log — real actor, not the workspace owner
const actorId      = (req as any).userId ?? workspaceId;
const accountType  = (req as any).accountType;
const actorInfo     = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
const actorName     = actorInfo?.name || 'Someone';
    if (ownerId !== undefined) {
      if (ownerId === null) {
        // "Defaults to you if left blank" — same fix as create: for a team
        // member that's themselves, not the workspace owner.
        if (accountType === 'member') {
          lead.ownerId    = actorId;
          lead.ownerModel = 'TeamMember';
        } else {
          lead.ownerId    = workspaceId;
          lead.ownerModel = 'User';
        }
      } else {
        const model = ownerModel || lead.ownerModel;
        if (!model) { res.status(400).json({ message: 'ownerModel required' }); return; }
        const check = await validateOwner(String(ownerId), model, String(workspaceId));
        if (!check.ok) { res.status(400).json({ message: check.msg }); return; }
        lead.ownerId    = ownerId;
        lead.ownerModel = model;
      }
    } else if (ownerName) {
      const found = await resolvePersonByName(ownerName, String(workspaceId));
      if (found) { lead.ownerId = found.id; lead.ownerModel = found.model; }
    }

    if (assignedToId !== undefined) {
      if (assignedToId === null) {
        lead.assignedToId    = lead.ownerId;
        lead.assignedToModel = lead.ownerModel;
      } else {
        const model = assignedToModel || lead.assignedToModel;
        if (!model) { res.status(400).json({ message: 'assignedToModel required' }); return; }
        const check = await validateAssignedTo(String(assignedToId), model, String(workspaceId));
        if (!check.ok) { res.status(400).json({ message: check.msg }); return; }
        lead.assignedToId    = assignedToId;
        lead.assignedToModel = model;
      }
    } else if (assignedToName !== undefined) {
      if (assignedToName === '' || assignedToName === null) {
        lead.assignedToId    = lead.ownerId;
        lead.assignedToModel = lead.ownerModel;
      } else {
        const found = await resolvePersonByName(assignedToName, String(workspaceId));
        if (found) { lead.assignedToId = found.id; lead.assignedToModel = found.model; }
      }
    }

    // track what changed
    const changed: string[] = [];
    if (name     != null && name     !== lead.name)     { lead.name     = name;     changed.push('name'); }
    if (email    != null && email    !== lead.email)    { lead.email    = email;    changed.push('email'); }
    if (whatsapp != null && (whatsapp !== lead.whatsapp || whatsappCountryIso !== lead.whatsappCountryIso)) {
      // Cleared to empty: drop the country too, so a blank WhatsApp number
      // never leaves a stale whatsappCountryIso behind.
      lead.whatsapp            = whatsapp || undefined;
      lead.whatsappCountryIso  = whatsapp ? whatsappCountryIso : undefined;
      changed.push('whatsapp');
    }
    if (phone != null && (phone !== lead.phone || countryIso !== lead.countryIso)) {
      // Cleared to empty: drop the country too, so a blank phone never
      // leaves a stale countryIso behind.
      lead.phone      = phone || undefined;
      lead.countryIso = phone ? countryIso : undefined;
      changed.push('phone');
    }
    if (title    != null && title    !== lead.title)    { lead.title    = title;    changed.push('title'); }
    if (company  != null && company  !== lead.company)  { lead.company  = company;  changed.push('company'); }
const prevStatusForAutomation = lead.status;
const prevAssignedForAutomation = String(lead.assignedToId ?? '');
// A lead that really was converted may be put back to Converted.
if (status === 'Converted' && lead.status !== 'Converted' && !lead.convertedToDeal) {
  res.status(400).json({ message: CONVERTED_BY_HAND }); return;
}
if (status != null && status !== lead.status) {
  lead.status = status || undefined;
  changed.push(`status → ${status || '—'}`);
}
    if (source   != null && source   !== lead.source)   { lead.source   = source || undefined; changed.push(`source → ${source || '—'}`); }
    if (value    != null && value    !== lead.value)    { lead.value    = value;    changed.push(`value → ${value}`); }
    if (temperature !== undefined && (temperature || null) !== (lead.temperature ?? null)) {
      lead.temperature = temperature || null;
      changed.push(`temperature → ${temperature || 'Not assessed'}`);
    }
    if (tags     != null) lead.tags     = tags;
    if (notes    != null) lead.notes    = notes;
    if (customFields != null) lead.customFields = customFields;
    if (socialMedia  != null) lead.socialMedia  = { ...(lead.socialMedia || {}), ...socialMedia };
    if (address       != null) lead.address       = { ...(lead.address       || {}), ...address };
    if (commPrefs     != null) lead.commPrefs     = { ...(lead.commPrefs     || {}), ...sanitizeCommPrefs(commPrefs) };
    if (preferredLanguage != null) lead.preferredLanguage = preferredLanguage;
    if (companyWebsite    != null) lead.companyWebsite    = companyWebsite;
    if (industry          != null) lead.industry          = industry;
    if (department        != null) lead.department        = department;

    

    // Only sent when the form changed it; null clears the follow-up.
    if (req.body.followUpDate !== undefined) {
      const next = req.body.followUpDate ? new Date(req.body.followUpDate) : null;
      if (next && Number.isNaN(next.getTime())) { res.status(400).json({ message: 'Invalid followUpDate' }); return; }
      applyFollowUp(lead, next, { id: actorId, type: accountType, name: actorName });
    }

    const now = new Date();
    lead.lastActivityAt = now;

    const changeDesc = changed.length ? changed.join(', ') : 'details';
    lead.activity.unshift({
      at:    now,
      text:  `Updated ${changeDesc} on ${fmtDateTime(now)}`,
      actor: actorName,
      type:  'updated',
    } as any);

    await lead.save();
    if (lead.status && lead.status !== prevStatusForAutomation) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_status_changed', recordType: 'lead', recordId: String(lead._id), eventKey: `lead_status_changed:${lead._id}:${lead.status}:${Date.now()}`, data: { toStatus: lead.status, fromStatus: prevStatusForAutomation } });
    if (lead.assignedToId && String(lead.assignedToId) !== prevAssignedForAutomation) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_assigned', recordType: 'lead', recordId: String(lead._id), eventKey: `lead_assigned:${lead._id}:${Date.now()}` });
    res.json({ message: 'Lead updated', lead: await enrichLead(lead.toObject()) });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/update]');
  }
}

// ─── DELETE ───────────────────────────────────────────────────────────────────
export async function deleteLead(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const lead = await Lead.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }
    res.json({ message: 'Lead deleted' });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/delete]');
  }
}

// ─── MARK SPAM ────────────────────────────────────────────────────────────────
export async function markSpam(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter });
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }

  
const now = new Date();
// Toggle: if already spam, un-spam; otherwise mark spam
const markingSpam = !lead.isSpam;
lead.isSpam    = markingSpam;
lead.spammedAt = markingSpam ? now : null;
lead.lastActivityAt = now;

const actorId      = (req as any).userId ?? workspaceId;
const accountType  = (req as any).accountType;
const actorInfo     = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
const actorName     = actorInfo?.name || 'Someone';

    lead.activity.unshift({
      at:    now,
      text:  markingSpam
        ? `Marked as spam on ${fmtDateTime(now)} by ${actorName}`
        : `Removed from spam on ${fmtDateTime(now)} by ${actorName}`,
      actor: actorName,
      type:  'spam',
    } as any);

    await lead.save();
    res.json({
      message: markingSpam ? 'Lead marked as spam' : 'Lead removed from spam',
      lead: await enrichLead(lead.toObject()),
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/markSpam]');
  }
}



// ─── CONVERT TO DEAL ──────────────────────────────────────────────────────────
export async function convertToDeal(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const result = await convertOneLead(req, String(workspaceId), String(req.params.id));
    res.status(result.status).json(result.body);
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/convert]');
  }
}

/** Converts one lead the caller can see. Shared by the single and bulk endpoints. */
async function convertOneLead(req: Request, workspaceId: string, leadId: string): Promise<{ status: number; body: Record<string, any> }> {
    const accessFilter = await getLeadAccessFilter(req, workspaceId);
    const lead = await Lead.findOne({ _id: leadId, ...accessFilter, isDeleted: { $ne: true } });
    if (!lead) return { status: 404, body: { message: 'Lead not found' } };

    const Deal = (await import('../models/Deal')).default;

    // Deal.fromLeadId (not lead.convertedToDeal) is the source of truth for
    // "has this lead already been converted" — the flag on the lead is just a
    // cache of it and can drift out of sync (e.g. a prior request's
    // Deal.create() succeeded but its lead.save() lost a version race). If a
    // live deal already points back at this lead, treat the call as
    // idempotent: return that deal instead of creating a duplicate, and
    // self-heal the lead's flags if they'd fallen behind.
    const existingDeal = await Deal.findOne({
      fromLeadId: lead._id,
      workspaceId,
      isDeleted: { $ne: true },
    });
    if (existingDeal) {
      if (!lead.convertedToDeal || String(lead.dealId) !== String(existingDeal._id) || lead.status !== 'Converted') {
        lead.convertedToDeal = true;
        lead.dealId          = existingDeal._id as any;
        lead.status           = 'Converted';
        await lead.save();
      }
      return { status: 409, body: {
        message: 'Lead already converted to a deal',
        deal:    existingDeal,
        lead:    await enrichLead(lead.toObject()),
      } };
    }

    // A lead can be saved with any fields (no validation on Leads), but a deal
    // needs the basics — a contact name, phone, email and a company. Check them
    // up front so the user gets a clear list instead of a raw database error
    // such as "Path `company` is required."
    const REQUIRED_FOR_DEAL: Array<{ key: 'name' | 'phone' | 'email' | 'company'; label: string }> = [
      { key: 'name',    label: 'Name' },
      { key: 'phone',   label: 'Phone number' },
      { key: 'email',   label: 'Email' },
      { key: 'company', label: 'Company' },
    ];
    const missing = REQUIRED_FOR_DEAL.filter((f) => !String((lead as any)[f.key] ?? '').trim());
    if (missing.length > 0) {
      return { status: 400, body: {
        message: `Can't convert to a deal yet — please add: ${missing.map((f) => f.label).join(', ')}`,
        missingFields: missing.map((f) => f.key),
      } };
    }

    const actorId      = (req as any).userId ?? workspaceId;
    const accountType  = (req as any).accountType;
    const ownerInfo     = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');

    const createdAt = (lead as any).createdAt ?? new Date();
    const daysOpen  = Math.floor((Date.now() - new Date(createdAt).getTime()) / 86_400_000);
    const now       = new Date();

    const deal = await Deal.create({
      workspaceId,
      company:       lead.company,
      dealName:      `${lead.name} — ${lead.company}`,
      value:         lead.value ?? '$0',
      stage:         'lead',
      segment:       'Mid-market',
      probability:   10,
      ownerId:       lead.ownerId    ?? workspaceId,
      ownerModel:    lead.ownerModel ?? 'User',
      contactName:     lead.name,
      contactEmail:    lead.email,
      // lead.phone/countryIso are raw digits + ISO (see utils/phone.ts) — carry
      // both over so the deal's contact phone stays correctly dialable.
      contactPhone:    lead.phone,
      contactCountryIso: lead.phone ? lead.countryIso : undefined,
      contactWhatsapp: lead.whatsapp,
      contactWhatsappCountryIso: lead.whatsapp ? lead.whatsappCountryIso : undefined,
      notes:         lead.notes ?? '',
      // Qualification travels with the record. "Converted" says nothing about the
      // contact, so the status held before conversion is what the deal keeps.
      contactStatus:   (LEAD_STATUS_OPTIONS as readonly string[]).includes(lead.status ?? '') && lead.status !== 'Converted' ? lead.status : null,
      temperature:     lead.temperature ?? null,
      source:          (LEAD_SOURCE_OPTIONS as readonly string[]).includes(lead.source ?? '') ? lead.source : null,
      tags:            lead.tags ?? [],
      assignedToId:    lead.assignedToId ?? null,
      assignedToModel: lead.assignedToModel ?? null,
      followUpDate:            lead.followUpDate ?? null,
      followUpCreatedById:     lead.followUpCreatedById ?? null,
      followUpCreatedByModel:  lead.followUpCreatedByModel ?? null,
      followUpCreatedByName:   lead.followUpCreatedByName ?? null,
      address:            lead.address,
      preferredLanguage:  lead.preferredLanguage,
      companyWebsite:     lead.companyWebsite,
      industry:           lead.industry,
      department:         lead.department,
      commPrefs:          lead.commPrefs,
      socialMedia:        lead.socialMedia,
      customFields:       lead.customFields ?? [],
      fromLeadId:    lead._id,
      daysOpen,
      stageEnteredAt: now,
      activity: [{
        at:   now,
        text: `Created from lead: ${lead.name} (converted by ${ownerInfo?.name || 'owner'}) on ${fmtDateTime(now)}`,
      }],
    });

    lead.convertedToDeal = true;
    // "Converted" is a real value in the lead status enum, but conversion
    // never actually set it — the status badge kept whatever it was before
    // (e.g. "Qualified"), which is what row 10 in the tracker is describing:
    // the lead's status not visibly changing after it becomes a deal.
    lead.status           = 'Converted';
    lead.dealId          = deal._id as any;
    lead.status           = 'Converted';
    lead.lastActivityAt  = now;
    lead.activity.unshift({
      at:    now,
      text:  `Converted to deal on ${fmtDateTime(now)} by ${ownerInfo?.name || 'owner'}`,
      actor: ownerInfo?.name || 'owner',
      type:  'converted',
    } as any);
    try {
      await lead.save();
    } catch (saveErr) {
      // The Deal above already exists at this point. Without this rollback,
      // a failure here (validation error, transient DB issue, etc.) leaves
      // a real Deal sitting in the pipeline while the Lead never gets
      // flagged as converted — so it keeps showing up in the Leads list,
      // fully actionable, alongside the Deal it already produced. Roll the
      // Deal back so a failed conversion fails cleanly instead of half-done.
      await Deal.deleteOne({ _id: deal._id }).catch(() => {});
      throw saveErr;
    }

    if (lead.assignedToId) {
      await createActivityNotification({
        workspaceId: String(workspaceId),
        actorId: String((req as any).userId),
        baseRecipientIds: [String(lead.assignedToId)],
        module: 'lead',
        entityId: String(lead._id),
        event: 'converted',
        title: 'Lead converted to a deal',
        message: `${lead.name} (${lead.company}) was converted to a deal`,
        link: `/dashboard/deals?openId=${deal._id}`,
      });
    }

    emitCrmEvent({ workspaceId: String(workspaceId), type: 'deal_created', recordType: 'deal', recordId: String(deal._id) });
    return { status: 200, body: {
      message:      'Lead converted',
      deal,
      dealSkeleton: { company: lead.company, contact: lead.name },
      lead:         await enrichLead(lead.toObject()),
    } };
}

// ─── ASSIGN OWNER ─────────────────────────────────────────────────────────────
export async function assignOwner(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { ownerId, ownerModel, assignedToId, assignedToModel } = req.body;

    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter });
    const prevAssignedForAutomation = String(lead?.assignedToId ?? '');
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }

    if (ownerId === null || ownerId === undefined) {
      // "Defaults to you if left blank" — same fix as create/update: for a
      // team member that's themselves, not the workspace owner.
      if ((req as any).accountType === 'member') {
        lead.ownerId    = (req as any).userId;
        lead.ownerModel = 'TeamMember';
      } else {
        lead.ownerId    = workspaceId;
        lead.ownerModel = 'User';
      }
    } else {
      if (!ownerModel) { res.status(400).json({ message: 'ownerModel is required' }); return; }
      const check = await validateOwner(String(ownerId), ownerModel, String(workspaceId));
      if (!check.ok) { res.status(400).json({ message: check.msg }); return; }
      lead.ownerId = ownerId; lead.ownerModel = ownerModel;
    }

    if (assignedToId !== undefined) {
      if (assignedToId === null) {
        lead.assignedToId    = lead.ownerId;
        lead.assignedToModel = lead.ownerModel;
      } else {
        if (!assignedToModel) { res.status(400).json({ message: 'assignedToModel is required' }); return; }
        const check = await validateAssignedTo(String(assignedToId), assignedToModel, String(workspaceId));
        if (!check.ok) { res.status(400).json({ message: check.msg }); return; }
        lead.assignedToId    = assignedToId;
        lead.assignedToModel = assignedToModel;
      }
    }

    const now = new Date();
    lead.lastActivityAt = now;
    const enrichedTemp = await enrichLead(lead.toObject ? lead.toObject() : lead);
    const ownerDisplay    = enrichedTemp.owner?.name    || 'someone';
    const assignedDisplay = enrichedTemp.assignedTo?.name;

    lead.activity.unshift({
      at:    now,
      text:  assignedDisplay && assignedDisplay !== ownerDisplay
        ? `Assigned to ${assignedDisplay} (owner: ${ownerDisplay}) on ${fmtDateTime(now)}`
        : `Assigned to ${ownerDisplay} on ${fmtDateTime(now)}`,
      actor: ownerDisplay,
      type:  'assigned',
    } as any);

    await lead.save();
    if (lead.assignedToId && String(lead.assignedToId) !== prevAssignedForAutomation) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_assigned', recordType: 'lead', recordId: String(lead._id), eventKey: `lead_assigned:${lead._id}:${Date.now()}` });

    if (lead.assignedToId) {
      await createActivityNotification({
        workspaceId: String(workspaceId),
        actorId: String((req as any).userId),
        baseRecipientIds: [String(lead.assignedToId)],
        module: 'lead',
        entityId: String(lead._id),
        event: 'assigned',
        title: 'Lead assigned to you',
        message: `${lead.name} (${lead.company}) was assigned to you`,
        link: `/dashboard/leads?openId=${lead._id}`,
      });
    }

    const enriched = await enrichLead(lead.toObject());
    res.json({ message: 'Owner updated', lead: enriched, owner: enriched.owner, assignedTo: enriched.assignedTo });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/assign]');
  }
}

// ─── ADD ACTIVITY ─────────────────────────────────────────────────────────────
export async function addActivity(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { text } = req.body;
    if (!text) { res.status(400).json({ message: 'text is required' }); return; }

    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter });
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }


const now          = new Date();
const actorId      = (req as any).userId ?? workspaceId;
const accountType  = (req as any).accountType;
const actorInfo     = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
const actorName     = actorInfo?.name || 'Someone';
    lead.activity.unshift({
      at:    now,
      text:  `${text} — ${fmtDateTime(now)}`,
      actor: actorName,
      type:  'note',
    } as any);
    lead.lastActivityAt = now;
    await lead.save();
    res.status(201).json({ message: 'Activity added', activity: lead.activity });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/activity]');
  }
}

// ─── BULK ASSIGN ──────────────────────────────────────────────────────────────
export async function bulkAssign(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { leadIds, ownerId, ownerModel, assignedToId, assignedToModel } = req.body;

    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      res.status(400).json({ message: 'leadIds array is required' }); return;
    }
    if (ownerId) {
      if (!ownerModel) { res.status(400).json({ message: 'ownerModel is required' }); return; }
      const check = await validateOwner(String(ownerId), ownerModel, String(workspaceId));
      if (!check.ok) { res.status(400).json({ message: check.msg }); return; }
    }

    const updateFields: Record<string, any> = { lastActivityAt: new Date() };
    if (ownerId      !== undefined) { updateFields.ownerId      = ownerId      || null; updateFields.ownerModel      = ownerModel      || null; }
    if (assignedToId !== undefined) { updateFields.assignedToId = assignedToId || null; updateFields.assignedToModel = assignedToModel || null; }

    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const result = await Lead.updateMany(
      { _id: { $in: leadIds }, ...accessFilter },
      { $set: updateFields }
    );
    if (assignedToId) for (const lid of leadIds.slice(0, 500)) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_assigned', recordType: 'lead', recordId: String(lid), eventKey: `lead_assigned:${lid}:${Date.now()}` });
    res.json({ message: 'Bulk assign complete', modifiedCount: result.modifiedCount });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/bulkAssign]');
  }
}

// ─── BULK UPDATE (status / temperature) ──────────────────────────────────────
export const BULK_LIMIT = 200;

export function readBulkIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > BULK_LIMIT) return null;
  const ids = [...new Set(value.map(String))];
  return ids.every((id) => /^[a-f\d]{24}$/i.test(id)) ? ids : null;
}

export async function bulkUpdate(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId ?? (req as any).userId);
    const { status, temperature } = req.body;
    const ids = readBulkIds(req.body.leadIds);
    if (!ids) { res.status(400).json({ message: `Select between 1 and ${BULK_LIMIT} leads` }); return; }
    if (status === undefined && temperature === undefined) {
      res.status(400).json({ message: 'Choose a status or temperature to apply' }); return;
    }
    if (status !== undefined && !(LEAD_STATUS_OPTIONS as readonly string[]).includes(status)) {
      res.status(400).json({ message: 'Unknown lead status' }); return;
    }
    if (status === 'Converted') { res.status(400).json({ message: CONVERTED_BY_HAND }); return; }
    if (temperature !== undefined && temperature !== null && !(LEAD_TEMPERATURE_OPTIONS as readonly string[]).includes(temperature)) {
      res.status(400).json({ message: 'Unknown lead temperature' }); return;
    }

    const accessFilter = await getLeadAccessFilter(req, workspaceId);
    const leads = await Lead.find({ _id: { $in: ids }, ...accessFilter, isDeleted: { $ne: true } });
    const actorInfo = await resolveOwnerName((req as any).userId, (req as any).accountType === 'member' ? 'TeamMember' : 'User');
    const actor = actorInfo?.name || 'Someone';
    const now = new Date();
    let updated = 0;
    const failed: Array<{ id: string; name: string; reason: string }> = [];

    // One save per lead so every record gets its own activity line and automation event.
    for (const lead of leads) {
      const changes: string[] = [];
      const previous = lead.status;
      if (status !== undefined && lead.status !== status) { lead.status = status; changes.push(`status → ${status}`); }
      if (temperature !== undefined && (lead.temperature ?? null) !== temperature) {
        lead.temperature = temperature;
        changes.push(`temperature → ${temperature || 'Not assessed'}`);
      }
      if (!changes.length) continue;
      lead.lastActivityAt = now;
      lead.activity.unshift({ at: now, text: `Updated ${changes.join(', ')} on ${fmtDateTime(now)}`, actor, type: 'updated' } as any);
      try {
        await lead.save();
      } catch (err: any) {
        failed.push({ id: String(lead._id), name: lead.name, reason: err.message });
        continue;
      }
      updated++;
      if (lead.status !== previous) {
        emitCrmEvent({ workspaceId, type: 'lead_status_changed', recordType: 'lead', recordId: String(lead._id), eventKey: `lead_status_changed:${lead._id}:${lead.status}:${now.getTime()}`, data: { toStatus: lead.status, fromStatus: previous } });
      }
    }
    res.json({ message: `${updated} lead(s) updated`, updated, matched: leads.length, failed });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/bulkUpdate]');
  }
}

// ─── BULK CONVERT TO DEAL ────────────────────────────────────────────────────
export async function bulkConvert(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId ?? (req as any).userId);
    const ids = readBulkIds(req.body.leadIds);
    if (!ids) { res.status(400).json({ message: `Select between 1 and ${BULK_LIMIT} leads` }); return; }

    let converted = 0;
    const skipped: Array<{ id: string; name: string; reason: string }> = [];
    // Sequential on purpose: each conversion checks for an existing deal before creating one.
    for (const id of ids) {
      try {
        const result = await convertOneLead(req, workspaceId, id);
        if (result.status === 200) { converted++; continue; }
        skipped.push({ id, name: result.body.lead?.name ?? '', reason: result.body.message });
      } catch (err: any) {
        skipped.push({ id, name: '', reason: err.message });
      }
    }
    if (skipped.some((s) => !s.name)) {
      const named = await Lead.find({ _id: { $in: skipped.map((s) => s.id) }, workspaceId }).select('name').lean();
      const names = new Map(named.map((l: any) => [String(l._id), l.name]));
      for (const s of skipped) s.name ||= names.get(s.id) ?? 'Lead';
    }
    res.json({ message: `${converted} lead(s) converted`, converted, skipped });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/bulkConvert]');
  }
}

// ─── BULK DELETE ──────────────────────────────────────────────────────────────
export async function bulkDelete(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { leadIds } = req.body;
    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      res.status(400).json({ message: 'leadIds array is required' }); return;
    }
    const result = await Lead.updateMany(
      { _id: { $in: leadIds }, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } }
    );
    res.json({ message: 'Bulk delete complete', deletedCount: result.modifiedCount });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/bulkDelete]');
  }
}

// ─── PERMANENT DELETE (spam only, owner only) ─────────────────────────────────
// Actually removes the document from the database — irreversible. Restricted to
// leads that are currently marked as spam, since that's the only place the UI
// exposes this action (the spam list). Prevents someone hitting this endpoint
// directly and wiping out an active, non-spam lead by accident.
export async function permanentDeleteLead(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const lead = await Lead.findOne({ _id: req.params.id, workspaceId });
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }
    if (!lead.isSpam) {
      res.status(400).json({ message: 'Only spam-marked leads can be permanently deleted' });
      return;
    }
    await Lead.deleteOne({ _id: lead._id });
    res.json({ message: 'Lead permanently deleted' });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/permanentDelete]');
  }
}

// ─── BULK PERMANENT DELETE (spam only, owner only) ────────────────────────────
export async function bulkPermanentDelete(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { leadIds } = req.body;
    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      res.status(400).json({ message: 'leadIds array is required' }); return;
    }
    const result = await Lead.deleteMany({
      _id: { $in: leadIds }, workspaceId, isSpam: true,
    });
    res.json({ message: 'Bulk permanent delete complete', deletedCount: result.deletedCount });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/bulkPermanentDelete]');
  }
}

// ─── ADD COMMENT ──────────────────────────────────────────────────────────────
export async function addComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { text } = req.body;
    if (!text || !text.trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter });
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }


const actorId    = (req as any).userId ?? workspaceId;
const accountType = (req as any).accountType;
const actorModel  = accountType === 'member' ? 'TeamMember' : 'User';
const actorInfo   = await resolveOwnerName(actorId, actorModel);
const actorName   = actorInfo?.name || 'Someone';
    const now = new Date();

lead.comments.push({
  text: text.trim(),
  authorId: actorId,
  authorModel: actorModel, 
  authorName: actorName,
  createdAt: now,
  editedAt: null,
} as any);
    // Lightweight trace only — no comment text — keeps the timeline system-only
    lead.activity.unshift({
      at: now,
      text: `${actorName} added a comment on ${fmtDateTime(now)}`,
      actor: actorName,
      type: 'note',
    } as any);
    lead.lastActivityAt = now;

    await lead.save();
    res.status(201).json({ message: 'Comment added', lead: await enrichLead(lead.toObject()) });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/addComment]');
  }
}

// ─── UPDATE COMMENT (creator-only) ─────────────────────────────────────────────
export async function updateComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { text } = req.body;
    if (!text || !text.trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter });
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }

    const comment = (lead.comments as any).id(req.params.commentId);
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const actorId = String((req as any).userId ?? workspaceId);
    if (String(comment.authorId) !== actorId) {
      res.status(403).json({ message: 'Only the comment author can edit this comment' });
      return;
    }

    comment.text     = text.trim();
    comment.editedAt = new Date();
    await lead.save();
    res.json({ message: 'Comment updated', lead: await enrichLead(lead.toObject()) });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/updateComment]');
  }
}

// ─── BULK IMPORT (CSV / Excel — parsed client-side, sent as JSON rows) ────────
// Dedupe strategy: each row is matched against existing leads in the same
// workspace by email first, then phone. A match with identical field values
// is reported as an unchanged duplicate and skipped. A match with different
// values updates the existing lead in place instead of creating a copy. No
// match creates a new lead. Runs row-by-row (not a single insertMany) since
// each row needs its own create-vs-update decision.
const LEAD_STATUS_VALUES = [
  'Assigned', 'Not Contacted', 'Attempted to Contact', 'Contacted',
  'Follow-up Scheduled', 'Contact in Future', 'Interested', 'Pre-Qualified',
  'Qualified', 'Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted',
];

const MAX_IMPORT_ROWS = 1000;

const IMPORT_COMPARABLE_FIELDS = ['name', 'email', 'phone', 'whatsapp', 'company', 'title', 'status', 'value', 'notes'] as const;

export async function importLeads(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    if (!workspaceId) {
      res.status(401).json({ message: 'Unauthorized: workspace not identified' });
      return;
    }

    const rows = Array.isArray(req.body?.leads) ? req.body.leads : null;
    if (!rows || rows.length === 0) {
      res.status(400).json({ message: 'No rows to import' });
      return;
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      res.status(400).json({ message: `Too many rows — max ${MAX_IMPORT_ROWS} per import` });
      return;
    }

    const actorId     = (req as any).userId ?? workspaceId;
    const accountType = (req as any).accountType;
    const ownerInfo    = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
    const now = new Date();

    // ── Pass 1: validate rows, normalize fields, collect match keys ──────────
    type ValidRow = { row: number; data: Record<string, any> };
    const validRows: ValidRow[] = [];
    const skipped: { row: number; reason: string }[] = [];

    rows.forEach((raw: any, i: number) => {
      const name = (raw.name || '').toString().trim();
      if (!name) { skipped.push({ row: i + 1, reason: 'Missing name' }); return; }

      // An import never marks a lead as Converted: there would be no deal behind it.
      const status = raw.status !== 'Converted' && LEAD_STATUS_VALUES.includes(raw.status) ? raw.status : undefined;

      validRows.push({
        row: i + 1,
        data: {
          name,
          email:    (raw.email    || '').toString().trim().toLowerCase() || undefined,
          phone:    (raw.phone    || '').toString().trim() || undefined,
          whatsapp: (raw.whatsapp || '').toString().trim() || undefined,
          company:  (raw.company  || '').toString().trim() || undefined,
          title:    (raw.title    || '').toString().trim() || undefined,
          status,
          value:    raw.value ? String(raw.value) : undefined,
          notes:    (raw.notes    || '').toString().trim() || undefined,
        },
      });
    });

    if (validRows.length === 0) {
      res.status(400).json({ message: 'No valid rows found', skipped });
      return;
    }

    // ── Pass 2: batch-fetch existing leads that could match, by email/phone ──
    const emails = [...new Set(validRows.map((v) => v.data.email).filter(Boolean))];
    const phones = [...new Set(validRows.map((v) => v.data.phone).filter(Boolean))];

    const existingLeads = (emails.length || phones.length)
      ? await Lead.find({
          workspaceId,
          isDeleted: { $ne: true },
          $or: [
            ...(emails.length ? [{ email: { $in: emails } }] : []),
            ...(phones.length ? [{ phone: { $in: phones } }] : []),
          ],
        })
      : [];

    const byEmail = new Map<string, any>();
    const byPhone = new Map<string, any>();
    for (const l of existingLeads) {
      if (l.email) byEmail.set(l.email.toLowerCase(), l);
      if (l.phone) byPhone.set(l.phone.trim(), l);
    }

    // ── Pass 3: create / update / mark-duplicate, row by row ─────────────────
    const created: any[] = [];
    const updatedDocs: any[] = [];
    const duplicates: { row: number; reason: string }[] = [];

    for (const { row, data } of validRows) {
      const match = (data.email && byEmail.get(data.email)) || (data.phone && byPhone.get(data.phone)) || null;

      if (match) {
        const changedFields: string[] = [];
        for (const f of IMPORT_COMPARABLE_FIELDS) {
          const incoming = data[f];
          if (incoming === undefined) continue; // row didn't provide this field — don't touch or compare it
          const existingRaw = f === 'email' ? (match.email || '').toLowerCase() : match[f];
          const existingNorm = (existingRaw ?? '').toString().trim();
          const incomingNorm = incoming.toString().trim();
          if (existingNorm !== incomingNorm) changedFields.push(f);
        }

        if (changedFields.length === 0) {
          duplicates.push({
            row,
            reason: `Matches existing lead "${match.name}" (by ${data.email && byEmail.get(data.email) === match ? 'email' : 'phone'}) — no changes`,
          });
          continue;
        }

        for (const f of changedFields) (match as any)[f] = data[f];
        match.lastActivityAt = now;
        match.activity.unshift({
          at:    now,
          text:  `Updated via import (${changedFields.join(', ')}) on ${fmtDateTime(now)} by ${ownerInfo?.name || 'owner'}`,
          actor: ownerInfo?.name || 'owner',
          type:  'updated',
        });
        await match.save();
        updatedDocs.push(match);

        if (match.email) byEmail.set(match.email.toLowerCase(), match);
        if (match.phone) byPhone.set(match.phone.trim(), match);
        continue;
      }

      const newLead = await Lead.create({
        workspaceId,
        name:     data.name,
        email:    data.email,
        phone:    data.phone,
        whatsapp: data.whatsapp,
        company:  data.company,
        title:    data.title,
        status:   data.status,
        source:   'Data Import',
        value:    data.value,
        notes:    data.notes || '',
        ownerId:    workspaceId,
        ownerModel: 'User',
        assignedToId:    workspaceId,
        assignedToModel: 'User',
        tags: [],
        customFields: [],
        lastActivityAt: now,
        activity: [{
          at:    now,
          text:  `Lead imported from file by ${ownerInfo?.name || 'owner'} on ${fmtDateTime(now)}`,
          actor: ownerInfo?.name || 'owner',
          type:  'created',
        }],
      });
      created.push(newLead);
      if (newLead.email) byEmail.set(newLead.email.toLowerCase(), newLead);
      if (newLead.phone) byPhone.set(newLead.phone.trim(), newLead);
    }

    const enrichedUpdated = await Promise.all(updatedDocs.map((d) => enrichLead(d.toObject())));

    res.status(201).json({
      message: `${created.length} imported, ${updatedDocs.length} updated, ${duplicates.length} unchanged, ${skipped.length} skipped`,
      created:       created.length,
      updatedCount:  updatedDocs.length,
      duplicateCount: duplicates.length,
      skippedCount:  skipped.length,
      duplicates,
      skipped,
      leads:        created.map((l) => l.toObject()),
      updatedLeads: enrichedUpdated,
    });
  } catch (err: any) {
    console.error('[leads/import]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── DELETE COMMENT (creator-only) ─────────────────────────────────────────────
export async function deleteComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getLeadAccessFilter(req, String(workspaceId));
    const lead = await Lead.findOne({ _id: req.params.id, ...accessFilter });
    if (!lead) { res.status(404).json({ message: 'Lead not found' }); return; }

    const comment = (lead.comments as any).id(req.params.commentId);
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const actorId = String((req as any).userId ?? workspaceId);
    if (String(comment.authorId) !== actorId) {
      res.status(403).json({ message: 'Only the comment author can delete this comment' });
      return;
    }

    comment.deleteOne();
    await lead.save();
    res.json({ message: 'Comment deleted', lead: await enrichLead(lead.toObject()) });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leads/deleteComment]');
  }
  
}