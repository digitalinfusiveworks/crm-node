import crypto from 'crypto';
import mongoose from 'mongoose';
import {fromZonedTime} from 'date-fns-tz';
import {Meeting,CalendarConnection,MeetingActivity,CalendarSyncJob} from '../models/Meetings';
import {api,googleConfigured,syncMeetingMemberEntries} from './meetingsGoogle';
import {acquireMeetingWriteLock,MeetingsError} from '../utils/meetingsHttp';
import {isValidTimeZone} from '../utils/meetingsTime';
import {htmlToText} from '../utils/htmlText';

const DAY=86400000;
const safeLink=(v:any)=>{try {const u=new URL(v);return ['http:','https:'].includes(u.protocol)?u.href:null;}catch{return null;}};
export function googleEventData(ev:any,zone='UTC') {
  const timezone=isValidTimeZone(ev.start?.timeZone)?ev.start.timeZone:isValidTimeZone(zone)?zone:'UTC';
  const allDay=!!ev.start?.date;
  const startAt=allDay?fromZonedTime(ev.start.date+'T00:00:00',timezone):new Date(ev.start?.dateTime);
  const endAt=ev.end?.date?fromZonedTime(ev.end.date+'T00:00:00',timezone):new Date(ev.end?.dateTime);
  if(!Number.isFinite(+startAt)||!Number.isFinite(+endAt)||endAt<=startAt)throw new Error('Google returned invalid event dates.');
  const join=safeLink(ev.hangoutLink || ev.conferenceData?.entryPoints?.find((p:any)=>p.entryPointType==='video')?.uri);
  const place=String(ev.location || '').slice(0,3000),custom=safeLink(place);
  return {title:String(ev.summary || '(No title)').slice(0,160),description:htmlToText(ev.description).slice(0,10000),startAt,endAt,timezone,
    location:join?{type:'google_meet',provider:'google',joinUrl:join}:ev.conferenceData?.createRequest?{type:'google_meet',provider:'google',joinUrl:null}:custom?{type:'custom_link',customUrl:custom}:/^\+?[\d() .-]{5,30}$/.test(place)?{type:'phone',phoneNumber:place}:{type:'in_person',physicalAddress:place || 'Location not specified'},allDay};
}
const eventKey=(c:any,cal:string,event:string)=>crypto.createHash('sha256').update(`${c.workspaceId}:${c._id}:${c.providerAccountEmail || ''}:${cal==='primary'?c.providerAccountEmail || cal:cal}:${event}`).digest('hex');
async function cancelFromGoogle(m:any,ev:any) {
  if(m.calendar?.conflict || ['pending','failed'].includes(m.calendar?.syncStatus))return false;
  if(m.status==='cancelled' || !['scheduled','confirmed'].includes(m.status)) {
    await Meeting.updateOne({_id:m._id,workspaceId:m.workspaceId},{$set:{'calendar.remoteDeleted':true,'calendar.conflict':false,'calendar.lastError':null,'calendar.etag':ev.etag,'calendar.syncStatus':'synced','calendar.lastSyncedAt':new Date()}});
    return false;
  }
  const previousStatus=m.status;
  const updated=await Meeting.updateOne({_id:m._id,workspaceId:m.workspaceId,status:previousStatus},{$set:{status:'cancelled',cancelReason:'Cancelled in Google Calendar',cancelledAt:new Date(),'calendar.googleCancelled':true,'calendar.googlePreviousStatus':previousStatus,'calendar.remoteDeleted':true,'calendar.conflict':false,'calendar.lastError':null,'calendar.etag':ev.etag,'calendar.syncStatus':'synced','calendar.lastSyncedAt':new Date()},$inc:{version:1}});
  if(!(updated.modifiedCount??updated.matchedCount))return false;
  await MeetingActivity.create({workspaceId:m.workspaceId,meetingId:m._id,action:'google.cancelled',description:'Cancelled in Google Calendar'});
  return true;
}
export async function applyGoogleEvent(c:any,cal:string,ev:any,zone='UTC',force=false):Promise<string> {
  if(!ev.id)return 'skipped';
  const key=eventKey(c,cal,ev.id);
  let m:any=await Meeting.findOne({workspaceId:c.workspaceId,$or:[{googleEventKey:key},{hostUserId:c.userId,'calendar.eventId':ev.id,'calendar.calendarId':cal,'calendar.accountEmail':{$in:[c.providerAccountEmail,null]}}]});
  if(!m && ev.iCalUID) {
    const shared:any=await Meeting.findOne({workspaceId:c.workspaceId,'calendar.iCalUID':ev.iCalUID,$or:[{hostUserId:c.userId},{internalParticipantUserIds:c.userId}]});
    if(shared && String(shared.hostUserId)!==String(c.userId))return 'shared';
  }
  // A tracked member entry belongs to the existing meeting and can never update it.
  const privateFields = ev.extendedProperties?.private;
  if (!m && mongoose.isValidObjectId(privateFields?.cubigentMeetingId) &&
      (privateFields.cubigentMemberCopy === ev.id || privateFields.cubigentCalendarOwner === String(c.userId))) {
    const linked: any = await Meeting.findOne({ _id: privateFields.cubigentMeetingId, workspaceId: c.workspaceId });
    if (linked && (linked.memberCalendarSyncs || []).some((row: any) =>
      (String(row.ownerUserId) === String(c.userId) || privateFields.cubigentMemberCopy === ev.id) &&
      row.syncMode !== 'invitation' && row.eventId === ev.id && row.accountEmail === c.providerAccountEmail &&
      ((row.calendarId || 'primary') === cal || (row.calendarId === 'primary' && cal === c.providerAccountEmail)))) return 'shared';
  }
  // Only the connected host can update an existing CRM event; a Google property cannot grant access.
  if(!m && ev.extendedProperties?.private?.cubigentMeetingId && mongoose.isValidObjectId(ev.extendedProperties.private.cubigentMeetingId)) {
    const linked:any=await Meeting.findOne({_id:ev.extendedProperties.private.cubigentMeetingId,workspaceId:c.workspaceId,hostUserId:c.userId});
    const expected=linked?'cbg'+crypto.createHash('sha256').update(`${linked.workspaceId}:${linked._id}:${cal}`).digest('hex').slice(0,40):'';
    if(linked && (linked.calendar.eventId===ev.id || ev.id===expected) && (!linked.calendar.accountEmail || linked.calendar.accountEmail===c.providerAccountEmail))m=linked;
  }
  if(m && !force && (m.calendar?.conflict || ['pending','failed'].includes(m.calendar?.syncStatus)))return 'conflict';
  if(ev.status==='cancelled') {
    const changed=m && await cancelFromGoogle(force?{...m.toObject(),calendar:{...m.calendar.toObject(),conflict:false,syncStatus:'synced'}}:m,ev);
    if(force && m)await CalendarSyncJob.updateMany({meetingId:m._id,done:false},{$set:{done:true}});
    if (changed && m.origin !== 'google') await syncMeetingMemberEntries(m._id, 'delete');
    return changed?'cancelled':'skipped';
  }
  if(ev.eventType && ev.eventType!=='default')return 'skipped';
  const data=googleEventData(ev,zone),{allDay,...fields}=data;
  const fingerprint=crypto.createHash('sha256').update(JSON.stringify([fields,ev.etag,ev.attendees,ev.organizer,allDay])).digest('hex');
  if(m?.calendar?.googleHash===fingerprint)return 'unchanged';
  const imported=!m || m.origin==='google';
  const old=m?{title:m.title,description:m.description,startAt:m.startAt,endAt:m.endAt,location:m.location}:null;
  const readOnly=ev.locked===true || !(ev.organizer?.self===true || ev.organizer?.email && ev.organizer.email.toLowerCase()===String(c.providerAccountEmail || '').toLowerCase());
  const calendar={...(m?.calendar?.toObject?m.calendar.toObject():m?.calendar || {}),connectionId:c._id,calendarId:cal,eventId:ev.id,accountEmail:c.providerAccountEmail,
    busy:ev.transparency!=='transparent' && !(ev.attendees || []).some((a:any)=>a.self && a.responseStatus==='declined'),etag:ev.etag,iCalUID:ev.iCalUID,allDay,startDate:ev.start?.date,endDate:ev.end?.date,readOnly:imported?readOnly:false,recurringEventId:ev.recurringEventId,originalStart:ev.originalStartTime,
    googleUpdatedAt:ev.updated?new Date(ev.updated):undefined,googleHash:fingerprint,conflict:false,syncStatus:'synced',lastSyncedAt:new Date(),lastError:null,googleCancelled:false,remoteDeleted:false};
  if(m?.calendar?.googleCancelled)delete calendar.googlePreviousStatus;
  if(!m) {
    m=await Meeting.findOneAndUpdate({googleEventKey:key},{$setOnInsert:{workspaceId:c.workspaceId,googleEventKey:key,origin:'google',hostUserId:c.userId,createdBy:c.userId,
      ...fields,calendar,status:'scheduled',internalParticipantUserIds:[],externalInvitees:[],reminders:[]}},{upsert:true,returnDocument:'after',runValidators:true});
    await MeetingActivity.create({workspaceId:c.workspaceId,meetingId:m._id,action:'google.imported',description:'Imported from your connected Google Calendar'});
    return 'imported';
  }
  const changes:any={...fields,calendar,googleEventKey:key};
  if(m.calendar?.googleCancelled && m.status==='cancelled'){
    changes.status=m.calendar.googlePreviousStatus || (m.origin==='booking_page'?'confirmed':'scheduled');
    changes.cancelReason=null;changes.cancelledAt=null;
  }
  if(m.origin!=='google') {
    changes.externalInvitees=m.externalInvitees.map((inv:any)=>{const remote=(ev.attendees || []).find((a:any)=>String(a.email).toLowerCase()===inv.email);const response=remote?.responseStatus==='needsAction'?'needs_action':remote?.responseStatus;return {...inv.toObject(),...(['needs_action','accepted','declined','tentative'].includes(response)?{responseStatus:response}:{})};});
  }
  const timeChanged=+m.startAt!==+fields.startAt||+m.endAt!==+fields.endAt;
  if(timeChanged)changes.reminders=m.reminders.map((r:any)=>({channel:r.channel,minutesBefore:r.minutesBefore}));
  await Meeting.updateOne({_id:m._id,workspaceId:c.workspaceId},{$set:changes,$inc:{version:1}},{runValidators:true});
  if(force)await CalendarSyncJob.updateMany({meetingId:m._id,done:false},{$set:{done:true}});
  await MeetingActivity.create({workspaceId:c.workspaceId,meetingId:m._id,action:force?'google.conflict_resolved':'google.updated',description:force?'Used Google version; previous CRM values retained in activity':'Updated from Google Calendar',metadata:{previous:old}});
  if (!imported && ['scheduled', 'confirmed'].includes(changes.status || m.status)) {
    await syncMeetingMemberEntries(m._id, 'upsert', true);
  }
  return 'updated';
}

