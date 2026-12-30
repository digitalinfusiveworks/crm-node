/**
 * One-time email / WhatsApp campaigns to a filtered set of CRM leads.
 *
 * The audience is a saved FILTER, not a frozen list, and consent/suppression is re-checked for every recipient at the
 * moment of sending (delivery.ts) — so someone who unsubscribes or says STOP after you scheduled is still left out.
 * Sending runs in small batches claimed with a lease, so it survives restarts and several instances.
 */
import { isSwitchedOff } from '../workspaceSwitch';
import mongoose from 'mongoose';
import AutomationCampaign, { IAutomationCampaign } from '../../models/AutomationCampaign';
import AutomationSuppression from '../../models/AutomationSuppression';
import { liveSuppression } from '../suppressionRules';
import AutomationTemplate from '../../models/AutomationTemplate';
import Lead from '../../models/Lead';
import MarketingWhatsAppTemplate from '../../models/MarketingWhatsAppTemplate';
import { LEAD_SOURCE_OPTIONS, LEAD_STATUS_OPTIONS } from '../../constants/leadOptions';
import { consentFor } from '../marketing/audienceService';
import { phoneKeyFromParts } from '../marketing/consentRules';
import { ConsentLike, TemplateCategory, evaluateRecipient } from '../marketing/consentRules';
import { loadRecord } from './context';
import { bumpTemplateUsage, buildEmail, sendVia } from './delivery';
import { AutoError, bad, conflict, notFound } from './errors';
import { EMAIL_RE } from './rules';
import { Actor, templateInfos } from './workflowService';

const BATCH = 40;
const LEASE_MS = 90_000;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const strArr = (v: unknown, max = 50, len = 100): string[] => (Array.isArray(v) ? [...new Set(v.map((x) => str(x, len)).filter(Boolean))].slice(0, max) : []);
const date = (v: unknown): Date | null => { if (!v) return null; const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? null : d; };
/** Never message people who are already lost or converted unless the person picks those statuses on purpose. */
const DEFAULT_EXCLUDED = ['Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted'];

export const publicCampaign = (c: any) => ({
  id: String(c._id), channel: c.channel, name: c.name, templateId: c.templateId ? String(c.templateId) : null, audience: c.audience, requireOptIn: c.requireOptIn, status: c.status,
  scheduledAt: c.scheduledAt ?? null, startedAt: c.startedAt ?? null, completedAt: c.completedAt ?? null, stats: c.stats, skipReasons: c.skipReasons ?? {}, lastError: c.lastError ?? null, createdByName: c.createdByName ?? null, createdAt: c.createdAt, updatedAt: c.updatedAt,
});

export function cleanAudience(raw: any) {
  const a = raw ?? {};
  const statuses = strArr(a.statuses, 20, 60).filter((s) => (LEAD_STATUS_OPTIONS as readonly string[]).includes(s));
  const sources = strArr(a.sources, 40, 60).filter((s) => (LEAD_SOURCE_OPTIONS as readonly string[]).includes(s));
  const inactive = Number(a.inactiveDays);
  return {
    statuses, sources, ownerIds: strArr(a.ownerIds, 50, 30).filter((o) => mongoose.isValidObjectId(o)), tags: strArr(a.tags, 30, 40),
    createdFrom: date(a.createdFrom), createdTo: date(a.createdTo), inactiveDays: Number.isFinite(inactive) && inactive > 0 ? Math.min(Math.round(inactive), 3650) : null,
  };
}

export function audienceFilter(workspaceId: string, a: IAutomationCampaign['audience']): Record<string, any> {
  const f: Record<string, any> = { workspaceId: oid(workspaceId), isDeleted: false, isSpam: false };
  f.status = a.statuses?.length ? { $in: a.statuses } : { $nin: DEFAULT_EXCLUDED };
  if (a.sources?.length) f.source = { $in: a.sources };
  if (a.ownerIds?.length) f.$or = [{ ownerId: { $in: a.ownerIds.map(oid) } }, { assignedToId: { $in: a.ownerIds.map(oid) } }];
  if (a.tags?.length) f.tags = { $in: a.tags };
  if (a.createdFrom || a.createdTo) f.createdAt = { ...(a.createdFrom ? { $gte: a.createdFrom } : {}), ...(a.createdTo ? { $lte: a.createdTo } : {}) };
  if (a.inactiveDays) f.lastActivityAt = { $lte: new Date(Date.now() - a.inactiveDays * 86_400_000) };
  return f;
}

