import { isSwitchedOff } from '../workspaceSwitch';
import crypto from 'crypto';
import mongoose from 'mongoose';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingConsent from '../../models/MarketingConsent';
import MarketingRecipient from '../../models/MarketingRecipient';
import MarketingSegment from '../../models/MarketingSegment';
import MarketingUsage from '../../models/MarketingUsage';
import MarketingWhatsAppCampaign, { IMarketingWhatsAppCampaign, IWaVariableBinding } from '../../models/MarketingWhatsAppCampaign';
import MarketingWhatsAppTemplate, { IMarketingWhatsAppTemplate } from '../../models/MarketingWhatsAppTemplate';
import MarketingContact from '../../models/MarketingContact';
import { LIMITS } from '../../config/marketing';
import { AuditCtx, recordAudit, systemCtx } from './auditService';
import { consentFor, recordConsent, resolveSegmentContacts } from './audienceService';
import { adapterContext, markNeedsReauth } from './connectionService';
import { ExclusionReason, ConsentLike, TemplateCategory, evaluateAudience, evaluateRecipient, isStopKeyword, maskPhone, phoneKeyFromInternational, resolveVariables, templateVariables } from './consentRules';
import { MarketingError, fail, notFound } from './errors';
import { resolveSchedule, assertTimezone } from './postRules';
import { ProviderHttpError } from './providers/types';
import { getWhatsAppAdapter } from './providers/registry';
import { backoffMs, classifyProviderFailure } from './retryRules';
import { getSettings } from './settingsService';
import { arr, int, isObject, oneOf, optObjectId, str } from './validate';
import { monthKey } from './aiSafety';
import { logEvent } from './log';
import { InsufficientCreditsError, withCredits } from '../usageCreditService';

/**
 * WhatsApp marketing. Official Cloud API only. Compliance is enforced in code, in three places:
 *   validate  → who is eligible (consent record + scope + frequency cap + valid number), counted by reason
 *   schedule  → refuses if the audience changed since it was validated
 *   SEND TIME → consent is read again for every single recipient, so a STOP received after validation still stops that message
 */
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const TICK_SECONDS = 10;

// ── Templates ───────────────────────────────────────────────────────────────
export async function syncTemplates(ctx: AuditCtx, connectionId: string) {
  const c = await adapterContext(ctx.workspaceId, connectionId, { need: 'read_templates' });
  if (c.connection.provider !== 'whatsapp' && !c.connection.sandbox) return fail('UNSUPPORTED_CAPABILITY', 'That account is not a WhatsApp number.');
  const adapter = getWhatsAppAdapter(c.connection.sandbox);
  let remote;
  try { remote = await adapter.syncTemplates(c.ctx); }
  catch (e: any) { if (e instanceof ProviderHttpError) { const k = classifyProviderFailure({ ...e.failure, idempotentCall: true }); if (k.failureClass === 'auth' || k.failureClass === 'permission') await markNeedsReauth(c.connection._id as any, k.safeMessage); return fail(k.errorCode, k.safeMessage); } throw e; }
  let upserted = 0;
  const seen: string[] = [];
  for (const t of remote) {
    const cat = (['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(String(t.category).toUpperCase()) ? String(t.category).toUpperCase() : 'UNKNOWN') as IMarketingWhatsAppTemplate['category'];
    await MarketingWhatsAppTemplate.updateOne(
      { workspaceId: ctx.workspaceId, connectionId: c.connection._id, name: t.name, language: t.language },
      { $set: { providerTemplateId: t.providerTemplateId, category: cat, status: t.status, components: t.components, variables: templateVariables(t.components), qualityScore: t.qualityScore ?? null, rejectedReason: t.rejectedReason ?? null, syncedAt: new Date() }, $setOnInsert: { workspaceId: ctx.workspaceId, connectionId: c.connection._id, name: t.name, language: t.language } },
      { upsert: true },
    );
    seen.push(`${t.name}|${t.language}`); upserted++;
  }
  // A template that vanished at the provider can no longer be sent.
  const stale = await MarketingWhatsAppTemplate.find({ workspaceId: ctx.workspaceId, connectionId: c.connection._id, status: { $ne: 'DELETED' } }).select('name language').lean();
  const gone = stale.filter((s) => !seen.includes(`${s.name}|${s.language}`));
  if (gone.length) await MarketingWhatsAppTemplate.updateMany({ _id: { $in: gone.map((g) => g._id) } }, { $set: { status: 'DELETED' } });
  await MarketingConnection.updateOne({ _id: c.connection._id }, { $set: { lastSyncedAt: new Date() } });
  await recordAudit(ctx, 'whatsapp.templates_synced', 'connection', c.connection._id, { upserted, removed: gone.length });
  return { synced: upserted, removed: gone.length };
}

export const publicTemplate = (t: IMarketingWhatsAppTemplate) => ({
  id: String(t._id), connectionId: String(t.connectionId), name: t.name, language: t.language, category: t.category, status: t.status, sendable: t.status === 'APPROVED',
  components: t.components, variables: t.variables, qualityScore: t.qualityScore ?? null, rejectedReason: t.rejectedReason ?? null, syncedAt: t.syncedAt,
  body: String((t.components.find((c: any) => String(c.type).toUpperCase() === 'BODY') as any)?.text ?? ''),
});

/** Render a template's body with values — for previews only (never sent as text; WhatsApp renders its own). */
export function renderTemplatePreview(body: string, values: Record<string, string>): string {
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n) => values[n] ?? `{{${n}}}`);
}

