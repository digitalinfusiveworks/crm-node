import { Request, Response } from 'express';
import mongoose from 'mongoose';
import PopupForm from '../models/PopupForm';
import PopupCampaign from '../models/PopupCampaign';
import PopupPublishment from '../models/PopupPublishment';
import PopupSubmission from '../models/PopupSubmission';
import PopupTemplate from '../models/PopupTemplate';
import PopupAuditLog from '../models/PopupAuditLog';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import Department from '../models/Department';
import { sendErrorResponse } from '../utils/errorResponse';
import {
  ANIMATIONS, ASSIGNMENT_MODES, BLOCK_TYPES, CAMPAIGN_STATUSES, CLOSE_POSITIONS, CLOSE_STYLES, CONTACT_ACTIONS,
  CRM_FIELDS, DEAL_STAGES, DEFAULT_CRM_FIELD, DELAY_UNITS, DEVICES, FIELD_TYPES, FREQUENCY_MODES, LAYOUTS,
  LEAD_SOURCES, LEAD_STATUSES, LIMITS, PAGE_OPERATORS, POPUP_STATUSES, POPUP_TYPE_LABELS, POPUP_TYPES,
  SHADOWS, SIZES, SUCCESS_ACTIONS, TRIGGER_TYPES, UTM_OPERATORS, UTM_PARAMS, VISITOR_TYPES, BUTTON_TRIGGER_MODES,
  MOBILE_EXIT_FALLBACKS, normalizeSettings, validateForPublish,
} from '../config/popupForms';
import {
  actorFromReq, actorName, applyDraftPayload, audit, buildPublicPopup, buildPublishSnapshot, effectiveSettings,
  getSettingsDoc, isOwnerOrAdmin, loadCampaignMap, newDraftConfig, rotatePublicKey, serializePopup,
  serializePopupListItem, serializeSettings, uniquePopupSlug,
} from '../services/popupFormService';
import { getAnalytics } from '../services/popupAnalyticsService';

const notDeleted = { isDeleted: { $ne: true } };

async function loadPopup(req: Request, res: Response) {
  const workspaceId = (req as any).workspaceId;
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Popup not found' }); return null; }
  const popup = await PopupForm.findOne({ _id: req.params.id, workspaceId, ...notDeleted });
  if (!popup) { res.status(404).json({ message: 'Popup not found' }); return null; }
  return popup;
}

async function validCampaignId(workspaceId: string, campaignId: unknown): Promise<string | null | undefined> {
  if (campaignId === undefined) return undefined;
  if (campaignId === null || campaignId === '') return null;
  if (typeof campaignId !== 'string' || !mongoose.isValidObjectId(campaignId)) throw Object.assign(new Error('Invalid campaign'), { status: 400 });
  const exists = await PopupCampaign.exists({ _id: campaignId, workspaceId, ...notDeleted });
  if (!exists) throw Object.assign(new Error('Campaign not found'), { status: 400 });
  return campaignId;
}

function markChanged(popup: any, keys: string[]) {
  for (const k of keys) popup.markModified(k);
  if (popup.status === 'published' || popup.status === 'paused') popup.hasUnpublishedChanges = true;
}

const DRAFT_KEYS = ['content', 'fields', 'design', 'displayRules', 'targeting', 'frequency', 'success', 'crm', 'notifications'];

// ─── Meta ───────────────────────────────────────────────────────────────────

