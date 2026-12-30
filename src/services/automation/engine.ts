/**
 * Workflow execution engine.
 *
 * Durable: an execution's whole state (current step, wake-up time) is one MongoDB document, so a restart loses
 * nothing. Claimed with an atomic lease (same pattern as the email outbox / Marketing workers) so several instances
 * are safe; a worker that dies mid-step has its lease expire and the row is picked up again. Re-running a step is
 * safe because every send is idempotent (delivery.ts dedupeKey).
 *
 * Runs the FROZEN version the execution started with (AutomationWorkflowVersion), never the editable draft.
 */
import { isSwitchedOff } from '../workspaceSwitch';
import mongoose from 'mongoose';
import AutomationExecution, { ACTIVE_EXECUTION_STATUSES, IAutomationExecution } from '../../models/AutomationExecution';
import AutomationStepLog from '../../models/AutomationStepLog';
import AutomationTemplate from '../../models/AutomationTemplate';
import AutomationCommLog from '../../models/AutomationCommLog';
import AutomationWorkflow, { IAutomationWorkflow, IWorkflowDefinition } from '../../models/AutomationWorkflow';
import AutomationWorkflowVersion from '../../models/AutomationWorkflowVersion';
import Lead from '../../models/Lead';
import Deal from '../../models/Deal';
import { createActivityNotification, getWorkspaceAdminIds } from '../notificationService';
import { consentFor } from '../marketing/audienceService';
import { jobsEnabled } from '../../config/jobs';
import { RecordCtx, loadRecord } from './context';
import { bumpTemplateUsage, isEmailSuppressed, sendVia } from './delivery';
import TeamMember from '../../models/TeamMember';
import { Branch, MAX_EXECUTION_STEPS, MAX_STEP_ATTEMPTS, RETRY_BACKOFF_MS, Step, evaluateCheck, exitDecision, msUntilIstTime, nextStepId, reentryDecision, renderVariables, stepDuration } from './rules';

const LEASE_MS = 2 * 60_000;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const fmt = (d: Date) => d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });

// ── Enrolment ───────────────────────────────────────────────────────────────
export type EnrolResult = { status: 'enrolled'; executionId: string } | { status: 'skipped'; reason: string };

export async function frozenDefinition(workflowId: unknown, version: number): Promise<IWorkflowDefinition | null> {
  const v = await AutomationWorkflowVersion.findOne({ workflowId: workflowId as any, version }).lean() as any;
  return (v?.definition as IWorkflowDefinition) ?? null;
}

export async function enrol(p: { workflow: IAutomationWorkflow | any; def: IWorkflowDefinition; rec: RecordCtx; eventKey: string; eventId?: unknown }): Promise<EnrolResult> {
  const { workflow, def, rec } = p;
  if (workflow.status !== 'active') return { status: 'skipped', reason: 'workflow_not_active' };
  if (!def.steps?.length) return { status: 'skipped', reason: 'no_steps' };
  const recordKey = `${rec.type}:${rec.id}`;
  const base = { workflowId: workflow._id, recordKey, testRun: { $ne: true } };
  const [active, last, any] = await Promise.all([
    AutomationExecution.exists({ workflowId: workflow._id, recordKey, status: { $in: ACTIVE_EXECUTION_STATUSES } }),
    AutomationExecution.findOne({ ...base, status: { $nin: ACTIVE_EXECUTION_STATUSES } }).sort({ startedAt: -1 }).select('completedAt startedAt').lean(),
    AutomationExecution.exists(base),
  ]);
  const d = reentryDecision({ policy: def.entry?.reentry ?? 'after_completion', cooldownDays: def.entry?.cooldownDays ?? 30, hasActive: !!active, hasAny: !!any, lastFinishedAt: (last as any)?.completedAt ?? (last as any)?.startedAt ?? null });
  if (!d.allowed) return { status: 'skipped', reason: d.reason };
  try {
    const ex = await AutomationExecution.create(<any>{
      workspaceId: workflow.workspaceId, workflowId: workflow._id, workflowVersion: workflow.publishedVersion, workflowName: workflow.name,
      triggerType: def.trigger.type, recordType: rec.type, recordKey, leadId: rec.leadId ? oid(rec.leadId) : null, dealId: rec.dealId ? oid(rec.dealId) : null,
      recordName: rec.name, enrollKey: `${workflow._id}:${p.eventKey}`, eventId: p.eventId ?? null, status: 'waiting', currentStepId: def.steps[0].id, nextRunAt: new Date(), startedAt: new Date(),
    });
    kick(String(ex._id));
    return { status: 'enrolled', executionId: String(ex._id) };
  } catch (e: any) {
    if (e?.code === 11000) return { status: 'skipped', reason: 'duplicate_event' };
    throw e;
  }
}