async function loadSendableTemplate(workspaceId: string, templateId: string, connectionId?: string): Promise<IMarketingWhatsAppTemplate> {
  if (!mongoose.isValidObjectId(templateId)) return notFound('Template');
  const t = await MarketingWhatsAppTemplate.findOne({ _id: templateId, workspaceId, ...(connectionId ? { connectionId } : {}) });
  if (!t) return notFound('Template');
  if (t.status !== 'APPROVED') return fail('TEMPLATE_NOT_APPROVED', `The template "${t.name}" is ${t.status.toLowerCase().replace('_', ' ')} and cannot be sent. Only approved templates can be used.`, { status: t.status });
  return t;
}

function parseBindings(raw: unknown, tpl: IMarketingWhatsAppTemplate): IWaVariableBinding[] {
  const list = arr<any>(raw ?? [], 'variableMap', { max: 30 });
  const out: IWaVariableBinding[] = list.map((b, i) => ({ name: str(b?.name, `variableMap[${i}].name`, { max: 10 }), type: oneOf(b?.type, ['static', 'contactField'] as const, `variableMap[${i}].type`), value: str(b?.value, `variableMap[${i}].value`, { max: 500, required: b?.type !== 'static' || true }) }));
  const need = [...new Set(tpl.variables.map((v) => String(v.index)))];
  const missing = need.filter((n) => !out.some((b) => b.name === n));
  if (missing.length) return fail('VALIDATION_ERROR', `Fill in every template variable. Missing: ${missing.map((m) => `{{${m}}}`).join(', ')}.`, { field: 'variableMap', missing });
  return out;
}

// ── Test send ───────────────────────────────────────────────────────────────
export async function testSend(ctx: AuditCtx, raw: any) {
  const connectionId = str(raw?.connectionId, 'connectionId');
  const tpl = await loadSendableTemplate(ctx.workspaceId, str(raw?.templateId, 'templateId'), connectionId);
  const phoneKey = phoneKeyFromInternational(str(raw?.to, 'to', { max: 30 }));
  if (!phoneKey) return fail('VALIDATION_ERROR', 'Enter the number with its country code, e.g. +91 98765 43210.', { field: 'to' });
  const settings = await getSettings(ctx.workspaceId);
  const consent = (await consentFor(ctx.workspaceId, [phoneKey])).get(phoneKey);
  // A "test" is still a message to a real person. It needs the same opt-in as a campaign (frequency cap aside).
  const verdict = evaluateRecipient(phoneKey, consent as ConsentLike | undefined, { category: tpl.category as TemplateCategory, frequencyCapEnabled: false, maxPromotional: 0, windowDays: 0, recentPromotions: new Map() });
  if (!verdict.eligible) {
    const why: Record<string, string> = { no_consent: 'That number has no recorded WhatsApp opt-in. Record one first (or use a number that has opted in).', opted_out: 'That number has opted out.', scope_mismatch: 'That number has not opted in to marketing messages.', invalid_number: 'That is not a valid number.', frequency_cap: '', duplicate: '' };
    return fail(verdict.reason === 'opted_out' ? 'RECIPIENT_OPTED_OUT' : 'CONSENT_REQUIRED', why[verdict.reason], { phone: maskPhone(phoneKey), reason: verdict.reason });
  }
  const vars = isObject(raw?.variables) ? raw.variables as Record<string, any> : {};
  const need = [...new Set(tpl.variables.map((v) => String(v.index)))].sort((a, b) => Number(a) - Number(b));
  const missing = need.filter((n) => !String(vars[n] ?? '').trim());
  if (missing.length) return fail('VALIDATION_ERROR', `Provide a value for ${missing.map((m) => `{{${m}}}`).join(', ')}.`, { field: 'variables', missing });
  const c = await adapterContext(ctx.workspaceId, connectionId, { need: 'send_template' });
  try {
    const r = await withCredits(ctx.workspaceId, 'whatsappCredits', 1, () => getWhatsAppAdapter(c.connection.sandbox).sendTemplate(c.ctx, { to: phoneKey, name: tpl.name, language: tpl.language, bodyParams: need.map((n) => String(vars[n]).slice(0, 1000)) }), { reference: 'wa:test', description: 'WhatsApp test message' });
    await bumpUsage(ctx.workspaceId, 1);
    await recordAudit(ctx, 'whatsapp.test_sent', 'template', tpl._id, { to: maskPhone(phoneKey), providerMessageId: r.providerMessageId });
    return { providerMessageId: r.providerMessageId, to: maskPhone(phoneKey), note: 'Accepted by WhatsApp. Delivery is confirmed separately when the platform reports it.' };
  } catch (e: any) { return rethrowProvider(e, c.connection._id as any); }
}

async function rethrowProvider(e: any, connectionId: mongoose.Types.ObjectId): Promise<never> {
  if (e instanceof InsufficientCreditsError) throw new MarketingError('INSUFFICIENT_CREDITS', e.message, { resource: 'whatsappCredits' });
  if (e instanceof ProviderHttpError) {
    const k = classifyProviderFailure(e.failure);
    if (k.failureClass === 'auth' || k.failureClass === 'permission') await markNeedsReauth(connectionId, k.safeMessage);
    throw new MarketingError(k.errorCode, k.safeMessage, k.retryAfterSeconds ? { retryAfterSeconds: k.retryAfterSeconds } : {});
  }
  throw e;
}

const bumpUsage = (ws: string, n: number) => MarketingUsage.updateOne({ workspaceId: ws, feature: 'whatsapp', periodKey: monthKey() }, { $inc: { count: n } }, { upsert: true });