/** Enums, labels, limits and pickers the builder needs — one request. */
export async function getMeta(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId);
    const [settingsDoc, owner, members, departments, campaigns] = await Promise.all([
      getSettingsDoc(workspaceId),
      User.findById(workspaceId).select('name email').lean(),
      TeamMember.find({ invitedBy: workspaceId, status: 'active', isDeleted: { $ne: true } }).select('name email department role').populate('role', 'name accessLevel').lean(),
      Department.find({ workspaceId, isDeleted: { $ne: true } }).select('name').sort({ name: 1 }).lean(),
      PopupCampaign.find({ workspaceId, ...notDeleted }).select('name status color startAt endAt').sort({ createdAt: -1 }).lean(),
    ]);
    const settings = effectiveSettings(settingsDoc);
    res.json({
      enums: {
        popupTypes: POPUP_TYPES, popupStatuses: POPUP_STATUSES, campaignStatuses: CAMPAIGN_STATUSES,
        blockTypes: BLOCK_TYPES, fieldTypes: FIELD_TYPES, crmFields: CRM_FIELDS, defaultCrmField: DEFAULT_CRM_FIELD,
        layouts: LAYOUTS, sizes: SIZES, animations: ANIMATIONS, shadows: SHADOWS, closePositions: CLOSE_POSITIONS, closeStyles: CLOSE_STYLES,
        triggerTypes: TRIGGER_TYPES, delayUnits: DELAY_UNITS, buttonTriggerModes: BUTTON_TRIGGER_MODES, mobileExitFallbacks: MOBILE_EXIT_FALLBACKS,
        pageOperators: PAGE_OPERATORS, utmParams: UTM_PARAMS, utmOperators: UTM_OPERATORS, devices: DEVICES, visitorTypes: VISITOR_TYPES,
        frequencyModes: FREQUENCY_MODES, successActions: SUCCESS_ACTIONS, contactActions: CONTACT_ACTIONS,
        assignmentModes: ASSIGNMENT_MODES, dealStages: DEAL_STAGES, leadStatuses: LEAD_STATUSES, leadSources: LEAD_SOURCES,
      },
      popupTypeLabels: POPUP_TYPE_LABELS,
      limits: { ...LIMITS, maxDelaySeconds: settings.limits.maxDelaySeconds },
      allowCustomHtml: settings.publishing.allowCustomHtml,
      publicKey: settingsDoc.publicKey,
      assignees: [
        ...(owner ? [{ id: String(owner._id), model: 'User', name: `${(owner as any).name} (Owner)`, email: (owner as any).email }] : []),
        ...members.map((m: any) => ({ id: String(m._id), model: 'TeamMember', name: m.name, email: m.email, role: m.role?.name || '', departmentId: m.department ? String(m.department) : null })),
      ],
      departments: departments.map((d: any) => ({ id: String(d._id), name: d.name })),
      campaigns: campaigns.map((c: any) => ({ _id: c._id, name: c.name, status: c.status, color: c.color, startAt: c.startAt, endAt: c.endAt })),
    });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/meta]');
  }
}

// ─── List / get ─────────────────────────────────────────────────────────────