/** Run a freshly enrolled execution right away instead of waiting for the next worker tick. */
export function kick(id: string): void {
  if (process.env.NODE_ENV === 'test' || process.env.AUTOMATION_KICK === 'false' || !jobsEnabled()) return;
  setImmediate(() => { runExecution(id).catch((e) => console.error('[automation] kick failed', e)); });
}

// ── Claiming ────────────────────────────────────────────────────────────────
/** Automation switched off for this workspace: the run waits, untouched, and is looked at again later. */
async function postponeIfSwitchedOff(ex: IAutomationExecution): Promise<boolean> {
  if (!(await isSwitchedOff(ex.workspaceId, 'crm.automation.workflows'))) return false;
  await AutomationExecution.updateOne({ _id: ex._id, status: 'running' }, { $set: { status: 'waiting', nextRunAt: new Date(Date.now() + 15 * 60_000), leaseUntil: null } });
  return true;
}

async function claim(filter: Record<string, any>): Promise<IAutomationExecution | null> {
  const now = new Date();
  return AutomationExecution.findOneAndUpdate(
    { ...filter, $or: [{ status: 'waiting', nextRunAt: { $lte: now } }, { status: 'running', leaseUntil: { $lte: now } }] },
    { $set: { status: 'running', leaseUntil: new Date(now.getTime() + LEASE_MS) } },
    { sort: { nextRunAt: 1 }, returnDocument: 'after' },
  );
}

export async function processDueExecutions(limit = 25): Promise<number> {
  let n = 0;
  for (; n < limit; n++) {
    const ex = await claim({});
    if (!ex) break;
    if (await postponeIfSwitchedOff(ex)) continue;
    try { await run(ex); } catch (e: any) { await crash(ex, e); }
  }
  return n;
}
export async function runExecution(id: string): Promise<void> {
  const ex = await claim({ _id: id });
  if (!ex || await postponeIfSwitchedOff(ex)) return;
  try { await run(ex); } catch (e: any) { await crash(ex, e); }
}
async function crash(ex: IAutomationExecution, e: any): Promise<void> {
  console.error('[automation] execution crashed', String(ex._id), e);
  await AutomationExecution.updateOne({ _id: ex._id, status: 'running' }, { $set: { status: 'failed', failureReason: `Unexpected error: ${String(e?.message || e).slice(0, 200)}`, completedAt: new Date(), leaseUntil: null } });
}

// ── Facts ───────────────────────────────────────────────────────────────────
async function responded(ex: IAutomationExecution, rec: RecordCtx): Promise<boolean> {
  const or: any[] = []; if (rec.leadId) or.push({ leadId: oid(rec.leadId) }); if (rec.dealId) or.push({ dealId: oid(rec.dealId) });
  if (!or.length) return false;
  return !!(await AutomationCommLog.exists({ workspaceId: rec.workspaceId, direction: 'in', createdAt: { $gte: ex.startedAt }, $or: or }));
}
const contactLogged = (ex: IAutomationExecution, rec: RecordCtx): boolean =>
  (Array.isArray(rec.doc.activity) ? rec.doc.activity : []).some((a: any) => a?.type === 'note' && a?.actor !== 'Automation' && new Date(a.at).getTime() > ex.startedAt.getTime());
async function optedOut(rec: RecordCtx): Promise<boolean> {
  if (rec.email && await isEmailSuppressed(rec.workspaceId, rec.email, { optOutOnly: true })) return true;
  if (rec.phoneKey) { const c = (await consentFor(rec.workspaceId, [rec.phoneKey])).get(rec.phoneKey); if (c?.status === 'opted_out') return true; }
  return false;
}