async function load(workspaceId: string, id: string): Promise<IAutomationCampaign> {
  if (!mongoose.isValidObjectId(id)) return notFound('Campaign');
  return (await AutomationCampaign.findOne({ _id: id, workspaceId })) ?? notFound('Campaign');
}
export const loadCampaign = load;

async function checkTemplate(workspaceId: string, channel: 'email' | 'whatsapp', templateId: unknown): Promise<string | null> {
  if (!templateId || !mongoose.isValidObjectId(String(templateId))) return null;
  const t = await AutomationTemplate.findOne({ _id: templateId, workspaceId });
  if (!t || t.archived) bad('That template no longer exists.', { field: 'templateId' });
  if (t!.channel !== channel) bad(`That is a ${t!.channel} template.`, { field: 'templateId' });
  return String(t!._id);
}

export async function createCampaign(a: Actor, raw: any): Promise<IAutomationCampaign> {
  const channel = raw?.channel === 'whatsapp' ? 'whatsapp' : raw?.channel === 'email' ? 'email' : bad('Choose email or WhatsApp.', { field: 'channel' });
  const name = str(raw?.name, 160);
  if (name.length < 2) bad('Give the campaign a name.', { field: 'name' });
  const templateId = await checkTemplate(a.workspaceId, channel as any, raw?.templateId);
  return AutomationCampaign.create({ workspaceId: a.workspaceId, channel, name, templateId, audience: cleanAudience(raw?.audience), requireOptIn: raw?.requireOptIn !== false, createdBy: a.userId, createdByName: a.userName });
}
export async function updateCampaign(a: Actor, id: string, raw: any): Promise<IAutomationCampaign> {
  const c = await load(a.workspaceId, id);
  if (c.status !== 'draft') conflict('Only a draft campaign can be edited.', 'NOT_DRAFT');
  if (raw?.name !== undefined) { const n = str(raw.name, 160); if (n.length < 2) bad('Give the campaign a name.', { field: 'name' }); c.name = n; }
  if (raw?.templateId !== undefined) c.templateId = (await checkTemplate(a.workspaceId, c.channel, raw.templateId)) as any;
  if (raw?.audience !== undefined) { c.set('audience', cleanAudience(raw.audience)); c.markModified('audience'); }
  if (raw?.requireOptIn !== undefined) c.requireOptIn = raw.requireOptIn !== false;
  await c.save(); return c;
}
export async function deleteCampaign(a: Actor, id: string): Promise<void> {
  const c = await load(a.workspaceId, id);
  if (!['draft', 'cancelled', 'failed'].includes(c.status)) conflict('Cancel the campaign before deleting it.', 'NOT_DELETABLE');
  await c.deleteOne();
}

/** How many leads match, and how many of them could really be messaged (by reason) — from the first 5,000. */
export async function previewAudience(workspaceId: string, c: Pick<IAutomationCampaign, 'channel' | 'audience' | 'requireOptIn' | 'templateId'>) {
  const f = audienceFilter(workspaceId, c.audience);
  const total = await Lead.countDocuments(f);
  const sample: any[] = await Lead.find(f).select('email phone countryIso whatsapp whatsappCountryIso commPrefs').sort({ _id: 1 }).limit(5000).lean();
  const reasons: Record<string, number> = {}; let eligible = 0;
  const bump = (r: string) => { reasons[r] = (reasons[r] || 0) + 1; };
  if (c.channel === 'email') {
    const emails = sample.map((l) => String(l.email || '').trim().toLowerCase()).filter((e) => EMAIL_RE.test(e));
    const sup = new Set((await AutomationSuppression.find({ workspaceId, channel: 'email', address: { $in: emails }, ...liveSuppression() }).select('address').lean()).map((s: any) => s.address));
    const seen = new Set<string>();
    for (const l of sample) {
      const e = String(l.email || '').trim().toLowerCase();
      if (!EMAIL_RE.test(e)) bump('no_email'); else if (sup.has(e)) bump('suppressed'); else if (c.requireOptIn && l.commPrefs?.emailOptIn !== true) bump('no_opt_in'); else if (seen.has(e)) bump('duplicate'); else { seen.add(e); eligible++; }
    }
  } else {
    let category: TemplateCategory = 'MARKETING';
    const tpl: any = c.templateId ? await AutomationTemplate.findOne({ _id: c.templateId, workspaceId }).lean() : null;
    if (tpl?.waTemplateId) { const w: any = await MarketingWhatsAppTemplate.findById(tpl.waTemplateId).lean(); if (w?.category) category = w.category; }
    const keys = sample.map((l) => phoneKeyFromParts(l.whatsappCountryIso, l.whatsapp) || phoneKeyFromParts(l.countryIso, l.phone));
    const consent = await consentFor(workspaceId, [...new Set(keys.filter(Boolean) as string[])]);
    const seen = new Set<string>();
    sample.forEach((_l, i) => {
      const k = keys[i];
      const v = evaluateRecipient(k, k ? (consent.get(k) as ConsentLike | undefined) : undefined, { category, frequencyCapEnabled: false, maxPromotional: 0, windowDays: 0, recentPromotions: new Map() });
      if (!v.eligible) bump(v.reason); else if (seen.has(k!)) bump('duplicate'); else { seen.add(k!); eligible++; }
    });
  }
  return { total, sampled: sample.length, eligible, excluded: sample.length - eligible, reasons, note: total > sample.length ? `Counts are from the first ${sample.length.toLocaleString()} matching leads.` : null };
}