// ── Campaigns ───────────────────────────────────────────────────────────────
export async function createCampaign(ctx: AuditCtx, raw: any): Promise<IMarketingWhatsAppCampaign> {
  if (!isObject(raw)) return fail('VALIDATION_ERROR', 'Send the campaign details.');
  const connectionId = str(raw.connectionId, 'connectionId');
  const conn = await MarketingConnection.findOne({ _id: connectionId, workspaceId: ctx.workspaceId, status: 'connected' });
  if (!conn || (conn.provider !== 'whatsapp' && !conn.sandbox)) return fail('RESOURCE_NOT_FOUND', 'Choose a connected WhatsApp number.');
  const tpl = await loadSendableTemplate(ctx.workspaceId, str(raw.templateId, 'templateId'), connectionId);
  const segmentId = str(raw.segmentId, 'segmentId');
  if (!(await MarketingSegment.exists({ _id: segmentId, workspaceId: ctx.workspaceId, isDeleted: false }))) return fail('RESOURCE_NOT_FOUND', 'Choose an audience segment.');
  const settings = await getSettings(ctx.workspaceId);
  const rate = int(raw.ratePerMinute, 'ratePerMinute', { min: 1, max: 600, fallback: 60 });
  return MarketingWhatsAppCampaign.create({
    workspaceId: ctx.workspaceId, name: str(raw.name, 'name', { max: 160 }), connectionId: conn._id, templateId: tpl._id, templateName: tpl.name, templateLanguage: tpl.language, templateCategory: tpl.category,
    variableMap: parseBindings(raw.variableMap, tpl), segmentId, marketingCampaignId: optObjectId(raw.marketingCampaignId, 'marketingCampaignId'), status: 'draft', timezone: raw.timezone ? assertTimezone(String(raw.timezone)) : settings.timezone,
    ratePerMinute: rate, createdBy: ctx.actor!.id, createdByModel: ctx.actor!.model,
  });
}

export async function loadCampaign(workspaceId: string, id: string): Promise<IMarketingWhatsAppCampaign> {
  if (!mongoose.isValidObjectId(id)) return notFound('Campaign');
  return (await MarketingWhatsAppCampaign.findOne({ _id: id, workspaceId, isDeleted: false })) ?? notFound('Campaign');
}

export async function updateCampaign(ctx: AuditCtx, id: string, raw: any): Promise<IMarketingWhatsAppCampaign> {
  const c = await loadCampaign(ctx.workspaceId, id);
  if (!['draft', 'validated'].includes(c.status)) return fail('INVALID_STATE', 'Only a draft or validated campaign can be edited. Pause or cancel it first.', { status: c.status });
  if (typeof raw?.version === 'number' && raw.version !== c.version) return fail('VERSION_CONFLICT', 'Someone else changed this campaign. Reload to see their changes.');
  if (raw.name !== undefined) c.name = str(raw.name, 'name', { max: 160 });
  if (raw.templateId !== undefined) { const t = await loadSendableTemplate(ctx.workspaceId, String(raw.templateId), String(c.connectionId)); c.templateId = t._id as any; c.templateName = t.name; c.templateLanguage = t.language; c.templateCategory = t.category; if (raw.variableMap === undefined) c.variableMap = parseBindings(c.variableMap, t); }
  if (raw.variableMap !== undefined) { const t = await MarketingWhatsAppTemplate.findOne({ _id: c.templateId, workspaceId: ctx.workspaceId }); c.variableMap = parseBindings(raw.variableMap, t!); }
  if (raw.segmentId !== undefined) { if (!(await MarketingSegment.exists({ _id: raw.segmentId, workspaceId: ctx.workspaceId, isDeleted: false }))) return fail('RESOURCE_NOT_FOUND', 'Choose an audience segment.'); c.segmentId = oid(raw.segmentId); }
  if (raw.ratePerMinute !== undefined) c.ratePerMinute = int(raw.ratePerMinute, 'ratePerMinute', { min: 1, max: 600 });
  // Any change invalidates the check that was done on the old settings.
  c.status = 'draft'; c.validationFingerprint = null; c.validatedAt = null; c.version += 1;
  await c.save();
  return c;
}

interface Computed { fingerprint: string; eligible: Array<{ contactId: string | null; phoneKey: string; consent: ConsentLike; values: Record<string, string> }>; excluded: Record<ExclusionReason | 'missing_variables', number>; audience: number; excludedSample: Array<{ phone: string; reason: string }> }