// ── Step logging ────────────────────────────────────────────────────────────
async function logStep(ex: IAutomationExecution, step: Step, status: 'success' | 'skipped' | 'failed' | 'waiting' | 'retrying', o: { detail?: string; code?: string; message?: string } = {}): Promise<void> {
  await AutomationStepLog.create({
    workspaceId: ex.workspaceId, executionId: ex._id, workflowId: ex.workflowId, workflowVersion: ex.workflowVersion, leadId: ex.leadId ?? null, dealId: ex.dealId ?? null,
    stepId: step.id, stepType: step.type, title: step.title || step.type, seq: ex.stepCount + 1, status, detail: o.detail?.slice(0, 400) ?? null, errorCode: o.code ?? null, errorMessage: o.message?.slice(0, 400) ?? null,
  });
}

async function finalize(ex: IAutomationExecution, status: 'completed' | 'exited' | 'failed' | 'cancelled', o: { exitReason?: string; failureReason?: string } = {}): Promise<void> {
  await AutomationExecution.updateOne({ _id: ex._id }, { $set: { status, completedAt: new Date(), leaseUntil: null, exitReason: o.exitReason ?? null, failureReason: o.failureReason ?? null, resumeAt: null } });
}
async function alertAdmins(ex: IAutomationExecution, title: string, message: string): Promise<void> {
  try {
    const admins = await getWorkspaceAdminIds(String(ex.workspaceId));
    await createActivityNotification({ workspaceId: String(ex.workspaceId), actorId: null, baseRecipientIds: [String(ex.workspaceId), ...admins], event: 'automation-alert', title, message, link: `/dashboard/crm/automation/history` });
  } catch (e) { console.error('[automation] alert failed', e); }
}

// ── Step handlers ───────────────────────────────────────────────────────────
interface StepResult { status: 'success' | 'skipped' | 'failed'; detail?: string; code?: string; message?: string; retryable?: boolean; branch?: Branch; waitMs?: number; end?: boolean }
const ok = (detail?: string, extra: Partial<StepResult> = {}): StepResult => ({ status: 'success', detail, ...extra });
const skipped = (detail: string, code?: string): StepResult => ({ status: 'skipped', detail, code });
const activityEntry = (text: string) => ({ at: new Date(), text: `${text} — ${fmt(new Date())}`, actor: 'Automation', type: 'updated' });

