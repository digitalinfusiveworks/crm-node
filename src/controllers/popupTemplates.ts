import { Request, Response } from 'express';
import mongoose from 'mongoose';
import PopupTemplate from '../models/PopupTemplate';
import PopupForm from '../models/PopupForm';
import { sendErrorResponse } from '../utils/errorResponse';
import {
  normalizeContent, normalizeDesign, normalizeDisplayRules, normalizeFields, normalizeFrequency,
  normalizeSuccess, normalizeTargeting, POPUP_TYPES,
} from '../config/popupForms';
import {
  actorFromReq, applyDraftPayload, audit, effectiveSettings, getSettingsDoc, newDraftConfig,
  sanitizeCustomHtml, serializePopup, uniquePopupSlug,
} from '../services/popupFormService';

function serializeTemplate(t: any) {
  return {
    _id: t._id,
    key: t.key || null,
    name: t.name,
    description: t.description,
    type: t.type,
    accent: t.accent,
    previewImage: t.previewImage || '',
    isSystemTemplate: !!t.isSystemTemplate,
    content: t.contentConfig || { blocks: [] },
    fields: t.fields || [],
    design: normalizeDesign(t.designConfig || {}),
    defaultRules: t.defaultRulesConfig || {},
    fieldsCount: (t.fields || []).length,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

function visibleFilter(workspaceId: string): any {
  return { status: 'active', $or: [{ isSystemTemplate: true }, { workspaceId }] };
}

export async function listTemplates(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId);
    const items = await PopupTemplate.find(visibleFilter(workspaceId)).sort({ isSystemTemplate: -1, sortOrder: 1, createdAt: -1 }).lean();
    res.json({ templates: items.map(serializeTemplate) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupTemplates/list]');
  }
}

export async function getTemplate(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String((req as any).workspaceId);
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Template not found' }); return; }
    const t = await PopupTemplate.findOne({ _id: req.params.id, ...visibleFilter(workspaceId) }).lean();
    if (!t) { res.status(404).json({ message: 'Template not found' }); return; }
    res.json({ template: serializeTemplate(t) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupTemplates/get]');
  }
}

async function templatePayload(body: any, workspaceId: string) {
  const settings = effectiveSettings(await getSettingsDoc(workspaceId));
  const content = normalizeContent(body.content || { blocks: [] }, { allowHtml: settings.publishing.allowCustomHtml });
  for (const b of content.blocks) if (b.type === 'html') b.html = sanitizeCustomHtml(b.html);
  return {
    name: String(body.name || '').trim().slice(0, 120) || 'Untitled template',
    description: String(body.description || '').slice(0, 500),
    type: (POPUP_TYPES as readonly string[]).includes(body.type) ? body.type : 'custom',
    accent: /^#[0-9a-f]{6}$/i.test(body.accent || '') ? body.accent : '#6d54f4',
    contentConfig: content,
    fields: normalizeFields(body.fields || []),
    designConfig: normalizeDesign(body.design || {}),
    defaultRulesConfig: {
      displayRules: normalizeDisplayRules(body.displayRules || body.defaultRules?.displayRules || {}),
      targeting: normalizeTargeting(body.targeting || body.defaultRules?.targeting || {}),
      frequency: normalizeFrequency(body.frequency || body.defaultRules?.frequency || {}),
      success: normalizeSuccess(body.success || body.defaultRules?.success || {}),
    },
  };
}

/** Create a workspace template — from scratch, or from an existing popup (`popupId`). */
export async function createTemplate(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    let body = req.body || {};
    if (body.popupId) {
      if (!mongoose.isValidObjectId(body.popupId)) { res.status(400).json({ message: 'Invalid popup' }); return; }
      const popup = await PopupForm.findOne({ _id: body.popupId, workspaceId: actor.workspaceId, isDeleted: { $ne: true } }).lean();
      if (!popup) { res.status(404).json({ message: 'Popup not found' }); return; }
      body = { ...popup, name: body.name || `${popup.name} template`, description: body.description ?? popup.description };
    }
    const t = await PopupTemplate.create({
      workspaceId: actor.workspaceId,
      ...(await templatePayload(body, actor.workspaceId)),
      isSystemTemplate: false,
      createdBy: actor.id,
      createdByModel: actor.model,
    });
    void audit({ workspaceId: actor.workspaceId, action: 'create', entityType: 'template', entityId: t._id as any, actor, details: { name: t.name, fromPopup: req.body?.popupId || null } });
    res.status(201).json({ template: serializeTemplate(t.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupTemplates/create]');
  }
}

export async function updateTemplate(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Template not found' }); return; }
    const t = await PopupTemplate.findOne({ _id: req.params.id, status: 'active', $or: [{ isSystemTemplate: true }, { workspaceId: actor.workspaceId }] });
    if (!t) { res.status(404).json({ message: 'Template not found' }); return; }
    if (t.isSystemTemplate) { res.status(403).json({ message: 'Built-in templates can\'t be edited — create a popup from it and save that as your own template' }); return; }
    const merged = { ...serializeTemplate(t.toObject()), ...(req.body || {}) };
    Object.assign(t, await templatePayload(merged, actor.workspaceId));
    t.markModified('contentConfig'); t.markModified('designConfig'); t.markModified('defaultRulesConfig'); t.markModified('fields');
    await t.save();
    void audit({ workspaceId: actor.workspaceId, action: 'update', entityType: 'template', entityId: t._id as any, actor });
    res.json({ template: serializeTemplate(t.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupTemplates/update]');
  }
}

export async function deleteTemplate(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Template not found' }); return; }
    const t = await PopupTemplate.findOne({ _id: req.params.id, status: 'active', $or: [{ isSystemTemplate: true }, { workspaceId: actor.workspaceId }] });
    if (!t) { res.status(404).json({ message: 'Template not found' }); return; }
    if (t.isSystemTemplate) { res.status(403).json({ message: 'Built-in templates can\'t be deleted' }); return; }
    t.status = 'archived';
    await t.save();
    void audit({ workspaceId: actor.workspaceId, action: 'delete', entityType: 'template', entityId: t._id as any, actor, details: { name: t.name } });
    res.json({ message: 'Template deleted' });
  } catch (err) {
    sendErrorResponse(res, err, '[popupTemplates/delete]');
  }
}

/** POST /templates/:id/create — Template → Create Popup → config loaded (handover §4). */
export async function createPopupFromTemplate(req: Request, res: Response): Promise<void> {
  try {
    const actor = actorFromReq(req);
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Template not found' }); return; }
    const template = await PopupTemplate.findOne({ _id: req.params.id, ...visibleFilter(actor.workspaceId) }).lean();
    if (!template) { res.status(404).json({ message: 'Template not found' }); return; }
    const settings = effectiveSettings(await getSettingsDoc(actor.workspaceId));
    const body = req.body || {};
    const name = String(body.name || (template.key === 'scratch' ? 'Untitled popup' : template.name)).trim().slice(0, 200);
    const draft: any = { name, description: '', ...newDraftConfig(settings, template) };
    applyDraftPayload(draft, { campaignId: undefined, ...body, name }, { allowHtml: settings.publishing.allowCustomHtml });
    let campaignId: string | null = null;
    if (body.campaignId && mongoose.isValidObjectId(body.campaignId)) campaignId = body.campaignId;
    const popup = await PopupForm.create({
      workspaceId: actor.workspaceId,
      slug: await uniquePopupSlug(name),
      templateId: template._id,
      campaignId,
      status: 'draft',
      ...draft,
      createdBy: actor.id,
      createdByModel: actor.model,
      updatedBy: actor.id,
      updatedByModel: actor.model,
    });
    void audit({ workspaceId: actor.workspaceId, action: 'create', entityType: 'popup', entityId: popup._id as any, actor, details: { name, templateId: String(template._id) } });
    res.status(201).json({ popup: serializePopup(popup.toObject()) });
  } catch (err) {
    sendErrorResponse(res, err, '[popupTemplates/createPopup]');
  }
}