/** Pure-ish: reads state, writes nothing. Used by validate (to create recipients) AND by schedule (to detect drift). */
async function computeAudience(workspaceId: string, c: IMarketingWhatsAppCampaign): Promise<Computed> {
  const seg = await MarketingSegment.findOne({ _id: c.segmentId, workspaceId, isDeleted: false });
  if (!seg) return fail('RESOURCE_NOT_FOUND', 'The audience segment no longer exists.');
  const contacts = await resolveSegmentContacts(workspaceId, seg);
  const settings = await getSettings(workspaceId);
  const consent = await consentFor(workspaceId, contacts.map((x) => x.phoneKey).filter(Boolean) as string[]);
  const since = new Date(Date.now() - settings.messaging.windowDays * 86_400_000);
  const recent = new Map<string, number>();
  if (c.templateCategory === 'MARKETING') {
    const keys = [...consent.keys()];
    for (let i = 0; i < keys.length; i += 5000) {
      const rows = await MarketingRecipient.aggregate([{ $match: { workspaceId: oid(workspaceId), promotional: true, phoneKey: { $in: keys.slice(i, i + 5000) }, status: { $in: ['sent', 'delivered', 'read'] }, sentAt: { $gte: since }, campaignId: { $ne: c._id } } }, { $group: { _id: '$phoneKey', n: { $sum: 1 } } }]);
      rows.forEach((r) => recent.set(r._id, r.n));
    }
  }
  const ev = evaluateAudience(contacts.map((x) => ({ contactId: String(x._id), phoneKey: x.phoneKey ?? null, consent: x.phoneKey ? (consent.get(x.phoneKey) as ConsentLike | undefined) ?? null : null })), {
    category: c.templateCategory as TemplateCategory, frequencyCapEnabled: settings.messaging.frequencyCapEnabled, maxPromotional: settings.messaging.maxPromotional, windowDays: settings.messaging.windowDays, recentPromotions: recent,
  });
  const byId = new Map(contacts.map((x) => [String(x._id), x]));
  const excluded: Computed['excluded'] = { ...ev.excluded, missing_variables: 0 };
  const eligible: Computed['eligible'] = [];
  for (const e of ev.eligible) {
    const contact = byId.get(String(e.contactId))!;
    const r = resolveVariables(c.variableMap, { name: contact.name, email: contact.email, phoneKey: contact.phoneKey, customFields: contact.customFields });
    if (r.missing.length) { excluded.missing_variables++; continue; } // WhatsApp rejects an empty parameter — skip rather than burn a send on a certain failure
    eligible.push({ ...e, values: r.values });
  }
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ t: String(c.templateId), v: c.variableMap, p: eligible.map((e) => `${e.phoneKey}:${e.consent.status}:${e.consent.scope}`).sort() })).digest('hex');
  const sampleReasons: Array<{ phone: string; reason: string }> = [];
  for (const x of contacts) {
    if (sampleReasons.length >= 10) break;
    if (!x.phoneKey) { sampleReasons.push({ phone: '—', reason: 'invalid_number' }); continue; }
    const v = evaluateRecipient(x.phoneKey, consent.get(x.phoneKey) as ConsentLike | undefined, { category: c.templateCategory as TemplateCategory, frequencyCapEnabled: settings.messaging.frequencyCapEnabled, maxPromotional: settings.messaging.maxPromotional, windowDays: settings.messaging.windowDays, recentPromotions: recent });
    if (!v.eligible) sampleReasons.push({ phone: maskPhone(x.phoneKey), reason: v.reason });
  }
  return { fingerprint, eligible, excluded, audience: ev.audience, excludedSample: sampleReasons };
}

export function estimateCost(category: string, eligible: number, env: NodeJS.ProcessEnv = process.env) {
  // We do not hard-code Meta's prices (they vary by country and change). Set per-category prices, in minor units, to see an estimate.
  const raw = env[`WHATSAPP_PRICE_${category}_MINOR`];
  const per = raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : null;
  const currency = env.WHATSAPP_PRICE_CURRENCY || 'INR';
  return per === null
    ? { currency, perMessageMinor: null, totalMinor: null, note: 'No price is configured for this message category, so no estimate is shown. WhatsApp bills per delivered message and rates vary by country.' }
    : { currency, perMessageMinor: per, totalMinor: per * eligible, note: 'Estimate only, using the price configured on this server. Actual charges are set by WhatsApp.' };
}

export async function validateCampaign(ctx: AuditCtx, id: string) {
  const c = await loadCampaign(ctx.workspaceId, id);
  if (!['draft', 'validated'].includes(c.status)) return fail('INVALID_STATE', 'This campaign has already started.', { status: c.status });
  await loadSendableTemplate(ctx.workspaceId, String(c.templateId), String(c.connectionId));
  const comp = await computeAudience(ctx.workspaceId, c);
  // Rebuild the recipient list from scratch for anything not yet sent.
  await MarketingRecipient.deleteMany({ campaignId: c._id, status: { $in: ['queued', 'skipped', 'cancelled'] } });
  const settings = await getSettings(ctx.workspaceId);
  const promotional = c.templateCategory === 'MARKETING';
  if (comp.eligible.length) {
    await MarketingRecipient.insertMany(comp.eligible.map((e) => ({
      workspaceId: ctx.workspaceId, campaignId: c._id, contactId: e.contactId, phoneKey: e.phoneKey, promotional,
      consentSnapshot: { status: e.consent.status, scope: e.consent.scope, source: e.consent.source ?? 'unknown', capturedAt: e.consent.capturedAt ?? null, policyVersion: e.consent.policyVersion ?? 'v1' },
      variables: e.values, status: 'queued', idempotencyKey: `wa:${c._id}:${e.phoneKey}`,
    })), { ordered: false }).catch((err) => { if (err?.code !== 11000 && !err?.writeErrors?.every((w: any) => w.code === 11000)) throw err; });
  }
  const x = comp.excluded;
  c.counts = { ...c.counts, audience: comp.audience, eligible: comp.eligible.length, excluded: comp.audience - comp.eligible.length, queued: comp.eligible.length };
  c.exclusions = { noConsent: x.no_consent, optedOut: x.opted_out, invalidNumber: x.invalid_number, duplicate: x.duplicate, frequencyCap: x.frequency_cap, scopeMismatch: x.scope_mismatch, missingVariables: x.missing_variables };
  c.costEstimate = estimateCost(c.templateCategory, comp.eligible.length) as any;
  c.validationFingerprint = comp.fingerprint; c.validatedAt = new Date(); c.status = comp.eligible.length ? 'validated' : 'draft'; c.consentPolicyVersion = 'v1';
  await c.save();
  await recordAudit(ctx, 'whatsapp.campaign_validated', 'whatsapp_campaign', c._id, { audience: comp.audience, eligible: comp.eligible.length, exclusions: c.exclusions });
  return { campaign: c, excludedSample: comp.excludedSample, canSchedule: comp.eligible.length > 0, frequencyCap: { enabled: settings.messaging.frequencyCapEnabled, max: settings.messaging.maxPromotional, windowDays: settings.messaging.windowDays } };
}

