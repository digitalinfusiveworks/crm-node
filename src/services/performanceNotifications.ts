import crypto from 'crypto';
import { performancePerson, PerformanceRole } from '../utils/performanceRoles';
import { PerformanceEvent as Event, PerformanceParticipant as Participant, PerformanceCycle as Cycle } from '../models/Performance';

export function performanceRequestKey(p: any, kind: string, recipientId: any): string {
  const token=kind==='hr-review-request' && p.manager?.submittedAt ? new Date(p.manager.submittedAt).toISOString()
    : kind==='manager-review-request' && p.self?.submittedAt ? new Date(p.self.submittedAt).toISOString()
    : kind==='final-approval-request' ? crypto.createHash('sha256').update(JSON.stringify([p.appraisal?.calculation,p.appraisal?.calibration])).digest('hex').slice(0,20)
    : kind==='publish-request' && p.appraisal?.approval?.at ? new Date(p.appraisal.approval.at).toISOString()
    : kind==='appeal-submitted' && p.appraisal?.appeals?.length ? p.appraisal.appeals.at(-1).id : String(p.__v || 0);
  return `${p._id}:${kind}:${token}:${recipientId}`;
}

// Persist the intent with the participant's normal optimistic-concurrency save.
// This needs neither a transaction nor a separate Mongo deployment mode.
export function queuePerformanceNotification(p: any, workspaceId: any, kind: string,
  title: string, message: string, recipientId: any = p.employeeId, targetTab?: string) {
  if (!recipientId) return;
  const tab = targetTab || ({publish:'history','peer-invite':'peer','appeal-submitted':'appeals','appeal-resolved':'history',
    'self-review-request':'assessments','manager-review-request':'assessments','hr-review-request':'appraisals',
    'final-approval-request':'appraisals','publish-request':'appraisals'} as any)[kind] || 'goals';
  p.pendingNotifications ||= [];
  const key = performanceRequestKey(p,kind,recipientId);
  if (p.pendingNotifications.some((v: any) => v.key === key)) return;
  p.pendingNotifications.push({workspaceId, key,
    recipientId, title, message,
    link: `/dashboard/performance?tab=${tab}&participantId=${encodeURIComponent(String(p._id))}`});
}

export async function flushPerformanceNotifications(p: any) {
  const pending = p.pendingNotifications || [];
  if (!pending.length) return;
  const queued: string[] = [];
  for (const intent of pending) {
    try {
      await Event.updateOne({workspaceId: p.workspaceId, key: intent.key},
        {$setOnInsert: {...(intent.toObject ? intent.toObject() : intent), status: 'PENDING'}}, {upsert: true});
      queued.push(intent.key);
    } catch {
      // The saved intent remains available to the worker, including after restart.
      console.warn('[performance] Saved action; notification queue deferred.');
    }
  }
  if (!queued.length) return;
  try {
    // Delivery metadata does not change the business revision or replace other intents.
    await Participant.updateOne({_id: p._id, workspaceId: p.workspaceId},
      {$pull: {pendingNotifications: {key: {$in: queued}}}});
    p.pendingNotifications = pending.filter((v: any) => !queued.includes(v.key));
  } catch {
    // Event keys make replay safe if cleanup fails after a successful event write.
    console.warn('[performance] Notification queued; outbox cleanup deferred.');
  }
}

/** A request is addressed to an assigned role holder, with one intent per recipient/event. */
export function queuePerformanceRoleRequest(p: any, c: any, role: PerformanceRole, kind: string,
  title: string, message: string, tab?: string) {
  const person = performancePerson(p, c, role);
  queuePerformanceNotification(p, p.workspaceId || c.workspaceId, kind, title, message, person.id, tab);
}

/** Cycle stage changes keep a durable marker until all role requests have been queued. */
export async function flushPerformanceStageRequests(c: any) {
  const marker = c.pendingStageNotification;
  if (!marker) return;
  try {
    if (['COMPLETED','CANCELLED'].includes(c.status)) {await Cycle.updateOne({_id:c._id,'pendingStageNotification.revision':marker.revision},{$unset:{pendingStageNotification:1}});c.pendingStageNotification=undefined;return;}
    const people = await Participant.find({workspaceId:c.workspaceId,cycleId:c._id,status:'ACTIVE'});
    for (const p of people) {
      if (p.appraisal?.publications?.length && !p.appraisal.correcting) continue;
      const submitted = (value: any) => ['SUBMITTED','LOCKED'].includes(value);
      let role: PerformanceRole, kind: string, tab: string, title: string;
      if (marker.phase === 'SELF_ASSESSMENT' && !submitted(p.self?.status)) {
        role='employee';kind='self-review-request';tab='assessments';title='Complete your self-review';
      } else if (marker.phase === 'MANAGER_REVIEW' && !submitted(p.manager?.status)) {
        role='manager';kind='manager-review-request';tab='assessments';title='Manager assessment requested';
      } else if (marker.phase === 'CALIBRATION' && submitted(p.manager?.status) && !p.appraisal?.calibration) {
        role='hr';kind='hr-review-request';tab='calibration';title='HR rating check requested';
      } else if (marker.phase === 'FINALIZATION' && p.appraisal?.calculation && (!c.config.requiredCalibration || p.appraisal.calibration) && !p.appraisal.approval) {
        role='approver';kind='final-approval-request';tab='appraisals';title='Final appraisal approval requested';
      } else continue;
      const recipient=performancePerson(p,c,role);
      if (!recipient.id) continue;
      const key=performanceRequestKey(p,kind,recipient.id);
      await Event.updateOne({workspaceId:c.workspaceId,key},{$setOnInsert:{workspaceId:c.workspaceId,key,recipientId:recipient.id,
        title,message:`${p.employeeName}: ${title.toLowerCase()}.`,link:`/dashboard/performance?tab=${tab}&participantId=${p._id}`,status:'PENDING'}},{upsert:true});
    }
    await Cycle.updateOne({_id:c._id,workspaceId:c.workspaceId,'pendingStageNotification.revision':marker.revision},{$unset:{pendingStageNotification:1}});
    c.pendingStageNotification=undefined;
  } catch { console.warn('[performance] Stage requests saved for retry.'); }
}
