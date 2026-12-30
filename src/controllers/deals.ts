import { emitCrmEvent } from '../services/automation/events';
import { Request, Response } from 'express';
import Deal from '../models/Deal';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { getAssigneeAccessFilter } from '../utils/recordVisibility';
import { createActivityNotification } from '../services/notificationService';
import Lead from '../models/Lead';
import { buildClientPrefillFromDeal } from '../services/clientProfile';
import { findClientForDeal } from '../services/dealConversion';
import { validatePhone } from '../utils/phone';
import { rate } from '../utils/salesTargetCalculations';
import { applyFollowUp } from '../utils/followUpSchedule';
import { sendErrorResponse } from '../utils/errorResponse';
import { LEAD_STATUS_OPTIONS, LEAD_SOURCE_OPTIONS, LEAD_TEMPERATURE_OPTIONS } from '../constants/leadOptions';
import { readBulkIds, BULK_LIMIT } from './leads';

const STAGES = ['lead', 'qual', 'prop', 'neg', 'won', 'lost'] as const;
const SEGMENTS = ['Enterprise', 'Mid-market', 'SMB'] as const;

// ─── Deal visibility ────────────────────────────────────────────────────────
// Who can see a given deal: the workspace owner, an Admin-accessLevel team member,
// or a team member if the deal is owned by or assigned to themselves or someone in
// their reporting chain. See ../utils/recordVisibility for the shared logic.
// The restriction lives under $and so callers can still add their own $or.
export async function getDealAccessFilter(req: Request, workspaceId: string): Promise<Record<string, any>> {
  const byOwner = await getAssigneeAccessFilter(req, workspaceId, 'ownerId', 'ownerModel');
  if (!byOwner.ownerId) return byOwner;
  return {
    workspaceId: byOwner.workspaceId,
    $and: [{ $or: [
      { ownerModel: byOwner.ownerModel, ownerId: byOwner.ownerId },
      { assignedToModel: 'TeamMember', assignedToId: byOwner.ownerId },
    ] }],
  };
}

function parseValue(v?: string): number {
  if (!v) return 0;
  const clean = v.replace(/[$,\s]/g, '').toUpperCase();
  if (clean.endsWith('K')) return parseFloat(clean) * 1000;
  if (clean.endsWith('M')) return parseFloat(clean) * 1_000_000;
  return parseFloat(clean) || 0;
}