export async function listPopups(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { status, campaign_id, campaignId, search, type, sort } = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 100));

    const filter: any = { workspaceId, ...notDeleted };
    if (status && (POPUP_STATUSES as readonly string[]).includes(status)) filter.status = status;
    else filter.status = { $ne: 'archived' }; // archived only when asked for explicitly
    if (status === 'all') delete filter.status;
    const cid = campaign_id || campaignId;
    if (cid === 'none') filter.campaignId = null;
    else if (cid && mongoose.isValidObjectId(cid)) filter.campaignId = cid;
    if (type && (POPUP_TYPES as readonly string[]).includes(type)) filter.type = type;
    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: rx }, { description: rx }];
    }
    const sortMap: Record<string, any> = {
      updated: { updatedAt: -1 }, created: { createdAt: -1 }, name: { name: 1 },
      views: { 'stats.views': -1 }, submissions: { 'stats.submissions': -1 },
    };
    const [items, total, statusCounts] = await Promise.all([
      PopupForm.find(filter).sort(sortMap[sort] || sortMap.updated).skip((page - 1) * limit).limit(limit)
        .select('-publishedConfig -crm -notifications -design -targeting -frequency -success').lean(),
      PopupForm.countDocuments(filter),
      PopupForm.aggregate([{ $match: { workspaceId: new mongoose.Types.ObjectId(String(workspaceId)), isDeleted: { $ne: true } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const campaigns = await loadCampaignMap(workspaceId, items.map((p: any) => p.campaignId));
    const counts: Record<string, number> = { draft: 0, published: 0, paused: 0, archived: 0 };
    for (const r of statusCounts) counts[r._id] = r.n;
    res.json({
      popups: items.map((p: any) => serializePopupListItem(p, p.campaignId ? campaigns.get(String(p.campaignId)) : null)),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      statusCounts: counts,
    });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/list]');
  }
}

export async function getPopup(req: Request, res: Response): Promise<void> {
  try {
    const popup = await loadPopup(req, res);
    if (!popup) return;
    const campaign = popup.campaignId ? await PopupCampaign.findById(popup.campaignId).select('name status color').lean() : null;
    res.json({ popup: serializePopup(popup.toObject(), campaign) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/get]');
  }
}

// ─── Create / update / delete / duplicate ──────────────────────────────────

export async function createPopup(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const settings = effectiveSettings(await getSettingsDoc(actor.workspaceId));
    const body = req.body || {};
    let template: any = null;
    if (body.templateId) {
      if (!mongoose.isValidObjectId(body.templateId)) { res.status(400).json({ message: 'Invalid template' }); return; }
      template = await PopupTemplate.findOne({ _id: body.templateId, status: 'active', $or: [{ isSystemTemplate: true }, { workspaceId: actor.workspaceId }] }).lean();
      if (!template) { res.status(404).json({ message: 'Template not found' }); return; }
    }
    const campaignId = await validCampaignId(actor.workspaceId, body.campaignId);
    const name = String(body.name || template?.name || 'Untitled popup').trim().slice(0, 200) || 'Untitled popup';
    const draft: any = { name, description: '', ...newDraftConfig(settings, template) };
    applyDraftPayload(draft, body, { allowHtml: settings.publishing.allowCustomHtml });

    const popup = await PopupForm.create({
      workspaceId: actor.workspaceId,
      slug: await uniquePopupSlug(draft.name),
      templateId: template?._id || null,
      campaignId: campaignId ?? null,
      status: 'draft',
      ...draft,
      createdBy: actor.id,
      createdByModel: actor.model,
      updatedBy: actor.id,
      updatedByModel: actor.model,
    });
    void audit({ workspaceId: actor.workspaceId, action: 'create', entityType: 'popup', entityId: popup._id as any, actor, details: { name: popup.name, templateId: template?._id || null } });
    res.status(201).json({ popup: serializePopup(popup.toObject()) });
  } catch (err: any) {
    if (err?.status) { res.status(err.status).json({ message: err.message }); return; }
    sendErrorResponse(res, err, '[popupForms/create]');
  }
}

export async function updatePopup(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const popup = await loadPopup(req, res);
    if (!popup) return;
    const body = req.body || {};

    // Optimistic locking — same contract as Projects/Tasks: send the
    // updatedAt you loaded; if someone saved since, you get 409 instead of
    // silently overwriting their edit.
    if (body.expectedUpdatedAt && new Date(body.expectedUpdatedAt).getTime() !== new Date(popup.updatedAt).getTime()) {
      res.status(409).json({ code: 'STALE_WRITE', message: 'Someone else saved this popup while you were editing. Reload to see their changes.' });
      return;
    }

    const settings = effectiveSettings(await getSettingsDoc(actor.workspaceId));
    const allowHtml = settings.publishing.allowCustomHtml;
    // A workspace that turned custom HTML off keeps existing HTML blocks
    // intact (so nothing silently disappears), but can't add new ones.
    const hadHtml = (popup.content?.blocks || []).some((b: any) => b.type === 'html');
    applyDraftPayload(popup, body, { allowHtml: allowHtml || hadHtml });

    if (body.campaignId !== undefined) popup.campaignId = (await validCampaignId(actor.workspaceId, body.campaignId)) as any;
    if (body.status !== undefined && body.status !== popup.status) {
      res.status(400).json({ message: 'Use the publish / pause / archive actions to change status' });
      return;
    }
    popup.updatedBy = actor.id as any;
    popup.updatedByModel = actor.model;
    markChanged(popup, DRAFT_KEYS.filter((k) => body[k] !== undefined));
    if (['name', 'description', 'type', 'campaignId'].some((k) => body[k] !== undefined) && popup.status !== 'draft') popup.hasUnpublishedChanges = true;
    await popup.save();
    void audit({ workspaceId: actor.workspaceId, action: 'update', entityType: 'popup', entityId: popup._id as any, actor, details: { keys: Object.keys(body).filter((k) => k !== 'expectedUpdatedAt') } });
    const campaign = popup.campaignId ? await PopupCampaign.findById(popup.campaignId).select('name status color').lean() : null;
    res.json({ popup: serializePopup(popup.toObject(), campaign) });
  } catch (err: any) {
    if (err?.status) { res.status(err.status).json({ message: err.message }); return; }
    sendErrorResponse(res, err, '[popupForms/update]');
  }
}

export async function deletePopup(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const popup = await loadPopup(req, res);
    if (!popup) return;
    popup.isDeleted = true;
    popup.deletedAt = new Date();
    popup.status = 'archived';
    await popup.save();
    // Submissions stay (they may already be leads) but are hidden with the popup.
    await PopupSubmission.updateMany({ popupId: popup._id, isDeleted: { $ne: true } }, { $set: { isDeleted: true, deletedAt: new Date() } });
    void audit({ workspaceId: actor.workspaceId, action: 'delete', entityType: 'popup', entityId: popup._id as any, actor, details: { name: popup.name } });
    res.json({ message: 'Popup deleted' });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/delete]');
  }
}