export async function scheduleCampaign(ctx: AuditCtx, id: string, input: { scheduledAt?: any; local?: any; sendNow?: boolean }) {
  const c = await loadCampaign(ctx.workspaceId, id);
  if (c.status !== 'validated') return fail('INVALID_STATE', 'Validate the audience before scheduling.', { status: c.status });
  await loadSendableTemplate(ctx.workspaceId, String(c.templateId), String(c.connectionId));
  const conn = await adapterContext(ctx.workspaceId, c.connectionId, { need: 'send_template' }); // healthy, enabled, capable — now
  // Consent can change between validation and scheduling. If the audience drifted, the person must look again.
  const now = await computeAudience(ctx.workspaceId, c);
  if (now.fingerprint !== c.validationFingerprint) return fail('INVALID_STATE', 'The audience or consent records changed since you checked it. Validate again before scheduling.', { eligibleNow: now.eligible.length });
  let when = new Date();
  if (!input.sendNow) when = resolveSchedule({ scheduledAt: input.scheduledAt, local: input.local, timezone: c.timezone }).scheduledAt;
  const upd = await MarketingWhatsAppCampaign.updateOne({ _id: c._id, status: 'validated' }, { $set: { status: 'scheduled', scheduledAt: when }, $inc: { version: 1 } });
  if (!upd.matchedCount) return fail('ACTION_ALREADY_QUEUED', 'This campaign was already scheduled.');
  await recordAudit(ctx, 'whatsapp.campaign_scheduled', 'whatsapp_campaign', c._id, { scheduledAt: when, recipients: c.counts.eligible, template: c.templateName, sandbox: conn.connection.sandbox });
  return loadCampaign(ctx.workspaceId, id);
}

export async function pauseCampaign(ctx: AuditCtx, id: string, reason = 'Paused by a person.') {
  const upd = await MarketingWhatsAppCampaign.updateOne({ _id: id, workspaceId: ctx.workspaceId, status: { $in: ['scheduled', 'sending'] } }, { $set: { status: 'paused', pausedReason: reason } });
  if (!upd.matchedCount) { await loadCampaign(ctx.workspaceId, id); return fail('INVALID_STATE', 'Only a scheduled or sending campaign can be paused.'); }
  await recordAudit(ctx, 'whatsapp.campaign_paused', 'whatsapp_campaign', id, { reason });
  return loadCampaign(ctx.workspaceId, id);
}
export async function resumeCampaign(ctx: AuditCtx, id: string) {
  const c = await loadCampaign(ctx.workspaceId, id);
  if (c.status !== 'paused') return fail('INVALID_STATE', 'Only a paused campaign can be resumed.');
  await adapterContext(ctx.workspaceId, c.connectionId, { need: 'send_template' });
  await loadSendableTemplate(ctx.workspaceId, String(c.templateId), String(c.connectionId));
  await MarketingWhatsAppCampaign.updateOne({ _id: c._id, status: 'paused' }, { $set: { status: c.startedAt ? 'sending' : 'scheduled', pausedReason: null, resumeAt: null } });
  await recordAudit(ctx, 'whatsapp.campaign_resumed', 'whatsapp_campaign', c._id);
  return loadCampaign(ctx.workspaceId, id);
}
/** Cancels everything not yet handed to WhatsApp. What was already sent cannot be recalled — the response says so. */
export async function cancelCampaign(ctx: AuditCtx, id: string) {
  const c = await loadCampaign(ctx.workspaceId, id);
  if (['completed', 'cancelled'].includes(c.status)) return fail('INVALID_STATE', `This campaign is already ${c.status}.`);
  await MarketingWhatsAppCampaign.updateOne({ _id: c._id }, { $set: { status: 'cancelled', completedAt: new Date() } });
  const r = await MarketingRecipient.updateMany({ campaignId: c._id, status: 'queued' }, { $set: { status: 'cancelled' } });
  await refreshCounts(c._id as any);
  await recordAudit(ctx, 'whatsapp.campaign_cancelled', 'whatsapp_campaign', c._id, { unsent: r.modifiedCount });
  return { campaign: await loadCampaign(ctx.workspaceId, id), cancelledRecipients: r.modifiedCount, note: 'Messages already handed to WhatsApp cannot be recalled.' };
}
export async function deleteCampaign(ctx: AuditCtx, id: string) {
  const c = await loadCampaign(ctx.workspaceId, id);
  if (!['draft', 'validated', 'cancelled'].includes(c.status)) return fail('INVALID_STATE', 'Cancel the campaign before deleting it.');
  c.isDeleted = true; await c.save();
  await MarketingRecipient.deleteMany({ campaignId: c._id, status: { $in: ['queued', 'cancelled', 'skipped'] } });
  await recordAudit(ctx, 'whatsapp.campaign_deleted', 'whatsapp_campaign', c._id, { name: c.name });
}

// ── Sending (worker) ────────────────────────────────────────────────────────
async function claimRecipient(campaignId: mongoose.Types.ObjectId) {
  const now = new Date();
  return MarketingRecipient.findOneAndUpdate({ campaignId, status: 'queued' }, { $set: { status: 'sending', leaseUntil: new Date(now.getTime() + 2 * 60_000) }, $inc: { attempts: 1 } }, { sort: { _id: 1 }, returnDocument: 'after' });
}