/** Format a Date as "DD MMM YYYY, HH:MM" e.g. "14 Jun 2026, 09:32" */
function fmtDateTime(d: Date): string {
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())} ${months[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The "— None —" option in the Communication preferences form submits
 * preferredContactMethod as an empty string. Mongoose enums reject '' (it's
 * neither undefined nor a listed value), so this strips it to undefined —
 * same fix applied on the Leads side.
 */
function sanitizeCommPrefs(commPrefs: any) {
  if (!commPrefs) return commPrefs;
  return {
    ...commPrefs,
    preferredContactMethod: commPrefs.preferredContactMethod || undefined,
  };
}

async function resolveOwnerName(ownerId?: any, ownerModel?: string) {
  if (!ownerId || !ownerModel) return null;
  if (ownerModel === 'User') {
    const u = await User.findById(ownerId).select('name jobTitle').lean();
    return u ? { _id: u._id, name: u.name, role: u.jobTitle } : null;
  }
  const m = await TeamMember.findById(ownerId).select('name role').populate('role', 'name').lean();
  return m ? { _id: m._id, name: m.name, role: (m.role as any)?.name } : null;
}

async function validateOwner(ownerId: string, ownerModel: string, workspaceId: string) {
  if (!ownerId || ownerId === 'undefined' || ownerId === 'null') {
    return { ok: false, msg: 'ownerId is required and must be a valid ID' };
  }
  if (!['User', 'TeamMember'].includes(ownerModel)) {
    return { ok: false, msg: 'ownerModel must be "User" or "TeamMember"' };
  }
  if (ownerModel === 'User') {
    const exists = await User.exists({ _id: ownerId });
    return exists ? { ok: true } : { ok: false, msg: 'User not found' };
  }
  const exists = await TeamMember.exists({ _id: ownerId, invitedBy: workspaceId });
  return exists ? { ok: true } : { ok: false, msg: 'Team member not found in your workspace' };
}

function computeProbability(data: { stage: string; segment: string; daysOpen: number; hasContact: boolean }) {
  const factors: Array<{ name: string; pts: number; desc: string }> = [];

  const stageBase: Record<string, number> = { lead: 10, qual: 35, prop: 55, neg: 70, won: 100, lost: 0 };
  const stagePts = stageBase[data.stage] ?? 10;
  factors.push({ name: 'Stage momentum', pts: stagePts, desc: `Currently in ${data.stage}` });

  const segPts = data.segment === 'Enterprise' ? 5 : data.segment === 'Mid-market' ? 8 : 9;
  factors.push({ name: 'Deal-size fit', pts: segPts, desc: `${data.segment} segment` });

  const engagePts = data.hasContact ? 8 : 2;
  factors.push({ name: 'Engagement', pts: engagePts, desc: data.hasContact ? 'Steady contact' : 'No primary contact yet' });

  const stalePenalty = data.daysOpen > 14 ? -10 : data.daysOpen > 7 ? -4 : 0;
  if (stalePenalty) factors.push({ name: 'Staleness', pts: stalePenalty, desc: `${data.daysOpen}d open` });

  const total = Math.max(0, Math.min(100, factors.reduce((s, f) => s + f.pts, 0)));
  return { probability: total, probabilityFactors: factors };
}

async function enrichDeal(deal: any) {
  const [owner, assignedTo] = await Promise.all([
    resolveOwnerName(deal.ownerId, deal.ownerModel),
    resolveOwnerName(deal.assignedToId, deal.assignedToModel),
  ]);
  return { ...deal, owner, assignedTo };
}

/** Validates the qualification fields shared by create and update. Returns only what was sent. */
async function readQualification(body: any, workspaceId: string): Promise<{ error?: string; fields: Record<string, any> }> {
  const fields: Record<string, any> = {};
  const lists = [
    ['contactStatus', LEAD_STATUS_OPTIONS, 'contact status'],
    ['temperature', LEAD_TEMPERATURE_OPTIONS, 'lead temperature'],
    ['source', LEAD_SOURCE_OPTIONS, 'lead source'],
  ] as const;
  for (const [key, options, label] of lists) {
    if (body[key] === undefined) continue;
    const next = body[key] || null;
    if (next && !(options as readonly string[]).includes(next)) return { error: `Unknown ${label}`, fields };
    fields[key] = next;
  }
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags)) return { error: 'tags must be a list', fields };
    fields.tags = [...new Set(body.tags.map((t: unknown) => String(t).trim()).filter(Boolean))].slice(0, 30);
  }
  if (body.assignedToId !== undefined) {
    if (!body.assignedToId) {
      fields.assignedToId = null;
      fields.assignedToModel = null;
    } else {
      const check = await validateOwner(String(body.assignedToId), body.assignedToModel, workspaceId);
      if (!check.ok) return { error: check.msg, fields };
      fields.assignedToId = body.assignedToId;
      fields.assignedToModel = body.assignedToModel;
    }
  }
  return { fields };
}

