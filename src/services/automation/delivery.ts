/**
 * The ONLY place the automation module actually messages a person.
 *
 * Guarantees (each one tested):
 *  - Idempotent: every send has a `dedupeKey`; the AutomationCommLog row for it is unique, so a retried step, a
 *    redelivered event or a double click cannot send twice.
 *  - Consent: email → not on the suppression list (+ optional explicit opt-in); WhatsApp → Marketing's consent store
 *    is read for EVERY send (opted-in, scope covers the template, not opted-out). A contact is never consent.
 *  - No unresolved {{tokens}} ever leave: a missing value with no fallback skips the send and says why.
 *  - WhatsApp: the row is written `sending` BEFORE the provider call. If the process dies in between, a retry finds
 *    it and reports `uncertain` instead of sending again.
 */
import { publicApiUrl } from '../../config/publicUrls';
import mongoose from 'mongoose';
import sanitizeHtml from 'sanitize-html';
import AutomationCommLog, { IAutomationCommLog } from '../../models/AutomationCommLog';
import AutomationSuppression from '../../models/AutomationSuppression';
import { liveSuppression } from '../suppressionRules';
import AutomationTemplate, { IAutomationTemplate } from '../../models/AutomationTemplate';
import MarketingWhatsAppTemplate from '../../models/MarketingWhatsAppTemplate';
import MarketingUsage from '../../models/MarketingUsage';
import { automationSenderInfo, queueAutomationEmail } from '../emailNotificationService';
import { paragraphs, renderEmailLayout } from '../emailLayout';
import { consentFor } from '../marketing/audienceService';
import { adapterContext } from '../marketing/connectionService';
import { ConsentLike, TemplateCategory, evaluateRecipient, maskPhone } from '../marketing/consentRules';
import { MarketingError } from '../marketing/errors';
import { getWhatsAppAdapter } from '../marketing/providers/registry';
import { ProviderHttpError } from '../marketing/providers/types';
import { classifyProviderFailure } from '../marketing/retryRules';
import { monthKey } from '../marketing/aiSafety';
import { InsufficientCreditsError, withCredits } from '../usageCreditService';
import { RecordCtx } from './context';
import { EMAIL_RE, escapeHtml, renderVariables, signUnsub } from './rules';

export type DeliveryStatus = 'sent' | 'skipped' | 'failed' | 'uncertain';
export interface DeliveryOutcome { status: DeliveryStatus; reason?: string; message?: string; retryable?: boolean; logId?: string; duplicate?: boolean }

export interface Origin { executionId?: string | null; workflowId?: string | null; workflowName?: string | null; stepId?: string | null; campaignId?: string | null; campaignName?: string | null }
export interface SendRequest { rec: RecordCtx; template: IAutomationTemplate; dedupeKey: string; origin: Origin; requireOptIn?: boolean; testMode?: boolean }

export const dailyCap = (): number => { const n = Number(process.env.AUTOMATION_MAX_PER_LEAD_PER_DAY); return Number.isInteger(n) && n > 0 ? n : 5; };

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const secret = (): string => String(process.env.JWT_SECRET || 'dev-secret');
export const apiBase = (): string => publicApiUrl();