/** Bounded, paginated polling expands recurring instances. Missing IDs are checked individually,
 * so moving an event outside the window never gets mistaken for deletion. No invites are sent on import. */
export async function syncGoogleConnection(input:any,options:{locked?:boolean;from?:string;to?:string}={}) {
  if(!googleConfigured())throw new MeetingsError(503,'CALENDAR_NOT_CONFIGURED','Google Calendar is not configured.');
  const release=options.locked?undefined:await acquireMeetingWriteLock(String(input.workspaceId));
  let c:any=input;
  try {
    c=await CalendarConnection.findOne({_id:input._id,workspaceId:input.workspaceId,status:'connected'}).lean();
    if(!c)throw new MeetingsError(409,'CALENDAR_NOT_CONNECTED','Connect Google Calendar first.');
    const now=Date.now(),from=options.from?Date.parse(options.from):now-90*DAY,to=options.to?Date.parse(options.to):now+366*DAY;
    if(!Number.isFinite(from)||!Number.isFinite(to)||to<=from||to-from>3*366*DAY)throw new MeetingsError(422,'INVALID_MEETING_DATA','Choose a calendar range of three years or less.');
    const cal=c.selectedCalendarId || 'primary',seen=new Set<string>(),stats:any={imported:0,updated:0,cancelled:0,conflict:0};
    let next='',zone='UTC';
    do {
      const q=new URLSearchParams({timeMin:new Date(from).toISOString(),timeMax:new Date(to).toISOString(),singleEvents:'true',showDeleted:'true',maxResults:'2500',...(next?{pageToken:next}:{})});
      const page:any=await api(c,`/calendars/${encodeURIComponent(cal)}/events?${q}`);zone=page.timeZone || zone;
      for(const ev of page.items || []) {seen.add(ev.id);const state=await applyGoogleEvent(c,cal,ev,zone);if(state in stats)stats[state]++;}
      next=page.nextPageToken || '';
    }while(next);
    const aliases=cal==='primary'?[cal,c.providerAccountEmail]:cal===c.providerAccountEmail?[cal,'primary']:[cal];
    const tracked=Meeting.find({workspaceId:c.workspaceId,hostUserId:c.userId,'calendar.calendarId':{$in:aliases},'calendar.eventId':{$type:'string'},startAt:{$lt:new Date(to)},endAt:{$gt:new Date(from)},'calendar.accountEmail':{$in:[c.providerAccountEmail,null]}}).cursor();
    for await(const m of tracked as any) {
      if(seen.has(m.calendar.eventId)||m.calendar.previousEventId)continue;
      try {const remote=await api(c,`/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(m.calendar.eventId)}`);const state=await applyGoogleEvent(c,cal,remote,zone);if(state in stats)stats[state]++;}
      catch(e:any){if(e.status!==404&&e.status!==410)throw e;if(await cancelFromGoogle(m,{})){stats.cancelled++;if(m.origin!=='google')await syncMeetingMemberEntries(m._id,'delete');}}
    }
    await CalendarConnection.updateOne({_id:c._id},{$set:{lastPulledAt:new Date(),lastSyncAt:new Date(),lastPullError:null}});
    return stats;
  }catch(e:any){await CalendarConnection.updateOne({_id:input._id},{$set:{lastPullError:'Google events could not be refreshed. Reconnect if access has expired, or try Sync now.'}});throw e;}
  finally{if(release)await release();}
}
export async function useGoogleVersion(m:any) {
  const c:any=await CalendarConnection.findOne({_id:m.calendar.connectionId,workspaceId:m.workspaceId,userId:m.hostUserId,status:'connected'}).lean();
  if(!c)throw new MeetingsError(409,'CALENDAR_NOT_CONNECTED','Reconnect the Google account for this meeting.');
  if(m.calendar.accountEmail && m.calendar.accountEmail!==c.providerAccountEmail)throw new MeetingsError(409,'CALENDAR_NOT_CONNECTED','Connect the original Google account for this event.');
  const cal=m.calendar.calendarId;
  let ev;try{ev=await api(c,`/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(m.calendar.eventId)}`);}catch(e:any){if(e.status!==404&&e.status!==410)throw e;ev={id:m.calendar.eventId,status:'cancelled'};}
  await applyGoogleEvent(c,cal,ev,m.timezone,true);
}
let running=false;
export async function runGoogleCalendarSync() {
  if(running||!googleConfigured())return;
  running=true;
  try {
    const rows=CalendarConnection.find({status:'connected',provider:'google'}).sort({lastPulledAt:1}).cursor();
    for await(const c of rows as any)try{await syncGoogleConnection(c);}catch{console.warn('[meetings/google] Calendar refresh deferred; see connection status.');}
  }finally{running=false;}
}