// ─── CREATE ───────────────────────────────────────────────────────────────
export async function createDeal(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    if (!workspaceId) { res.status(401).json({ message: 'Unauthorized' }); return; }

const {
  company, dealName, value, segment, stage,
  ownerId, ownerModel, contactName, contactEmail, contactPhone, contactCountryIso,
  contactWhatsapp, contactWhatsappCountryIso, expectedClose, notes, fromLeadId,
  address, preferredLanguage, companyWebsite, industry, department, commPrefs, socialMedia, customFields,
} = req.body;

    // `value` is optional — the schema defaults it to '$0', so only require `company`.
    if (!company) {
      res.status(400).json({ message: 'company is required' });
      return;
    }

    if (contactPhone) {
      const phoneCheck = validatePhone(contactCountryIso, contactPhone);
      if (!phoneCheck.valid) {
        res.status(400).json({ message: phoneCheck.message });
        return;
      }
    }
    if (contactWhatsapp) {
      const whatsappCheck = validatePhone(contactWhatsappCountryIso, contactWhatsapp);
      if (!whatsappCheck.valid) {
        res.status(400).json({ message: `WhatsApp: ${whatsappCheck.message}` });
        return;
      }
    }

    let resolvedOwnerId: any;
    let resolvedOwnerModel: 'User' | 'TeamMember';
    if (ownerId) {
      resolvedOwnerId    = ownerId;
      resolvedOwnerModel = (ownerModel === 'TeamMember' ? 'TeamMember' : 'User');
    } else if ((req as any).accountType === 'member') {
      resolvedOwnerId    = (req as any).userId;
      resolvedOwnerModel = 'TeamMember';
    } else {
      resolvedOwnerId    = workspaceId;
      resolvedOwnerModel = 'User';
    }

    const ownerCheck = await validateOwner(String(resolvedOwnerId), resolvedOwnerModel, String(workspaceId));
    if (!ownerCheck.ok) { res.status(400).json({ message: ownerCheck.msg }); return; }

    const now = new Date();
    const { probability, probabilityFactors } = computeProbability({
      stage: stage || 'lead', segment: segment || 'Mid-market', daysOpen: 0, hasContact: !!contactName,
    });

    const ownerInfo = await resolveOwnerName(resolvedOwnerId, resolvedOwnerModel);

    const qualification = await readQualification(req.body, String(workspaceId));
    if (qualification.error) { res.status(400).json({ message: qualification.error }); return; }

    const deal = await Deal.create({
      ...qualification.fields,
  workspaceId,
  company,
  dealName: dealName || 'Untitled deal',
  value,
  stage: stage ?? 'lead',
  segment: segment ?? 'Mid-market',
  probability,
  probabilityFactors,
  ownerId: resolvedOwnerId,
       ownerModel: resolvedOwnerModel,
  contactName, contactEmail, contactPhone, contactCountryIso: contactPhone ? contactCountryIso : undefined,
  contactWhatsapp, contactWhatsappCountryIso: contactWhatsapp ? contactWhatsappCountryIso : undefined,
  expectedClose, notes: notes ?? '',
      address, preferredLanguage, companyWebsite, industry, department, commPrefs: sanitizeCommPrefs(commPrefs), socialMedia,
      customFields: customFields ?? [],
      fromLeadId,
      daysOpen: 0,
      stageEnteredAt: now,
      activity: [{
        at:    now,
        text:  `Deal created and assigned to ${ownerInfo?.name || 'owner'} on ${fmtDateTime(now)}`,
        actor: ownerInfo?.name || 'owner',
        type:  'created',
      }],
    });
    const firstFollowUp = req.body.followUpDate ? new Date(req.body.followUpDate) : null;
    if (firstFollowUp && !Number.isNaN(firstFollowUp.getTime())) {
      const creatorId = (req as any).userId ?? workspaceId;
      const creatorType = (req as any).accountType;
      const creator = await resolveOwnerName(creatorId, creatorType === 'member' ? 'TeamMember' : 'User');
      applyFollowUp(deal, firstFollowUp, { id: creatorId, type: creatorType, name: creator?.name || 'Someone' });
      await deal.save();
    }

    emitCrmEvent({ workspaceId: String(workspaceId), type: 'deal_created', recordType: 'deal', recordId: String(deal._id) });
    res.status(201).json({ message: 'Deal created', deal: await enrichDeal(deal.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/create]');
  }
}

// ─── LIST ─────────────────────────────────────────────────────────────────
export async function listDeals(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { stage, segment, ownerId, q, spam } = req.query;

    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const filter: Record<string, any> = { ...accessFilter, isDeleted: { $ne: true } };

    // Spam is excluded by default — only included when explicitly requested
    // with spam=true. Mirrors the same fix applied on the Leads side: an
    // omitted param used to apply no isSpam filter at all, so spam deals
    // leaked into the default board/list view instead of staying confined
    // to a dedicated Spam view.
    if (spam === 'true') filter.isSpam = true;
    else                 filter.isSpam = { $ne: true };

    if (stage)   filter.stage = String(stage);
    if (segment) filter.segment = String(segment);
    // Narrowing by owner stays inside the visibility rule above.
    if (ownerId) filter.ownerId = String(ownerId);
    if (q) {
      const qStr = String(q);
      filter.$or = [{ company: new RegExp(qStr, 'i') }, { dealName: new RegExp(qStr, 'i') }];
    }
    const deals = await Deal.find(filter).sort({ updatedAt: -1 }).lean();

    // live-compute daysOpen from stageEnteredAt / createdAt so it's always accurate
    const withDays = deals.map((d) => ({
      ...d,
      daysOpen: Math.floor((Date.now() - new Date(d.createdAt).getTime()) / 86_400_000),
    }));

    const enriched = await Promise.all(withDays.map(enrichDeal));

    const nonSpam = enriched.filter((d) => !d.isSpam);
    const totalVal = nonSpam.reduce((s, d) => s + parseValue(d.value), 0);
    const weighted = nonSpam.reduce((s, d) => s + parseValue(d.value) * (d.probability / 100), 0);
    const won = nonSpam.filter((d) => d.stage === 'won').length;
    const winRate = rate(won, won + nonSpam.filter(d => d.stage === 'lost').length);

    // Tab counts for the "All / Spam" toggle in the UI — same pattern as
    // the Leads list endpoint's `counts` object.
    const countsBaseFilter = { ...accessFilter, isDeleted: { $ne: true } };
    const counts = {
      All:  await Deal.countDocuments({ ...countsBaseFilter, isSpam: { $ne: true } }),
      Spam: await Deal.countDocuments({ ...countsBaseFilter, isSpam: true }),
    };

    res.json({
      total: enriched.length,
      totalVal, weighted,
      avgDeal: nonSpam.length ? Math.round(totalVal / nonSpam.length) : 0,
      winRate, won,
      counts,
      deals: enriched,
    });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/list]');
  }
}

