// Popup Forms — shared service layer used by the admin controllers, the
// public endpoints and the jobs. Pure rules live in config/popupForms.ts;
// everything here touches the DB or the outside world.

import { emitCrmEvent } from './automation/events';
import crypto from 'crypto';
import dns from 'dns';
import https from 'https';
import mongoose from 'mongoose';
import * as cheerio from 'cheerio';
import { Request } from 'express';
import PopupForm, { IPopupForm } from '../models/PopupForm';
import PopupSettings from '../models/PopupSettings';
import PopupTemplate from '../models/PopupTemplate';
import PopupCampaign from '../models/PopupCampaign';
import PopupAuditLog from '../models/PopupAuditLog';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import Lead from '../models/Lead';
import Deal from '../models/Deal';
import {
  COUNTRY_CODES,
} from '../config/countryCodes';
import {
  conversionRate, defaultCrm, defaultDesign, defaultDisplayRules, defaultFrequency, defaultNotifications,
  defaultSettings, defaultSuccess, defaultTargeting, extractIdentity, normalizeContent, normalizeCrm,
  normalizeDesign, normalizeDisplayRules, normalizeFields, normalizeFrequency, normalizeNotifications,
  normalizeSettings, normalizeSuccess, normalizeTargeting, parsePhone, resolveLeadSource, safePattern, isPrivateAddress, webhookUrlProblem,
  systemTemplateSeeds, POPUP_TYPES, PopupType,
} from '../config/popupForms';
import { createActivityNotification, getWorkspaceAdminIds } from './notificationService';
import { queueSubmitterConfirmation } from './emailNotificationService';
import { isLeadAutoAssignEnabled, pickNextAssignee } from './leadAssignmentService';
import { isAutoConvertEnabled, pickManager } from './leadAutoConvert';

type Id = string | mongoose.Types.ObjectId;
export type ActorModel = 'User' | 'TeamMember';

// ─── Actor ──────────────────────────────────────────────────────────────────

export interface Actor { id: string; model: ActorModel; workspaceId: string; accountType: string }

export function actorFromReq(req: Request): Actor {
  const accountType = (req as any).accountType;
  return {
    id: String((req as any).userId),
    model: accountType === 'member' ? 'TeamMember' : 'User',
    workspaceId: String((req as any).workspaceId),
    accountType,
  };
}

export async function actorName(actor: { id: Id; model: ActorModel }): Promise<string> {
  const doc: any = actor.model === 'User'
    ? await User.findById(actor.id).select('name').lean()
    : await TeamMember.findById(actor.id).select('name').lean();
  return doc?.name || '';
}

/** Owner, or a member whose Role is Admin — same bar as requireOwnerOrAdminAccess. */
export async function isOwnerOrAdmin(actor: Actor): Promise<boolean> {
  if (actor.accountType === 'owner') return true;
  if (actor.accountType !== 'member') return false;
  const m: any = await TeamMember.findById(actor.id).select('role').populate('role', 'accessLevel').lean();
  return m?.role?.accessLevel === 'Admin';
}

// ─── Audit ──────────────────────────────────────────────────────────────────

export async function audit(params: {
  workspaceId: Id; action: string; entityType: 'popup' | 'campaign' | 'template' | 'submission' | 'settings' | 'public';
  entityId?: Id | null; actor?: { id: Id; model: ActorModel } | null; details?: Record<string, any>;
}): Promise<void> {
  try {
    await PopupAuditLog.create({
      workspaceId: params.workspaceId,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId || null,
      actorId: params.actor?.id || null,
      actorModel: params.actor?.model || null,
      actorName: params.actor ? await actorName(params.actor) : '',
      details: params.details || {},
    });
  } catch (err) {
    console.error('[popupForms/audit]', err);
  }
}

// ─── Settings & public key ──────────────────────────────────────────────────

function newPublicKey(): string {
  return `pk_${crypto.randomBytes(16).toString('hex')}`;
}

export async function getSettingsDoc(workspaceId: Id) {
  let doc = await PopupSettings.findOne({ workspaceId });
  if (!doc) {
    try {
      doc = await PopupSettings.create({ workspaceId, publicKey: newPublicKey(), settings: defaultSettings() });
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
      doc = await PopupSettings.findOne({ workspaceId }); // lost a create race — use the winner
    }
  }
  return doc!;
}

/** Settings merged over defaults, so a key added later is always present. */
export function effectiveSettings(doc: { settings?: any } | null) {
  return normalizeSettings(doc?.settings || {}, defaultSettings());
}

