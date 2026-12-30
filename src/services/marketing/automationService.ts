import { isSwitchedOff } from '../workspaceSwitch';
import crypto from 'crypto';
import mongoose from 'mongoose';
import MarketingAutomation, { IAutomationGraph, IMarketingAutomation } from '../../models/MarketingAutomation';
import MarketingAutomationRun, { IMarketingAutomationRun } from '../../models/MarketingAutomationRun';
import MarketingComment from '../../models/MarketingComment';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingContact from '../../models/MarketingContact';
import MarketingConversation from '../../models/MarketingConversation';
import MarketingWhatsAppTemplate from '../../models/MarketingWhatsAppTemplate';
import { createActivityNotification, getWorkspaceAdminIds } from '../notificationService';
import { AuditCtx, recordAudit, systemCtx } from './auditService';
import { adapterContext } from './connectionService';
import { ConsentLike, evaluateRecipient } from './consentRules';
import { ACTIONS, ConnectionInfo, RuntimeEvent, evaluateSafeguards, isSelfGeneratedEvent, matchesKeyword, renderTemplate, triggerEventKey, validateGraph, TRIGGERS } from './automationRules';
import { consentFor } from './audienceService';
import { fail, notFound } from './errors';
import { createLeadFromConversation, replyToComment, sendReply, updateConversation } from './inboxService';
import { effectiveCapabilities, getWhatsAppAdapter } from './providers/registry';
import { getSettings } from './settingsService';
import { int, isObject, str } from './validate';
import { logEvent } from './log';
import { InsufficientCreditsError, withCredits } from '../usageCreditService';

/**
 * Automation (handover §11). What keeps it from doing harm:
 *  - it executes the FROZEN published version, never the editable draft;
 *  - publishing needs a dry run of the CURRENT draft to have passed;
 *  - events we produced ourselves never trigger anything (loop prevention);
 *  - per-contact cooldown, per-contact daily cap, per-workflow hourly cap, and instant global/provider pauses;
 *  - one unique run per (workflow, event): a re-delivered webhook cannot run it twice;
 *  - a run cut off mid-way is marked FAILED, not re-run — an action may already have messaged someone.
 */
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const fp = (g: unknown) => crypto.createHash('sha256').update(JSON.stringify(g)).digest('hex').slice(0, 32);
const nameKey = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');

export async function connectionInfos(workspaceId: string): Promise<ConnectionInfo[]> {
  const [conns, settings] = await Promise.all([MarketingConnection.find({ workspaceId, status: { $ne: 'disconnected' } }), getSettings(workspaceId)]);
  return conns.map((c) => ({ id: String(c._id), provider: c.provider, status: c.status, capabilities: effectiveCapabilities({ provider: c.provider, scopes: c.scopes, status: c.status }, { pausedProviders: settings.pausedProviders }) }));
}

export async function loadAutomation(workspaceId: string, id: string): Promise<IMarketingAutomation> {
  if (!mongoose.isValidObjectId(id)) return notFound('Workflow');
  return (await MarketingAutomation.findOne({ _id: id, workspaceId, isDeleted: false })) ?? notFound('Workflow');
}

function parseSafeguards(raw: any, base: IMarketingAutomation['safeguards']) {
  if (!isObject(raw)) return base;
  return { cooldownSeconds: int(raw.cooldownSeconds ?? base.cooldownSeconds, 'safeguards.cooldownSeconds', { min: 0, max: 86_400 }), maxPerContactPerDay: int(raw.maxPerContactPerDay ?? base.maxPerContactPerDay, 'safeguards.maxPerContactPerDay', { min: 1, max: 50 }), maxRunsPerHour: int(raw.maxRunsPerHour ?? base.maxRunsPerHour, 'safeguards.maxRunsPerHour', { min: 1, max: 5000 }) };
}
const normGraph = (g: any): IAutomationGraph => ({ trigger: { type: String(g?.trigger?.type ?? ''), connectionId: g?.trigger?.connectionId ? String(g.trigger.connectionId) : null, config: isObject(g?.trigger?.config) ? g.trigger.config : {} }, conditions: (Array.isArray(g?.conditions) ? g.conditions : []).map((c: any) => ({ type: String(c?.type ?? ''), config: isObject(c?.config) ? c.config : {} })), actions: (Array.isArray(g?.actions) ? g.actions : []).map((a: any) => ({ type: String(a?.type ?? ''), config: isObject(a?.config) ? a.config : {} })) });

