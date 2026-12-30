/**
 * CRM Event Publisher + Trigger Listener.
 *
 * Controllers call `emitCrmEvent(...)` after the CRM change has been saved. It is fire-and-forget and NEVER throws
 * into the caller: automation must not be able to break a lead save. Events are recorded with a unique key per
 * workspace, so a repeated event is a no-op; enrolment is idempotent on (workflow, event) as well.
 *
 * Changes made BY automation (status/tag/note steps) deliberately do not publish events, so a workflow can never
 * trigger itself or another workflow in a loop.
 */
import AutomationEvent from '../../models/AutomationEvent';
import AutomationWorkflow from '../../models/AutomationWorkflow';
import { RecordCtx, loadRecord } from './context';
import { enrol, frozenDefinition, EnrolResult } from './engine';
import { RecordType, TRIGGER_BY_TYPE, matchesFilters, matchesTriggerConfig } from './rules';
import { IWorkflowDefinition } from '../../models/AutomationWorkflow';

export interface CrmEvent {
  workspaceId: string;
  type: string;
  recordType: RecordType;
  recordId: string;
  /** Unique per real-world occurrence. Default: `${type}:${recordId}` (once per record, e.g. lead_created). */
  eventKey?: string;
  data?: { toStatus?: string; fromStatus?: string; toStage?: string; fromStage?: string; [k: string]: any };
}

const pending = new Set<Promise<unknown>>();
/** Resolves when every in-flight automation event has been handled (used by tests and graceful shutdown). */
export const flushAutomationEvents = async (): Promise<void> => { while (pending.size) await Promise.allSettled([...pending]); };

export function emitCrmEvent(e: CrmEvent): void {
  const p = handleCrmEvent(e).catch((err) => console.error('[automation] event failed', e.type, err));
  pending.add(p);
  p.finally(() => pending.delete(p));
}

/** Match one record against one published workflow and enrol it if the trigger config + entry filters allow. */
export async function enrolIfMatching(wf: any, def: IWorkflowDefinition, rec: RecordCtx, eventKey: string, data: CrmEvent['data'] = {}, eventId?: unknown): Promise<EnrolResult> {
  const trig = TRIGGER_BY_TYPE[def.trigger.type];
  if (!trig || (trig.record !== 'either' && trig.record !== rec.type)) return { status: 'skipped', reason: 'record_type' };
  const facts = { ...rec.facts, ownerIds: rec.ownerIds, toStatus: data.toStatus ?? null, toStage: data.toStage ?? null };
  if (!matchesTriggerConfig(def.trigger.type, def.trigger.config, facts)) return { status: 'skipped', reason: 'trigger_config' };
  const m = matchesFilters(def.trigger.filters, facts);
  if (!m.ok) return { status: 'skipped', reason: `filter_${m.reason}` };
  return enrol({ workflow: wf, def, rec, eventKey, eventId });
}

export async function handleCrmEvent(e: CrmEvent): Promise<number> {
  const wfs: any[] = await AutomationWorkflow.find({ workspaceId: e.workspaceId, status: 'active', publishedTriggerType: e.type }).lean();
  if (!wfs.length) return 0;
  const eventKey = e.eventKey || `${e.type}:${e.recordId}`;
  let ev: any;
  try {
    ev = await AutomationEvent.create({ workspaceId: e.workspaceId, type: e.type, recordType: e.recordType, recordId: e.recordId, eventKey, data: e.data ?? {} });
  } catch (err: any) { if (err?.code === 11000) return 0; throw err; }
  const rec = await loadRecord(e.workspaceId, e.recordType, e.recordId);
  if (!rec || rec.gone) return 0;
  let n = 0;
  for (const wf of wfs) {
    const def = await frozenDefinition(wf._id, wf.publishedVersion);
    if (!def) continue;
    const r = await enrolIfMatching(wf, def, rec, eventKey, e.data, ev._id);
    if (r.status === 'enrolled') n++;
  }
  if (n) await AutomationEvent.updateOne({ _id: ev._id }, { $set: { enrolled: n } });
  return n;
}