async function runStep(ex: IAutomationExecution, step: Step, rec: RecordCtx): Promise<StepResult> {
  const c = step.config ?? {};
  const Model: any = rec.type === 'lead' ? Lead : Deal;
  const scope = { _id: oid(rec.id), workspaceId: oid(rec.workspaceId) };
  switch (step.type) {
    case 'email':
    case 'whatsapp': {
      const tpl = c.templateId && mongoose.isValidObjectId(c.templateId) ? await AutomationTemplate.findOne({ _id: c.templateId, workspaceId: rec.workspaceId, channel: step.type }) : null;
      if (!tpl || tpl.archived) return { status: 'failed', code: 'template_missing', message: 'The template for this step was deleted or archived.' };
      const r = await sendVia(step.type, { rec, template: tpl, dedupeKey: `exec:${ex._id}:${step.id}`, requireOptIn: c.requireOptIn === true, origin: { executionId: String(ex._id), workflowId: String(ex.workflowId), workflowName: ex.workflowName, stepId: step.id } });
      if (r.status === 'sent') { bumpTemplateUsage(tpl._id); return ok(r.duplicate ? 'Already sent earlier.' : step.type === 'email' ? 'Email queued for delivery.' : 'WhatsApp message accepted by WhatsApp.'); }
      if (r.status === 'skipped') return skipped(r.message || r.reason || 'Not sent.', r.reason);
      if (r.status === 'uncertain') return { status: 'failed', code: 'uncertain', message: r.message || 'It is not certain whether this message was sent, so it was not retried.' };
      return { status: 'failed', code: r.reason, message: r.message || 'Sending failed.', retryable: r.retryable };
    }
    case 'wait': {
      const ms = stepDuration(c);
      return ms === null ? { status: 'failed', code: 'bad_wait', message: 'This wait step has no valid duration.' } : ok(`Waiting ${c.amount} ${c.unit}.`, { waitMs: ms });
    }
    case 'wait_until': {
      const ms = msUntilIstTime(Number(c.hour), Number(c.minute ?? 0));
      return ok(`Waiting until ${String(c.hour).padStart(2, '0')}:${String(c.minute ?? 0).padStart(2, '0')} IST.`, { waitMs: ms });
    }
    case 'assign_owner':
    case 'notify_user': {
      // The chosen person is either the workspace owner (a User) or an active team member of this workspace.
      const id = String(c.memberId ?? '');
      const isOwner = id === rec.workspaceId;
      const member: any = !isOwner && mongoose.isValidObjectId(id) ? await TeamMember.findOne({ _id: id, invitedBy: rec.workspaceId, status: 'active' }).select('name').lean() : null;
      if (!isOwner && !member) return { status: 'failed', code: 'person_missing', message: 'The person chosen for this step is no longer an active member of the workspace.' };
      const who = isOwner ? 'the workspace owner' : member.name;
      if (step.type === 'assign_owner') {
        if (rec.type !== 'lead') return skipped('Only leads can be assigned.', 'not_a_lead');
        if (String(rec.doc.assignedToId ?? '') === id) return skipped(`Already assigned to ${who}.`);
        await Lead.updateOne(scope, { $set: { assignedToId: oid(id), assignedToModel: isOwner ? 'User' : 'TeamMember' }, $push: { activity: { $each: [activityEntry(`Assigned to ${who} by workflow "${ex.workflowName}"`)], $position: 0 } } });
        await createActivityNotification({ workspaceId: rec.workspaceId, actorId: null, baseRecipientIds: [id], module: 'lead', entityId: rec.id, event: 'assigned', title: 'Lead assigned to you', message: `${rec.name} was assigned to you by an automation.`.slice(0, 400), link: `/dashboard/leads?openId=${rec.id}` });
        return ok(`Assigned to ${who}`);
      }
      const r = renderVariables(String(c.message ?? ''), rec.vars);
      if (r.missing.length) return skipped(`No value for ${r.missing.join(', ')}.`, 'missing_variable');
      await createActivityNotification({ workspaceId: rec.workspaceId, actorId: null, baseRecipientIds: [id], module: rec.type, entityId: rec.id, event: 'automation-alert', title: 'Automation: for you', message: `${rec.name}: ${r.text}`.slice(0, 400), link: `/dashboard/${rec.type === 'lead' ? 'leads' : 'deals'}?openId=${rec.id}` });
      return ok(`${who} notified`);
    }
    case 'condition': {
      const value = String(c.value ?? '');
      const yes = evaluateCheck(String(c.check), value, {
        responded: await responded(ex, rec), contactLogged: contactLogged(ex, rec), leadStatus: rec.facts.status, dealStage: rec.facts.stage, source: rec.facts.source,
        tags: rec.facts.tags, followUpDate: rec.doc.followUpDate ?? null, optedOut: await optedOut(rec),
        originId: rec.facts.originId ?? null, hasEmail: !!rec.email, hasPhone: !!rec.phoneKey,
      });
      return ok(`${yes ? 'Yes' : 'No'} — ${c.check}${value ? ` = ${value}` : ''}`, { branch: (yes ? c.yes : c.no) ?? { action: 'continue' } });
    }
    case 'update_status': {
      if (rec.type !== 'lead') return skipped('Only leads have a status.', 'not_a_lead');
      if (rec.facts.status === c.status) return skipped(`Already "${c.status}".`);
      await Lead.updateOne(scope, { $set: { status: c.status }, $push: { activity: { $each: [activityEntry(`Status → ${c.status} by workflow "${ex.workflowName}"`)], $position: 0 } } });
      return ok(`Status → ${c.status}`);
    }
    case 'add_tag':
    case 'remove_tag': {
      if (rec.type !== 'lead') return skipped('Only leads have tags.', 'not_a_lead');
      const tag = String(c.tag).trim();
      const add = step.type === 'add_tag';
      if (add === rec.facts.tags.includes(tag)) return skipped(add ? 'Already tagged.' : 'Tag not present.');
      await Lead.updateOne(scope, { [add ? '$addToSet' : '$pull']: { tags: tag }, $push: { activity: { $each: [activityEntry(`${add ? 'Added' : 'Removed'} tag "${tag}" by workflow "${ex.workflowName}"`)], $position: 0 } } });
      return ok(`${add ? 'Added' : 'Removed'} tag "${tag}"`);
    }
    case 'create_followup': {
      const due = new Date(Date.now() + (stepDuration({ amount: c.amount, unit: c.unit }) ?? 0));
      const cur = rec.doc.followUpDate ? new Date(rec.doc.followUpDate) : null;
      if (cur && cur.getTime() > Date.now()) return skipped(`A follow-up is already scheduled for ${fmt(cur)}; left unchanged.`);
      await Model.updateOne(scope, { $set: { followUpDate: due, followUpReminderSentAt: null }, $push: { activity: { $each: [activityEntry(`Follow-up scheduled for ${fmt(due)} by workflow "${ex.workflowName}"${c.note ? `: ${renderVariables(String(c.note), rec.vars).text}` : ''}`)], $position: 0 } } });
      return ok(`Follow-up set for ${fmt(due)}`);
    }
    case 'add_note': {
      const r = renderVariables(String(c.text ?? ''), rec.vars);
      if (r.missing.length) return skipped(`No value for ${r.missing.join(', ')}.`, 'missing_variable');
      await Model.updateOne(scope, { $push: { activity: { $each: [activityEntry(`Note from workflow "${ex.workflowName}": ${r.text}`)], $position: 0 } } });
      return ok('Note added');
    }
    case 'notify_owner':
    case 'notify_manager': {
      const r = renderVariables(String(c.message ?? c.text ?? ''), rec.vars);
      const recipients = step.type === 'notify_owner' ? rec.ownerIds : [rec.workspaceId, ...(await getWorkspaceAdminIds(rec.workspaceId))];
      if (!recipients.length) return skipped('No one to notify.', 'no_recipient');
      await createActivityNotification({ workspaceId: rec.workspaceId, actorId: null, baseRecipientIds: recipients, module: rec.type, entityId: rec.id, event: 'automation-alert', title: step.type === 'notify_owner' ? 'Automation: action needed' : 'Automation: manager alert', message: `${rec.name}: ${r.text}`.slice(0, 400), link: `/dashboard/${rec.type === 'lead' ? 'leads' : 'deals'}?openId=${rec.id}` });
      return ok(step.type === 'notify_owner' ? 'Owner notified' : 'Managers notified');
    }
    case 'end': return ok('Workflow ended', { end: true });
    default: return { status: 'failed', code: 'unknown_step', message: `Unknown step type "${step.type}".` };
  }
}