export async function saveAutomation(ctx: AuditCtx, id: string | null, raw: any): Promise<IMarketingAutomation> {
  if (!isObject(raw)) return fail('VALIDATION_ERROR', 'Send the workflow details.');
  const existing = id ? await loadAutomation(ctx.workspaceId, id) : null;
  if (existing && typeof raw.version === 'number' && raw.version !== existing.version) return fail('VERSION_CONFLICT', 'Someone else changed this workflow. Reload to see their changes.');
  const doc = existing ?? new MarketingAutomation({ workspaceId: ctx.workspaceId, createdBy: ctx.actor!.id });
  if (raw.name !== undefined || !existing) { doc.name = str(raw.name, 'name', { max: 160 }); doc.nameKey = nameKey(doc.name); }
  if (raw.graph !== undefined) { doc.graph = normGraph(raw.graph); doc.dryRunFingerprint = null; } // any change to the draft invalidates its dry run
  doc.safeguards = parseSafeguards(raw.safeguards, doc.safeguards ?? { cooldownSeconds: 300, maxPerContactPerDay: 3, maxRunsPerHour: 200 });
  doc.updatedBy = oid(ctx.actor!.id); doc.version = existing ? doc.version + 1 : 1;
  await doc.save();
  await recordAudit(ctx, existing ? 'automation.updated' : 'automation.created', 'automation', doc._id, { name: doc.name });
  return doc;
}

export interface SampleEvent { text?: string; authorName?: string; contactKey?: string }

/** Dry run: evaluate the draft against a sample event, perform NOTHING, and record what it would have done. */
export async function testAutomation(ctx: AuditCtx, id: string, sample: SampleEvent = {}) {
  const a = await loadAutomation(ctx.workspaceId, id);
  const v = validateGraph(a.graph, await connectionInfos(ctx.workspaceId));
  if (!v.ok) return fail('VALIDATION_ERROR', v.problems[0].message, { problems: v.problems });
  const run = await MarketingAutomationRun.create({ workspaceId: ctx.workspaceId, automationId: a._id, automationVersion: a.publishedVersion + 1, triggerEventKey: `dry:${crypto.randomUUID()}`, status: 'running', dryRun: true, context: { text: String(sample.text ?? '').slice(0, 500), authorName: String(sample.authorName ?? 'Sample Customer').slice(0, 80), contactKey: sample.contactKey ?? null }, startedAt: new Date() });
  const trig = a.graph.trigger; const kw: string[] = Array.isArray(trig.config?.keywords) ? trig.config.keywords : [];
  const triggerMatches = !kw.length || matchesKeyword(sample.text, kw);
  const steps: IMarketingAutomationRun['steps'] = [{ index: -1, type: `trigger:${trig.type}`, status: triggerMatches ? 'dry_run' : 'skipped', note: triggerMatches ? 'The sample would trigger this workflow.' : 'The sample text does not contain any of the keywords, so this would not trigger.' }];
  if (triggerMatches) a.graph.actions.forEach((act, i) => steps.push({ index: i, type: act.type, status: 'dry_run', note: `Would: ${ACTIONS[act.type]?.label ?? act.type}${ACTIONS[act.type]?.externallyVisible ? ' (visible to the customer)' : ''}` }));
  run.steps = steps as any; run.status = 'dry_run'; run.finishedAt = new Date(); await run.save();
  if (triggerMatches) { a.dryRunFingerprint = fp(a.graph); await a.save(); }
  return { run: publicRun(run), publishable: triggerMatches };
}