// ─── GET SINGLE ───────────────────────────────────────────────────────────
export async function getDeal(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter, isDeleted: { $ne: true } }).lean();
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }
    res.json({ deal: await enrichDeal(deal) });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/get]');
  }
}

// ─── LEAD CHAT HISTORY (read-only) ────────────────────────────────────────
// GET /api/deals/:id/lead-history
// For a deal that was converted from a lead: the comments people wrote on the
// LEAD up to the moment of conversion. The deal screen shows them first
// (read-only), then a "converted" divider, then the deal's own new comments.
// Lead comments made AFTER conversion are returned separately (afterConversion)
// so the deal screen can merge them into its own thread — the lead and its deal
// share one conversation, whichever screen you post from.
export async function getLeadHistory(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter, isDeleted: { $ne: true } })
      .select('fromLeadId createdAt')
      .lean();
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

    if (!deal.fromLeadId) { res.json({ leadHistory: null }); return; }

    const Lead = (await import('../models/Lead')).default;
    const lead = await Lead.findOne({ _id: deal.fromLeadId, workspaceId }).select('name comments').lean();
    if (!lead) { res.json({ leadHistory: null }); return; }

    const convertedAt = new Date((deal as any).createdAt);
    const allLeadComments = ((lead as any).comments ?? [])
      .slice()
      .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const comments        = allLeadComments.filter((c: any) => new Date(c.createdAt) <= convertedAt);
    const afterConversion = allLeadComments.filter((c: any) => new Date(c.createdAt) >  convertedAt);

    res.json({
      leadHistory: {
        leadId:      lead._id,
        leadName:    (lead as any).name,
        convertedAt,
        comments,
        afterConversion,
      },
    });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/leadHistory]');
  }
}

