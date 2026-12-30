/**
 * Time-based triggers (no contact, no response, inactive, follow-up due / overdue).
 *
 * These have no CRM "event", so a job looks for records whose trigger moment has just passed. Each workflow has its
 * own threshold, so the scan runs per workflow, and each candidate carries an event key that includes the workflow and
 * the exact value that caused it (e.g. the lastActivityAt it was inactive since) — scanning twice can never enrol twice,
 * and a lead that becomes active and then inactive again is a new occurrence.
 *
 * "Which records?" Only ones whose trigger moment is inside [activation (or lookback), now], so activating a workflow
 * does not suddenly message every old record — unless the workflow explicitly says `enrollExisting` (then: the last
 * `lookbackDays`, default 30).
 */
import { isSwitchedOff } from '../workspaceSwitch';
import AutomationCommLog from '../../models/AutomationCommLog';
import AutomationWorkflow from '../../models/AutomationWorkflow';
import Deal from '../../models/Deal';
import Lead from '../../models/Lead';
import { loadRecord } from './context';
import { frozenDefinition } from './engine';
import { enrolIfMatching } from './events';
import { UNIT_MS } from './rules';

const TIME_TRIGGERS = ['no_contact_activity', 'no_response', 'lead_inactive', 'followup_due', 'followup_overdue'];
const BATCH = 200;
const CLOSED_LEAD = ['Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted'];

export async function scanTimeTriggers(now: Date = new Date()): Promise<number> {
  const wfs: any[] = await AutomationWorkflow.find({ status: 'active', publishedTriggerType: { $in: TIME_TRIGGERS } }).lean();
  let enrolled = 0;
  for (const wf of wfs) {
    if (await isSwitchedOff(wf.workspaceId, 'crm.automation.workflows')) continue;
    try { enrolled += await scanWorkflow(wf, now); } catch (e) { console.error('[automation] scan failed', String(wf._id), e); }
  }
  return enrolled;
}

export async function scanWorkflow(wf: any, now: Date): Promise<number> {
  const def = await frozenDefinition(wf._id, wf.publishedVersion);
  if (!def) return 0;
  const cfg = def.trigger.config ?? {};
  const lookback = Math.min(Math.max(Number(cfg.lookbackDays) || 30, 1), 365) * UNIT_MS.days;
  const activated = wf.activatedAt ? new Date(wf.activatedAt).getTime() : now.getTime();
  const since = new Date(cfg.enrollExisting ? now.getTime() - lookback : Math.max(activated, now.getTime() - lookback));
  const ws = String(wf.workspaceId);
  let n = 0;
  const go = async (type: 'lead' | 'deal', id: unknown, key: string) => {
    const rec = await loadRecord(ws, type, String(id));
    if (!rec || rec.gone) return;
    const r = await enrolIfMatching(wf, def, rec, key, {});
    if (r.status === 'enrolled') n++;
  };

  switch (def.trigger.type) {
    case 'lead_inactive':
    case 'no_contact_activity': {
      const ms = def.trigger.type === 'lead_inactive' ? Number(cfg.afterDays) * UNIT_MS.days : Number(cfg.afterHours) * UNIT_MS.hours;
      if (!(ms > 0)) return 0;
      const rows = await Lead.find({ workspaceId: ws, isDeleted: false, isSpam: false, status: { $nin: CLOSED_LEAD as any }, lastActivityAt: { $gte: new Date(since.getTime() - ms), $lte: new Date(now.getTime() - ms) } }).select('_id lastActivityAt').sort({ lastActivityAt: 1 }).limit(BATCH).lean();
      for (const l of rows as any[]) await go('lead', l._id, `${def.trigger.type}:${wf._id}:${l._id}:${new Date(l.lastActivityAt).getTime()}`);
      break;
    }
    case 'no_response': {
      const ms = Number(cfg.afterHours) * UNIT_MS.hours;
      if (!(ms > 0)) return 0;
      const logs = await AutomationCommLog.find({ workspaceId: ws, direction: 'out', leadId: { $ne: null }, status: { $in: ['sent', 'delivered', 'read'] }, repliedAt: null, createdAt: { $gte: new Date(since.getTime() - ms), $lte: new Date(now.getTime() - ms) } }).sort({ createdAt: 1 }).limit(BATCH).lean();
      for (const log of logs as any[]) {
        const lead: any = await Lead.findOne({ _id: log.leadId, workspaceId: ws }).select('lastActivityAt').lean();
        if (!lead || new Date(lead.lastActivityAt).getTime() > new Date(log.createdAt).getTime()) continue; // someone has been in touch since
        if (await AutomationCommLog.exists({ workspaceId: ws, direction: 'in', leadId: log.leadId, createdAt: { $gte: log.createdAt } })) continue;
        await go('lead', log.leadId, `no_response:${wf._id}:${log._id}`);
      }
      break;
    }
    case 'followup_due':
    case 'followup_overdue': {
      const due = def.trigger.type === 'followup_due';
      const ms = (due ? Number(cfg.leadMinutes ?? 60) : Number(cfg.graceMinutes ?? 60)) * UNIT_MS.minutes;
      const from = new Date(due ? since.getTime() + ms : since.getTime() - ms);
      const to = new Date(due ? now.getTime() + ms : now.getTime() - ms);
      const range = { $gte: from, $lte: to };
      const leads = await Lead.find({ workspaceId: ws, isDeleted: false, isSpam: false, status: { $nin: CLOSED_LEAD as any }, followUpDate: range }).select('_id followUpDate').sort({ followUpDate: 1 }).limit(BATCH).lean();
      for (const l of leads as any[]) await go('lead', l._id, `${def.trigger.type}:${wf._id}:lead:${l._id}:${new Date(l.followUpDate).getTime()}`);
      const deals = await Deal.find({ workspaceId: ws, isDeleted: false, isSpam: false, stage: { $nin: ['won', 'lost'] }, followUpDate: range }).select('_id followUpDate').sort({ followUpDate: 1 }).limit(BATCH).lean();
      for (const d of deals as any[]) await go('deal', d._id, `${def.trigger.type}:${wf._id}:deal:${d._id}:${new Date(d.followUpDate).getTime()}`);
      break;
    }
    default: return 0;
  }
  return n;
}
