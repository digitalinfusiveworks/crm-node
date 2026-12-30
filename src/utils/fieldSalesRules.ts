export const CHECK_IN_EARLY_MINUTES = 15;
export const STATUSES = ['Planned','Confirmed','On Route','Checked In','In Meeting','Checked Out','Completed','Cancelled','No Show'] as const;
export const OUTCOMES = ['Interested','Proposal Requested','Demo Completed','Negotiation','Follow-up Required','Not Interested','Competitor Selected','Deal Won','Deal Lost','No Decision'];
export const TRANSITIONS: Record<string,string[]> = {
  Planned:['Confirmed','On Route','Cancelled','No Show'], Confirmed:['On Route','Checked In','Cancelled','No Show'],
  'On Route':['Checked In','Cancelled','No Show'], 'Checked In':['In Meeting','Checked Out'],
  'In Meeting':['Checked Out'], 'Checked Out':['Completed'], Completed:[], Cancelled:[], 'No Show':[]
};
export function invalid(message: string, status = 400): never { throw Object.assign(new Error(message),{status}); }
export function text(value: unknown, max=2000, required=false) {
  if (value !== undefined && value !== null && typeof value !== 'string') invalid('Expected text');
  const s=String(value ?? '').trim(); if(s.length>max || (required && !s)) invalid(`Text must contain ${required?'1':'0'}–${max} characters`); return s;
}
export function date(value: unknown) { const d = new Date(String(value)); if(!Number.isFinite(+d)) invalid('Invalid date/time'); return d; }
export function slots(start: Date, end: Date, buffer=0) {
  if (+start % 60000 || +end % 60000 || +end<=+start || +end-+start>86400000) invalid('Visits must use whole minutes and last between 1 minute and 24 hours');
  return Array.from({length:(+end-+start)/60000+buffer},(_,i)=>Math.floor(+start/60000)+i);
}
export function transition(current: string, next: string) { if(!TRANSITIONS[current]?.includes(next)) invalid(`Cannot change ${current} to ${next}`,409); }
export function checkoutFields(body: any, checkinAt: Date, now: Date) {
  if(!OUTCOMES.includes(body.outcome)) fieldError('outcome','Select a visit outcome.');
  const nextAction=text(body.nextAction), nextFollowupAt=body.nextFollowupAt?fieldDate(body.nextFollowupAt,'nextFollowupAt','Follow-up due date'):null;
  if(body.outcome==='Follow-up Required'&&!nextAction)fieldError('nextAction','Describe the next action for this follow-up.');
  if(body.outcome==='Follow-up Required'&&!nextFollowupAt)fieldError('nextFollowupAt','Select a follow-up due date.');
  if(nextFollowupAt && +nextFollowupAt<=+now) fieldError('nextFollowupAt','Follow-up due date must be in the future.');
  return {outcome:body.outcome,nextAction,nextFollowupAt,checkoutAt:now,durationSeconds:Math.max(0,Math.floor((+now-+checkinAt)/1000)),notes:text(body.notes,12000)};
}
export function location(body:any, mode:string) {
  if(mode==='off') return {state:'disabled'};
  if(body?.state!=='captured') { if(mode==='required') fieldError('location','Location is required. Allow location permission and try again.'); return {state:['denied','unavailable'].includes(body?.state)?body.state:'unavailable'}; }
  const {latitude,longitude,accuracy}=body;
  if(![latitude,longitude,accuracy].every(v=>typeof v==='number'&&Number.isFinite(v)) || Math.abs(latitude)>90 || Math.abs(longitude)>180 || accuracy<0 || accuracy>1000) {
  if(mode==='optional')return {state:'unavailable',reason:'invalid_or_inaccurate'};
  fieldError('location','Location accuracy must be within 1 km. Try again from an area with better GPS reception.');
 }
  return {state:'captured',latitude,longitude,accuracy};
}