// ─── UPDATE (general edit) ────────────────────────────────────────────────
export async function updateDeal(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

const {
  company, dealName, value, segment, stage: stageUpdate, ownerId, ownerModel,
  contactName, contactEmail, contactPhone, contactCountryIso,
  contactWhatsapp, contactWhatsappCountryIso, expectedClose, notes,
  address, preferredLanguage, companyWebsite, industry, department, commPrefs, socialMedia, customFields,
} = req.body;

if (contactPhone) {
  const phoneCheck = validatePhone(contactCountryIso, contactPhone);
  if (!phoneCheck.valid) {
    res.status(400).json({ message: phoneCheck.message });
    return;
  }
}
if (contactWhatsapp) {
  const whatsappCheck = validatePhone(contactWhatsappCountryIso, contactWhatsapp);
  if (!whatsappCheck.valid) {
    res.status(400).json({ message: `WhatsApp: ${whatsappCheck.message}` });
    return;
  }
}

const actorId      = (req as any).userId ?? workspaceId;
const accountType  = (req as any).accountType;
const actorInfo     = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
const actorName     = actorInfo?.name || 'Someone';
    if (ownerId !== undefined && ownerId !== null) {
      const model = ownerModel || deal.ownerModel;
      const check = await validateOwner(String(ownerId), model, String(workspaceId));
      if (!check.ok) { res.status(400).json({ message: check.msg }); return; }
      deal.ownerId = ownerId; deal.ownerModel = model;
    }

    const changed: string[] = [];
    const qualification = await readQualification(req.body, String(workspaceId));
    if (qualification.error) { res.status(400).json({ message: qualification.error }); return; }
    for (const [key, next] of Object.entries(qualification.fields)) {
      const before = (deal as any)[key];
      if (String(before ?? '') === String(next ?? '')) continue;
      deal.set(key, next);
      if (key === 'contactStatus') changed.push(`contact status → ${next || '—'}`);
      else if (key === 'temperature') changed.push(`temperature → ${next || 'Not assessed'}`);
      else if (key === 'source') changed.push(`source → ${next || '—'}`);
      else if (key === 'assignedToId') changed.push('assignee');
    }
    if (company      != null && company      !== deal.company)      { deal.company      = company;      changed.push('company'); }
    if (dealName     != null && dealName     !== deal.dealName)     { deal.dealName     = dealName;     changed.push('deal name'); }
    if (value        != null && value        !== deal.value)        { deal.value        = value;        changed.push(`value → ${value}`); }
     if (segment      != null && SEGMENTS.includes(segment as any) && segment !== deal.segment) { deal.segment = segment; changed.push(`segment → ${segment}`); }
    if (stageUpdate  != null && STAGES.includes(stageUpdate as any) && stageUpdate !== deal.stage) {
      deal.stage = stageUpdate as typeof STAGES[number];
      changed.push(`stage → ${stageUpdate}`);
    }
    if (contactName     != null) deal.contactName     = contactName;
    if (contactEmail    != null) deal.contactEmail    = contactEmail;
    if (contactPhone    != null) {
      deal.contactPhone      = contactPhone || undefined;
      deal.contactCountryIso = contactPhone ? contactCountryIso : undefined;
      changed.push('contact phone');
    }
    if (contactWhatsapp != null) {
      deal.contactWhatsapp             = contactWhatsapp || undefined;
      deal.contactWhatsappCountryIso   = contactWhatsapp ? contactWhatsappCountryIso : undefined;
      changed.push('contact whatsapp');
    }
    if (expectedClose!= null) deal.expectedClose = expectedClose;
    if (notes        != null) deal.notes        = notes;
    if (customFields != null) deal.customFields = customFields;
    if (socialMedia   != null) deal.socialMedia   = { ...(deal.socialMedia   || {}), ...socialMedia };
    if (address        != null) deal.address        = { ...(deal.address        || {}), ...address };
    if (commPrefs      != null) deal.commPrefs      = { ...(deal.commPrefs      || {}), ...sanitizeCommPrefs(commPrefs) };
    if (preferredLanguage != null) deal.preferredLanguage = preferredLanguage;
    if (companyWebsite    != null) deal.companyWebsite    = companyWebsite;
    if (industry           != null) deal.industry           = industry;
    if (department         != null) deal.department         = department;

    // Only sent when the form changed it; null clears the follow-up.
    if (req.body.followUpDate !== undefined) {
      const next = req.body.followUpDate ? new Date(req.body.followUpDate) : null;
      if (next && Number.isNaN(next.getTime())) { res.status(400).json({ message: 'Invalid followUpDate' }); return; }
      applyFollowUp(deal, next, { id: actorId, type: accountType, name: actorName });
    }

    const now = new Date();
    const changeDesc = changed.length ? changed.join(', ') : 'details';
    deal.activity.unshift({
      at:    now,
      text:  `Updated ${changeDesc} on ${fmtDateTime(now)}`,
      actor: actorName,
      type:  'updated',
    } as any);

    await deal.save();

    if (changed.some((c) => c.startsWith('stage'))) {
      await createActivityNotification({
        workspaceId: String(workspaceId),
        actorId: String((req as any).userId),
        baseRecipientIds: [String(deal.ownerId)],
        module: 'deal',
        entityId: String(deal._id),
        event: 'stage-changed',
        title: 'Deal stage changed',
        message: `${deal.dealName} (${deal.company}) stage was updated`,
        link: `/dashboard/deals?openId=${deal._id}`,
      });
    }

    res.json({ message: 'Deal updated', deal: await enrichDeal(deal.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/update]');
  }
}

/** Sets the stage and everything derived from it. */
function applyStage(deal: any, stage: string): void {
  deal.stage = stage;
  deal.stageEnteredAt = new Date();
  const daysOpen = Math.floor((Date.now() - new Date(deal.createdAt).getTime()) / 86_400_000);
  const { probability, probabilityFactors } = computeProbability({
    stage, segment: deal.segment, daysOpen, hasContact: !!deal.contactName,
  });
  deal.probability = probability;
  deal.probabilityFactors = probabilityFactors;
}

/** Notification and automation events that follow a saved stage change. */
async function announceStageChange(req: Request, workspaceId: string, deal: any, prevStage: string): Promise<void> {
  const stage: string = deal.stage;
  await createActivityNotification({
    workspaceId,
    actorId: String((req as any).userId),
    baseRecipientIds: [String(deal.ownerId)],
    module: 'deal',
    entityId: String(deal._id),
    event: stage === 'won' ? 'won' : stage === 'lost' ? 'lost' : 'stage-changed',
    title: stage === 'won' ? 'Deal marked Won' : stage === 'lost' ? 'Deal marked Lost' : 'Deal stage changed',
    message: `${deal.dealName} (${deal.company}) moved from ${prevStage} to ${stage}`,
    link: `/dashboard/deals?openId=${deal._id}`,
  });

  const stageEv = `${deal._id}:${stage}:${Date.now()}`;
  const data = { toStage: stage, fromStage: prevStage };
  const record = { workspaceId, recordType: 'deal' as const, recordId: String(deal._id) };
  emitCrmEvent({ ...record, type: 'deal_stage_changed', eventKey: `deal_stage_changed:${stageEv}`, data });
  if (stage === 'prop') emitCrmEvent({ ...record, type: 'proposal_sent', eventKey: `proposal_sent:${stageEv}`, data });
  if (stage === 'won' || stage === 'lost') emitCrmEvent({ ...record, type: stage === 'won' ? 'deal_won' : 'deal_lost', eventKey: `deal_${stage}:${stageEv}`, data });
}

// ─── MOVE STAGE (drag & drop) ─────────────────────────────────────────────
export async function moveStage(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const stage = String(req.body.stage || '');

    if (!stage || !STAGES.includes(stage as any)) {
      res.status(400).json({ message: `stage must be one of: ${STAGES.join(', ')}` });
      return;
    }
    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

    const prevStage = deal.stage;
    if (prevStage === stage) {
      res.json({ message: 'No change', deal: await enrichDeal(deal.toObject()) });
      return;
    }

    const now = new Date();
    applyStage(deal, stage);

const actorId      = (req as any).userId ?? workspaceId;
const accountType  = (req as any).accountType;
const actorInfo     = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
const actorName     = actorInfo?.name || 'Someone';

    deal.activity.unshift({
      at:    now,
      text:  `Moved from ${prevStage} → ${stage} on ${fmtDateTime(now)}`,
      actor: actorName,
      type:  'moved',
    } as any);
    await deal.save();
    await announceStageChange(req, String(workspaceId), deal, prevStage);
    res.json({ message: 'Stage updated', deal: await enrichDeal(deal.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/move-stage]');
  }
}

// ─── MARK WON / LOST ──────────────────────────────────────────────────────
export async function markOutcome(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const outcome = String(req.params.outcome || '');
    if (!['won', 'lost'].includes(outcome)) { res.status(400).json({ message: 'Invalid outcome' }); return; }

    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

    if (deal.stage === outcome) {
      res.json({ message: 'No change', deal: await enrichDeal(deal.toObject()) });
      return;
    }

    deal.$where = { workspaceId: deal.workspaceId, ownerId: deal.ownerId, ownerModel: deal.ownerModel, stage: deal.stage };
    const now = new Date();
deal.stage = outcome as any;
deal.probability = outcome === 'won' ? 100 : 0;
deal.stageEnteredAt = now;

const actorId      = (req as any).userId ?? workspaceId;
const accountType  = (req as any).accountType;
const actorInfo     = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
const actorName     = actorInfo?.name || 'Someone';
    deal.activity.unshift({
      at:    now,
      text:  outcome === 'won'
        ? `Marked as Won 🎉 on ${fmtDateTime(now)}`
        : `Marked as Lost on ${fmtDateTime(now)}`,
      actor: actorName,
      type:  outcome === 'won' ? 'won' : 'lost',
    } as any);
    await deal.save();

    // Marking a deal Won no longer creates a client behind the user's back — the
    // drawer now shows a "Convert to client" button (GET /:id/client-prefill →
    // POST /api/clients with sourceDealId) so the person can review the prefilled
    // details and add the logo, tier and account manager first.

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String((req as any).userId),
      baseRecipientIds: [String(deal.ownerId)],
      module: 'deal',
      entityId: String(deal._id),
      event: outcome === 'won' ? 'won' : 'lost',
      title: outcome === 'won' ? 'Deal marked Won' : 'Deal marked Lost',
      message: `${deal.dealName} (${deal.company}) was marked ${outcome}`,
      link: `/dashboard/deals?openId=${deal._id}`,
    });

    emitCrmEvent({ workspaceId: String(workspaceId), type: outcome === 'won' ? 'deal_won' : 'deal_lost', recordType: 'deal', recordId: String(deal._id), eventKey: `deal_${outcome}:${deal._id}:${Date.now()}`, data: { toStage: outcome } });
    res.json({ message: `Deal marked ${outcome}`, deal: await enrichDeal(deal.toObject()) });
  } catch (err) {
    if (err instanceof Error && ['DocumentNotFoundError', 'VersionError'].includes(err.name)) {
      res.status(409).json({ message: 'This deal changed. Refresh before updating its outcome.' });
      return;
    }
    sendErrorResponse(res, err, '[deals/outcome]');
  }
}