export async function duplicatePopup(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const src = await loadPopup(req, res);
    if (!src) return;
    const name = `${src.name} (copy)`.slice(0, 200);
    const copy = await PopupForm.create({
      workspaceId: actor.workspaceId,
      name,
      slug: await uniquePopupSlug(name),
      description: src.description,
      type: src.type,
      status: 'draft',
      campaignId: src.campaignId,
      templateId: src.templateId,
      ...Object.fromEntries(DRAFT_KEYS.map((k) => [k, JSON.parse(JSON.stringify((src as any)[k] ?? null))])),
      createdBy: actor.id,
      createdByModel: actor.model,
      updatedBy: actor.id,
      updatedByModel: actor.model,
    });
    void audit({ workspaceId: actor.workspaceId, action: 'duplicate', entityType: 'popup', entityId: copy._id as any, actor, details: { from: String(src._id) } });
    res.status(201).json({ popup: serializePopupListItem(copy.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/duplicate]');
  }
}

// ─── Lifecycle: validate / publish / pause / archive ───────────────────────

export async function validatePopup(req: Request, res: Response): Promise<void> {
  try {
    const popup = await loadPopup(req, res);
    if (!popup) return;
    const settings = effectiveSettings(await getSettingsDoc(String((req as any).workspaceId)));
    const issues = validateForPublish(popup.toObject(), { maxDelaySeconds: settings.limits.maxDelaySeconds });
    res.json({ valid: issues.length === 0, issues });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/validate]');
  }
}

export async function publishPopup(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const popup = await loadPopup(req, res);
    if (!popup) return;
    if (popup.status === 'archived') { res.status(400).json({ message: 'Unarchive this popup before publishing it' }); return; }
    const settings = effectiveSettings(await getSettingsDoc(actor.workspaceId));
    const issues = validateForPublish(popup.toObject(), { maxDelaySeconds: settings.limits.maxDelaySeconds });
    if (issues.length) {
      res.status(422).json({ code: 'POPUP_INVALID', message: 'Fix these before publishing', issues });
      return;
    }

    // Resuming a paused popup with no edits re-uses the live snapshot rather
    // than minting an identical version.
    const resumeOnly = popup.status === 'paused' && !popup.hasUnpublishedChanges && popup.publishedConfig;
    if (!resumeOnly) {
      const version = (popup.version || 0) + 1;
      const snapshot = buildPublishSnapshot(popup.toObject());
      await PopupPublishment.updateMany({ popupId: popup._id, status: 'published' }, { $set: { status: 'superseded' } });
      await PopupPublishment.create({
        workspaceId: actor.workspaceId,
        popupId: popup._id,
        version,
        publishedBy: actor.id,
        publishedByModel: actor.model,
        publishedByName: await actorName(actor),
        configSnapshot: snapshot,
      });
      popup.version = version;
      popup.publishedConfig = snapshot;
      popup.markModified('publishedConfig');
      popup.publishedAt = new Date();
    }
    popup.status = 'published';
    popup.hasUnpublishedChanges = false;
    popup.updatedBy = actor.id as any;
    popup.updatedByModel = actor.model;
    await popup.save();

    const campaign = popup.campaignId ? await PopupCampaign.findById(popup.campaignId).select('name status color startAt endAt').lean() : null;
    const warnings: string[] = [];
    if (campaign && (campaign as any).status !== 'active') warnings.push(`Its campaign "${(campaign as any).name}" is ${(campaign as any).status}, so the popup won't show on your site until the campaign is active.`);
    void audit({ workspaceId: actor.workspaceId, action: resumeOnly ? 'resume' : 'publish', entityType: 'popup', entityId: popup._id as any, actor, details: { version: popup.version } });
    res.json({ popup: serializePopup(popup.toObject(), campaign), warnings });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/publish]');
  }
}

