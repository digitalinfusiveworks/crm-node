import mongoose from 'mongoose';
import AutomationTemplate from '../../models/AutomationTemplate';
import AutomationWorkflow, { IAutomationWorkflow, IWorkflowDefinition } from '../../models/AutomationWorkflow';
import AutomationWorkflowVersion from '../../models/AutomationWorkflowVersion';
import TeamMember from '../../models/TeamMember';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingWhatsAppTemplate from '../../models/MarketingWhatsAppTemplate';
import { LEAD_STATUS_OPTIONS } from '../../constants/leadOptions';
import { consentFor } from '../marketing/audienceService';
import { ConsentLike, TemplateCategory, evaluateRecipient } from '../marketing/consentRules';
import { RecordCtx, loadRecord } from './context';
import { buildEmail, isEmailSuppressed, resolveWhatsApp } from './delivery';
import { cancelWorkflowExecutions } from './engine';
import { AutoError, bad, conflict, notFound } from './errors';
import { RECIPE_BY_KEY, recipeSteps, recipeTemplateKeys } from './recipes';
import { installStarterTemplates } from './templateService';
import { CONDITION_CHECKS, DEAL_STAGES, EXIT_STATUSES_DEFAULT, MAX_STEPS, Step, STEP_TYPES, TRIGGER_BY_TYPE, ValidationEnv, ValidationIssue, TemplateInfo, evaluateCheck, fingerprint, msUntilIstTime, nextStepId, stepDuration, validateWorkflow, UNIT_MS } from './rules';

export interface Actor { workspaceId: string; userId: string; userName: string; userModel: 'User' | 'TeamMember' }
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const nameKey = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');

// ── Strict input normalisation (nothing outside this shape is ever stored) ──
const str = (v: unknown, max: number): string => String(v ?? '').trim().slice(0, max);
const strArr = (v: unknown, max = 50, len = 100): string[] => (Array.isArray(v) ? [...new Set(v.map((x) => str(x, len)).filter(Boolean))].slice(0, max) : []);
const num = (v: unknown): number | null => { if (v === '' || v === null || v === undefined) return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const bool = (v: unknown, d = false): boolean => (typeof v === 'boolean' ? v : d);
const unit = (v: unknown) => (['minutes', 'hours', 'days'].includes(String(v)) ? String(v) : 'hours');
const branch = (b: any) => {
  const action = ['continue', 'end', 'goto'].includes(b?.action) ? b.action : 'continue';
  return action === 'goto' ? { action, to: str(b?.to, 40) || null } : { action };
};
const tid = (v: unknown) => (v && mongoose.isValidObjectId(String(v)) ? String(v) : null);

export function cleanStep(raw: any): Step {
  const type = String(raw?.type ?? '');
  if (!(STEP_TYPES as readonly string[]).includes(type)) bad(`"${str(raw?.type, 40)}" is not a supported step type.`);
  const id = str(raw?.id, 40);
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) bad('Every step needs an id of letters, numbers, - or _.');
  const c = raw?.config ?? {};
  let config: Record<string, any> = {};
  switch (type) {
    case 'email': case 'whatsapp': config = { templateId: tid(c.templateId), requireOptIn: type === 'email' ? bool(c.requireOptIn) : undefined, onBlocked: c.onBlocked === 'stop' ? 'stop' : 'continue' }; break;
    case 'wait': config = { amount: num(c.amount), unit: unit(c.unit) }; break;
    case 'condition': config = { check: str(c.check, 40), value: str(c.value, 100), yes: branch(c.yes), no: branch(c.no) }; break;
    case 'wait_until': config = { hour: num(c.hour), minute: num(c.minute) ?? 0 }; break;
    case 'assign_owner': config = { memberId: tid(c.memberId) }; break;
    case 'notify_user': config = { memberId: tid(c.memberId), message: str(c.message ?? c.text, 400) }; break;
    case 'update_status': config = { status: str(c.status, 60) }; break;
    case 'add_tag': case 'remove_tag': config = { tag: str(c.tag, 40) }; break;
    case 'create_followup': config = { amount: num(c.amount), unit: unit(c.unit), note: str(c.note, 300) }; break;
    case 'add_note': config = { text: str(c.text, 1000) }; break;
    case 'notify_owner': case 'notify_manager': config = { message: str(c.message ?? c.text, 400) }; break;
    default: config = {};
  }
  return { id, type, title: str(raw?.title, 120), config: JSON.parse(JSON.stringify(config)) };
}