export async function publishAutomation(ctx: AuditCtx, id: string) {
  const a = await loadAutomation(ctx.workspaceId, id);
  const v = validateGraph(a.graph, await connectionInfos(ctx.workspaceId));
  if (!v.ok) return fail('VALIDATION_ERROR', v.problems[0].message, { problems: v.problems });
  if (a.dryRunFingerprint !== fp(a.graph)) return fail('INVALID_STATE', 'Test this workflow with a sample first. Publishing needs a passing test of exactly what you are about to publish.');
  const version = a.publishedVersion + 1;
  a.versions.push({ version, graph: JSON.parse(JSON.stringify(a.graph)), publishedBy: oid(ctx.actor!.id), publishedAt: new Date() } as any);
  if (a.versions.length > 20) a.versions.splice(0, a.versions.length - 20);
  a.publishedVersion = version; a.status = 'published'; a.pausedReason = null; a.version += 1;
  await a.save();
  await recordAudit(ctx, 'automation.published', 'automation', a._id, { version, name: a.name, trigger: a.graph.trigger.type, actions: a.graph.actions.map((x) => x.type) });
  return a;
}
export async function setAutomationState(ctx: AuditCtx, id: string, to: 'paused' | 'resume') {
  const a = await loadAutomation(ctx.workspaceId, id);
  if (to === 'paused') { if (a.status !== 'published') return fail('INVALID_STATE', 'Only a live workflow can be paused.'); a.status = 'paused'; a.pausedReason = 'Paused by a person.'; }
  else {
    if (a.status !== 'paused' && a.status !== 'needs_review') return fail('INVALID_STATE', 'Only a paused workflow can be resumed.');
    if (!a.publishedVersion) return fail('INVALID_STATE', 'Publish it first.');
    const frozen = a.versions.find((x) => x.version === a.publishedVersion);
    const v = validateGraph(frozen?.graph, await connectionInfos(ctx.workspaceId)); // its account may have lost access since
    if (!v.ok) return fail('VALIDATION_ERROR', v.problems[0].message, { problems: v.problems });
    a.status = 'published'; a.pausedReason = null;
  }
  a.version += 1; await a.save();
  await recordAudit(ctx, `automation.${to === 'paused' ? 'paused' : 'resumed'}`, 'automation', a._id, { name: a.name });
  return a;
}
export async function deleteAutomation(ctx: AuditCtx, id: string): Promise<void> {
  const a = await loadAutomation(ctx.workspaceId, id);
  if (a.status === 'published') return fail('INVALID_STATE', 'Pause the workflow before deleting it.');
  a.isDeleted = true; await a.save();
  await recordAudit(ctx, 'automation.deleted', 'automation', a._id, { name: a.name });
}

// ── Events in ───────────────────────────────────────────────────────────────
export interface AutomationEvent extends RuntimeEvent {
  kind: 'comment' | 'message' | 'new_conversation' | 'wa_reply' | 'post_failed';
  connectionId?: string | null;
  authorName?: string;
  /** What identifies the person across runs (phone for WhatsApp, else the platform user id). */
  contactKey?: string | null;
  commentId?: string | null;
  conversationId?: string | null;
  providerPostId?: string | null;
  postTitle?: string;
}
const TRIGGER_FOR_KIND: Record<AutomationEvent['kind'], string[]> = { comment: ['comment_contains_keyword'], message: ['inbound_message_keyword'], new_conversation: ['new_conversation'], wa_reply: ['whatsapp_reply_received'], post_failed: ['post_failed'] };

/** Queue a run for every live workflow this event triggers. Never throws into the caller's pipeline. */
export async function enqueueEvent(workspaceId: string, ev: AutomationEvent): Promise<number> {
  try {
    if (isSelfGeneratedEvent(ev)) return 0; // loop prevention
    const live = await MarketingAutomation.find({ workspaceId, status: 'published', isDeleted: false });
    let n = 0;
    for (const a of live) {
      const frozen = a.versions.find((v) => v.version === a.publishedVersion);
      const trig = frozen?.graph.trigger;
      if (!trig || !TRIGGER_FOR_KIND[ev.kind].includes(trig.type)) continue;
      if (trig.connectionId && ev.connectionId && trig.connectionId !== ev.connectionId) continue;
      const kw: string[] = Array.isArray(trig.config?.keywords) ? trig.config.keywords : [];
      if ((trig.type === 'comment_contains_keyword' || trig.type === 'inbound_message_keyword') && !matchesKeyword(ev.text, kw)) continue;
      if (trig.type === 'comment_contains_keyword' && trig.config?.postId && String(trig.config.postId) !== String(ev.providerPostId ?? '')) continue;
      try {
        await MarketingAutomationRun.create({ workspaceId, automationId: a._id, automationVersion: a.publishedVersion, triggerEventKey: triggerEventKey(ev.provider, `${ev.kind}:${ev.eventId}`), status: 'queued', dryRun: false, context: { postTitle: String((ev as any).postTitle ?? '').slice(0, 120), kind: ev.kind, provider: ev.provider, connectionId: ev.connectionId ?? null, text: String(ev.text ?? '').slice(0, 500), authorName: String(ev.authorName ?? '').slice(0, 80), contactKey: ev.contactKey ?? null, commentId: ev.commentId ?? null, conversationId: ev.conversationId ?? null, accountId: ev.providerAccountId } });
        n++;
      } catch (e: any) { if (e?.code !== 11000) throw e; /* the same event already queued this workflow */ }
    }
    return n;
  } catch (e: any) { console.error('[marketing/automation] enqueue failed', String(e?.message).slice(0, 200)); return 0; }
}