async function setStatus(req: Request, res: Response, next: 'paused' | 'archived' | 'draft', action: string) {
  try {
    const actor = actorFromReq(req);
    const popup = await loadPopup(req, res);
    if (!popup) return;
    if (next === 'paused' && popup.status !== 'published') { res.status(400).json({ message: 'Only a published popup can be paused' }); return; }
    if (next === 'draft' && popup.status !== 'archived') { res.status(400).json({ message: 'Only an archived popup can be restored' }); return; }
    popup.status = next;
    if (next === 'draft') popup.hasUnpublishedChanges = false;
    popup.updatedBy = actor.id as any;
    popup.updatedByModel = actor.model;
    await popup.save();
    void audit({ workspaceId: actor.workspaceId, action, entityType: 'popup', entityId: popup._id as any, actor });
    const campaign = popup.campaignId ? await PopupCampaign.findById(popup.campaignId).select('name status color').lean() : null;
    res.json({ popup: serializePopup(popup.toObject(), campaign) });
  } catch (err) {
    sendErrorResponse(res, err, `[popupForms/${action}]`);
  }
}

export const pausePopup = (req: Request, res: Response) => setStatus(req, res, 'paused', 'pause');
export const archivePopup = (req: Request, res: Response) => setStatus(req, res, 'archived', 'archive');
export const unarchivePopup = (req: Request, res: Response) => setStatus(req, res, 'draft', 'unarchive');

// ─── Preview / versions ─────────────────────────────────────────────────────

/** Draft rendered in the public shape — what the runtime would receive if this were published now. */
export async function previewPopup(req: Request, res: Response): Promise<void> {
  try {
    const popup = await loadPopup(req, res);
    if (!popup) return;
    const which = req.query.version === 'published' && popup.publishedConfig ? 'published' : 'draft';
    const src = which === 'published' ? { ...popup.toObject(), ...popup.publishedConfig } : popup.toObject();
    res.json({ source: which, popup: buildPublicPopup({ ...src, _id: popup._id, slug: popup.slug, version: popup.version }) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/preview]');
  }
}

export async function listVersions(req: Request, res: Response): Promise<void> {
  try {
    const popup = await loadPopup(req, res);
    if (!popup) return;
    const versions = await PopupPublishment.find({ popupId: popup._id }).sort({ version: -1 }).limit(50).select('-configSnapshot').lean();
    res.json({ versions });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/versions]');
  }
}

export async function restoreVersion(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const popup = await loadPopup(req, res);
    if (!popup) return;
    const version = parseInt(String(req.params.version), 10);
    const pub = await PopupPublishment.findOne({ popupId: popup._id, version }).lean();
    if (!pub) { res.status(404).json({ message: 'Version not found' }); return; }
    const snap = (pub as any).configSnapshot || {};
    for (const k of DRAFT_KEYS) if (snap[k] !== undefined) (popup as any)[k] = snap[k];
    if (snap.name) popup.name = snap.name;
    markChanged(popup, DRAFT_KEYS);
    popup.updatedBy = actor.id as any;
    popup.updatedByModel = actor.model;
    await popup.save();
    void audit({ workspaceId: actor.workspaceId, action: 'restore_version', entityType: 'popup', entityId: popup._id as any, actor, details: { version } });
    res.json({ popup: serializePopup(popup.toObject()), message: `Version ${version} restored into the draft. Publish to make it live.` });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/restoreVersion]');
  }
}