async function sendOne(c: IMarketingWhatsAppCampaign, rec: any, ctxs: Awaited<ReturnType<typeof adapterContext>>, tpl: IMarketingWhatsAppTemplate): Promise<'sent' | 'skipped' | 'failed' | 'stop' | 'retry'> {
  const ws = String(c.workspaceId);
  // Consent is read AGAIN, now. A STOP that arrived after validation must stop THIS message.
  const consent = (await consentFor(ws, [rec.phoneKey])).get(rec.phoneKey);
  const v = evaluateRecipient(rec.phoneKey, consent as ConsentLike | undefined, { category: c.templateCategory as TemplateCategory, frequencyCapEnabled: false, maxPromotional: 0, windowDays: 0, recentPromotions: new Map() });
  if (!v.eligible) {
    await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'skipped', leaseUntil: null, errorCode: v.reason === 'opted_out' ? 'RECIPIENT_OPTED_OUT' : 'CONSENT_REQUIRED', errorMessageSafe: 'Consent changed before this message was sent.' } });
    return 'skipped';
  }
  const need = [...new Set(tpl.variables.map((x) => String(x.index)))].sort((a, b) => Number(a) - Number(b));
  try {
    const r = await withCredits(ws, 'whatsappCredits', 1, () => getWhatsAppAdapter(ctxs.connection.sandbox).sendTemplate(ctxs.ctx, { to: rec.phoneKey, name: tpl.name, language: tpl.language, bodyParams: need.map((n) => String(rec.variables?.[n] ?? '')) }), { reference: `wa:campaign:${c._id}`, description: 'WhatsApp campaign message' });
    await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'sent', providerMessageId: r.providerMessageId || null, sentAt: new Date(), leaseUntil: null, errorCode: null } });
    return 'sent';
  } catch (e: any) {
    if (e instanceof InsufficientCreditsError) {
      // Out of WhatsApp credits: nothing was sent. Put the message back and pause, so topping up and resuming loses nothing.
      await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'queued', leaseUntil: null } });
      await MarketingWhatsAppCampaign.updateOne({ _id: c._id }, { $set: { status: 'paused', pausedReason: e.message } });
      return 'stop';
    }
    const k = e instanceof ProviderHttpError ? classifyProviderFailure({ ...e.failure, idempotentCall: false }) : null;
    if (!k) { console.error('[marketing/wa] unexpected send error', String(e?.message).slice(0, 200)); await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'failed', failedAt: new Date(), leaseUntil: null, errorCode: 'INTERNAL_ERROR', errorMessageSafe: 'Unconfirmed — not retried to avoid sending twice.' } }); return 'failed'; }
    if (k.failureClass === 'auth' || k.failureClass === 'permission') {
      await markNeedsReauth(c.connectionId as any, k.safeMessage);
      await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'queued', leaseUntil: null } });
      await MarketingWhatsAppCampaign.updateOne({ _id: c._id }, { $set: { status: 'paused', pausedReason: k.safeMessage } });
      return 'stop';
    }
    if (k.failureClass === 'rate_limit' || (k.retryable && k.failureClass === 'transient')) {
      // Nothing was accepted: put it back and slow down. A provider's Retry-After is a floor.
      await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'queued', leaseUntil: null } });
      await MarketingWhatsAppCampaign.updateOne({ _id: c._id }, { $set: { resumeAt: new Date(Date.now() + backoffMs(Math.max(1, rec.attempts), { retryAfterSeconds: k.retryAfterSeconds, baseMs: 15_000, capMs: 10 * 60_000 })) } });
      return 'retry';
    }
    if (k.failureClass === 'uncertain') { await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'failed', failedAt: new Date(), leaseUntil: null, errorCode: k.errorCode, errorMessageSafe: 'Unconfirmed — not retried to avoid sending twice.' } }); return 'failed'; }
    await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'failed', failedAt: new Date(), leaseUntil: null, errorCode: k.errorCode, errorMessageSafe: k.safeMessage } });
    return 'failed';
  }
}

