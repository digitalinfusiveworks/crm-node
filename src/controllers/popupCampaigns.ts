import { Request, Response } from 'express';
import mongoose from 'mongoose';
import PopupCampaign from '../models/PopupCampaign';
import PopupForm from '../models/PopupForm';
import { sendErrorResponse } from '../utils/errorResponse';
import { CAMPAIGN_STATUSES, conversionRate } from '../config/popupForms';
import { actorFromReq, audit, isCampaignLive, serializePopupListItem } from '../services/popupFormService';
import { getAnalytics } from '../services/popupAnalyticsService';

const notDeleted = { isDeleted: { $ne: true } };

/**
 * The raw value of the first key that is PRESENT in the body (null included),
 * or undefined when none is. `b.startAt ?? b.start_at` can't be used: `??`
 * treats an explicit null ("clear this date") as missing ("leave it alone").
 */
function bodyValue(b: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(b, k)) return b[k];
  return undefined;
}

/**
 * Moves popups into `campaignId` (or out, with null). A live or paused popup
 * only changes campaign on the website when it is published again — the
 * public API reads the campaign from the publish snapshot — so those are
 * flagged `hasUnpublishedChanges`, exactly like a campaign change in the builder.
 */
async function setPopupsCampaign(workspaceId: string, filter: Record<string, any>, campaignId: any) {
  const base = { ...filter, workspaceId, ...notDeleted, campaignId: { $ne: campaignId } };
  const [live, other] = await Promise.all([
    PopupForm.updateMany({ ...base, status: { $in: ['published', 'paused'] } }, { $set: { campaignId, hasUnpublishedChanges: true } }),
    PopupForm.updateMany({ ...base, status: { $nin: ['published', 'paused'] } }, { $set: { campaignId } }),
  ]);
  return { changed: live.modifiedCount + other.modifiedCount, liveChanged: live.modifiedCount };
}

const publishNote = (n: number) => (n ? ` ${n} live popup${n === 1 ? '' : 's'} will switch campaign on your website when you publish ${n === 1 ? 'it' : 'them'}.` : '');

function parseDate(v: unknown): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = new Date(String(v));
  return isNaN(d.getTime()) ? undefined : d;
}

/** Popup counters rolled up per campaign. Computed in code (not $group on
 *  nested stats paths) — a campaign has a handful of popups, and this keeps
 *  it portable across Mongo-compatible servers. */
async function rollups(workspaceId: string, campaignIds: any[]) {
  const out = new Map<string, { popups: number; live: number; views: number; submissions: number }>();
  if (!campaignIds.length) return out;
  const popups = await PopupForm.find({ workspaceId, isDeleted: { $ne: true }, campaignId: { $in: campaignIds } })
    .select('campaignId status stats').lean();
  for (const p of popups as any[]) {
    const key = String(p.campaignId);
    const cur = out.get(key) || { popups: 0, live: 0, views: 0, submissions: 0 };
    cur.popups += 1;
    if (p.status === 'published') cur.live += 1;
    cur.views += p.stats?.views || 0;
    cur.submissions += p.stats?.submissions || 0;
    out.set(key, cur);
  }
  return out;
}