export async function rotatePublicKey(workspaceId: Id): Promise<string> {
  const doc = await getSettingsDoc(workspaceId);
  doc.publicKey = newPublicKey();
  await doc.save();
  return doc.publicKey;
}

/** Settings as the admin UI sees them — never echoes the CAPTCHA secret. */
export function serializeSettings(doc: any) {
  const s = effectiveSettings(doc);
  return {
    publicKey: doc.publicKey,
    settings: {
      ...s,
      spam: { ...s.spam, captcha: { ...s.spam.captcha, secretKey: '', hasSecretKey: !!s.spam.captcha.secretKey } },
    },
    updatedAt: doc.updatedAt,
  };
}

// ─── Custom HTML sanitising ─────────────────────────────────────────────────
// Custom HTML is rendered inside a Shadow DOM on customers' websites AND in
// the dashboard's live preview (our origin). Scripts, event handlers,
// javascript: URLs, iframes/objects and forms are stripped so a block can
// never run code in either place.

const HTML_BLOCKED_TAGS = ['script', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'frame', 'frameset', 'applet', 'noscript', 'template', 'svg', 'math'];

export function sanitizeCustomHtml(html: string): string {
  if (!html) return '';
  const $ = cheerio.load(`<div id="cb-root">${html}</div>`, { xmlMode: false });
  $(HTML_BLOCKED_TAGS.join(',')).remove();
  $('*').each((_, el: any) => {
    const attribs = el.attribs || {};
    for (const name of Object.keys(attribs)) {
      const value = String(attribs[name] || '');
      const lower = name.toLowerCase();
      if (lower.startsWith('on') || lower === 'srcdoc' || lower === 'formaction') { $(el).removeAttr(name); continue; }
      if (['href', 'src', 'xlink:href', 'action', 'poster', 'background'].includes(lower) && /^\s*(javascript|vbscript|data):/i.test(value)) {
        $(el).removeAttr(name); continue;
      }
      if (lower === 'style' && /expression\s*\(|url\s*\(\s*['"]?\s*javascript:/i.test(value)) { $(el).removeAttr(name); }
    }
  });
  // <style> is allowed (it's scoped by the Shadow DOM) but @import could
  // pull remote CSS; drop those lines.
  $('style').each((_, el) => { $(el).text($(el).text().replace(/@import[^;]+;?/gi, '')); });
  return $('#cb-root').html() || '';
}

// ─── Slugs ──────────────────────────────────────────────────────────────────

export function slugBase(name: string): string {
  return (name || 'popup').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'popup';
}

export async function uniquePopupSlug(name: string): Promise<string> {
  const base = slugBase(name);
  for (let i = 0; i < 6; i++) {
    const slug = `${base}-${crypto.randomBytes(3).toString('hex')}`;
    if (!(await PopupForm.exists({ slug }))) return slug;
  }
  return `${base}-${crypto.randomBytes(6).toString('hex')}`;
}

// ─── Draft building ─────────────────────────────────────────────────────────

/** Applies an admin payload onto a draft (all keys optional). */
export function applyDraftPayload(target: any, body: any, opts: { allowHtml: boolean }) {
  if (body.name !== undefined) target.name = String(body.name || '').trim().slice(0, 200) || target.name || 'Untitled popup';
  if (body.description !== undefined) target.description = String(body.description || '').slice(0, 2000);
  if (body.type !== undefined && (POPUP_TYPES as readonly string[]).includes(body.type)) target.type = body.type;
  if (body.content !== undefined) {
    const content = normalizeContent(body.content, opts);
    for (const b of content.blocks) if (b.type === 'html') b.html = sanitizeCustomHtml(b.html);
    target.content = content;
  }
  if (body.fields !== undefined) target.fields = normalizeFields(body.fields);
  if (body.design !== undefined) target.design = normalizeDesign(body.design);
  if (body.displayRules !== undefined) target.displayRules = normalizeDisplayRules(body.displayRules);
  if (body.targeting !== undefined) target.targeting = normalizeTargeting(body.targeting);
  if (body.frequency !== undefined) target.frequency = normalizeFrequency(body.frequency);
  if (body.success !== undefined) target.success = normalizeSuccess(body.success);
  if (body.crm !== undefined) target.crm = normalizeCrm(body.crm);
  if (body.notifications !== undefined) {
    const next = normalizeNotifications(body.notifications);
    // The API never returns the webhook secret, so a blank one on save means
    // "unchanged" (same contract as the CAPTCHA secret in Settings).
    if (!next.automation.webhook.secret) next.automation.webhook.secret = target.notifications?.automation?.webhook?.secret || '';
    target.notifications = next;
  }
  return target;
}

/** Fresh draft seeded from workspace defaults (Settings tab) + an optional template. */
export function newDraftConfig(settings: ReturnType<typeof defaultSettings>, template?: any) {
  const rules = template?.defaultRulesConfig || {};
  const design = normalizeDesign({ ...defaultDesign(), layout: settings.defaults.layout, animation: settings.defaults.animation, ...(template?.designConfig || {}) });
  const crm = normalizeCrm({ ...defaultCrm(), createLead: settings.crmDefaults.createLead, contactAction: settings.crmDefaults.contactAction, tags: settings.crmDefaults.tags });
  const notifications = normalizeNotifications({
    ...defaultNotifications(),
    internal: { ...defaultNotifications().internal, enabled: settings.notificationDefaults.internal },
    autoResponse: { ...defaultNotifications().autoResponse, enabled: settings.notificationDefaults.autoResponse },
  });
  const allowHtml = settings.publishing.allowCustomHtml;
  // Templates carry stable-looking ids from the seed; re-id every block and
  // field so two popups made from one template never share ids.
  const content = normalizeContent({ blocks: (template?.contentConfig?.blocks || []).map((b: any) => ({ ...b, id: undefined })) }, { allowHtml });
  const fields = normalizeFields((template?.fields || []).map((f: any) => ({ ...f, id: undefined })));
  return {
    type: (template?.type as PopupType) || 'custom',
    content,
    fields,
    design,
    displayRules: normalizeDisplayRules(rules.displayRules || defaultDisplayRules()),
    targeting: normalizeTargeting(rules.targeting || defaultTargeting()),
    frequency: normalizeFrequency({ ...defaultFrequency(), mode: settings.defaults.frequency, ...(rules.frequency || {}) }),
    success: normalizeSuccess(rules.success || defaultSuccess()),
    crm,
    notifications,
  };
}

// ─── Serialisers ────────────────────────────────────────────────────────────

export function serializeStats(stats: any) {
  const s = stats || {};
  const views = s.views || 0;
  const submissions = s.submissions || 0;
  return {
    views,
    engagements: s.engagements || 0,
    formStarts: s.formStarts || 0,
    submissions,
    closes: s.closes || 0,
    conversionRate: conversionRate(views, submissions),
  };
}

export function serializePopupListItem(p: any, campaign?: any) {
  return {
    _id: p._id,
    name: p.name,
    slug: p.slug,
    description: p.description || '',
    type: p.type,
    status: p.status,
    campaignId: p.campaignId || null,
    campaign: campaign ? { _id: campaign._id, name: campaign.name, status: campaign.status, color: campaign.color } : null,
    trigger: p.displayRules?.trigger || null,
    fieldsCount: (p.fields || []).length,
    stats: serializeStats(p.stats),
    version: p.version || 0,
    hasUnpublishedChanges: !!p.hasUnpublishedChanges,
    publishedAt: p.publishedAt || null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function serializePopup(p: any, campaign?: any) {
  return {
    ...serializePopupListItem(p, campaign),
    templateId: p.templateId || null,
    content: p.content || { blocks: [] },
    fields: p.fields || [],
    design: normalizeDesign(p.design),
    displayRules: normalizeDisplayRules(p.displayRules),
    targeting: normalizeTargeting(p.targeting),
    frequency: normalizeFrequency(p.frequency),
    success: normalizeSuccess(p.success),
    crm: normalizeCrm(p.crm),
    notifications: {
      ...normalizeNotifications(p.notifications),
      // Mask the webhook secret — same "blank means unchanged" rule as CAPTCHA.
      automation: {
        ...normalizeNotifications(p.notifications).automation,
        webhook: {
          ...normalizeNotifications(p.notifications).automation.webhook,
          secret: '',
          hasSecret: !!p.notifications?.automation?.webhook?.secret,
        },
      },
    },
  };
}

// ─── Public config (what websites receive) ──────────────────────────────────
// Only what the runtime needs to render + target. NEVER crm, notifications,
// webhook, workspaceId, creator or stats.

function publicField(f: any) {
  return {
    id: f.id, key: f.key, type: f.type, label: f.label, placeholder: f.placeholder,
    required: !!f.required, defaultValue: f.defaultValue || '', options: f.options,
    // Snapshots published before the pattern check may still hold an unsafe
    // pattern; never ship it to visitors' browsers either.
    validation: f.validation ? { ...f.validation, pattern: safePattern(f.validation.pattern) } : f.validation,
    width: f.width, defaultCountry: f.defaultCountry || '',
  };
}

export function buildPublicPopup(p: { _id: any; slug: string; type: string; campaignId?: any; version?: number } & Record<string, any>) {
  const fields = (p.fields || []).map(publicField);
  const needsCountries = fields.some((f: any) => f.type === 'country');
  return {
    id: String(p._id),
    slug: p.slug,
    type: p.type,
    campaignId: p.campaignId ? String(p.campaignId) : null,
    version: p.version || 0,
    content: p.content || { blocks: [] },
    fields,
    design: normalizeDesign(p.design),
    displayRules: normalizeDisplayRules(p.displayRules),
    targeting: normalizeTargeting(p.targeting),
    frequency: normalizeFrequency(p.frequency),
    success: normalizeSuccess(p.success),
    countries: needsCountries ? COUNTRY_CODES.map((c) => ({ iso: c.iso, name: c.country })) : undefined,
  };
}

/** The snapshot stored at publish time (full config — the public shape is derived from it). */
export function buildPublishSnapshot(p: IPopupForm | any) {
  return {
    name: p.name,
    type: p.type,
    campaignId: p.campaignId || null,
    content: p.content,
    fields: p.fields,
    design: p.design,
    displayRules: p.displayRules,
    targeting: p.targeting,
    frequency: p.frequency,
    success: p.success,
    crm: p.crm,
    notifications: p.notifications,
  };
}

// ─── Campaign windows ───────────────────────────────────────────────────────

export function isCampaignLive(c: { status: string; startAt?: Date | null; endAt?: Date | null } | null | undefined, now = new Date()): boolean {
  if (!c) return true; // no campaign → nothing to gate on
  if (c.status !== 'active') return false;
  if (c.startAt && new Date(c.startAt) > now) return false;
  if (c.endAt && new Date(c.endAt) < now) return false;
  return true;
}

// ─── System templates ───────────────────────────────────────────────────────

export async function seedSystemPopupTemplates(): Promise<void> {
  try {
    const seeds = systemTemplateSeeds();
    let created = 0;
    for (let i = 0; i < seeds.length; i++) {
      const s = seeds[i];
      const exists = await PopupTemplate.exists({ isSystemTemplate: true, key: s.key });
      if (exists) continue;
      await PopupTemplate.create({
        workspaceId: null,
        key: s.key,
        name: s.name,
        description: s.description,
        type: s.type,
        accent: s.accent,
        contentConfig: s.content,
        fields: normalizeFields(s.fields),
        designConfig: s.design,
        defaultRulesConfig: { displayRules: s.displayRules, frequency: s.frequency, success: s.success },
        isSystemTemplate: true,
        sortOrder: i,
      });
      created++;
    }
    if (created) console.log(`Seeded ${created} popup template(s)`);
  } catch (err) {
    console.error('[popupForms] template seed failed', err);
  }
}

// ─── CRM pipeline (handover §13, §32) ───────────────────────────────────────

function fmtDateTime(d: Date): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())} ${months[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Everything the CRM step derives from the submission — built once, reused
 *  by create and update so the two can't disagree. */
function buildLeadPatch(fields: any[], data: Record<string, any>) {
  const patch: Record<string, any> = { address: {} as Record<string, string> };
  const customFields: Array<{ key: string; label: string; value: string; section?: string }> = [];
  const notes: string[] = [];
  const val = (f: any) => (Array.isArray(data[f.id]) ? data[f.id].join(', ') : String(data[f.id] ?? '')).trim();

  for (const f of fields) {
    const v = val(f);
    if (!v) continue;
    switch (f.crmField) {
      case 'email': patch.email = v.toLowerCase(); break;
      case 'company': patch.company = v; break;
      case 'title': patch.title = v; break;
      case 'companyWebsite': patch.companyWebsite = v; break;
      case 'industry': patch.industry = v; break;
      case 'department': patch.department = v; break;
      case 'notes': notes.push(`${f.label}: ${v}`); break;
      case 'address.line1': patch.address.line1 = v; break;
      case 'address.city': patch.address.city = v; break;
      case 'address.state': patch.address.state = v; break;
      case 'address.postalCode': patch.address.postalCode = v; break;
      case 'phone':
      case 'whatsapp': {
        const parsed = parsePhone(v, f.defaultCountry);
        if (parsed) {
          if (f.crmField === 'phone') { patch.phone = parsed.national; patch.countryIso = parsed.iso; } else { patch.whatsapp = parsed.national; patch.whatsappCountryIso = parsed.iso; }
        } else {
          // Couldn't map to a country — keep it visible rather than losing it.
          customFields.push({ key: `popup_${f.key}`, label: f.label, value: v, section: 'contact' });
        }
        break;
      }
      case 'custom':
        customFields.push({ key: `popup_${f.key}`, label: f.label, value: v, section: 'primary' });
        break;
      default:
        break; // name.* handled via extractIdentity; 'none' is intentionally dropped
    }
  }
  if (!Object.keys(patch.address).length) delete patch.address;
  return { patch, customFields, notes };
}

async function resolveAssignee(popupCrm: any, workspaceId: string): Promise<{ id: string; model: ActorModel; via: string } | null> {
  const a = popupCrm.assignment || {};
  switch (a.mode) {
    case 'user': {
      if (!a.userId) return null;
      if (a.userModel === 'User') return String(a.userId) === workspaceId ? { id: workspaceId, model: 'User', via: 'specific user' } : null;
      const m = await TeamMember.findOne({ _id: a.userId, invitedBy: workspaceId, status: 'active', isDeleted: { $ne: true } }).select('_id').lean();
      return m ? { id: String(m._id), model: 'TeamMember', via: 'specific user' } : null;
    }
    case 'team': {
      if (!a.departmentId) return null;
      // Round robin inside the department. The cursor lives on the popup's
      // settings row per department so two popups sharing a team rotate together.
      const members = await TeamMember.find({ invitedBy: workspaceId, department: a.departmentId, status: 'active', isDeleted: { $ne: true } })
        .select('_id').sort({ _id: 1 }).lean();
      if (!members.length) return null;
      const settings = await getSettingsDoc(workspaceId);
      const cursors: Record<string, string> = (settings as any).teamCursors || {};
      const lastIdx = members.findIndex((m) => String(m._id) === cursors[a.departmentId]);
      const next = members[(lastIdx + 1) % members.length];
      await PopupSettings.updateOne({ _id: settings._id }, { $set: { [`teamCursors.${a.departmentId}`]: String(next._id) } });
      return { id: String(next._id), model: 'TeamMember', via: 'team round robin' };
    }
    case 'round_robin': {
      const next = await pickNextAssignee(workspaceId);
      return next ? { id: String(next._id), model: 'TeamMember', via: 'round robin' } : null;
    }
    case 'auto_rule': {
      if (!(await isLeadAutoAssignEnabled(workspaceId))) return null;
      const next = await pickNextAssignee(workspaceId);
      return next ? { id: String(next._id), model: 'TeamMember', via: 'auto-assignment rule' } : null;
    }
    default:
      return null;
  }
}

export interface CrmResult {
  status: 'lead_created' | 'lead_updated' | 'deal_created' | 'skipped' | 'no_match' | 'failed';
  leadId?: string | null;
  dealId?: string | null;
  assignee?: { id: string; model: ActorModel } | null;
  error?: string;
}

/**
 * Creates or updates the Lead (and optionally a Deal) for a submission.
 * Cubigent has no standalone Contacts module yet, so "contact" matching runs
 * against existing Leads by email, then phone (same keys the duplicate
 * detector uses). Never throws — returns status 'failed' with the reason.
 */
export async function processSubmissionCrm(params: {
  workspaceId: string;
  popup: { _id: any; name: string; campaignName?: string };
  crm: any;
  fields: any[];
  data: Record<string, any>;
  tracking: { sourceUrl: string; referrerHost: string; utmSource: string; utmMedium: string; utmCampaign: string };
  followUpDays: number;
  forceCreate?: boolean;          // manual "Create lead" from the Submissions table
  assigneeOverride?: { id: string; model: ActorModel } | null;
}): Promise<CrmResult> {
  const { workspaceId, popup, fields, data, tracking } = params;
  const crm = normalizeCrm(params.crm);
  // The workspace auto-convert switch overrides this popup's own "create a lead" choice.
  const auto = await isAutoConvertEnabled(workspaceId);
  if (auto) {
    crm.enabled = true;
    crm.createLead = true;
    if (crm.contactAction === 'update') crm.contactAction = 'create_or_update';
  }
  if (!crm.enabled && !params.forceCreate) return { status: 'skipped' };
  try {
    const identity = extractIdentity(fields, data);
    const { patch, customFields, notes } = buildLeadPatch(fields, data);
    if (!identity.name && !patch.email && !patch.phone) return { status: 'skipped', error: 'Submission has no name, email or phone to build a lead from' };

    const now = new Date();
    const tags = [...new Set([...(crm.tags || []), `Popup: ${popup.name}`, ...(popup.campaignName ? [`Campaign: ${popup.campaignName}`] : [])])];
    const sourceLine = [
      tracking.sourceUrl ? `Submitted from ${tracking.sourceUrl}` : null,
      tracking.utmSource ? `UTM ${tracking.utmSource} / ${tracking.utmMedium || '—'} / ${tracking.utmCampaign || '—'}` : null,
    ].filter(Boolean).join(' · ');

    // ── Match an existing lead ("contact") ──
    const contactAction = params.forceCreate ? 'create' : crm.contactAction;
    let existing: any = null;
    if (contactAction !== 'create') {
      const or: any[] = [];
      if (patch.email) or.push({ emailKey: patch.email });
      if (patch.phone) or.push({ phoneKey: patch.phone.replace(/\D/g, '').slice(-10) });
      if (or.length) {
        existing = await Lead.findOne({ workspaceId, isDeleted: { $ne: true }, isSpam: { $ne: true }, mergedIntoLeadId: null, $or: or }).sort({ updatedAt: -1 });
      }
    }

    if (existing) {
      // Fill blanks, never overwrite what a salesperson already typed.
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'address') {
          existing.address = { ...(existing.address?.toObject?.() || existing.address || {}) };
          for (const [ak, av] of Object.entries(v as Record<string, string>)) if (!existing.address[ak]) existing.address[ak] = av;
        } else if (!existing[k]) {
          existing[k] = v;
        }
      }
      const keys = new Set((existing.customFields || []).map((c: any) => c.key));
      for (const c of customFields) {
        if (keys.has(c.key)) {
          const cf = existing.customFields.find((x: any) => x.key === c.key);
          if (cf) cf.value = c.value;
        } else {
          existing.customFields.push(c);
        }
      }
      existing.tags = [...new Set([...(existing.tags || []), ...tags])];
      existing.lastActivityAt = now;
      existing.activity.unshift({
        at: now,
        type: 'updated',
        actor: 'Popup Forms',
        text: `Submitted popup "${popup.name}" on ${fmtDateTime(now)}${notes.length ? ` — ${notes.join(' | ').slice(0, 400)}` : ''}${sourceLine ? ` (${sourceLine})` : ''}`,
      });
      if (params.followUpDays > 0 && !existing.followUpDate) existing.followUpDate = new Date(now.getTime() + params.followUpDays * 86400000);
      await existing.save();
      return {
        status: 'lead_updated',
        leadId: String(existing._id),
        dealId: existing.dealId ? String(existing.dealId) : null,
        assignee: existing.assignedToId ? { id: String(existing.assignedToId), model: existing.assignedToModel } : null,
      };
    }

    if (contactAction === 'update') return { status: 'no_match' };
    if (!crm.createLead && !params.forceCreate) return { status: 'skipped' };

    // ── Create ──
    let assignee: { id: string; model: ActorModel; via?: string } | null = params.assigneeOverride || (await resolveAssignee(crm, workspaceId));
    if (!assignee && auto) {
      const manager = await pickManager(workspaceId);
      if (manager) assignee = { ...manager, via: 'auto-convert to Manager' };
    }
    const ownerId = workspaceId;
    const leadSource = resolveLeadSource(crm.leadSource, tracking);
    const lead: any = await Lead.create({
      workspaceId,
      name: identity.name || patch.email || 'Popup visitor',
      ...patch,
      status: assignee && crm.leadStatus === 'Not Contacted' ? 'Assigned' : crm.leadStatus,
      source: leadSource,
      origin: { kind: 'popup', refId: popup._id, name: String(popup.name || '').slice(0, 200) },
      ownerId,
      ownerModel: 'User',
      assignedToId: assignee?.id || ownerId,
      assignedToModel: assignee?.model || 'User',
      tags,
      customFields,
      notes: [`Captured by popup "${popup.name}".`, ...notes, sourceLine].filter(Boolean).join('\n'),
      followUpDate: params.followUpDays > 0 ? new Date(now.getTime() + params.followUpDays * 86400000) : null,
      lastActivityAt: now,
      activity: [{
        at: now,
        type: 'created',
        actor: 'Popup Forms',
        text: `Lead created from popup "${popup.name}"${assignee ? ` and assigned via ${(assignee as any).via || 'popup rule'}` : ''} on ${fmtDateTime(now)}`,
      }],
    } as any);

    let dealId: string | null = null;
    if (crm.pipeline.target === 'deal') {
      const company = lead.company || lead.name;
      const deal = await Deal.create({
        workspaceId,
        company,
        dealName: `${company} — ${popup.name}`.slice(0, 200),
        stage: crm.pipeline.dealStage,
        ownerId: assignee?.id || ownerId,
        ownerModel: assignee?.model || 'User',
        contactName: lead.name,
        contactEmail: lead.email,
        contactPhone: lead.phone,
        contactCountryIso: lead.phone ? lead.countryIso : undefined,
        fromLeadId: lead._id,
        stageEnteredAt: now,
        notes: lead.notes || '',
        activity: [{ at: now, text: `Created from popup "${popup.name}" submission on ${fmtDateTime(now)}`, type: 'created' }],
      } as any);
      dealId = String(deal._id);
      lead.convertedToDeal = true;
      lead.dealId = deal._id as any;
      lead.status = 'Converted';
      lead.activity.unshift({ at: now, type: 'converted', actor: 'Popup Forms', text: `Deal created automatically (${crm.pipeline.dealStage} stage) on ${fmtDateTime(now)}` } as any);
      await lead.save();
    }

    if (assignee) {
      void createActivityNotification({
        workspaceId,
        baseRecipientIds: [assignee.id],
        module: 'lead',
        entityId: String(lead._id),
        event: 'assigned',
        title: 'Lead assigned to you',
        message: `${lead.name}${lead.company ? ` (${lead.company})` : ''} came in from popup "${popup.name}"`,
        link: `/dashboard/leads?openId=${lead._id}`,
      }).catch((e) => console.error('[popupForms/crm notify]', e));
    }

    emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_created', recordType: 'lead', recordId: String(lead._id) });
    emitCrmEvent({ workspaceId: String(workspaceId), type: 'popup_submitted', recordType: 'lead', recordId: String(lead._id), data: { originId: String(popup._id) } });
    if (lead.source) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_source', recordType: 'lead', recordId: String(lead._id), data: { source: lead.source } });
    if (dealId) emitCrmEvent({ workspaceId: String(workspaceId), type: 'deal_created', recordType: 'deal', recordId: dealId });
    return {
      status: dealId ? 'deal_created' : 'lead_created',
      leadId: String(lead._id),
      dealId,
      assignee: assignee ? { id: assignee.id, model: assignee.model } : null,
    };
  } catch (err: any) {
    console.error('[popupForms/crm]', err);
    return { status: 'failed', error: err?.message || 'CRM sync failed' };
  }
}

// ─── Notifications (handover §16) ───────────────────────────────────────────

export async function notifySubmission(params: {
  workspaceId: string;
  popup: { _id: any; name: string; createdBy?: any };
  notifications: any;
  submission: { _id: any; name: string; email: string };
  assignee?: { id: string } | null;
  fields: any[];
  data: Record<string, any>;
  submittedAt: Date;
}) {
  const n = normalizeNotifications(params.notifications);
  const { workspaceId, popup, submission } = params;

  if (n.internal.enabled) {
    const recipients = new Set<string>();
    if (n.internal.notifyAdmins) {
      recipients.add(workspaceId); // the owner is the workspace admin
      for (const id of await getWorkspaceAdminIds(workspaceId)) recipients.add(id);
    }
    if (n.internal.notifyAssignee && params.assignee?.id) recipients.add(params.assignee.id);
    if (n.internal.departmentIds.length) {
      const team = await TeamMember.find({ invitedBy: workspaceId, department: { $in: n.internal.departmentIds }, status: 'active', isDeleted: { $ne: true } }).distinct('_id');
      for (const id of team) recipients.add(String(id));
    }
    const who = submission.name || submission.email || 'A visitor';
    await createActivityNotification({
      workspaceId,
      baseRecipientIds: [...recipients],
      module: 'popupForm',
      entityId: String(popup._id),
      event: 'submission-received',
      title: 'New popup submission',
      message: `${who} submitted "${popup.name}"`,
      link: `/dashboard/popup-forms?tab=submissions&submissionId=${submission._id}`,
    }).catch((e) => console.error('[popupForms/notify]', e));
  }

  if (n.autoResponse.enabled) {
    void queueSubmitterConfirmation({
      kind: 'popup',
      workspaceId,
      submissionId: submission._id,
      formId: popup._id,
      formName: popup.name,
      fields: params.fields.map((f) => ({ id: f.id, type: f.type === 'email' ? 'email' : f.type === 'first_name' || f.type === 'last_name' ? 'text' : f.type, label: f.label, order: f.order })),
      data: params.data,
      submittedAt: params.submittedAt,
      toEmail: submission.email || undefined,
      submitterName: submission.name || undefined,
      templateOverride: { subject: n.autoResponse.subject, body: n.autoResponse.body },
    });
  }
}

// ─── Webhook integration (handover §23.12) ──────────────────────────────────
// POSTs the submission as JSON with an HMAC-SHA256 signature header so the
// receiver can verify it came from us. Fire-and-forget with a 5s timeout;
// failures are recorded in the audit log, never surfaced to the visitor.

/**
 * DNS lookup for webhook requests that refuses private/internal addresses.
 * It runs inside the request's own connection, so the address that is
 * checked is the address that is connected to — a hostname can't pass the
 * check and then re-resolve to 127.0.0.1 or 169.254.169.254 (DNS rebinding).
 */
function publicOnlyLookup(hostname: string, options: any, callback: any) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses: any) => {
    if (err) { callback(err); return; }
    const list: Array<{ address: string; family: number }> = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options?.family || 4 }];
    const blocked = list.find((a) => isPrivateAddress(a.address));
    if (!list.length || blocked) {
      callback(Object.assign(new Error(`Blocked: ${hostname} resolves to a private address${blocked ? ` (${blocked.address})` : ''}`), { code: 'EBLOCKED' }));
      return;
    }
    if (options?.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  });
}