// ── Running ─────────────────────────────────────────────────────────────────
async function evalCondition(ws: string, c: { type: string; config: Record<string, any> }, x: Record<string, any>): Promise<boolean> {
  switch (c.type) {
    case 'contact_has_tag': { if (!x.contactKey) return false; const ct = await MarketingContact.findOne({ workspaceId: ws, phoneKey: x.contactKey }).select('tags').lean(); return !!ct?.tags?.includes(String(c.config.tag)); }
    case 'consent_opted_in': { if (!x.contactKey) return false; const k = (await consentFor(ws, [x.contactKey])).get(x.contactKey); return k?.status === 'opted_in'; }
    case 'text_matches': return String(x.text ?? '').toLowerCase().includes(String(c.config.pattern ?? '').toLowerCase()); // substring, deliberately NOT a regex: a user-supplied regex is a ReDoS risk
    case 'not_already_replied': {
      if (x.commentId) { const cm = await MarketingComment.findOne({ workspaceId: ws, _id: x.commentId }).select('replies').lean(); return !cm?.replies?.length; }
      if (x.conversationId) { const cv = await MarketingConversation.findOne({ workspaceId: ws, _id: x.conversationId }).select('lastMessageDirection').lean(); return cv?.lastMessageDirection !== 'out'; }
      return true;
    }
    default: return false;
  }
}