function serializeCampaign(c: any, roll?: any) {
  const views = roll?.views || 0;
  const submissions = roll?.submissions || 0;
  return {
    _id: c._id,
    name: c.name,
    description: c.description,
    status: c.status,
    startAt: c.startAt,
    endAt: c.endAt,
    color: c.color,
    isLive: isCampaignLive(c),
    popupsCount: roll?.popups || 0,
    livePopups: roll?.live || 0,
    views,
    submissions,
    conversionRate: conversionRate(views, submissions),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

async function loadCampaign(req: Request, res: Response) {
  const workspaceId = (req as any).workspaceId;
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Campaign not found' }); return null; }
  const c = await PopupCampaign.findOne({ _id: req.params.id, workspaceId, ...notDeleted });
  if (!c) { res.status(404).json({ message: 'Campaign not found' }); return null; }
  return c;
}

function validateWindow(startAt: Date | null | undefined, endAt: Date | null | undefined): string | null {
  if (startAt && endAt && endAt <= startAt) return 'End date must be after the start date';
  return null;
}

export async function listCampaigns(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId);
    const filter: any = { workspaceId, ...notDeleted };
    const status = String(req.query.status || '');
    if ((CAMPAIGN_STATUSES as readonly string[]).includes(status)) filter.status = status;
    else if (status !== 'all') filter.status = { $ne: 'archived' };
    if (req.query.search) filter.name = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const items = await PopupCampaign.find(filter).sort({ createdAt: -1 }).lean();
    const roll = await rollups(workspaceId, items.map((c: any) => c._id));
    res.json({ campaigns: items.map((c: any) => serializeCampaign(c, roll.get(String(c._id)))) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupCampaigns/list]');
  }
}

export async function getCampaign(req: Request, res: Response): Promise<void> {
  try {
    const c = await loadCampaign(req, res);
    if (!c) return;
    const workspaceId = String((req as any).workspaceId);
    const [roll, popups] = await Promise.all([
      rollups(workspaceId, [c._id]),
      PopupForm.find({ workspaceId, campaignId: c._id, ...notDeleted }).select('-publishedConfig -crm -notifications -design -targeting -frequency -success').sort({ updatedAt: -1 }).lean(),
    ]);
    res.json({ campaign: serializeCampaign(c.toObject(), roll.get(String(c._id))), popups: popups.map((p: any) => serializePopupListItem(p)) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupCampaigns/get]');
  }
}

export async function createCampaign(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 150);
    if (!name) { res.status(400).json({ message: 'Campaign name is required' }); return; }
    const startAt = parseDate(bodyValue(b, 'startAt', 'start_at'));
    const endAt = parseDate(bodyValue(b, 'endAt', 'end_at'));
    const winErr = validateWindow(startAt, endAt);
    if (winErr) { res.status(400).json({ message: winErr }); return; }
    const status = (CAMPAIGN_STATUSES as readonly string[]).includes(b.status) ? b.status : 'draft';
    const c = await PopupCampaign.create({
      workspaceId: actor.workspaceId,
      name,
      description: String(b.description || '').slice(0, 2000),
      status,
      startAt: startAt ?? null,
      endAt: endAt ?? null,
      color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#6d54f4',
      createdBy: actor.id,
      createdByModel: actor.model,
    });
    if (Array.isArray(b.popupIds) && b.popupIds.length) {
      await setPopupsCampaign(actor.workspaceId, { _id: { $in: b.popupIds.filter((id: any) => mongoose.isValidObjectId(id)) } }, c._id);
    }
    void audit({ workspaceId: actor.workspaceId, action: 'create', entityType: 'campaign', entityId: c._id as any, actor, details: { name } });
    const roll = await rollups(actor.workspaceId, [c._id]);
    res.status(201).json({ campaign: serializeCampaign(c.toObject(), roll.get(String(c._id))) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupCampaigns/create]');
  }
}

export async function updateCampaign(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const c = await loadCampaign(req, res);
    if (!c) return;
    const b = req.body || {};
    if (b.name !== undefined) {
      const name = String(b.name || '').trim().slice(0, 150);
      if (!name) { res.status(400).json({ message: 'Campaign name is required' }); return; }
      c.name = name;
    }
    if (b.description !== undefined) c.description = String(b.description || '').slice(0, 2000);
    if (b.color !== undefined && /^#[0-9a-f]{6}$/i.test(b.color)) c.color = b.color;
    const startAt = parseDate(bodyValue(b, 'startAt', 'start_at'));
    const endAt = parseDate(bodyValue(b, 'endAt', 'end_at'));
    if (startAt !== undefined) c.startAt = startAt;
    if (endAt !== undefined) c.endAt = endAt;
    const winErr = validateWindow(c.startAt, c.endAt);
    if (winErr) { res.status(400).json({ message: winErr }); return; }
    if (b.status !== undefined) {
      if (!(CAMPAIGN_STATUSES as readonly string[]).includes(b.status)) { res.status(400).json({ message: 'Invalid status' }); return; }
      c.status = b.status;
    }
    c.updatedBy = actor.id as any;
    c.updatedByModel = actor.model;
    await c.save();
    void audit({ workspaceId: actor.workspaceId, action: 'update', entityType: 'campaign', entityId: c._id as any, actor, details: { keys: Object.keys(b) } });
    const roll = await rollups(actor.workspaceId, [c._id]);
    res.json({ campaign: serializeCampaign(c.toObject(), roll.get(String(c._id))) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupCampaigns/update]');
  }
}

export async function deleteCampaign(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const c = await loadCampaign(req, res);
    if (!c) return;
    c.isDeleted = true;
    c.deletedAt = new Date();
    await c.save();
    // Popups keep working on their own once their campaign is gone.
    await PopupForm.updateMany({ workspaceId: actor.workspaceId, campaignId: c._id }, { $set: { campaignId: null } });
    void audit({ workspaceId: actor.workspaceId, action: 'delete', entityType: 'campaign', entityId: c._id as any, actor, details: { name: c.name } });
    res.json({ message: 'Campaign deleted. Its popups were kept and are no longer grouped.' });
  } catch (err) {
    sendErrorResponse(res, err, '[popupCampaigns/delete]');
  }
}

export async function addCampaignPopups(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const c = await loadCampaign(req, res);
    if (!c) return;
    const ids = (Array.isArray(req.body?.popupIds) ? req.body.popupIds : [req.body?.popupId]).filter((id: any) => mongoose.isValidObjectId(id));
    if (!ids.length) { res.status(400).json({ message: 'popupIds is required' }); return; }
    const r = await setPopupsCampaign(actor.workspaceId, { _id: { $in: ids } }, c._id);
    void audit({ workspaceId: actor.workspaceId, action: 'add_popups', entityType: 'campaign', entityId: c._id as any, actor, details: { popupIds: ids } });
    res.json({ message: `${r.changed} popup(s) added to "${c.name}".${publishNote(r.liveChanged)}`, added: r.changed, needsPublish: r.liveChanged });
  } catch (err) {
    sendErrorResponse(res, err, '[popupCampaigns/addPopups]');
  }
}