// ── The run loop ────────────────────────────────────────────────────────────
async function run(ex: IAutomationExecution): Promise<void> {
  const wf: any = await AutomationWorkflow.findById(ex.workflowId).select('status name').lean();
  if (!wf || wf.status === 'archived') return finalize(ex, 'cancelled', { exitReason: 'workflow_archived' });
  if (wf.status !== 'active') { // paused / draft: hold, look again in 5 minutes
    await AutomationExecution.updateOne({ _id: ex._id }, { $set: { status: 'waiting', leaseUntil: null, nextRunAt: new Date(Date.now() + 5 * 60_000) } });
    return;
  }
  const def = await frozenDefinition(ex.workflowId, ex.workflowVersion);
  if (!def) return finalize(ex, 'failed', { failureReason: 'The published version of this workflow is missing.' });
  const steps = def.steps as Step[];

  // Early wake-up (a reply arrived while waiting): re-check exit rules but do not skip the wait.
  const early = !!ex.resumeAt && ex.resumeAt.getTime() > Date.now() + 1000;

  for (let guard = 0; guard < MAX_EXECUTION_STEPS + 2; guard++) {
    const rec = await loadRecord(String(ex.workspaceId), ex.recordType, ex.recordType === 'lead' ? String(ex.leadId) : String(ex.dealId));
    const why = !rec ? 'record_removed' : exitDecision(def.exit, {
      triggerType: def.trigger.type, triggerToStatus: def.trigger.config?.toStatus ?? null, recordType: ex.recordType, leadStatus: rec.facts.status, dealStage: rec.facts.stage,
      responded: def.exit?.onResponse ? await responded(ex, rec) : false, recordGone: rec.gone,
    });
    if (why) {
      await finalize(ex, 'exited', { exitReason: why });
      return;
    }
    if (early) { // nothing to exit for: go back to sleep until the real wake-up
      await AutomationExecution.updateOne({ _id: ex._id }, { $set: { status: 'waiting', leaseUntil: null, nextRunAt: ex.resumeAt! } });
      return;
    }
    const step = steps.find((s) => s.id === ex.currentStepId);
    if (!step) return finalize(ex, 'completed');
    if (ex.stepCount >= MAX_EXECUTION_STEPS) return finalize(ex, 'failed', { failureReason: 'Too many steps in one run (possible loop).' });

    const r = await runStep(ex, step, rec!);

    if (r.status === 'failed') {
      if (r.retryable && ex.attempts + 1 < MAX_STEP_ATTEMPTS) {
        const wait = RETRY_BACKOFF_MS[Math.min(ex.attempts, RETRY_BACKOFF_MS.length - 1)];
        await logStep(ex, step, 'retrying', { code: r.code, message: `${r.message || 'Temporary problem'} — retrying in ${Math.round(wait / 60000)} min (attempt ${ex.attempts + 1}).` });
        await AutomationExecution.updateOne({ _id: ex._id }, { $set: { status: 'waiting', leaseUntil: null, nextRunAt: new Date(Date.now() + wait) }, $inc: { attempts: 1 } });
        return;
      }
      await logStep(ex, step, 'failed', { code: r.code, message: r.message });
      await finalize(ex, 'failed', { failureReason: `"${step.title || step.type}": ${r.message || r.code || 'failed'}` });
      await alertAdmins(ex, 'Automation step failed', `Workflow "${ex.workflowName}" failed for ${ex.recordName}: ${r.message || r.code}`);
      return;
    }
    await logStep(ex, step, r.status, { detail: r.detail, code: r.code });
    if (r.status === 'skipped' && step.config?.onBlocked === 'stop') return finalize(ex, 'exited', { exitReason: `blocked:${r.code || 'skipped'}` });

    ex.stepCount += 1; ex.attempts = 0;
    const next = r.end ? null : nextStepId(steps, step.id, r.branch);
    if (!next) { await AutomationExecution.updateOne({ _id: ex._id }, { $set: { stepCount: ex.stepCount } }); return finalize(ex, 'completed'); }
    ex.currentStepId = next;

    if (r.waitMs) {
      const resumeAt = new Date(Date.now() + r.waitMs);
      await AutomationExecution.updateOne({ _id: ex._id }, { $set: { status: 'waiting', currentStepId: next, stepCount: ex.stepCount, attempts: 0, nextRunAt: resumeAt, resumeAt, leaseUntil: null } });
      return;
    }
    await AutomationExecution.updateOne({ _id: ex._id }, { $set: { currentStepId: next, stepCount: ex.stepCount, attempts: 0, leaseUntil: new Date(Date.now() + LEASE_MS) } });
  }
  await finalize(ex, 'failed', { failureReason: 'Too many steps in one run (possible loop).' });
}