async function runAction(ws: string, a: { type: string; config: Record<string, any> }, x: Record<string, any>): Promise<string> {
  const ctx = systemCtx(ws);
  const vars = { author_name: x.authorName, first_name: String(x.authorName ?? '').split(/\s+/)[0], account_name: '', post_title: x.postTitle };
  switch (a.type) {
    case 'reply_to_comment': {
      if (!x.commentId) return fail('VALIDATION_ERROR', 'No comment to reply to.');
      await replyToComment(ctx, x.commentId, renderTemplate(String(a.config.text), vars), { origin: 'automation' }); return 'Replied to the comment';
    }
    case 'send_reply': {
      if (!x.conversationId) return fail('VALIDATION_ERROR', 'There is no conversation to reply in.');
      await sendReply(ctx, x.conversationId, { text: renderTemplate(String(a.config.text), vars) }, { origin: 'automation' }); return 'Sent a reply';
    }
    case 'send_whatsapp_template': {
      if (!x.contactKey) return fail('CONSENT_REQUIRED', 'No phone number for this person.');
      const tpl = await MarketingWhatsAppTemplate.findOne({ _id: a.config.templateId, workspaceId: ws, connectionId: a.config.connectionId });
      if (!tpl || tpl.status !== 'APPROVED') return fail('TEMPLATE_NOT_APPROVED', 'That template is not approved.');
      const consent = (await consentFor(ws, [x.contactKey])).get(x.contactKey);
      const v = evaluateRecipient(x.contactKey, consent as ConsentLike | undefined, { category: tpl.category as any, frequencyCapEnabled: false, maxPromotional: 0, windowDays: 0, recentPromotions: new Map() });
      if (!v.eligible) return fail(v.reason === 'opted_out' ? 'RECIPIENT_OPTED_OUT' : 'CONSENT_REQUIRED', 'This person has not agreed to receive that message.');
      const c = await adapterContext(ws, a.config.connectionId, { need: 'send_template' });
      const need = [...new Set(tpl.variables.map((q) => String(q.index)))].sort((p, q) => Number(p) - Number(q));
      const values = isObject(a.config.values) ? a.config.values : {};
      try {
        await withCredits(ws, 'whatsappCredits', 1, () => getWhatsAppAdapter(c.connection.sandbox).sendTemplate(c.ctx, { to: x.contactKey, name: tpl.name, language: tpl.language, bodyParams: need.map((n) => renderTemplate(String(values[n] ?? ''), vars) || vars.first_name || '-') }), { reference: 'wa:automation', description: 'WhatsApp automation message' });
      } catch (e) {
        if (e instanceof InsufficientCreditsError) return fail('INSUFFICIENT_CREDITS', e.message);
        throw e;
      }
      return 'Sent a WhatsApp template';
    }
    case 'add_tag': {
      const tag = String(a.config.tag).slice(0, 40);
      if (x.conversationId) await MarketingConversation.updateOne({ _id: x.conversationId, workspaceId: ws }, { $addToSet: { labels: tag } });
      if (x.contactKey) await MarketingContact.updateOne({ workspaceId: ws, phoneKey: x.contactKey }, { $addToSet: { tags: tag } });
      return `Added tag "${tag}"`;
    }
    case 'assign_conversation': { if (!x.conversationId) return fail('VALIDATION_ERROR', 'There is no conversation.'); await updateConversation(ctx, x.conversationId, { assigneeId: a.config.assigneeId }); return 'Assigned the conversation'; }
    case 'create_lead': { if (!x.conversationId) return fail('VALIDATION_ERROR', 'There is no conversation.'); const r = await createLeadFromConversation({ ...ctx, actor: { id: ws, model: 'User', isOwner: true } }, x.conversationId); return r.created ? 'Created a CRM lead' : 'Linked to an existing CRM lead'; }
    case 'notify_team': {
      const admins = await getWorkspaceAdminIds(ws);
      // The owner is always told — a workspace with no Admin-role members must not silently notify nobody.
      await createActivityNotification({ workspaceId: ws, actorId: null, baseRecipientIds: [ws, ...admins], event: 'marketing_automation_notice', title: 'Marketing automation', message: renderTemplate(String(a.config.message), vars).slice(0, 300), link: '/dashboard/marketing/automation' }); return 'Notified the team';
    }
    default: return fail('UNSUPPORTED_CAPABILITY', 'Unknown action.');
  }
}

export async function executeRun(run: IMarketingAutomationRun): Promise<'succeeded' | 'failed' | 'skipped'> {
  const ws = String(run.workspaceId);
  const a = await MarketingAutomation.findOne({ _id: run.automationId, workspaceId: ws, isDeleted: false });
  const finish = async (status: 'succeeded' | 'failed' | 'skipped', extra: Record<string, any> = {}) => {
    await MarketingAutomationRun.updateOne({ _id: run._id }, { $set: { status, finishedAt: new Date(), leaseUntil: null, ...extra } });
    if (a && status !== 'skipped') await MarketingAutomation.updateOne({ _id: a._id }, { $inc: { 'stats.runs': 1, [`stats.${status}`]: 1 }, $set: { 'stats.lastRunAt': new Date() } });
    return status;
  };
  if (await isSwitchedOff(ws, 'marketing.grow.automation')) return finish('skipped', { skipReason: 'module_switched_off' });
  if (!a || a.status !== 'published') return finish('skipped', { skipReason: 'workflow_not_active' });
  const frozen = a.versions.find((v) => v.version === run.automationVersion);
  if (!frozen) return finish('skipped', { skipReason: 'version_missing' });
  const x = run.context as Record<string, any>;
  const settings = await getSettings(ws);
  const hourAgo = new Date(Date.now() - 3_600_000); const dayAgo = new Date(Date.now() - 86_400_000);
  const base: Record<string, any> = { workspaceId: ws, automationId: a._id, dryRun: false, _id: { $ne: run._id }, status: { $in: ['running', 'succeeded', 'failed'] } };
  const [lastForContact, dayCount, hourCount] = await Promise.all([
    x.contactKey ? MarketingAutomationRun.findOne({ ...base, 'context.contactKey': x.contactKey }).sort({ createdAt: -1 }).select('createdAt').lean() : null,
    x.contactKey ? MarketingAutomationRun.countDocuments({ ...base, 'context.contactKey': x.contactKey, createdAt: { $gte: dayAgo } }) : 0,
    MarketingAutomationRun.countDocuments({ ...base, createdAt: { $gte: hourAgo } }),
  ]);
  const verdict = evaluateSafeguards({ globalPause: settings.automation.globalPause, providerPaused: settings.pausedProviders.includes(String(x.provider)), safeguards: a.safeguards, lastRunForContactAt: (lastForContact as any)?.createdAt ?? null, runsForContactLast24h: dayCount, runsLastHour: hourCount });
  if (!verdict.allowed) return finish('skipped', { skipReason: verdict.reason });
  for (const c of frozen.graph.conditions) if (!(await evalCondition(ws, c, x))) return finish('skipped', { skipReason: `condition:${c.type}` });

  const steps: IMarketingAutomationRun['steps'] = [];
  for (let i = 0; i < frozen.graph.actions.length; i++) {
    const act = frozen.graph.actions[i]; const startedAt = new Date();
    try { const note = await runAction(ws, act, x); steps.push({ index: i, type: act.type, status: 'ok', startedAt, finishedAt: new Date(), note }); }
    catch (e: any) {
      steps.push({ index: i, type: act.type, status: 'failed', startedAt, finishedAt: new Date(), errorCode: e?.code ?? 'INTERNAL_ERROR', note: String(e?.message ?? '').slice(0, 200) });
      // Visible actions are never retried automatically: a retry could message the same person twice.
      return finish('failed', { steps, errorCode: e?.code ?? 'INTERNAL_ERROR' });
    }
    await MarketingAutomationRun.updateOne({ _id: run._id }, { $set: { steps } });
  }
  return finish('succeeded', { steps });
}