// ─── Analytics ──────────────────────────────────────────────────────────────

function analyticsQuery(req: Request) {
  const q = req.query as Record<string, string>;
  return {
    workspaceId: String((req as any).workspaceId),
    popupId: q.popup_id || q.popupId,
    campaignId: q.campaign_id || q.campaignId,
    from: q.start_date || q.from,
    to: q.end_date || q.to,
    device: q.device,
    source: q.source,
    utmSource: q.utm_source || q.utmSource,
  };
}

export async function getOverviewAnalytics(req: Request, res: Response): Promise<void> {
  try {
    res.json(await getAnalytics(analyticsQuery(req)));
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/analytics]');
  }
}

export async function getPopupAnalytics(req: Request, res: Response): Promise<void> {
  try {
    const popup = await loadPopup(req, res);
    if (!popup) return;
    res.json(await getAnalytics({ ...analyticsQuery(req), popupId: String(popup._id) }));
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/popupAnalytics]');
  }
}

// ─── Settings ───────────────────────────────────────────────────────────────

export async function getSettings(req: Request, res: Response): Promise<void> {
  try {
    const doc = await getSettingsDoc(String((req as any).workspaceId));
    res.json(serializeSettings(doc));
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/getSettings]');
  }
}

export async function updateSettings(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const doc = await getSettingsDoc(actor.workspaceId);
    const current = effectiveSettings(doc);
    const next = normalizeSettings(req.body?.settings ?? req.body ?? {}, current);
    // Security-sensitive switches are owner/Admin only, even for a member
    // who otherwise holds popupForms:update.
    const sensitiveChanged =
      next.publishing.allowCustomHtml !== current.publishing.allowCustomHtml
      || next.spam.captcha.secretKey !== current.spam.captcha.secretKey
      || next.tracking.storeIpAddress !== current.tracking.storeIpAddress
      || JSON.stringify(next.publishing.allowedDomains) !== JSON.stringify(current.publishing.allowedDomains);
    if (sensitiveChanged && !(await isOwnerOrAdmin(actor))) {
      res.status(403).json({ message: 'Only the workspace owner or an Admin can change custom HTML, CAPTCHA keys, IP storage or allowed domains' });
      return;
    }
    if (next.spam.captcha.enabled && (!next.spam.captcha.siteKey || !next.spam.captcha.secretKey)) {
      res.status(400).json({ message: 'CAPTCHA needs both a site key and a secret key' });
      return;
    }
    doc.settings = next;
    doc.markModified('settings');
    doc.updatedBy = actor.id as any;
    await doc.save();
    void audit({ workspaceId: actor.workspaceId, action: 'settings_update', entityType: 'settings', entityId: doc._id as any, actor });
    res.json(serializeSettings(doc));
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/updateSettings]');
  }
}

export async function rotateKey(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    const publicKey = await rotatePublicKey(actor.workspaceId);
    void audit({ workspaceId: actor.workspaceId, action: 'rotate_key', entityType: 'settings', actor });
    res.json({ publicKey, message: 'New key generated. Update the script on your website — the old key stops working immediately.' });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/rotateKey]');
  }
}

export async function listAuditLog(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 30));
    const filter: any = { workspaceId };
    if (req.query.entityType) filter.entityType = String(req.query.entityType);
    if (req.query.entityId && mongoose.isValidObjectId(req.query.entityId)) filter.entityId = String(req.query.entityId);
    const [items, total] = await Promise.all([
      PopupAuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PopupAuditLog.countDocuments(filter),
    ]);
    res.json({ items, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
  } catch (err) {
    sendErrorResponse(res, err, '[popupForms/audit]');
  }
}