export function cleanDefinition(raw: any): IWorkflowDefinition {
  const t = raw?.trigger ?? {};
  const cfg = t.config ?? {}; const f = t.filters ?? {};
  const steps: any[] = Array.isArray(raw?.steps) ? raw.steps : [];
  if (steps.length > MAX_STEPS) bad(`A workflow can have at most ${MAX_STEPS} steps.`);
  const e = raw?.entry ?? {}; const x = raw?.exit ?? {};
  return {
    trigger: {
      type: str(t.type, 40),
      config: JSON.parse(JSON.stringify({ toStatus: str(cfg.toStatus, 60) || undefined, toStage: str(cfg.toStage, 20) || undefined, afterDays: num(cfg.afterDays) ?? undefined, afterHours: num(cfg.afterHours) ?? undefined, leadMinutes: num(cfg.leadMinutes) ?? undefined, graceMinutes: num(cfg.graceMinutes) ?? undefined, enrollExisting: cfg.enrollExisting === true ? true : undefined, lookbackDays: num(cfg.lookbackDays) ?? undefined })),
      filters: JSON.parse(JSON.stringify({ originIds: strArr(f.originIds, 50, 30).filter((x) => mongoose.isValidObjectId(x)), sources: strArr(f.sources), statuses: strArr(f.statuses), ownerIds: strArr(f.ownerIds, 50, 30), tags: strArr(f.tags, 30, 40), stages: strArr(f.stages, 6, 10), minValue: num(f.minValue) ?? undefined, maxValue: num(f.maxValue) ?? undefined })),
    },
    steps: steps.map(cleanStep) as any,
    entry: { reentry: ['never', 'after_completion', 'always'].includes(e.reentry) ? e.reentry : 'after_completion', cooldownDays: Math.min(Math.max(Math.round(num(e.cooldownDays) ?? 30), 0), 365) },
    exit: { onResponse: bool(x.onResponse, true), onDealClosed: bool(x.onDealClosed, true), onStatuses: Array.isArray(x.onStatuses) ? strArr(x.onStatuses, 20, 60).filter((s) => (LEAD_STATUS_OPTIONS as readonly string[]).includes(s)) : [...EXIT_STATUSES_DEFAULT] },
  };
}

// ── Validation environment ──────────────────────────────────────────────────
export async function templateInfos(workspaceId: string, ids: string[]): Promise<Map<string, TemplateInfo>> {
  const out = new Map<string, TemplateInfo>();
  const valid = [...new Set(ids.filter((i) => mongoose.isValidObjectId(i)))];
  if (!valid.length) return out;
  const tpls = await AutomationTemplate.find({ workspaceId, _id: { $in: valid } }).lean();
  const waIds = tpls.filter((t) => t.channel === 'whatsapp' && t.waTemplateId).map((t) => t.waTemplateId);
  const was = waIds.length ? await MarketingWhatsAppTemplate.find({ workspaceId, _id: { $in: waIds as any } }).lean() : [];
  const conns = was.length ? await MarketingConnection.find({ workspaceId, _id: { $in: was.map((w: any) => w.connectionId) }, status: 'connected' }).select('_id').lean() : [];
  const okConn = new Set(conns.map((c) => String(c._id)));
  for (const t of tpls) {
    const wa: any = t.waTemplateId ? was.find((w: any) => String(w._id) === String(t.waTemplateId)) : null;
    const vars = (wa?.variables ?? []) as Array<{ index: number }>;
    out.set(String(t._id), {
      id: String(t._id), channel: t.channel, name: t.name, archived: !!t.archived, subject: t.subject, body: t.body,
      waStatus: wa?.status ?? null, waConnectionOk: !!wa && okConn.has(String(wa.connectionId)), waVariableCount: new Set(vars.map((v) => v.index)).size,
      mappedCount: new Set((t.variableMap || []).filter((m: any) => String(m.value ?? '').trim()).map((m: any) => Number(m.index))).size,
    });
  }
  return out;
}