// ─── BULK UPDATE (stage / temperature / contact status) ───────────────────
export async function bulkUpdate(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId ?? (req as any).userId);
    const ids = readBulkIds(req.body.dealIds);
    if (!ids) { res.status(400).json({ message: `Select between 1 and ${BULK_LIMIT} deals` }); return; }
    const { stage, temperature, contactStatus } = req.body;
    if (stage === undefined && temperature === undefined && contactStatus === undefined) {
      res.status(400).json({ message: 'Choose a stage, temperature or contact status to apply' }); return;
    }
    if (stage !== undefined && !STAGES.includes(stage)) {
      res.status(400).json({ message: `stage must be one of: ${STAGES.join(', ')}` }); return;
    }
    const qualification = await readQualification({ temperature, contactStatus }, workspaceId);
    if (qualification.error) { res.status(400).json({ message: qualification.error }); return; }

    const accessFilter = await getDealAccessFilter(req, workspaceId);
    const deals = await Deal.find({ _id: { $in: ids }, ...accessFilter, isDeleted: { $ne: true } });
    const actorInfo = await resolveOwnerName((req as any).userId, (req as any).accountType === 'member' ? 'TeamMember' : 'User');
    const actor = actorInfo?.name || 'Someone';
    let updated = 0;
    const failed: Array<{ id: string; name: string; reason: string }> = [];

    for (const deal of deals) {
      const now = new Date();
      const changes: string[] = [];
      for (const [key, next] of Object.entries(qualification.fields)) {
        if (((deal as any)[key] ?? null) === next) continue;
        deal.set(key, next);
        changes.push(`${key === 'temperature' ? 'temperature' : 'contact status'} → ${next || '—'}`);
      }
      const previousStage = deal.stage;
      const moved = stage !== undefined && stage !== previousStage;
      if (moved) applyStage(deal, stage);
      if (!changes.length && !moved) continue;
      if (changes.length) deal.activity.unshift({ at: now, text: `Updated ${changes.join(', ')} on ${fmtDateTime(now)}`, actor, type: 'updated' } as any);
      if (moved) deal.activity.unshift({ at: now, text: `Moved from ${previousStage} → ${stage} on ${fmtDateTime(now)}`, actor, type: stage === 'won' || stage === 'lost' ? stage : 'moved' } as any);
      try {
        await deal.save();
      } catch (err: any) {
        failed.push({ id: String(deal._id), name: deal.dealName, reason: err.message });
        continue;
      }
      updated++;
      if (moved) await announceStageChange(req, workspaceId, deal, previousStage);
    }
    res.json({ message: `${updated} deal(s) updated`, updated, matched: deals.length, failed });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/bulkUpdate]');
  }
}