export async function removeCampaignPopup(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const c = await loadCampaign(req, res);
    if (!c) return;
    if (!mongoose.isValidObjectId(req.params.popupId)) { res.status(404).json({ message: 'Popup not found' }); return; }
    const inCampaign = await PopupForm.exists({ _id: req.params.popupId, workspaceId: actor.workspaceId, campaignId: c._id, ...notDeleted });
    if (!inCampaign) { res.status(404).json({ message: 'That popup isn\'t in this campaign' }); return; }
    const r = await setPopupsCampaign(actor.workspaceId, { _id: req.params.popupId }, null);
    void audit({ workspaceId: actor.workspaceId, action: 'remove_popup', entityType: 'campaign', entityId: c._id as any, actor, details: { popupId: req.params.popupId } });
    res.json({ message: `Popup removed from campaign.${publishNote(r.liveChanged)}`, needsPublish: r.liveChanged });
  } catch (err) {
    sendErrorResponse(res, err, '[popupCampaigns/removePopup]');
  }
}

export async function getCampaignAnalytics(req: Request, res: Response): Promise<void> {
  try {
    const c = await loadCampaign(req, res);
    if (!c) return;
    const q = req.query as Record<string, string>;
    res.json(await getAnalytics({
      workspaceId: String((req as any).workspaceId),
      campaignId: String(c._id),
      popupId: q.popup_id || q.popupId,
      from: q.start_date || q.from,
      to: q.end_date || q.to,
      device: q.device,
      source: q.source,
      utmSource: q.utm_source || q.utmSource,
    }));
  } catch (err) {
    sendErrorResponse(res, err, '[popupCampaigns/analytics]');
  }
}