export async function validateForSend(workspaceId: string, c: IAutomationCampaign): Promise<string[]> {
  const problems: string[] = [];
  if (!c.templateId) return ['Choose a template.'];
  const info = (await templateInfos(workspaceId, [String(c.templateId)])).get(String(c.templateId));
  if (!info || info.archived) problems.push('The template no longer exists.');
  else if (info.channel !== c.channel) problems.push(`The template is a ${info.channel} template.`);
  else if (c.channel === 'whatsapp') {
    if (!info.waConnectionOk) problems.push('Connect a WhatsApp Business number first (Marketing → Integrations).');
    if (info.waStatus !== 'APPROVED') problems.push(`The WhatsApp template is ${String(info.waStatus || 'not found').toLowerCase().replace('_', ' ')}; only approved templates can be sent.`);
    if ((info.waVariableCount ?? 0) > (info.mappedCount ?? 0)) problems.push('Fill every WhatsApp template variable.');
  } else {
    const t = await AutomationTemplate.findById(c.templateId);
    if (t) { const b = await buildEmail(workspaceId, t, { first_name: 'x', full_name: 'x', company_name: 'x', email: 'x', phone: 'x', last_name: 'x', lead_source: 'x', lead_status: 'x', lead_owner: 'x', assigned_user: 'x', deal_name: 'x', deal_value: 'x', deal_stage: 'x', follow_up_date: 'x' }); if (b.missing.length) problems.push(`Unknown variable ${b.missing.join(', ')}.`); }
  }
  return problems;
}

export async function sendCampaign(a: Actor, id: string, scheduledAtRaw?: unknown): Promise<IAutomationCampaign> {
  const c = await load(a.workspaceId, id);
  if (c.status !== 'draft') conflict('This campaign was already sent or scheduled.', 'NOT_DRAFT');
  const problems = await validateForSend(a.workspaceId, c);
  if (problems.length) throw new AutoError(422, problems[0], 'VALIDATION_FAILED', { issues: problems.map((message) => ({ message })) });
  const preview = await previewAudience(a.workspaceId, c);
  if (preview.eligible === 0) bad('No one in this audience can be messaged right now. Check the exclusion reasons.', { reasons: preview.reasons });
  const when = scheduledAtRaw ? date(scheduledAtRaw) : null;
  if (scheduledAtRaw && (!when || when.getTime() < Date.now() - 60_000)) bad('Pick a date and time in the future.', { field: 'scheduledAt' });
  c.status = 'scheduled'; c.scheduledAt = when && when.getTime() > Date.now() ? when : new Date(); c.stats = { targeted: preview.total, sent: 0, skipped: 0, failed: 0 }; c.skipReasons = {}; c.cursor = null; c.lastError = null;
  c.markModified('stats'); c.markModified('skipReasons');
  await c.save(); return c;
}
export async function cancelCampaign(a: Actor, id: string): Promise<IAutomationCampaign> {
  const c = await load(a.workspaceId, id);
  if (!['scheduled', 'sending'].includes(c.status)) conflict('Only a scheduled or sending campaign can be cancelled.', 'NOT_CANCELLABLE');
  c.status = 'cancelled'; c.completedAt = new Date(); c.leaseUntil = null; await c.save(); return c;
}