export async function validateDefinition(workspaceId: string, name: string | undefined, def: { trigger: any; steps: Step[]; entry?: any; exit?: any }): Promise<ValidationIssue[]> {
  const ids = (def.steps || []).map((s) => s.config?.templateId).filter(Boolean).map(String);
  const needsPeople = (def.steps || []).some((s) => s.type === 'assign_owner' || s.type === 'notify_user');
  const memberIds = needsPeople ? new Set<string>([String(workspaceId), ...(await TeamMember.find({ invitedBy: workspaceId, status: 'active' }).select('_id').lean()).map((m: any) => String(m._id))]) : undefined;
  const env: ValidationEnv = { templates: await templateInfos(workspaceId, ids), emailReady: true, allowedStatuses: [...LEAD_STATUS_OPTIONS], memberIds };
  const issues = validateWorkflow({ name, trigger: def.trigger, steps: def.steps }, env);
  if (def.trigger?.config?.toStatus && !(LEAD_STATUS_OPTIONS as readonly string[]).includes(def.trigger.config.toStatus)) issues.push({ message: `"${def.trigger.config.toStatus}" is not a lead status.`, field: 'trigger.config.toStatus' });
  if (def.trigger?.config?.toStage && !(DEAL_STAGES as readonly string[]).includes(def.trigger.config.toStage)) issues.push({ message: 'Choose a valid deal stage.', field: 'trigger.config.toStage' });
  return issues;
}

// ── CRUD ────────────────────────────────────────────────────────────────────
export const publicWorkflow = (w: any) => ({
  id: String(w._id), name: w.name, description: w.description, status: w.status, trigger: w.trigger, steps: w.steps, entry: w.entry, exit: w.exit,
  revision: w.revision, publishedVersion: w.publishedVersion, hasUnpublishedChanges: w.status !== 'draft' && w.publishedVersion > 0 && w.publishedFingerprint !== fingerprint(w),
  recipeKey: w.recipeKey ?? null, createdByName: w.createdByName ?? null, updatedByName: w.updatedByName ?? null, activatedAt: w.activatedAt ?? null, createdAt: w.createdAt, updatedAt: w.updatedAt,
});

export async function loadWorkflow(workspaceId: string, id: string): Promise<IAutomationWorkflow> {
  if (!mongoose.isValidObjectId(id)) return notFound('Workflow');
  return (await AutomationWorkflow.findOne({ _id: id, workspaceId })) ?? notFound('Workflow');
}

/** `wanted`, or `wanted (2)`, `wanted (3)`… — the first name no live (non-archived) workflow in the workspace uses. */
export async function uniqueName(workspaceId: string, wanted: string, exceptId?: unknown): Promise<string> {
  const base = wanted.trim().slice(0, 150) || 'Untitled workflow';
  let n = base; let i = 2;
  while (await AutomationWorkflow.exists({ workspaceId, nameKey: nameKey(n), status: { $ne: 'archived' }, ...(exceptId ? { _id: { $ne: exceptId as mongoose.Types.ObjectId } } : {}) })) n = `${base} (${i++})`;
  return n;
}
/** Names the UI proposes before the user has typed anything — a clash with one of these is never an error, it just gets a number. */
const PLACEHOLDER_NAMES = new Set(['untitled workflow', 'new workflow', 'workflow', '']);
const isPlaceholder = (n: string) => PLACEHOLDER_NAMES.has(nameKey(n).replace(/\s*\(\d+\)$/, ''));
async function duplicateNameError(workspaceId: string, name: string, exceptId?: unknown): Promise<never> {
  const suggestedName = await uniqueName(workspaceId, name, exceptId);
  throw new AutoError(409, `You already have a workflow called “${name}”. Choose a different name — for example “${suggestedName}”.`, 'DUPLICATE_NAME', { field: 'name', suggestedName });
}