// ── Email content ───────────────────────────────────────────────────────────
const SAFE_HTML = {
  allowedTags: ['p', 'br', 'b', 'strong', 'i', 'em', 'u', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'hr', 'span', 'div', 'img', 'table', 'thead', 'tbody', 'tr', 'td', 'th'],
  allowedAttributes: { a: ['href', 'target', 'rel', 'style'], img: ['src', 'alt', 'width', 'height', 'style'], '*': ['style'] } as Record<string, string[]>,
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedStyles: { '*': { color: [/^#[0-9a-f]{3,8}$|^[a-z]+$/i], 'font-size': [/^\d+(px|em|rem|%)$/], 'text-align': [/^(left|right|center)$/], 'font-weight': [/^\w+$/], 'text-decoration': [/^[\w\s]+$/] } },
  transformTags: { a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' }) },
};
export const sanitizeEmailHtml = (html: string): string => sanitizeHtml(String(html ?? ''), SAFE_HTML as any);
const htmlToText = (h: string): string => sanitizeHtml(h.replace(/<\/(p|div|h\d|li|tr)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n'), { allowedTags: [], allowedAttributes: {} }).replace(/\n{3,}/g, '\n\n').trim();

export interface BuiltEmail { subject: string; html: string; text: string; missing: string[] }
/** Render an email template for one record. `missing` non-empty ⇒ must not be sent. */
export async function buildEmail(workspaceId: string, tpl: Pick<IAutomationTemplate, 'subject' | 'preheader' | 'body' | 'bodyFormat'>, vars: Record<string, string>, opts: { unsubscribeUrl?: string | null; reason?: string } = {}): Promise<BuiltEmail> {
  const sender = await automationSenderInfo(workspaceId);
  const subj = renderVariables(String(tpl.subject || ''), vars);
  const pre = renderVariables(String(tpl.preheader || ''), vars);
  let bodyHtml: string; const missing = new Set([...subj.missing, ...pre.missing]);
  if (tpl.bodyFormat === 'html') {
    const r = renderVariables(String(tpl.body || ''), vars, escapeHtml);
    r.missing.forEach((m) => missing.add(m));
    bodyHtml = sanitizeEmailHtml(r.text);
  } else {
    const r = renderVariables(String(tpl.body || ''), vars);
    r.missing.forEach((m) => missing.add(m));
    bodyHtml = paragraphs(r.text);
  }
  const html = renderEmailLayout({
    brandName: sender?.brandName || 'Cubigent', bodyHtml, signOff: '', external: true, preheader: pre.text || undefined,
    title: subj.text, unsubscribeUrl: opts.unsubscribeUrl ?? null,
    reason: opts.reason ?? `You're receiving this email because you're in ${sender?.brandName || 'our'} contacts.`,
  });
  return { subject: subj.text.replace(/[\r\n]+/g, ' ').trim(), html, text: htmlToText(bodyHtml), missing: [...missing] };
}

export const unsubscribeUrlFor = (workspaceId: string, email: string, leadId?: string | null): string =>
  `${apiBase()}/api/public/automation/unsubscribe?t=${encodeURIComponent(signUnsub({ w: workspaceId, e: email.toLowerCase(), l: leadId ?? null }, secret()))}`;

// ── Log handling ────────────────────────────────────────────────────────────
type Acquired = { log: IAutomationCommLog } | { done: DeliveryOutcome };

async function acquireLog(req: SendRequest, channel: 'email' | 'whatsapp', recipient: string | null): Promise<Acquired> {
  const { rec, template, origin } = req;
  const base = {
    workspaceId: rec.workspaceId, leadId: rec.leadId ? oid(rec.leadId) : null, dealId: rec.dealId ? oid(rec.dealId) : null, recordName: rec.name,
    executionId: origin.executionId ? oid(origin.executionId) : null, workflowId: origin.workflowId ? oid(origin.workflowId) : null, workflowName: origin.workflowName ?? null,
    campaignId: origin.campaignId ? oid(origin.campaignId) : null, campaignName: origin.campaignName ?? null, stepId: origin.stepId ?? null,
    channel, direction: 'out' as const, templateId: template._id, templateName: template.name, recipient, status: 'queued' as const, dedupeKey: req.dedupeKey,
    subject: channel === 'email' ? template.subject || null : null, scheduledAt: new Date(),
  };
  try { return { log: await AutomationCommLog.create(base) }; } catch (e: any) { if (e?.code !== 11000) throw e; }

  const ex = await AutomationCommLog.findOne({ dedupeKey: req.dedupeKey });
  if (!ex) return { done: { status: 'failed', reason: 'log_race', retryable: true } };
  const id = String(ex._id);
  if (['sent', 'delivered', 'read', 'replied'].includes(ex.status) || (channel === 'email' && ex.emailOutboxId)) return { done: { status: 'sent', duplicate: true, logId: id } };
  if (ex.status === 'skipped') return { done: { status: 'skipped', reason: ex.skipReason || 'skipped', duplicate: true, logId: id } };
  if (ex.status === 'sending' || ex.status === 'uncertain') return { done: { status: 'uncertain', reason: 'may_have_been_sent', message: 'This message may already have reached the contact, so it was not sent again.', logId: id } };
  if (ex.status === 'failed' && !String(ex.errorCode || '').startsWith('RETRY')) return { done: { status: 'failed', reason: ex.errorCode || 'failed', message: ex.errorMessage || undefined, duplicate: true, logId: id } };
  // queued (died before the provider call) or a retryable failure → take it over and try again
  await AutomationCommLog.updateOne({ _id: ex._id }, { $set: { status: 'queued', errorCode: null, errorMessage: null }, $inc: { retryCount: 1 } });
  ex.status = 'queued';
  return { log: ex };
}

async function finish(log: IAutomationCommLog, set: Partial<IAutomationCommLog> & Record<string, any>, out: DeliveryOutcome): Promise<DeliveryOutcome> {
  await AutomationCommLog.updateOne({ _id: log._id }, { $set: set });
  return { ...out, logId: String(log._id) };
}
const skip = (log: IAutomationCommLog, reason: string, message: string) => finish(log, { status: 'skipped', skipReason: reason, errorMessage: message.slice(0, 300) }, { status: 'skipped', reason, message });

async function overDailyCap(req: SendRequest, channel: 'email' | 'whatsapp'): Promise<boolean> {
  const f: any = { workspaceId: req.rec.workspaceId, channel, direction: 'out', status: { $nin: ['skipped', 'failed'] }, createdAt: { $gte: new Date(Date.now() - 86_400_000) }, dedupeKey: { $ne: req.dedupeKey } };
  if (req.rec.leadId) f.leadId = oid(req.rec.leadId); else f.dealId = oid(req.rec.dealId);
  return (await AutomationCommLog.countDocuments(f)) >= dailyCap();
}

/** optOutOnly ignores the temporary undeliverable block, which says nothing about what the person wants. */
export async function isEmailSuppressed(workspaceId: string, email: string, { optOutOnly = false } = {}): Promise<boolean> {
  return !!(await AutomationSuppression.exists({
    workspaceId, channel: 'email', address: email.toLowerCase(), ...liveSuppression(), ...(optOutOnly ? { reason: { $ne: 'validation' } } : {}),
  }));
}

// ── Email ───────────────────────────────────────────────────────────────────
export async function sendEmail(req: SendRequest): Promise<DeliveryOutcome> {
  const { rec, template } = req;
  const acq = await acquireLog(req, 'email', rec.email);
  if ('done' in acq) return acq.done;
  const log = acq.log;
  try {
    if (!rec.email || !EMAIL_RE.test(rec.email)) return await skip(log, 'no_email', 'This contact has no valid email address.');
    if (await isEmailSuppressed(rec.workspaceId, rec.email)) return await skip(log, 'suppressed', 'This address unsubscribed, bounced earlier or looks undeliverable.');
    if (req.requireOptIn && rec.doc?.commPrefs?.emailOptIn !== true) return await skip(log, 'no_opt_in', 'This contact has not opted in to email.');
    if (!req.testMode && await overDailyCap(req, 'email')) return await skip(log, 'frequency_cap', `Already ${dailyCap()} emails sent to this contact in the last 24 hours.`);

    const unsubscribeUrl = unsubscribeUrlFor(rec.workspaceId, rec.email, rec.leadId);
    const built = await buildEmail(rec.workspaceId, template, rec.vars, { unsubscribeUrl });
    if (built.missing.length) return await skip(log, `missing_variable:${built.missing.join(',')}`, `No value for ${built.missing.map((m) => `{{${m}}}`).join(', ')} and no fallback, so the email was not sent.`);

    const r = await queueAutomationEmail({ workspaceId: rec.workspaceId, dedupeKey: `auto:${req.dedupeKey}`, toEmail: rec.email, toName: rec.name, subject: built.subject, html: built.html, text: built.text, unsubscribeUrl, module: rec.type, entityId: rec.id, event: 'automation-message' });
    if (r.status === 'disabled') return await skip(log, 'email_notifications_off', 'Automation emails are switched off in Notification settings.');
    if (r.status === 'skipped') return await skip(log, r.reason, 'The email address was rejected.');
    if (r.status === 'blocked') return await finish(log, { status: 'failed', errorCode: 'INSUFFICIENT_CREDITS', errorMessage: 'No email credits left.' }, { status: 'failed', reason: 'INSUFFICIENT_CREDITS', message: 'No email credits left. Buy credits to continue sending.' });
    return await finish(log, { status: 'queued', emailOutboxId: (r as any).outboxId, subject: built.subject, preview: built.text.slice(0, 300) }, { status: 'sent' });
  } catch (e: any) {
    return await finish(log, { status: 'failed', errorCode: 'RETRY_INTERNAL', errorMessage: String(e?.message || e).slice(0, 300) }, { status: 'failed', reason: 'internal', message: 'Could not queue the email.', retryable: true });
  }
}

// ── WhatsApp ────────────────────────────────────────────────────────────────
export interface WaReady { tpl: any; connectionId: string; bodyParams: string[]; headerParams: string[] }
/** Resolve the approved template, its connection and the variable values for one record (throws nothing; returns a reason instead). */
export async function resolveWhatsApp(template: IAutomationTemplate, vars: Record<string, string>): Promise<{ ok: true; ready: WaReady } | { ok: false; reason: string; message: string }> {
  const tpl: any = template.waTemplateId ? await MarketingWhatsAppTemplate.findOne({ _id: template.waTemplateId, workspaceId: template.workspaceId }).lean() : null;
  if (!tpl) return { ok: false, reason: 'template_missing', message: 'The WhatsApp template was removed from Marketing → WhatsApp.' };
  if (tpl.status !== 'APPROVED') return { ok: false, reason: 'template_not_approved', message: `The WhatsApp template is ${String(tpl.status).toLowerCase().replace('_', ' ')}; only approved templates can be sent.` };
  const map = Array.isArray(template.variableMap) ? template.variableMap : [];
  const missing: string[] = []; const body: Array<[number, string]> = []; const header: Array<[number, string]> = [];
  for (const v of (tpl.variables || []) as Array<{ component: string; index: number }>) {
    const m = map.find((x) => Number(x.index) === Number(v.index) && (!x.component || x.component === v.component)) || map.find((x) => Number(x.index) === Number(v.index));
    if (!m) { missing.push(`{{${v.index}}}`); continue; }
    const val = m.source === 'static' ? String(m.value ?? '') : renderVariables(`{{${m.value}}}`, vars).text;
    if (!val.trim()) { missing.push(m.source === 'static' ? `{{${v.index}}}` : `{{${m.value}}}`); continue; }
    (v.component === 'HEADER' ? header : body).push([v.index, val.slice(0, 1000)]);
  }
  if (missing.length) return { ok: false, reason: `missing_variable:${missing.join(',')}`, message: `No value for ${missing.join(', ')}, so the WhatsApp message was not sent.` };
  const sorted = (a: Array<[number, string]>) => a.sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  return { ok: true, ready: { tpl, connectionId: String(template.waConnectionId || tpl.connectionId), bodyParams: sorted(body), headerParams: sorted(header) } };
}

export async function sendWhatsApp(req: SendRequest): Promise<DeliveryOutcome> {
  const { rec, template } = req;
  const acq = await acquireLog(req, 'whatsapp', rec.phoneKey);
  if ('done' in acq) return acq.done;
  const log = acq.log;
  try {
    if (!rec.phoneKey) return await skip(log, 'no_phone', 'This contact has no valid WhatsApp-capable phone number (with country).');
    const r = await resolveWhatsApp(template, rec.vars);
    if (!r.ok) return await skip(log, r.reason, r.message);
    const { tpl, connectionId, bodyParams, headerParams } = r.ready;

    const consent = (await consentFor(rec.workspaceId, [rec.phoneKey])).get(rec.phoneKey);
    const verdict = evaluateRecipient(rec.phoneKey, consent as ConsentLike | undefined, { category: tpl.category as TemplateCategory, frequencyCapEnabled: false, maxPromotional: 0, windowDays: 0, recentPromotions: new Map() });
    if (!verdict.eligible) {
      const why: Record<string, string> = { no_consent: 'No recorded WhatsApp opt-in for this number.', opted_out: 'This number opted out of WhatsApp.', scope_mismatch: 'This number has not opted in to marketing messages.', invalid_number: 'Not a valid number.', frequency_cap: 'Frequency cap reached.', duplicate: 'Duplicate.' };
      return await skip(log, verdict.reason, why[verdict.reason] || verdict.reason);
    }
    if (!req.testMode && await overDailyCap(req, 'whatsapp')) return await skip(log, 'frequency_cap', `Already ${dailyCap()} WhatsApp messages sent to this contact in the last 24 hours.`);

    // Written BEFORE the provider call — see the header comment.
    await AutomationCommLog.updateOne({ _id: log._id }, { $set: { status: 'sending' } });
    try {
      const c = await adapterContext(rec.workspaceId, connectionId, { need: 'send_template' });
      const sent = await withCredits(rec.workspaceId, 'whatsappCredits', 1, () => getWhatsAppAdapter(c.connection.sandbox).sendTemplate(c.ctx, { to: rec.phoneKey!, name: tpl.name, language: tpl.language, bodyParams, ...(headerParams.length ? { headerParams } : {}) }), { reference: `auto:${req.dedupeKey}`, description: 'CRM automation WhatsApp message' });
      await MarketingUsage.updateOne({ workspaceId: rec.workspaceId, feature: 'whatsapp', periodKey: monthKey() }, { $inc: { count: 1 } }, { upsert: true });
      return await finish(log, { status: 'sent', sentAt: new Date(), providerMessageId: sent.providerMessageId, preview: `Template "${tpl.name}" to ${maskPhone(rec.phoneKey)}` }, { status: 'sent' });
    } catch (e: any) {
      if (e instanceof InsufficientCreditsError) return await finish(log, { status: 'failed', errorCode: 'INSUFFICIENT_CREDITS', errorMessage: 'No WhatsApp credits left.' }, { status: 'failed', reason: 'INSUFFICIENT_CREDITS', message: 'No WhatsApp credits left.' });
      if (e instanceof MarketingError) return await finish(log, { status: 'failed', errorCode: String(e.code || 'WHATSAPP_UNAVAILABLE'), errorMessage: e.message }, { status: 'failed', reason: String(e.code), message: e.message });
      if (e instanceof ProviderHttpError) {
        const k = classifyProviderFailure({ ...e.failure, idempotentCall: false });
        if (k.failureClass === 'uncertain') return await finish(log, { status: 'uncertain', errorCode: 'UNCERTAIN', errorMessage: k.safeMessage }, { status: 'uncertain', reason: 'uncertain', message: k.safeMessage });
        if (k.retryable) return await finish(log, { status: 'failed', errorCode: `RETRY_${k.failureClass}`, errorMessage: k.safeMessage }, { status: 'failed', reason: k.errorCode, message: k.safeMessage, retryable: true });
        return await finish(log, { status: 'failed', errorCode: String(k.errorCode), errorMessage: k.safeMessage }, { status: 'failed', reason: String(k.errorCode), message: k.safeMessage });
      }
      // Anything else after `sending` was written: we cannot tell whether the provider got it.
      return await finish(log, { status: 'uncertain', errorCode: 'UNCERTAIN', errorMessage: 'The send was interrupted; it may or may not have been delivered.' }, { status: 'uncertain', reason: 'uncertain', message: 'The send was interrupted; it may or may not have been delivered.' });
    }
  } catch (e: any) {
    return await finish(log, { status: 'failed', errorCode: 'RETRY_INTERNAL', errorMessage: String(e?.message || e).slice(0, 300) }, { status: 'failed', reason: 'internal', message: 'Could not prepare the WhatsApp message.', retryable: true });
  }
}

export const sendVia = (channel: 'email' | 'whatsapp', req: SendRequest): Promise<DeliveryOutcome> => (channel === 'email' ? sendEmail(req) : sendWhatsApp(req));

/** A template's usage counter (for the Templates screen). Best-effort. */
export const bumpTemplateUsage = (id: unknown): void => { AutomationTemplate.updateOne({ _id: id as any }, { $inc: { usageCount: 1 } }).catch(() => undefined); };
