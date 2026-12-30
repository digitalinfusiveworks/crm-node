import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {PerformanceCycle as Cycle, PerformanceParticipant as Participant, PerformanceEvent as Event} from '../src/models/Performance';
import Notification from '../src/models/Notification';
import {listNotifications} from '../src/controllers/notification';
import {queuePerformanceNotification, flushPerformanceNotifications, queuePerformanceRoleRequest, flushPerformanceStageRequests} from '../src/services/performanceNotifications';
import {runPerformanceReminders} from '../src/jobs/performanceReminders';

const chain = (rows: any[]) => {
  const q: any = {sort: () => q, limit: () => q, then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject)};
  return q;
};
test('FIX 4: worker retries durable notification intents and tolerates cleanup failures', async t => {
  t.after(() => mock.restoreAll());
  const p = new Participant({workspaceId: new mongoose.Types.ObjectId(), cycleId: new mongoose.Types.ObjectId(), employeeId: new mongoose.Types.ObjectId()});
  queuePerformanceNotification(p, p.workspaceId, 'publish', 'Result', 'Review result');
  const intent = p.pendingNotifications[0], delivered = new Map(); let failCleanup = true;
  mock.method(Event, 'updateOne', async (q: any, u: any) => {delivered.set(q.key, u.$setOnInsert); return {};});
  mock.method(Participant, 'updateOne', async (q: any, u: any) => {
    assert.equal(String(q._id), String(p._id)); assert.equal(String(q.workspaceId), String(p.workspaceId));
    assert.ok(u.$pull.pendingNotifications); assert.equal(u.$set, undefined);
    if (failCleanup) throw new Error('Interrupted cleanup'); return {matchedCount: 1};
  });
  await flushPerformanceNotifications(p);
  assert.equal(p.pendingNotifications.length, 1); assert.equal(delivered.size, 1);
  failCleanup = false;
  mock.method(Participant, 'find', (q: any) => {assert.deepEqual(q, {'pendingNotifications.0': {$exists: true}}); return chain([p]);});
  mock.method(Cycle, 'find', () => chain([])); mock.method(Event, 'find', () => chain([]));
  await runPerformanceReminders();
  assert.equal(delivered.size, 1); assert.equal(p.pendingNotifications.length, 0);
  assert.match(delivered.get(intent.key).link, /tab=history&participantId=/);
});

test('FIX 13: Performance filter works while existing filters and unknown-module rejection stay intact', async t => {
  t.after(() => mock.restoreAll());
  let pipeline: any;
  mock.method(Notification, 'aggregate', async (p: any) => {pipeline = p; return [{metadata: [{total: 0}], data: []}];});
  for (const modules of ['performance', 'lead', 'deal', 'task', 'general', 'performance,leaveRequest']) {
    let code = 200, body: any;
    const res: any = {status: (n: number) => {code = n; return res;}, json: (b: any) => {body = b; return res;}};
    await listNotifications({userId: String(new mongoose.Types.ObjectId()), workspaceId: String(new mongoose.Types.ObjectId()), query: {modules}} as any, res);
    assert.equal(code, 200); assert.equal(body.total, 0); assert.ok(pipeline[0].$match.$and);
  }
  let code = 200;
  const res: any = {status: (n: number) => {code = n; return res;}, json: () => res};
  await listNotifications({userId: String(new mongoose.Types.ObjectId()), workspaceId: String(new mongoose.Types.ObjectId()), query: {modules: 'invented'}} as any, res);
  assert.equal(code, 400);
});


test('overlapping role assignments deduplicate one request per person/event and route appeals to HR',()=>{
  const person=new mongoose.Types.ObjectId(),employeeId=new mongoose.Types.ObjectId(),workspaceId=new mongoose.Types.ObjectId();
  const p=new Participant({workspaceId,cycleId:new mongoose.Types.ObjectId(),employeeId,managerId:person,managerType:'TeamMember',hrId:person,hrType:'TeamMember'});
  const c={workspaceId,config:{assignmentVersion:2,approverId:person,approverType:'TeamMember'}};
  for(const role of ['manager','hr','approver'] as const)queuePerformanceRoleRequest(p,c,role,'shared-event','Request','One person should receive one request');
  assert.equal(p.pendingNotifications.length,1);assert.equal(String(p.pendingNotifications[0].recipientId),String(person));
  p.appraisal.appeals=[{id:'appeal-1',status:'OPEN'}];
  queuePerformanceRoleRequest(p,c,'hr','appeal-submitted','Appeal','Review appeal');
  assert.match(p.pendingNotifications[1].link,/tab=appeals&participantId=/);
});
test('a stage notification marker survives delivery failure and retries without duplicate events',async t=>{
  t.after(()=>mock.restoreAll());
  const recipient=new mongoose.Types.ObjectId(),wid=new mongoose.Types.ObjectId();
  const c:any={_id:new mongoose.Types.ObjectId(),workspaceId:wid,config:{requiredCalibration:true},pendingStageNotification:{phase:'CALIBRATION',revision:3}};
  const p=new Participant({workspaceId:wid,cycleId:c._id,employeeId:new mongoose.Types.ObjectId(),hrId:recipient,hrType:'TeamMember',manager:{status:'SUBMITTED',submittedAt:new Date('2026-11-13T00:00:00Z')}});
  mock.method(Participant,'find',()=>Promise.resolve([p]));
  let failing=true,clear=0;const queued=new Map();
  mock.method(Event,'updateOne',async(q:any,u:any)=>{if(failing)throw Error('Temporary delivery failure');queued.set(q.key,u.$setOnInsert);return{};});
  mock.method(Cycle,'updateOne',async()=>{clear++;return{};});
  await flushPerformanceStageRequests(c);assert.ok(c.pendingStageNotification);assert.equal(clear,0);
  failing=false;await flushPerformanceStageRequests(c);assert.equal(c.pendingStageNotification,undefined);assert.equal(queued.size,1);
  assert.equal(String([...queued.values()][0].recipientId),String(recipient));
});