export async function processCampaignTick(now: Date = new Date()): Promise<{ promoted: number; sent: number; skipped: number; failed: number; completed: number }> {
  const out = { promoted: 0, sent: 0, skipped: 0, failed: 0, completed: 0 };
  // 1. Scheduled campaigns that are due start sending (atomic: only one process wins).
  const due = await MarketingWhatsAppCampaign.find({ status: 'scheduled', scheduledAt: { $lte: now }, isDeleted: false }).limit(20);
  for (const d of due) { const r = await MarketingWhatsAppCampaign.updateOne({ _id: d._id, status: 'scheduled' }, { $set: { status: 'sending', startedAt: d.startedAt ?? now } }); out.promoted += r.modifiedCount; }
  // 2. Recipients stuck mid-send after a crash: we cannot know if WhatsApp accepted them, so they are NEVER resent.
  await MarketingRecipient.updateMany({ status: 'sending', leaseUntil: { $lte: now } }, { $set: { status: 'failed', failedAt: now, leaseUntil: null, errorCode: 'UNCONFIRMED', errorMessageSafe: 'Interrupted while sending. Not retried, to avoid messaging the person twice.' } });

  const active = await MarketingWhatsAppCampaign.find({ status: 'sending', isDeleted: false, $or: [{ resumeAt: null }, { resumeAt: { $lte: now } }] }).limit(10);
  for (const c of active) {
    const ws = String(c.workspaceId);
    if (await isSwitchedOff(ws, 'marketing.engage.whatsapp')) continue; // waits; nothing is lost
    let ctxs: Awaited<ReturnType<typeof adapterContext>>; let tpl: IMarketingWhatsAppTemplate | null;
    try {
      ctxs = await adapterContext(ws, c.connectionId, { need: 'send_template' });
      tpl = await MarketingWhatsAppTemplate.findOne({ _id: c.templateId, workspaceId: ws });
      if (!tpl || tpl.status !== 'APPROVED') throw new MarketingError('TEMPLATE_NOT_APPROVED', 'The template is no longer approved.');
    } catch (e: any) {
      const reason = e instanceof MarketingError ? e.message : 'Cannot send right now.';
      if (e instanceof MarketingError && (e.code === 'MARKETING_PAUSED' || e.code === 'PROVIDER_NOT_ENABLED')) continue; // wait it out; nothing is lost
      await MarketingWhatsAppCampaign.updateOne({ _id: c._id, status: 'sending' }, { $set: { status: 'paused', pausedReason: reason } });
      await recordAudit(systemCtx(ws), 'whatsapp.campaign_auto_paused', 'whatsapp_campaign', c._id, { reason });
      logEvent('warn', 'whatsapp.campaign_auto_paused', { campaignId: String(c._id), workspaceId: ws, reason });
      continue;
    }
    const allowance = Math.max(1, Math.min(LIMITS.WA_SEND_BATCH, Math.ceil((c.ratePerMinute * TICK_SECONDS) / 60)));
    let sentNow = 0;
    for (let i = 0; i < allowance; i++) {
      const fresh = await MarketingWhatsAppCampaign.findOne({ _id: c._id }).select('status').lean();
      if (fresh?.status !== 'sending') break; // paused or cancelled while we were working
      const rec = await claimRecipient(c._id as any);
      if (!rec) break;
      const r = await sendOne(c, rec, ctxs, tpl);
      if (r === 'sent') { out.sent++; sentNow++; } else if (r === 'skipped') out.skipped++; else if (r === 'failed') out.failed++;
      if (r === 'stop' || r === 'retry') break;
    }
    if (sentNow) await bumpUsage(ws, sentNow);
    const counts = await refreshCounts(c._id as any);
    // Protect the number's quality rating: if most sends are failing, stop and let a person look.
    if (counts && counts.failed >= 20 && counts.failed / Math.max(1, counts.sent + counts.failed) > 0.5) {
      await MarketingWhatsAppCampaign.updateOne({ _id: c._id, status: 'sending' }, { $set: { status: 'paused', pausedReason: 'More than half of the messages are failing, so the campaign was paused to protect your number.' } });
      await recordAudit(systemCtx(ws), 'whatsapp.campaign_auto_paused', 'whatsapp_campaign', c._id, { failed: counts.failed, sent: counts.sent });
      logEvent('warn', 'whatsapp.campaign_auto_paused', { campaignId: String(c._id), workspaceId: ws, reason: 'failure_rate', failed: counts.failed, sent: counts.sent });
      continue;
    }
    const remaining = await MarketingRecipient.countDocuments({ campaignId: c._id, status: { $in: ['queued', 'sending'] } });
    if (!remaining) {
      const done = await MarketingWhatsAppCampaign.updateOne({ _id: c._id, status: 'sending' }, { $set: { status: 'completed', completedAt: new Date() } });
      if (done.modifiedCount) { out.completed++; await refreshCounts(c._id as any); await recordAudit(systemCtx(ws), 'whatsapp.campaign_completed', 'whatsapp_campaign', c._id, counts ?? {}); }
    }
  }
  return out;
}

// ── Status webhooks, replies, opt-outs ──────────────────────────────────────
const RANK: Record<string, number> = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4 };

/** Delivery states only move FORWARD. Webhooks arrive late, twice, and out of order. */
export async function applyDeliveryStatus(workspaceId: string, providerMessageId: string, status: 'sent' | 'delivered' | 'read' | 'failed', at: Date, errorCode?: string): Promise<boolean> {
  const rec = await MarketingRecipient.findOne({ workspaceId, providerMessageId });
  if (!rec) return false;
  if (status === 'failed') {
    if (rec.status === 'delivered' || rec.status === 'read') return false; // a failure after delivery is not credible
    await MarketingRecipient.updateOne({ _id: rec._id }, { $set: { status: 'failed', failedAt: at, errorCode: errorCode ? `WA_${errorCode}` : 'DELIVERY_FAILED', errorMessageSafe: 'WhatsApp could not deliver this message.' } });
  } else {
    if ((RANK[rec.status] ?? 0) >= RANK[status]) return false; // duplicate or out-of-order: ignore
    const set: Record<string, any> = { status };
    if (status === 'sent' && !rec.sentAt) set.sentAt = at;
    if (status === 'delivered') set.deliveredAt = rec.deliveredAt ?? at;
    if (status === 'read') { set.readAt = at; /* read is reported by WhatsApp itself; we never infer it from anything else */ }
    await MarketingRecipient.updateOne({ _id: rec._id, status: rec.status }, { $set: set });
  }
  await refreshCounts(rec.campaignId as any);
  return true;
}