/** POST JSON over https to a public address only. Redirects are not followed. */
function postPublicJson(url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      lookup: publicOnlyLookup as any,
      timeout: timeoutMs,
    }, (res) => {
      res.resume(); // we only need the status code
      resolve(res.statusCode || 0);
    });
    req.on('timeout', () => req.destroy(new Error(`Timed out after ${timeoutMs / 1000}s`)));
    req.on('error', reject);
    req.end(body);
  });
}

export async function sendWebhook(params: { workspaceId: string; popupId: any; url: string; secret: string; payload: any }) {
  try {
    // Checked here too (not only at publish) because a snapshot published
    // before this check existed may hold an internal URL.
    const problem = webhookUrlProblem(params.url);
    if (problem) throw new Error(problem);
    const body = JSON.stringify(params.payload);
    const signature = crypto.createHmac('sha256', params.secret || '').update(body).digest('hex');
    const status = await postPublicJson(params.url, {
      'Content-Type': 'application/json', 'X-Cubigent-Event': 'popup.submission', 'X-Cubigent-Signature': `sha256=${signature}`,
    }, body, 5000);
    // 3xx is a failure: following a redirect could lead to an internal address.
    if (status < 200 || status >= 300) throw new Error(`HTTP ${status}${status >= 300 && status < 400 ? ' (redirects are not followed)' : ''}`);
  } catch (err: any) {
    void audit({ workspaceId: params.workspaceId, action: 'webhook_failed', entityType: 'popup', entityId: params.popupId, details: { url: params.url, error: err?.message } });
  }
}