export function overdueCategory(visit:any,now:Date){
 if(['Completed','Cancelled','No Show'].includes(visit.status))return null;
 if(['Planned','Confirmed','On Route'].includes(visit.status))return +visit.scheduledStart<+now?'pending':null;
 if(['Checked In','In Meeting'].includes(visit.status))return +visit.scheduledEnd<+now?'meeting':null;
 if(visit.status==='Checked Out')return 'completion';
 return null;
}
export function changedValues(before:any,patch:any){
 const old:any={},after:any={};
 for(const [key,value] of Object.entries(patch)){
  if(['notifications','history','scheduleSlots','activeKey'].includes(key))continue;
  if(JSON.stringify(before?.[key]??null)!==JSON.stringify(value??null)){old[key]=before?.[key]??null;after[key]=value??null;}
 }
 return {before:old,after};
}
export function notificationEvent(v:any,event:string,actorId:string,owners?:any[]){
 return {key:`${event}:${v.version??0}`,event,actorId,owners:owners||[{id:v.ownerId,model:v.ownerModel}],customerName:v.customerName,purpose:v.purpose,createdAt:new Date(),nextAttemptAt:new Date(),attempts:0};
}
export function reservationEnd(end:Date,buffer:number,actual?:Date){
 return new Date(Math.ceil(Math.max(+end,actual?+actual:0)/60000)*60000+buffer*60000);
}
export function fieldError(field:string,message:string,status=400):never{
 throw Object.assign(new Error(message),{status,errors:{[field]:message}});
}
export function fieldText(value:unknown,field:string,label:string,max:number,required=false){
 if(value!==undefined&&value!==null&&typeof value!=='string')fieldError(field,`${label} must be text.`);
 const s=String(value??'').trim();if(required&&!s)fieldError(field,`${label} is required.`);if(s.length>max)fieldError(field,`${label} must not exceed ${max} characters.`);return s;
}
export function fieldDate(value:unknown,field:string,label:string){
 if(!value)fieldError(field,`${label} is required.`);
 const raw=String(value),calendar=raw.slice(0,10),check=new Date(calendar+'T00:00:00Z');
 if(!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(raw)||!Number.isFinite(+check)||check.toISOString().slice(0,10)!==calendar)fieldError(field,`${label} must be a valid calendar date/time with a timezone.`);
 const d=new Date(raw);if(!Number.isFinite(+d))fieldError(field,`${label} is invalid.`);return d;
}
export function validateVisitBody(b:any,editing=false){
 if(!editing){
  if(!['Lead','Deal','Client'].includes(b.recordModel))fieldError('recordModel','Select Lead, Deal or Client.');
  if(!b.recordId)fieldError('recordId','Select an existing customer record.');
  if(!b.ownerId)fieldError('ownerId','Select a salesperson.');
  if(!['User','TeamMember'].includes(b.ownerModel))fieldError('ownerId','Select a valid salesperson.');
 }
 if(!editing||b.purpose!==undefined)fieldText(b.purpose,'purpose','Visit purpose',300,true);
 if(b.address!==undefined)fieldText(b.address,'address','Customer address',2000,true);
 if(b.notes!==undefined)fieldText(b.notes,'notes','Visit notes',12000);
 if(b.expectedOutcome!==undefined)fieldText(b.expectedOutcome,'expectedOutcome','Expected outcome',2000);
 if(editing)fieldText(b.reason,'reason','Reason for reschedule/reassignment',1000,true);
}
export function validateSchedule(start:Date,end:Date,now=new Date(),keepExistingTime=false){
 if(!keepExistingTime&&+start<+now)fieldError('scheduledStart','Select a future visit start time.');
 if(+end<=+start)fieldError('scheduledEnd','Visit end time must be after its start time.');
 if(+end-+start>86400000)fieldError('scheduledEnd','A visit cannot last more than 24 hours.');
 if(+start%60000||+end%60000)fieldError('scheduledStart','Schedule visits using whole minutes.');
}