/** One batch of one due campaign. Returns the number of recipients handled. */
export async function processCampaignTick(): Promise<number> {
  const now = new Date();
  const c = await AutomationCampaign.findOneAndUpdate(
    { $or: [{ status: 'scheduled', scheduledAt: { $lte: now } }, { status: 'sending', $or: [{ leaseUntil: { $lte: now } }, { leaseUntil: null }] }] },
    { $set: { status: 'sending', leaseUntil: new Date(now.getTime() + LEASE_MS) } },
    { sort: { scheduledAt: 1 }, returnDocument: 'after' },
  );
  if (!c) return 0;
  if (await isSwitchedOff(c.workspaceId, 'crm.automation.campaigns')) {
    await AutomationCampaign.updateOne({ _id: c._id }, { $set: { leaseUntil: new Date(now.getTime() + 15 * 60_000) } });
    return 0;
  }
  if (!c.startedAt) await AutomationCampaign.updateOne({ _id: c._id }, { $set: { startedAt: now } });
  const ws = String(c.workspaceId);
  const tpl = c.templateId ? await AutomationTemplate.findOne({ _id: c.templateId, workspaceId: ws }) : null;
  if (!tpl || tpl.archived) { await AutomationCampaign.updateOne({ _id: c._id }, { $set: { status: 'failed', completedAt: new Date(), leaseUntil: null, lastError: 'The template was deleted or archived.' } }); return 0; }
  const filter: Record<string, any> = audienceFilter(ws, c.audience);
  if (c.cursor) filter._id = { $gt: c.cursor };
  const leads: any[] = await Lead.find(filter).select('_id').sort({ _id: 1 }).limit(BATCH).lean();
  let handled = 0; const inc: Record<string, number> = {}; const bump = (k: string, n = 1) => { inc[k] = (inc[k] || 0) + n; };
  let stop: string | null = null;
  for (const l of leads) {
    const fresh = await AutomationCampaign.findById(c._id).select('status').lean();
    if ((fresh as any)?.status !== 'sending') { stop = 'cancelled'; break; }
    const rec = await loadRecord(ws, 'lead', String(l._id));
    handled++;
    if (!rec || rec.gone) { bump('stats.skipped'); bump('skipReasons.record_removed'); continue; }
    const r = await sendVia(c.channel, { rec, template: tpl, dedupeKey: `camp:${c._id}:${l._id}`, requireOptIn: c.channel === 'email' ? c.requireOptIn : false, origin: { campaignId: String(c._id), campaignName: c.name } });
    if (r.status === 'sent') bump('stats.sent');
    else if (r.status === 'skipped') { bump('stats.skipped'); bump(`skipReasons.${String(r.reason || 'skipped').split(':')[0]}`); }
    else { bump('stats.failed'); if (r.reason === 'INSUFFICIENT_CREDITS') { stop = 'credits'; break; } }
    if (r.status === 'sent') bumpTemplateUsage(tpl._id);
  }
  const lastId = leads.length ? leads[leads.length - 1]._id : c.cursor;
  const finished = !stop && leads.length < BATCH;
  const set: Record<string, any> = { cursor: lastId, leaseUntil: new Date() };
  if (stop === 'credits') Object.assign(set, { status: 'failed', completedAt: new Date(), lastError: `Stopped: out of ${c.channel === 'email' ? 'email' : 'WhatsApp'} credits. Messages already sent are kept; the rest were not sent.` });
  else if (finished) Object.assign(set, { status: 'sent', completedAt: new Date(), leaseUntil: null });
  await AutomationCampaign.updateOne({ _id: c._id, ...(stop === 'cancelled' ? { status: 'cancelled' } : {}) }, stop === 'cancelled' ? { $inc: inc } : { $set: set, $inc: inc });
  return handled;
}

/** Send ONE test email of a campaign's template to the person testing (sample data; uses 1 email credit). */
export async function testEmailTemplate(a: Actor & { email: string }, templateId: string) {
  const t = await AutomationTemplate.findOne({ _id: templateId, workspaceId: a.workspaceId, channel: 'email' });
  if (!t) return notFound('Template');
  if (!EMAIL_RE.test(a.email)) bad('Your account has no valid email address.');
  const rec = { type: 'lead' as const, id: 'test', workspaceId: a.workspaceId, leadId: null, dealId: null, doc: {}, name: 'Test', email: a.email.toLowerCase(), phoneKey: null, gone: false, ownerIds: [], facts: { tags: [], value: null }, vars: { first_name: 'Priya', last_name: 'Sharma', full_name: 'Priya Sharma', email: a.email, phone: '+919876543210', company_name: 'Acme Pvt Ltd', lead_source: 'Contact Form', lead_status: 'Qualified', lead_owner: a.userName, assigned_user: a.userName, deal_name: 'Website redesign', deal_value: '₹1,20,000', deal_stage: 'Proposal', follow_up_date: '18 Dec 2026, 11:00 am' } };
  const r = await sendVia('email', { rec: rec as any, template: t, dedupeKey: `test:${t._id}:${a.userId}:${Date.now()}`, origin: {}, testMode: true });
  return r;
}