// ── Controls ────────────────────────────────────────────────────────────────
/** A reply (or any exit-relevant change) arrived: wake the record's waiting executions to re-check exit rules now. */
export async function wakeRecordExecutions(workspaceId: string, ids: { leadId?: string | null; dealId?: string | null }): Promise<void> {
  const or: any[] = []; if (ids.leadId) or.push({ leadId: oid(ids.leadId) }); if (ids.dealId) or.push({ dealId: oid(ids.dealId) });
  if (!or.length) return;
  await AutomationExecution.updateMany({ workspaceId, status: 'waiting', nextRunAt: { $gt: new Date() }, $or: or }, { $set: { nextRunAt: new Date() } });
}

export async function cancelExecution(workspaceId: string, id: string, reason = 'cancelled_by_user'): Promise<boolean> {
  const r = await AutomationExecution.updateOne({ _id: id, workspaceId, status: { $in: ACTIVE_EXECUTION_STATUSES } }, { $set: { status: 'cancelled', completedAt: new Date(), exitReason: reason, leaseUntil: null } });
  return r.modifiedCount > 0;
}
export async function cancelWorkflowExecutions(workspaceId: string, workflowId: string, reason: string): Promise<number> {
  const r = await AutomationExecution.updateMany({ workspaceId, workflowId, status: { $in: ACTIVE_EXECUTION_STATUSES } }, { $set: { status: 'cancelled', completedAt: new Date(), exitReason: reason, leaseUntil: null } });
  return r.modifiedCount;
}