// ─── BULK DELETE (soft, owner only) ───────────────────────────────────────
export async function bulkDelete(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).userId;
    const ids = readBulkIds(req.body.dealIds);
    if (!ids) { res.status(400).json({ message: `Select between 1 and ${BULK_LIMIT} deals` }); return; }
    const result = await Deal.updateMany(
      { _id: { $in: ids }, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
    );
    res.json({ message: 'Bulk delete complete', deletedCount: result.modifiedCount });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/bulkDelete]');
  }
}

// ─── CLIENT PREFILL (for "Convert to client") ──────────────────────────────
// Returns the client-shaped data to open the Add-client drawer with, or — when
// the deal was already converted — the client it became.
export async function getClientPrefill(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, isDeleted: { $ne: true }, ...accessFilter });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

    if (deal.stage !== 'won') {
      res.status(400).json({ message: 'Only a won deal can be converted to a client' });
      return;
    }

    const existing = await findClientForDeal(workspaceId, deal);
    if (existing) {
      res.json({
        alreadyConverted: true,
        client: { _id: existing._id, companyName: existing.companyName },
      });
      return;
    }

    const lead = deal.fromLeadId
      ? await Lead.findOne({ _id: deal.fromLeadId, workspaceId }).select('title tags source').lean()
      : null;

    res.json({ alreadyConverted: false, prefill: buildClientPrefillFromDeal(deal.toObject(), lead) });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/client-prefill]');
  }
}

