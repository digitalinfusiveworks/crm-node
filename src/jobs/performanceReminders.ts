import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import { performancePerson, PerformanceRole } from '../utils/performanceRoles';
import { pingRecipients } from '../realtime/socket';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { PerformanceCycle as Cycle, PerformanceParticipant as Participant, PerformanceEvent as Event } from '../models/Performance';
import Notification from '../models/Notification';
import { flushPerformanceNotifications, flushPerformanceStageRequests } from '../services/performanceNotifications';
// Traverse bounded pages with a stable cursor; one large workspace must not starve later rows.
async function* pages(Model:any, query:any, size=100) {
  let after:any;
  while(true) {
    const rows=await Model.find(after?{$and:[query,{_id:{$gt:after}}]}:query).sort({_id:1}).limit(size);
    for(const row of rows)yield row;
    if(rows.length<size)break;
    const next=rows[rows.length-1]._id;
    if(String(next)===String(after))break;
    after=next;
  }
}
let running = false;
export async function runPerformanceReminders(now = new Date()) {
  if (running) return;
  running = true;
  try {
    // Retry durable action notifications independently of reminder traversal.
    const pending = pages(Participant,{'pendingNotifications.0': {$exists: true}});
    for await (const p of pending) await flushPerformanceNotifications(p);
    const pendingCycles = pages(Cycle,{'pendingStageNotification': {$exists:true}});
    for await (const c of pendingCycles) await flushPerformanceStageRequests(c);
    const cycles = pages(Cycle,{
      status: {
        $nin: ['DRAFT', 'COMPLETED', 'CANCELLED']
      },
      start: {
        $lte: now
      }
    });
    for await (const c of cycles) {
      if (await isSwitchedOff(c.workspaceId, 'hrms.performance')) continue;
      const kind = c.status === 'GOAL_SETTING' ? 'goals' : c.status === 'SELF_ASSESSMENT' ? 'self' : c.status === 'MANAGER_REVIEW' ? 'manager' : c.status === 'CALIBRATION' ? 'hr' : c.status === 'FINALIZATION' ? 'final' : null;
      if (!kind) continue;
      const due=kind==='goals'?c.goalDeadline:kind==='self'?c.selfDeadline:kind==='manager'?c.managerDeadline:c.ackDeadline;
      if (+new Date(due)-+now>86400000) continue;
      const query:any={workspaceId:c.workspaceId,cycleId:c._id,status:'ACTIVE'};
      if (kind==='self' || kind==='manager') query[kind+'.status']={$nin:['SUBMITTED','LOCKED']};
      const participants=pages(Participant,query);
      for await (const p of participants) {
        if (kind==='goals' && p.goals.length && p.goals.filter((g:any)=>g.status!=='CANCELLED').every((g:any)=>g.agreement==='APPROVED')) continue;
        let role:PerformanceRole=kind==='manager'?'manager':kind==='hr'?'hr':'employee',task:string=kind,tab=kind==='self'||kind==='manager'?'assessments':'goals';
        if (kind==='hr') {
          if (!['SUBMITTED','LOCKED'].includes(p.manager?.status) || p.appraisal?.calibration) continue;
          tab='calibration';
        }
        if (kind==='final') {
          const app=p.appraisal || {};
          if (app.appeals?.some((a:any)=>a.status==='OPEN')) {role='hr';task='appeal';tab='appeals';}
          else if (app.publications?.length && !app.correcting) {
            if(app.status!=='ACKNOWLEDGEMENT_PENDING')continue;
            role='employee';task='ack';tab='history';
          } else if (app.approval) {role='hr';task='publish';tab='appraisals';}
          else if (app.calculation && (!c.config.requiredCalibration || app.calibration)) {role='approver';task='approval';tab='appraisals';}
          else continue;
        }
        const recipient=performancePerson(p,c,role).id;
        if (!recipient) continue;
        const key=`reminder:${p._id}:${task}:${new Date(due).toISOString()}:${now.toISOString().slice(0,10)}:${recipient}`;
        await Event.updateOne({
          workspaceId: c.workspaceId,
          key
        }, {
          $setOnInsert: {
            workspaceId: c.workspaceId,
            key,
            recipientId: recipient,
            title: 'Performance task reminder',
            message: `${role==='hr'?'HR':role==='approver'?'Final approver':role==='manager'?'Manager':'Employee'} task for ${c.name} is due. Open Performance to review it.`,
            link: `/dashboard/performance?tab=${tab}&participantId=${p._id}`,
            status: 'PENDING'
          }
        }, {
          upsert: true
        });
      }
    }
    const events = pages(Event,{
      status: {
        $in: ['PENDING', 'FAILED']
      },
      key: {
        $not: /^email:/
      },
      attempts: {
        $lt: 5
      }
    });
    for await (const e of events) {
      if (await isSwitchedOff(e.workspaceId, 'hrms.performance')) continue; // stays pending
      try {
        const notificationId = new mongoose.Types.ObjectId(crypto.createHash('sha256').update(String(e.workspaceId) + ':' + e.key).digest('hex').slice(0, 24));
        const delivery=await Notification.updateOne({
          _id: notificationId
        }, {
          $setOnInsert: {
            workspaceId: e.workspaceId,
            source: 'activity',
            senderType: 'system',
            recipientType: 'user',
            recipientIds: [e.recipientId],
            title: e.title,
            message: e.message,
            link: e.link || '/dashboard/performance',
            meta: {
              module: 'performance',
              event: e.key
            }
          }
        }, {
          upsert: true
        });
        if (delivery?.upsertedCount) pingRecipients({recipientType:'user',recipientIds:[e.recipientId]});
        e.status = 'DONE';
        e.lastError = '';
        e.attempts++;
        await e.save();
      } catch {
        e.status = 'FAILED';
        e.lastError = 'In-app notification deferred.';
        e.attempts++;
        await e.save();
      }
    }
  } finally {
    running = false;
  }
}
export function startPerformanceReminders() {
  if (process.env.PERFORMANCE_REMINDERS_ENABLED === 'false') return;
  return cron.schedule('* * * * *', () => {
    void runPerformanceReminders().catch(e => console.error('[performance reminders]', e.name));
  });
}