export async function processRuns(limit = 20): Promise<number> {
  let n = 0;
  while (n < limit) {
    const now = new Date();
    const run = await MarketingAutomationRun.findOneAndUpdate({ $or: [{ status: 'queued' }, { status: 'running', leaseUntil: { $lte: now } }] }, { $set: { status: 'running', leaseUntil: new Date(now.getTime() + 2 * 60_000), startedAt: now }, $inc: { attempts: 1 } }, { sort: { createdAt: 1 }, returnDocument: 'after' });
    if (!run) break;
    n++;
    if (run.attempts > 1) { // interrupted before: an action may already have reached a customer — do NOT run it again
      await MarketingAutomationRun.updateOne({ _id: run._id }, { $set: { status: 'failed', errorCode: 'INTERRUPTED', finishedAt: new Date(), leaseUntil: null } });
      continue;
    }
    try { await executeRun(run); }
    catch (e: any) { logEvent('error', 'automation.run_crashed', { runId: String(run._id), workspaceId: String(run.workspaceId), error: String(e?.message) }); await MarketingAutomationRun.updateOne({ _id: run._id }, { $set: { status: 'failed', errorCode: 'INTERNAL_ERROR', finishedAt: new Date(), leaseUntil: null } }); }
  }
  return n;
}

export const publicRun = (r: IMarketingAutomationRun) => ({ id: String(r._id), automationVersion: r.automationVersion, status: r.status, dryRun: r.dryRun, skipReason: r.skipReason ?? null, errorCode: r.errorCode ?? null, steps: r.steps, startedAt: r.startedAt ?? null, finishedAt: r.finishedAt ?? null, createdAt: r.createdAt });
export const publicAutomation = (a: IMarketingAutomation) => ({
  id: String(a._id), name: a.name, status: a.status, graph: a.graph, publishedVersion: a.publishedVersion, safeguards: a.safeguards, stats: a.stats, pausedReason: a.pausedReason ?? null, version: a.version,
  publishable: a.dryRunFingerprint === fp(a.graph), hasUnpublishedChanges: a.publishedVersion > 0 && fp(a.versions.find((v) => v.version === a.publishedVersion)?.graph) !== fp(a.graph), updatedAt: a.updatedAt,
});
export const triggerCatalog = () => ({ triggers: Object.entries(TRIGGERS).map(([key, t]) => ({ key, ...t })), actions: Object.entries(ACTIONS).map(([key, v]) => ({ key, ...v })) });