/** Format optional CRM address parts without creating empty comma separators. */
export function cleanVisitAddress(value: unknown): string {
 const parts = typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value) : [];
 return parts.filter((part): part is string => typeof part === 'string')
  .flatMap(part => part.split(',')).map(part => part.trim()).filter(Boolean).join(', ');
}

// ---- Google Maps: customer coordinates, live-tracking pings and geofence ----
export const GEOFENCE_MODES=['off','warn','block'] as const;
export const TRACKING_STATUSES=['On Route','Checked In','In Meeting'];
/** Everything from "Start travel" onwards is done by the assigned salesperson on their own device; managers and HR only watch. */
export const ASSIGNEE_ONLY_ACTIONS=['start','check-in','meeting','check-out','complete'];
export const MAX_PING_BATCH=20;
export const MAX_PING_ACCURACY_METERS=500;

/** Customer coordinates picked in Google Places Autocomplete. Returns null when none were sent. */
export function addressGeo(value:unknown,field='addressGeo'):{latitude:number;longitude:number;placeId?:string}|null{
  if(value===undefined||value===null)return null;
  if(typeof value!=='object'||Array.isArray(value))fieldError(field,'Customer location must be an object.');
  const {latitude,longitude,placeId}=value as any;
  if(![latitude,longitude].every(v=>typeof v==='number'&&Number.isFinite(v))||Math.abs(latitude)>90||Math.abs(longitude)>180)
    fieldError(field,'Customer location must be a valid latitude and longitude.');
  if(placeId!==undefined&&(typeof placeId!=='string'||placeId.length>300))fieldError(field,'Place id is invalid.');
  return {latitude,longitude,...(placeId?{placeId}:{})};
}

/** Great-circle distance in metres (haversine). */
export function distanceMeters(a:{latitude:number;longitude:number},b:{latitude:number;longitude:number}){
  const R=6371008.8,rad=(d:number)=>d*Math.PI/180;
  const dLat=rad(b.latitude-a.latitude),dLon=rad(b.longitude-a.longitude);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(a.latitude))*Math.cos(rad(b.latitude))*Math.sin(dLon/2)**2;
  return Math.round(2*R*Math.asin(Math.min(1,Math.sqrt(h))));
}

/**
 * Compare a captured check-in/out location with the customer's coordinates.
 * GPS accuracy is given the benefit of the doubt: a person is "outside" only when
 * even the best case (distance minus accuracy) is beyond the radius.
 */
export function geofenceCheck(loc:any,geo:any,mode:string,radius:number){
  if(mode==='off'||!geo)return {state:'unchecked' as const};
  if(loc?.state!=='captured')return {state:'unverified' as const};
  const distance=distanceMeters(loc,geo);
  return {state:(distance-(loc.accuracy||0)>radius?'outside':'inside') as 'outside'|'inside',distanceMeters:distance,radiusMeters:radius};
}

/** Validate one GPS ping from the salesperson's device. */
export function pingPoint(raw:any,now:Date){
  if(!raw||typeof raw!=='object')fieldError('points','Each location point must be an object.');
  const {latitude,longitude,accuracy,speed,heading}=raw;
  if(![latitude,longitude,accuracy].every((v:any)=>typeof v==='number'&&Number.isFinite(v))||Math.abs(latitude)>90||Math.abs(longitude)>180||accuracy<0)
    fieldError('points','Each location point needs a valid latitude, longitude and accuracy.');
  const at=raw.at===undefined?now:new Date(raw.at);
  if(!Number.isFinite(+at))fieldError('points','Location time is invalid.');
  // Devices can buffer pings while offline; accept up to a day back but never the future.
  const when=+at>+now+60000?now:+at<+now-86400000?null:at;
  const num=(v:any,min:number,max:number)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max?v:undefined;
  return when?{latitude,longitude,accuracy:Math.min(accuracy,100000),at:when,speed:num(speed,0,200),heading:num(heading,0,360)}:null;
}