test('deadline reminders follow HR, final approver, publishing and appeal responsibilities',async t=>{
  t.after(()=>mock.restoreAll());
  const now=new Date('2026-11-13T10:00:00Z'),wid=new mongoose.Types.ObjectId(),hid=new mongoose.Types.ObjectId(),fid=new mongoose.Types.ObjectId(),eid=new mongoose.Types.ObjectId();
  const c:any={_id:new mongoose.Types.ObjectId(),workspaceId:wid,name:'Role review',status:'CALIBRATION',start:new Date('2026-11-01'),ackDeadline:new Date('2026-11-13T12:00:00Z'),config:{approverId:fid,approverType:'TeamMember',requiredCalibration:true}};
  const p:any=new Participant({workspaceId:wid,cycleId:c._id,employeeId:eid,hrId:hid,hrType:'TeamMember',manager:{status:'SUBMITTED'},appraisal:{status:'CALIBRATION',calculation:{rating:4},publications:[]}});
  const sent:any[]=[];
  mock.method(Cycle,'find',(q:any)=>chain(q.pendingStageNotification?[]:[c]));
  mock.method(Participant,'find',(q:any)=>chain(q['pendingNotifications.0']?[]:[p]));
  mock.method(Event,'find',()=>chain([]));
  mock.method(Event,'updateOne',async(_q:any,u:any)=>{sent.push(u.$setOnInsert);return{};});
  await runPerformanceReminders(now);assert.equal(String(sent.at(-1).recipientId),String(hid));assert.match(sent.at(-1).link,/tab=calibration/);
  c.status='FINALIZATION';p.appraisal.calibration={rating:4};
  await runPerformanceReminders(now);assert.equal(String(sent.at(-1).recipientId),String(fid));
  p.appraisal.approval={actorId:fid};await runPerformanceReminders(now);assert.equal(String(sent.at(-1).recipientId),String(hid));
  p.appraisal.publications=[{version:1}];p.appraisal.status='APPEAL_OPEN';p.appraisal.appeals=[{status:'OPEN'}];
  await runPerformanceReminders(now);assert.equal(String(sent.at(-1).recipientId),String(hid));assert.match(sent.at(-1).link,/tab=appeals/);
  p.appraisal.appeals=[];p.appraisal.status='ACKNOWLEDGEMENT_PENDING';
  await runPerformanceReminders(now);assert.equal(String(sent.at(-1).recipientId),String(eid));assert.match(sent.at(-1).link,/tab=history/);
});

test('reminder traversal reaches cycles and employees beyond the first page',async t=>{
  t.after(()=>mock.restoreAll());const wid=new mongoose.Types.ObjectId(),now=new Date('2026-11-13T10:00:00Z');
  const cycles=Array.from({length:205},()=>({_id:new mongoose.Types.ObjectId(),workspaceId:wid,name:'Paged review',status:'SELF_ASSESSMENT',start:new Date('2026-11-01'),selfDeadline:new Date('2026-11-13T12:00:00Z'),config:{}}));
  const people=new Map(cycles.map(c=>[String(c._id),Array.from({length:105},()=>({_id:new mongoose.Types.ObjectId(),employeeId:new mongoose.Types.ObjectId(),self:{status:'OPEN'}}))]));
  function page(rows:any[],q:any){const base=q.$and?.[0] || q,after=q.$and?.[1]?._id?.$gt;let values=after?rows.filter(r=>String(r._id)>String(after)):rows;const query:any={sort:()=>{values.sort((a,b)=>String(a._id).localeCompare(String(b._id)));return query;},limit:(n:number)=>{values=values.slice(0,n);return query;},then:(a:any,b:any)=>Promise.resolve(values).then(a,b)};return query;}
  mock.method(Cycle,'find',(q:any)=>page(q.pendingStageNotification?[]:cycles,q));
  mock.method(Participant,'find',(q:any)=>{const base=q.$and?.[0]||q;return page(base['pendingNotifications.0']?[]:people.get(String(base.cycleId))||[],q);});
  mock.method(Event,'find',()=>chain([]));const keys=new Set();mock.method(Event,'updateOne',async(q:any)=>{keys.add(q.key);return{};});
  await runPerformanceReminders(now);assert.equal(keys.size,205*105);
});