// ─── MARK SPAM (toggle) ────────────────────────────────────────────────────
export async function markSpam(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

const now = new Date();
const markingSpam = !deal.isSpam;
deal.isSpam    = markingSpam;
deal.spammedAt = markingSpam ? now : null;

const actorId      = (req as any).userId ?? workspaceId;
const accountType  = (req as any).accountType;
const actorInfo     = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
const actorName     = actorInfo?.name || 'Someone';

    deal.activity.unshift({
      at:    now,
      text:  markingSpam
        ? `Marked as spam on ${fmtDateTime(now)} by ${actorName}`
        : `Removed from spam on ${fmtDateTime(now)} by ${actorName}`,
      actor: actorName,
      type:  'spam',
    } as any);

    await deal.save();
    res.json({
      message: markingSpam ? 'Deal marked as spam' : 'Deal removed from spam',
      deal: await enrichDeal(deal.toObject()),
    });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/markSpam]');
  }
}

// ─── DELETE (soft, owner only) ─────────────────────────────────────────────
export async function deleteDeal(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const deal = await Deal.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }
    res.json({ message: 'Deal deleted' });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/delete]');
  }
}

// ─── PERMANENT DELETE (spam only, owner only) ─────────────────────────────
// Actually removes the document from the database — irreversible. Restricted
// to deals currently marked as spam, since that's the only place the UI
// exposes this action (the Spam tab). Same guard as the Leads side —
// prevents this endpoint from being hit directly on an active deal.
export async function permanentDeleteDeal(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const deal = await Deal.findOne({ _id: req.params.id, workspaceId });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }
    if (!deal.isSpam) {
      res.status(400).json({ message: 'Only spam-marked deals can be permanently deleted' });
      return;
    }
    await Deal.deleteOne({ _id: deal._id });
    res.json({ message: 'Deal permanently deleted' });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/permanentDelete]');
  }
}

// ─── BULK PERMANENT DELETE (spam only, owner only) ────────────────────────
export async function bulkPermanentDelete(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { dealIds } = req.body;
    if (!Array.isArray(dealIds) || dealIds.length === 0) {
      res.status(400).json({ message: 'dealIds array is required' }); return;
    }
    const result = await Deal.deleteMany({
      _id: { $in: dealIds }, workspaceId, isSpam: true,
    });
    res.json({ message: 'Bulk permanent delete complete', deletedCount: result.deletedCount });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/bulkPermanentDelete]');
  }
}

// ─── ADD COMMENT ────────────────────────────────────────────────────────────
export async function addComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { text } = req.body;
    if (!text || !text.trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

const actorId     = (req as any).userId ?? workspaceId;
const accountType = (req as any).accountType;
const actorModel  = accountType === 'member' ? 'TeamMember' : 'User';
const actorInfo   = await resolveOwnerName(actorId, actorModel);
const actorName   = actorInfo?.name || 'Someone';

const now = new Date();
deal.comments.push({
  text: text.trim(),
  authorId: actorId,
  authorModel: actorModel,
  authorName: actorName,
  createdAt: now,
  editedAt: null,
} as any);

    deal.activity.unshift({
      at: now,
      text: `${actorName} added a comment on ${fmtDateTime(now)}`,
      actor: actorName,
      type: 'note',
    } as any);

    await deal.save();
    res.status(201).json({ message: 'Comment added', deal: await enrichDeal(deal.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/addComment]');
  }
}

// ─── UPDATE COMMENT (creator-only) ───────────────────────────────────────────
export async function updateComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { text } = req.body;
    if (!text || !text.trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

    const comment = (deal.comments as any).id(req.params.commentId);
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const actorId = String((req as any).userId ?? workspaceId);
    if (String(comment.authorId) !== actorId) {
      res.status(403).json({ message: 'Only the comment author can edit this comment' });
      return;
    }

    comment.text     = text.trim();
    comment.editedAt = new Date();
    await deal.save();
    res.json({ message: 'Comment updated', deal: await enrichDeal(deal.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/updateComment]');
  }
}

// ─── DELETE COMMENT (creator-only) ───────────────────────────────────────────
export async function deleteComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const accessFilter = await getDealAccessFilter(req, String(workspaceId));
    const deal = await Deal.findOne({ _id: req.params.id, ...accessFilter });
    if (!deal) { res.status(404).json({ message: 'Deal not found' }); return; }

    const comment = (deal.comments as any).id(req.params.commentId);
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const actorId = String((req as any).userId ?? workspaceId);
    if (String(comment.authorId) !== actorId) {
      res.status(403).json({ message: 'Only the comment author can delete this comment' });
      return;
    }

    comment.deleteOne();
    await deal.save();
    res.json({ message: 'Comment deleted', deal: await enrichDeal(deal.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[deals/deleteComment]');
  }
}