export async function createWorkflow(a: Actor, raw: any, recipeKey?: string | null): Promise<IAutomationWorkflow> {
  let name = str(raw?.name, 160);
  if (isPlaceholder(name)) name = await uniqueName(a.workspaceId, name || 'Untitled workflow'); // nothing typed yet: number it instead of failing
  if (name.length < 2) bad('Give the workflow a name (at least 2 characters).', { field: 'name' });
  if (await AutomationWorkflow.exists({ workspaceId: a.workspaceId, nameKey: nameKey(name), status: { $ne: 'archived' } })) await duplicateNameError(a.workspaceId, name);
  const def = cleanDefinition({ ...raw, steps: raw?.steps ?? [] });
  if (!TRIGGER_BY_TYPE[def.trigger.type]) bad('Choose a trigger.', { field: 'trigger.type' });
  return AutomationWorkflow.create({
    workspaceId: a.workspaceId, name, nameKey: nameKey(name), description: str(raw?.description, 500), status: 'draft', ...def, recipeKey: recipeKey ?? null,
    createdBy: a.userId, createdByModel: a.userModel, createdByName: a.userName, updatedBy: a.userId, updatedByName: a.userName,
  }).catch((e: any) => (e?.code === 11000 ? duplicateNameError(a.workspaceId, name) : Promise.reject(e))); // two people saving the same name at once
}

export async function updateWorkflow(a: Actor, id: string, raw: any): Promise<IAutomationWorkflow> {
  const wf = await loadWorkflow(a.workspaceId, id);
  if (wf.status === 'archived') conflict('This workflow is archived.', 'ARCHIVED');
  if (raw?.revision !== undefined && Number(raw.revision) !== wf.revision) conflict('Someone else changed this workflow. Reload to see their changes.', 'VERSION_CONFLICT');
  if (raw?.name !== undefined) {
    const name = str(raw.name, 160);
    if (name.length < 2) bad('Give the workflow a name (at least 2 characters).', { field: 'name' });
    if (nameKey(name) !== wf.nameKey && await AutomationWorkflow.exists({ workspaceId: a.workspaceId, nameKey: nameKey(name), status: { $ne: 'archived' }, _id: { $ne: wf._id } })) await duplicateNameError(a.workspaceId, name, wf._id);
    wf.name = name; wf.nameKey = nameKey(name);
  }
  if (raw?.description !== undefined) wf.description = str(raw.description, 500);
  if (raw?.trigger !== undefined || raw?.steps !== undefined || raw?.entry !== undefined || raw?.exit !== undefined) {
    const def = cleanDefinition({ trigger: raw.trigger ?? wf.trigger, steps: raw.steps ?? wf.steps, entry: raw.entry ?? wf.entry, exit: raw.exit ?? wf.exit });
    if (!TRIGGER_BY_TYPE[def.trigger.type]) bad('Choose a trigger.', { field: 'trigger.type' });
    wf.set('trigger', def.trigger); wf.set('steps', def.steps); wf.set('entry', def.entry); wf.set('exit', def.exit);
    wf.markModified('trigger'); wf.markModified('steps');
  }
  wf.revision += 1; wf.updatedBy = oid(a.userId); wf.updatedByName = a.userName;
  await wf.save().catch((e: any) => (e?.code === 11000 ? duplicateNameError(a.workspaceId, wf.name, wf._id) : Promise.reject(e)));
  return wf;
}

/** Validate, freeze a version and switch the workflow on. Resuming an unchanged paused workflow reuses its version. */
export async function activateWorkflow(a: Actor, id: string): Promise<{ workflow: IAutomationWorkflow; version: number }> {
  const wf = await loadWorkflow(a.workspaceId, id);
  if (wf.status === 'archived') conflict('Archived workflows cannot be activated. Duplicate it instead.', 'ARCHIVED');
  const issues = await validateDefinition(a.workspaceId, wf.name, wf as any);
  if (issues.length) throw new AutoError(422, 'Fix these problems before activating.', 'VALIDATION_FAILED', { issues });
  const fp = fingerprint(wf as any);
  if (wf.status === 'paused' && wf.publishedVersion > 0 && wf.publishedFingerprint === fp) {
    wf.status = 'active'; wf.activatedAt = new Date(); await wf.save();
    return { workflow: wf, version: wf.publishedVersion };
  }
  if (wf.status === 'active' && wf.publishedFingerprint === fp) return { workflow: wf, version: wf.publishedVersion }; // nothing new to publish
  const version = wf.publishedVersion + 1;
  await AutomationWorkflowVersion.create({ workspaceId: wf.workspaceId, workflowId: wf._id, version, name: wf.name, definition: { trigger: wf.trigger, steps: wf.steps, entry: wf.entry, exit: wf.exit }, publishedBy: a.userId, publishedByName: a.userName });
  const wasActive = wf.status === 'active';
  wf.publishedVersion = version; wf.publishedFingerprint = fp; wf.publishedTriggerType = wf.trigger.type; wf.status = 'active';
  if (!wasActive) wf.activatedAt = new Date();
  await wf.save();
  return { workflow: wf, version };
}