// ─── CAPTCHA ────────────────────────────────────────────────────────────────

export async function verifyCaptcha(provider: 'turnstile' | 'recaptcha', secret: string, token: string, ip?: string): Promise<boolean> {
  if (!token || !secret) return false;
  const url = provider === 'turnstile'
    ? 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
    : 'https://www.google.com/recaptcha/api/siteverify';
  try {
    const form = new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(url, { method: 'POST', body: form, signal: ctrl.signal });
    clearTimeout(timer);
    const json: any = await res.json();
    if (!json?.success) return false;
    // reCAPTCHA v3 returns a score; treat < 0.5 as a bot.
    if (typeof json.score === 'number' && json.score < 0.5) return false;
    return true;
  } catch {
    return false;
  }
}

export function hashIp(ip: string): string {
  if (!ip) return '';
  return crypto.createHash('sha256').update(`${process.env.JWT_SECRET || 'popup'}:${ip}`).digest('hex').slice(0, 32);
}

export function contentHash(popupId: string, data: Record<string, any>): string {
  const canonical = JSON.stringify(Object.keys(data).sort().map((k) => [k, data[k]]));
  return crypto.createHash('sha256').update(`${popupId}:${canonical}`).digest('hex').slice(0, 40);
}

export async function loadCampaignMap(workspaceId: Id, ids: any[]) {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (!unique.length) return new Map<string, any>();
  const list = await PopupCampaign.find({ _id: { $in: unique }, workspaceId }).select('name status color startAt endAt isDeleted').lean();
  return new Map(list.map((c: any) => [String(c._id), c]));
}