export async function refreshCounts(campaignId: mongoose.Types.ObjectId | string) {
  const rows = await MarketingRecipient.aggregate([{ $match: { campaignId: oid(campaignId) } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const n = (s: string) => rows.find((r) => r._id === s)?.n ?? 0;
  const replied = await MarketingRecipient.countDocuments({ campaignId, repliedAt: { $ne: null } });
  const optedOut = await MarketingRecipient.countDocuments({ campaignId, errorCode: 'RECIPIENT_OPTED_OUT' });
  // "sent" means ACCEPTED by WhatsApp. Delivered/read are counted only from provider-reported states.
  const counts = { queued: n('queued') + n('sending'), sent: n('sent') + n('delivered') + n('read'), delivered: n('delivered') + n('read'), read: n('read'), failed: n('failed'), replied, optedOut };
  await MarketingWhatsAppCampaign.updateOne({ _id: campaignId }, { $set: Object.fromEntries(Object.entries(counts).map(([k, v]) => [`counts.${k}`, v])) });
  return counts;
}

/** An inbound WhatsApp message: honour STOP immediately, and credit a reply to the campaign that prompted it. */
export async function handleInboundWhatsApp(workspaceId: string, p: { phoneKey: string; text: string; providerMessageId: string; at: Date; connectionId: mongoose.Types.ObjectId }): Promise<{ optedOut: boolean; credited: boolean }> {
  let optedOut = false;
  if (isStopKeyword(p.text)) {
    await recordConsent(null, workspaceId, { phoneKey: p.phoneKey, status: 'opted_out', source: 'stop_keyword', evidenceRef: `message:${p.providerMessageId}` });
    const r = await MarketingRecipient.updateMany({ workspaceId, phoneKey: p.phoneKey, status: 'queued' }, { $set: { status: 'skipped', errorCode: 'RECIPIENT_OPTED_OUT', errorMessageSafe: 'The person opted out.' } });
    await MarketingContact.updateMany({ workspaceId, phoneKey: p.phoneKey }, { $addToSet: { tags: 'opted-out' } });
    const affected = await MarketingRecipient.distinct('campaignId', { workspaceId, phoneKey: p.phoneKey, errorCode: 'RECIPIENT_OPTED_OUT' });
    for (const id of affected) await refreshCounts(id);
    await recordAudit(systemCtx(workspaceId), 'consent.opt_out_processed', 'consent', null, { phone: maskPhone(p.phoneKey), cancelledSends: r.modifiedCount });
    optedOut = true;
  }
  // Credit the most recent send in the last 7 days (once).
  const rec = await MarketingRecipient.findOneAndUpdate({ workspaceId, phoneKey: p.phoneKey, status: { $in: ['sent', 'delivered', 'read'] }, repliedAt: null, sentAt: { $gte: new Date(p.at.getTime() - 7 * 86_400_000) } }, { $set: { repliedAt: p.at } }, { sort: { sentAt: -1 }, returnDocument: 'after' });
  if (rec) await refreshCounts(rec.campaignId as any);
  return { optedOut, credited: !!rec };
}

// ── Reports ─────────────────────────────────────────────────────────────────
export async function campaignReport(workspaceId: string, id: string) {
  const c = await loadCampaign(workspaceId, id);
  const counts = await refreshCounts(c._id as any);
  const errs = await MarketingRecipient.aggregate([{ $match: { campaignId: c._id, status: { $in: ['failed', 'skipped'] } } }, { $group: { _id: '$errorCode', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]);
  const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
  return {
    campaign: publicCampaign(await loadCampaign(workspaceId, id)), counts,
    rates: { deliveryRate: pct(counts.delivered, counts.sent), readRate: pct(counts.read, counts.delivered), replyRate: pct(counts.replied, counts.sent), failureRate: pct(counts.failed, counts.sent + counts.failed) },
    definitions: { sent: 'Accepted by WhatsApp. Not the same as delivered.', delivered: 'Reported as delivered by WhatsApp.', read: 'Reported as read by WhatsApp. Recipients can turn read receipts off, so this undercounts.', replied: 'The contact wrote back within 7 days of the message.' },
    failures: errs.map((e) => ({ code: e._id, count: e.n })), exclusions: c.exclusions,
  };
}

export async function listRecipients(workspaceId: string, campaignId: string, o: { status?: string; limit: number; skip: number }) {
  await loadCampaign(workspaceId, campaignId);
  const f: Record<string, any> = { workspaceId, campaignId };
  if (o.status) f.status = o.status;
  const rows = await MarketingRecipient.find(f).sort({ _id: 1 }).skip(o.skip).limit(o.limit);
  return rows.map((r) => ({ id: String(r._id), phone: maskPhone(r.phoneKey), status: r.status, sentAt: r.sentAt ?? null, deliveredAt: r.deliveredAt ?? null, readAt: r.readAt ?? null, repliedAt: r.repliedAt ?? null, errorCode: r.errorCode ?? null, error: r.errorMessageSafe ?? null, consent: { source: r.consentSnapshot?.source, capturedAt: r.consentSnapshot?.capturedAt ?? null } }));
}

export const publicCampaign = (c: IMarketingWhatsAppCampaign) => ({
  id: String(c._id), name: c.name, connectionId: String(c.connectionId), templateId: String(c.templateId), templateName: c.templateName, templateLanguage: c.templateLanguage, templateCategory: c.templateCategory,
  variableMap: c.variableMap, segmentId: String(c.segmentId), status: c.status, scheduledAt: c.scheduledAt ?? null, timezone: c.timezone, counts: c.counts, exclusions: c.exclusions,
  ratePerMinute: c.ratePerMinute, costEstimate: c.costEstimate ?? null, validatedAt: c.validatedAt ?? null, pausedReason: c.pausedReason ?? null, startedAt: c.startedAt ?? null, completedAt: c.completedAt ?? null, version: c.version, createdAt: c.createdAt,
});

export async function whatsappStats(workspaceId: string) {
  const since = new Date(Date.now() - 30 * 86_400_000);
  const rows = await MarketingRecipient.aggregate([{ $match: { workspaceId: oid(workspaceId), createdAt: { $gte: since } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const n = (s: string) => rows.find((r) => r._id === s)?.n ?? 0;
  const sent = n('sent') + n('delivered') + n('read'); const delivered = n('delivered') + n('read');
  const replies = await MarketingRecipient.countDocuments({ workspaceId, repliedAt: { $gte: since } });
  const optOuts = await MarketingConsent.countDocuments({ workspaceId, channel: 'whatsapp', status: 'opted_out', withdrawnAt: { $gte: since } });
  const usage = await MarketingUsage.findOne({ workspaceId, feature: 'whatsapp', periodKey: monthKey() }).lean();
  return { windowDays: 30, sent, delivered, replies, optOuts, deliveryRate: sent ? Math.round((delivered / sent) * 1000) / 10 : null, replyRate: sent ? Math.round((replies / sent) * 1000) / 10 : null, messagesThisMonth: usage?.count ?? 0 };
}