export async function pauseWorkflow(a: Actor, id: string): Promise<IAutomationWorkflow> {
  const wf = await loadWorkflow(a.workspaceId, id);
  if (wf.status !== 'active') conflict('Only an active workflow can be paused.', 'NOT_ACTIVE');
  wf.status = 'paused'; await wf.save();
  return wf;
}
export async function archiveWorkflow(a: Actor, id: string): Promise<{ workflow: IAutomationWorkflow; cancelled: number }> {
  const wf = await loadWorkflow(a.workspaceId, id);
  wf.status = 'archived'; await wf.save();
  return { workflow: wf, cancelled: await cancelWorkflowExecutions(a.workspaceId, String(wf._id), 'workflow_archived') };
}
export async function duplicateWorkflow(a: Actor, id: string): Promise<IAutomationWorkflow> {
  const wf = await loadWorkflow(a.workspaceId, id);
  return createWorkflow(a, { name: await uniqueName(a.workspaceId, `${wf.name} (copy)`.slice(0, 160)), description: wf.description, trigger: wf.trigger, steps: wf.steps, entry: wf.entry, exit: wf.exit });
}
export interface RecipeOptions { name?: string; originIds?: string[]; sources?: string[]; includeWhatsApp?: boolean }
/**
 * Build a draft from a recipe. The starter email templates it needs are copied into the workspace first (reusing any
 * the workspace already has), so the draft normally validates and can be activated straight away. WhatsApp steps are
 * only included when asked for, because they need a Meta-approved template the person has to choose.
 */
export async function createFromRecipe(a: Actor, key: string, opts: RecipeOptions = {}): Promise<IAutomationWorkflow> {
  const r = RECIPE_BY_KEY[key];
  if (!r) return notFound('Recipe');
  const steps = recipeSteps(r, opts.includeWhatsApp === true);
  const keys = recipeTemplateKeys({ ...r, steps });
  const ids = keys.length ? await installStarterTemplates(a, keys) : new Map<string, string>();
  const filled = steps.map((s) => {
    const { templateKey, ...rest } = s.config ?? {};
    return { ...s, config: templateKey ? { ...rest, templateId: ids.get(templateKey) ?? null } : rest };
  });
  const filters: Record<string, any> = { ...(r.trigger.filters ?? {}) };
  if (opts.originIds?.length) filters.originIds = opts.originIds;
  if (opts.sources?.length) filters.sources = opts.sources;
  const name = await uniqueName(a.workspaceId, str(opts.name, 150) || r.title);
  return createWorkflow(a, {
    name, description: r.description, trigger: { type: r.trigger.type, config: r.trigger.config, filters }, steps: filled, entry: r.entry,
    exit: { onResponse: r.exit?.onResponse ?? true, onDealClosed: r.exit?.onDealClosed ?? !['deal_won', 'deal_lost'].includes(r.trigger.type), onStatuses: r.exit?.onStatuses ?? EXIT_STATUSES_DEFAULT },
  }, key);
}

