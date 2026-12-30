import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import * as M from '../src/models/Meetings';
import User from '../src/models/User';
import TeamMember from '../src/models/TeamMember';
import * as G from '../src/services/meetingsGoogle';
import {applyGoogleEvent,googleEventData,syncGoogleConnection,useGoogleVersion} from '../src/services/meetingsImport';
import {canEdit,canCancel,visibility} from '../src/services/meetingsAccess';
import {reminderIsDue} from '../src/jobs/meetingReminders';
import {includeStoredGoogleBusy} from '../src/services/meetingsEngine';
import {encryptValue} from '../src/utils/encryption';
process.env.JWT_SECRET='local-calendar-regression-secret';
process.env.GOOGLE_CLIENT_ID='test';process.env.GOOGLE_CLIENT_SECRET='test';process.env.GOOGLE_REDIRECT_URI='http://localhost/test';
const oid=()=>new mongoose.Types.ObjectId();
function fixture(t:any) {
  t.after(()=>{mock.restoreAll();G.__setFetch(null);});
  const rows=new Map<string,any>(),activities:any[]=[],jobs:any[]=[];
  const c:any={_id:oid(),workspaceId:oid(),userId:oid(),status:'connected',provider:'google',selectedCalendarId:'primary',providerAccountEmail:'me@example.test',accessTokenEnc:encryptValue('mock-token'),tokenExpiresAt:new Date(Date.now()+3600000)};
  const val=(o:any,k:string)=>k.split('.').reduce((v,p)=>v?.[p],o);
  const same=(a:any,b:any)=>a==null&&b==null||String(a)===String(b);
  function match(o:any,q:any):boolean{return Object.entries(q).every(([k,v]:any)=>{
    if(k==='$or')return v.some((x:any)=>match(o,x));if(k==='$and')return v.every((x:any)=>match(o,x));const x=val(o,k);
    if(v&&typeof v==='object' && !(v instanceof mongoose.Types.ObjectId)&&!(v instanceof Date))return Object.entries(v).every(([op,w]:any)=>op==='$in'?w.some((a:any)=>same(x,a)):op==='$ne'?!same(x,w):op==='$type'?typeof x===w:op==='$gt'?x>w:op==='$lt'?x<w:op==='$exists'?(x!==undefined)===w:true);
    return Array.isArray(x)?x.some(a=>same(a,v)):same(x,v);
  });}
  const get=(q:any)=>[...rows.values()].find(r=>match(r,q));
  const query=(items:any[])=>{const q:any={lean:async()=>items,select:()=>q,sort:()=>q,limit:()=>q,cursor:async function*(){yield*items.map(r=>new M.Meeting(r));},then:(a:any,b:any)=>Promise.resolve(items.map(r=>new M.Meeting(r))).then(a,b)};return q;};
  mock.method(M.Meeting,'findOne',async(q:any)=>{const r=get(q);return r?new M.Meeting(r):null;});
  // Like a real Mongoose query: awaitable (returns a document) and .lean() (returns the plain row).
  mock.method(M.Meeting,'findById',(id:any)=>{const r=rows.get(String(id));const q:any={lean:async()=>r??null,select:()=>q,sort:()=>q,populate:()=>q,exec:async()=>(r?new M.Meeting(r):null),then:(a:any,b:any)=>Promise.resolve(r?new M.Meeting(r):null).then(a,b)};return q;});
  mock.method(M.Meeting,'find',q=>query([...rows.values()].filter(r=>match(r,q))));
  mock.method(M.Meeting,'findOneAndUpdate',async(q:any,u:any)=>{let r=get(q);if(!r){r=new M.Meeting({...u.$setOnInsert,...q}).toObject();rows.set(String(r._id),r);}return new M.Meeting(r);});
  mock.method(M.Meeting,'updateOne',async(q:any,u:any)=>{const r=get(q);if(!r)return {matchedCount:0};for(const [k,v]of Object.entries(u.$set || {})){const parts=k.split('.');let o=r;for(const p of parts.slice(0,-1))o=o[p] ||= {};o[parts.at(-1)!]=v;}for(const [k,v] of Object.entries(u.$inc || {}) as any)r[k]=(r[k]||0)+v;for(const k of Object.keys(u.$unset || {})){const parts=k.split('.');let o=r;for(const p of parts.slice(0,-1))o=o[p];delete o[parts.at(-1)!];}return {matchedCount:1};});
  mock.method(M.CalendarConnection,'findOne',()=>({lean:async()=>c} as any));
  mock.method(M.CalendarConnection,'updateOne',async(_q:any,u:any)=>{Object.assign(c,u.$set || {});return {matchedCount:1};});
  mock.method(M.CalendarSyncJob,'updateOne',async(_q:any,u:any)=>{jobs.push(u);return{};});
  mock.method(M.CalendarSyncJob,'updateMany',async()=>({modifiedCount:1}));
  mock.method(M.MeetingActivity,'create',async(a:any)=>{activities.push(a);return a;});
  mock.method(User,'findById',()=>({select:()=>({lean:async()=>({email:'me@example.test'})})} as any));
  mock.method(User,'find',()=>({select:()=>({lean:async()=>[]})} as any));
  mock.method(TeamMember,'find',()=>({select:()=>({lean:async()=>[]})} as any));
  const ev=(extra:any={})=>({id:'google-event',etag:'v1',summary:'From Google',status:'confirmed',organizer:{self:true,email:c.providerAccountEmail},start:{dateTime:'2026-11-14T09:00:00Z'},end:{dateTime:'2026-11-14T10:00:00Z'},...extra});
  return {c,rows,activities,jobs,ev};
}
test('Google-created events import once, preserve recurrence, update and cancel without sending CRM invites',async t=>{
 const {c,rows,activities,ev}=fixture(t);
 assert.equal(await applyGoogleEvent(c,'primary',ev({recurringEventId:'series'})),'imported');
 assert.equal(await applyGoogleEvent(c,'primary',ev({recurringEventId:'series'})),'unchanged');assert.equal(rows.size,1);
 assert.equal(await applyGoogleEvent(c,c.providerAccountEmail,ev({recurringEventId:'series'})),'unchanged');assert.equal(rows.size,1);
 let row=[...rows.values()][0];assert.equal(row.origin,'google');assert.equal(row.externalInvitees.length,0);assert.equal(row.calendar.recurringEventId,'series');assert.equal(row.calendar.readOnly,false);
 await applyGoogleEvent(c,'primary',ev({etag:'v2',summary:'Moved',start:{dateTime:'2026-11-15T09:00:00Z'},end:{dateTime:'2026-11-15T10:00:00Z'}}));
 row=[...rows.values()][0];assert.equal(row.title,'Moved');assert.equal(row.startAt.toISOString(),'2026-11-15T09:00:00.000Z');
 await applyGoogleEvent(c,'primary',{id:'google-event',status:'cancelled',etag:'v3'});assert.equal(row.status,'cancelled');assert.ok(activities.some(a=>a.action==='google.cancelled'));
});
test('Google deletion preserves completed, no-show and CRM-cancelled outcomes while cancelling open meetings once',async t=>{
 const {c,rows,activities,ev}=fixture(t);
 for(const status of ['completed','no_show','cancelled','confirmed']){
  const row=new M.Meeting({workspaceId:c.workspaceId,hostUserId:c.userId,createdBy:c.userId,title:status,startAt:new Date('2026-11-14T09:00Z'),endAt:new Date('2026-11-14T10:00Z'),timezone:'UTC',status,cancelReason:status==='cancelled'?'Customer request':undefined,cancelledAt:status==='cancelled'?new Date('2026-11-12T00:00Z'):undefined,calendar:{connectionId:c._id,calendarId:'primary',eventId:'google-event-'+status,syncStatus:'synced'}}).toObject();
  rows.set(String(row._id),row);
  const event=ev({id:'google-event-'+status,status:'cancelled'});
  await applyGoogleEvent(c,'primary',event);await applyGoogleEvent(c,'primary',event);
  assert.equal(row.status,status==='confirmed'?'cancelled':status);
  if(status==='cancelled'){assert.equal(row.cancelReason,'Customer request');assert.equal(row.cancelledAt.toISOString(),'2026-11-12T00:00:00.000Z');}
  if(status==='confirmed'){assert.equal(row.calendar.googlePreviousStatus,'confirmed');assert.equal(row.cancelReason,'Cancelled in Google Calendar');}
 }
 assert.equal(activities.filter(a=>a.action==='google.cancelled').length,1);
});
test('Google restoration recovers the previous open status and never reopens a locally cancelled meeting',async t=>{
 const {c,rows,ev}=fixture(t);
 const row=new M.Meeting({workspaceId:c.workspaceId,hostUserId:c.userId,createdBy:c.userId,title:'Public booking',origin:'booking_page',startAt:new Date('2026-11-14T09:00Z'),endAt:new Date('2026-11-14T10:00Z'),timezone:'UTC',status:'confirmed',calendar:{connectionId:c._id,calendarId:'primary',eventId:'google-event',syncStatus:'synced'}}).toObject();rows.set(String(row._id),row);
 await applyGoogleEvent(c,'primary',ev({status:'cancelled'}));
 assert.equal(row.calendar.googlePreviousStatus,'confirmed');
 await applyGoogleEvent(c,'primary',ev({status:'confirmed',etag:'v2'}));
 assert.equal(row.status,'confirmed');assert.equal(row.calendar.googleCancelled,false);assert.equal(row.calendar.googlePreviousStatus,undefined);
 row.status='cancelled';row.cancelReason='Cancelled locally';row.cancelledAt=new Date('2026-11-13T00:00Z');
 await applyGoogleEvent(c,'primary',ev({status:'confirmed',etag:'v3'}));
 assert.equal(row.status,'cancelled');assert.equal(row.cancelReason,'Cancelled locally');
});
test('zero-minute reminder due window includes a missed start and excludes late retries',()=>{
 const now=new Date('2026-11-23T10:00:00Z');
 assert.equal(reminderIsDue(new Date('2026-11-23T10:00:00Z'),0,now),true);
 assert.equal(reminderIsDue(new Date('2026-11-23T09:57:00Z'),0,now),true);
 assert.equal(reminderIsDue(new Date('2026-11-23T09:54:59Z'),0,now),false);
 assert.equal(reminderIsDue(new Date('2026-11-23T10:30:00Z'),30,now),true);
});
test('stored Google events honor the busy toggle while CRM-created meetings always remain busy',()=>{
 const active=new Set(['conn-on']);
 assert.equal(includeStoredGoogleBusy('google','conn-on',active),true);
 assert.equal(includeStoredGoogleBusy('google','conn-off',active),false);
 assert.equal(includeStoredGoogleBusy('internal','conn-off',active),true);
 assert.equal(includeStoredGoogleBusy('booking_page',null,active),true);
});
test('live Google busy intervals release and return when the toggle changes',async t=>{
 const {c}=fixture(t);c.useFreeBusy=true;
 G.__setFetch(async()=>new Response(JSON.stringify({calendars:{primary:{busy:[{start:'2026-11-23T10:00:00Z',end:'2026-11-23T11:00:00Z'}]}}}),{status:200}));
 const from=new Date('2026-11-23T09:00:00Z'),to=new Date('2026-11-23T12:00:00Z');
 assert.equal((await G.googleBusy(c.workspaceId,c.userId,from,to)).length,1);
 c.useFreeBusy=false;assert.deepEqual(await G.googleBusy(c.workspaceId,c.userId,from,to),[]);
 c.useFreeBusy=true;assert.equal((await G.googleBusy(c.workspaceId,c.userId,from,to)).length,1);
});
test('an attendee who needs to reconnect cannot block availability while the host still requires it', async t => {
  const { c } = fixture(t);
  c.useFreeBusy = true;
  c.status = 'error';
  const from = new Date('2026-11-24T09:00:00Z');
  const to = new Date('2026-11-24T12:00:00Z');
  const attendee = { allowReconnectRequired: true };
  assert.deepEqual(await G.googleBusy(c.workspaceId, c.userId, from, to, undefined, attendee), []);
  await assert.rejects(G.googleBusy(c.workspaceId, c.userId, from, to), { code: 'CALENDAR_AVAILABILITY_UNAVAILABLE' });
  c.status = 'not_connected';
  assert.deepEqual(await G.googleBusy(c.workspaceId, c.userId, from, to), []);
  c.status = 'connected';
  G.__setFetch(async () => { throw new Error('Provider unavailable'); });
  await assert.rejects(G.googleBusy(c.workspaceId, c.userId, from, to, undefined, attendee), { code: 'CALENDAR_AVAILABILITY_UNAVAILABLE' });
  c.tokenExpiresAt = new Date(0);
  c.refreshTokenEnc = encryptValue('mock-refresh');
  G.__setFetch(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
  assert.deepEqual(await G.googleBusy(c.workspaceId, c.userId, from, to, undefined, attendee), []);
  assert.equal(c.status, 'error');
});

test('all-day events use the calendar timezone; Google invitations are view only and unsafe links are discarded',async t=>{
 const {c,rows,ev}=fixture(t);const d=googleEventData(ev({start:{date:'2026-11-14'},end:{date:'2026-11-16'},hangoutLink:'javascript:alert(1)'}),'Asia/Kolkata');
 assert.equal(d.startAt.toISOString(),'2026-11-13T18:30:00.000Z');assert.equal(d.endAt.toISOString(),'2026-11-15T18:30:00.000Z');assert.equal(d.allDay,true);assert.equal(d.location.type,'in_person');
 assert.equal(googleEventData(ev({location:'+91 98765 43210'})).location.type,'phone');
 await applyGoogleEvent(c,'primary',ev({organizer:{email:'other@example.test'},transparency:'transparent'}));const r=[...rows.values()][0];assert.equal(r.calendar.readOnly,true);assert.equal(r.calendar.busy,false);
});
test('normal CRM events match their Google ID and are updated without duplicate imports',async t=>{
 const {c,rows,ev}=fixture(t);const row=new M.Meeting({workspaceId:c.workspaceId,hostUserId:c.userId,createdBy:c.userId,title:'CRM',externalInvitees:[{email:'guest@example.test',name:'Guest',responseStatus:'needs_action',inviteTokenHash:'fake-hash'}],startAt:new Date('2026-11-14T09:00Z'),endAt:new Date('2026-11-14T10:00Z'),timezone:'UTC',calendar:{connectionId:c._id,calendarId:'primary',eventId:'google-event',syncStatus:'synced'}}).toObject();rows.set(String(row._id),row);
 await applyGoogleEvent(c,'primary',ev({attendees:[{email:'guest@example.test',responseStatus:'needsAction'}]}));assert.equal(rows.size,1);assert.equal(row.title,'From Google');assert.equal(row.origin,'internal');assert.equal(row.externalInvitees[0].responseStatus,'needs_action');
});
test('pending local edits are retained until explicit Google-conflict resolution',async t=>{
 const {c,rows,ev,activities}=fixture(t);await applyGoogleEvent(c,'primary',ev());const row=[...rows.values()][0];row.title='Unsynced local edit';row.calendar.conflict=true;row.calendar.syncStatus='failed';
 assert.equal(await applyGoogleEvent(c,'primary',ev({etag:'v2',summary:'Remote change'})),'conflict');assert.equal(row.title,'Unsynced local edit');
 G.__setFetch(async()=>new Response(JSON.stringify(ev({etag:'v2',summary:'Remote change'})),{status:200}));await useGoogleVersion(new M.Meeting(row));
 assert.equal(row.title,'Remote change');assert.ok(activities.some(a=>a.action==='google.conflict_resolved'&&a.metadata.previous.title==='Unsynced local edit'));
});
test('paginated refresh imports all pages and checks a missing event before treating it as cancelled',async t=>{
 const {c,rows,ev}=fixture(t);await applyGoogleEvent(c,'primary',ev());const paths:string[]=[];
 G.__setFetch(async(url:any)=>{const u=new URL(String(url));paths.push(u.pathname+u.search);const body=u.pathname.endsWith('/google-event')?ev({etag:'v2',start:{dateTime:'2027-11-14T09:00:00Z'},end:{dateTime:'2027-11-14T10:00:00Z'}}):u.searchParams.get('pageToken')?{timeZone:'UTC',items:[ev({id:'page-two'})]}:{timeZone:'UTC',items:[ev({id:'page-one'})],nextPageToken:'second'};return new Response(JSON.stringify(body),{status:200});});
 const result=await syncGoogleConnection(c,{locked:true,from:'2026-11-01',to:'2026-12-01'});assert.equal(result.imported,2);assert.equal(rows.size,3);assert.ok(paths.some(p=>p.includes('pageToken=second')));assert.ok(paths.some(p=>p.endsWith('/google-event')));assert.equal([...rows.values()][0].status,'scheduled');assert.equal([...rows.values()][0].startAt.getUTCFullYear(),2027);
});
test('calendar migration deletes the old owned event only after recording the new event',async t=>{
 const {c,rows}=fixture(t);c.selectedCalendarId='new-calendar';const row=new M.Meeting({workspaceId:c.workspaceId,hostUserId:c.userId,createdBy:c.userId,title:'CRM',startAt:new Date('2026-11-14T09:00Z'),endAt:new Date('2026-11-14T10:00Z'),timezone:'UTC',calendar:{eventId:'old-event',calendarId:'old-calendar',syncStatus:'synced'},location:{type:'google_meet',joinUrl:'https://meet.google.com/old'}}).toObject();rows.set(String(row._id),row);const calls:string[]=[];
 G.__setFetch(async(url:any,init:any)=>{calls.push(init.method+' '+url);if(init.method==='DELETE'){assert.equal(row.calendar.eventId,'new-event');return new Response(null,{status:204});}const b=JSON.parse(init.body);assert.match(b.id,/^cbg[a-f0-9]+$/);assert.ok(b.conferenceData);return new Response(JSON.stringify({id:'new-event',etag:'new-etag',hangoutLink:'https://meet.google.com/new'}),{status:200});});
 await G.syncMeeting(row._id);assert.equal(calls.length,2);assert.match(calls[1],/^DELETE .*old-calendar.*old-event/);assert.equal(row.calendar.eventId,'new-event');assert.equal(row.location.joinUrl,'https://meet.google.com/new');assert.equal(row.calendar.previousEventId,undefined);
});
test('Google version conflicts fail visibly and preserve local values',async t=>{
 const {c,rows}=fixture(t);const row=new M.Meeting({workspaceId:c.workspaceId,hostUserId:c.userId,createdBy:c.userId,title:'Local value',startAt:new Date(),endAt:new Date(Date.now()+3600000),timezone:'UTC',calendar:{eventId:'existing',calendarId:'primary',etag:'old',syncStatus:'synced'},location:{type:'in_person',physicalAddress:'Office'}}).toObject();rows.set(String(row._id),row);
 G.__setFetch(async(_u:any,i:any)=>{assert.equal(i.headers['If-Match'],'old');return new Response(JSON.stringify({error:{message:'Version conflict'}}),{status:412});});await G.syncMeeting(row._id);assert.equal(row.title,'Local value');assert.equal(row.calendar.syncStatus,'failed');assert.equal(row.calendar.conflict,true);
});
test('attendees cannot edit or cancel under own permissions; imported personal events stay scoped to their owner',async()=>{
 const actor:any={userId:oid(),workspaceId:oid(),perms:new Set(['view_all','update_own','cancel_own'])};const m:any={hostUserId:oid(),createdBy:oid(),internalParticipantUserIds:[actor.userId]};assert.equal(canEdit(actor,m),false);assert.equal(canCancel(actor,m),false);
 const q=await visibility(actor,'all');assert.deepEqual(q.$and[1].$or,[{origin:{$ne:'google'}},{hostUserId:actor.userId}]);
 actor.perms.add('update_all');m.origin='google';assert.equal(canEdit(actor,m),false);m.hostUserId=actor.userId;m.calendar={readOnly:true};assert.equal(canEdit(actor,m),false);
});

test('partial provider failures leave existing events intact and surface an import error',async t=>{
 const {c,rows,ev}=fixture(t);await applyGoogleEvent(c,'primary',ev());
 G.__setFetch(async()=>new Response(JSON.stringify({error:{message:'Unavailable'}}),{status:503}));
 await assert.rejects(()=>syncGoogleConnection(c,{locked:true,from:'2026-11-01',to:'2026-12-01'}));
 assert.equal([...rows.values()][0].status,'scheduled');assert.match(c.lastPullError,/could not be refreshed/);
});
test('missing events are cancelled only after Google confirms deletion',async t=>{
 const {c,rows,ev}=fixture(t);await applyGoogleEvent(c,'primary',ev());
 G.__setFetch(async(url:any)=>String(url).includes('?')?new Response(JSON.stringify({timeZone:'UTC',items:[]}),{status:200}):new Response(JSON.stringify({error:{message:'Not found'}}),{status:404}));
 const result=await syncGoogleConnection(c,{locked:true,from:'2026-11-01',to:'2026-12-01'});assert.equal(result.cancelled,1);assert.equal([...rows.values()][0].status,'cancelled');
});
test('an unknown successful CRM insert is matched by its deterministic Google ID before retry',async t=>{
 const {c,rows,ev}=fixture(t);const row=new M.Meeting({workspaceId:c.workspaceId,hostUserId:c.userId,createdBy:c.userId,title:'Local draft',startAt:new Date('2026-11-14T09:00Z'),endAt:new Date('2026-11-14T10:00Z'),timezone:'UTC',calendar:{syncStatus:'failed'}}).toObject();rows.set(String(row._id),row);
 const crypto=require('crypto');const remoteId='cbg'+crypto.createHash('sha256').update(`${c.workspaceId}:${row._id}:primary`).digest('hex').slice(0,40);
 assert.equal(await applyGoogleEvent(c,'primary',ev({id:remoteId,extendedProperties:{private:{cubigentMeetingId:String(row._id)}}})),'conflict');assert.equal(rows.size,1);
});