// ── Test with a real record: nothing is sent, written or changed ────────────
export interface SimStep { stepId: string; type: string; title: string; outcome: 'would_run' | 'would_send' | 'would_skip' | 'would_wait' | 'would_end' | 'problem'; detail: string; afterMinutes: number }
export async function simulate(workspaceId: string, def: { trigger: any; steps: Step[]; exit?: any }, recordType: 'lead' | 'deal', recordId: string): Promise<{ record: { name: string; type: string }; steps: SimStep[]; note: string }> {
  const rec: RecordCtx | null = await loadRecord(workspaceId, recordType, recordId);
  if (!rec) return notFound(recordType === 'lead' ? 'Lead' : 'Deal');
  const out: SimStep[] = []; let t = 0; let cur: string | null = def.steps[0]?.id ?? null; let guard = 0;
  while (cur && guard++ < 60) {
    const s = def.steps.find((x) => x.id === cur)!; const c = s.config ?? {}; const title = s.title || s.type;
    const push = (outcome: SimStep['outcome'], detail: string) => out.push({ stepId: s.id, type: s.type, title, outcome, detail, afterMinutes: Math.round(t / UNIT_MS.minutes) });
    let br: any;
    if (s.type === 'email' || s.type === 'whatsapp') {
      const tpl = c.templateId && mongoose.isValidObjectId(c.templateId) ? await AutomationTemplate.findOne({ _id: c.templateId, workspaceId, channel: s.type }) : null;
      if (!tpl || tpl.archived) push('problem', 'Template missing or archived.');
      else if (s.type === 'email') {
        const built = await buildEmail(workspaceId, tpl, rec.vars);
        if (!rec.email) push('would_skip', 'No email address on this record.');
        else if (await isEmailSuppressed(workspaceId, rec.email)) push('would_skip', 'This address is on the suppression list.');
        else if (c.requireOptIn && rec.doc?.commPrefs?.emailOptIn !== true) push('would_skip', 'Not opted in to email.');
        else if (built.missing.length) push('would_skip', `No value for ${built.missing.map((m) => `{{${m}}}`).join(', ')}.`);
        else push('would_send', `To ${rec.email}: “${built.subject}”`);
      } else {
        const r = await resolveWhatsApp(tpl, rec.vars);
        if (!rec.phoneKey) push('would_skip', 'No valid phone number.');
        else if (!r.ok) push('would_skip', r.message);
        else {
          const consent = (await consentFor(workspaceId, [rec.phoneKey])).get(rec.phoneKey);
          const v = evaluateRecipient(rec.phoneKey, consent as ConsentLike | undefined, { category: r.ready.tpl.category as TemplateCategory, frequencyCapEnabled: false, maxPromotional: 0, windowDays: 0, recentPromotions: new Map() });
          push(v.eligible ? 'would_send' : 'would_skip', v.eligible ? `Template "${r.ready.tpl.name}" to +${rec.phoneKey}` : `Not eligible: ${v.reason.replace('_', ' ')}.`);
        }
      }
    } else if (s.type === 'wait') { const ms = stepDuration(c) ?? 0; t += ms; push('would_wait', `Waits ${c.amount} ${c.unit}.`); }
    else if (s.type === 'wait_until') { const ms = msUntilIstTime(Number(c.hour), Number(c.minute ?? 0), new Date(Date.now() + t)); t += ms; push('would_wait', `Waits until ${String(c.hour).padStart(2, '0')}:${String(c.minute ?? 0).padStart(2, '0')} IST.`); }
    else if (s.type === 'assign_owner') push(recordType === 'lead' ? 'would_run' : 'would_skip', recordType === 'lead' ? 'Assigns the lead to the chosen person.' : 'Only leads can be assigned.');
    else if (s.type === 'notify_user') push('would_run', 'Sends an in-app notification to the chosen person.');
    else if (s.type === 'condition') {
      const yes = evaluateCheck(String(c.check), String(c.value ?? ''), { responded: false, contactLogged: false, leadStatus: rec.facts.status, dealStage: rec.facts.stage, source: rec.facts.source, tags: rec.facts.tags, followUpDate: rec.doc.followUpDate ?? null, optedOut: false, originId: rec.facts.originId ?? null, hasEmail: !!rec.email, hasPhone: !!rec.phoneKey });
      br = yes ? c.yes : c.no;
      push('would_run', `${CONDITION_CHECKS.find((x) => x.key === c.check)?.label ?? c.check}: ${yes ? 'Yes' : 'No'} (assuming no reply) → ${(br?.action ?? 'continue')}`);
    } else if (s.type === 'end') { push('would_end', 'Workflow ends.'); break; }
    else push('would_run', s.title || s.type);
    cur = nextStepId(def.steps, s.id, br);
  }
  return { record: { name: rec.name, type: rec.type }, steps: out, note: 'Nothing was sent or changed. Conditions assume the contact has not replied.' };
}
