import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { hasModulePermission } from '../middleware/auth';
import { randomUUID } from 'crypto';
import { fromZonedTime } from 'date-fns-tz';
import { FieldVisit, FieldVisitPing, FieldTerritory, FieldSalesSettings } from '../models/FieldSales';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import Deal from '../models/Deal';
import { withFieldSalesWrite } from '../services/fieldSalesCoordination';
import { deliverVisitNotifications } from '../services/fieldSalesNotifications';
import { fieldContext, scope, getVisit, assignee, visitAssignee, canReadFieldSales, customer, territoryCheck, audit, crmFilter, recordModels, historyNames } from '../services/fieldSalesAccess';
import { parseMoney } from '../utils/salesTargetCalculations';
import { objectId, management } from '../services/salesTargetAccess';
import { cleanVisitAddress, CHECK_IN_EARLY_MINUTES, STATUSES, OUTCOMES, invalid, text, date, slots, transition, checkoutFields, location, overdueCategory, changedValues, notificationEvent, reservationEnd, fieldError, fieldText, fieldDate, validateVisitBody, validateSchedule, ASSIGNEE_ONLY_ACTIONS, addressGeo, geofenceCheck, pingPoint, GEOFENCE_MODES, TRACKING_STATUSES, MAX_PING_BATCH, MAX_PING_ACCURACY_METERS } from '../utils/fieldSalesRules';
export const handle=(fn:(req:Request,res:Response)=>Promise<void>)=>async(req:Request,res:Response)=>{
 try {
  const run=()=>fn(req,res);
  if(!['GET','HEAD'].includes(req.method)&&!req.path.endsWith('/url')){
   const json=res.json;let payload:any,respond=false;
   res.json=(body:any)=>{payload=body;respond=true;return res;};
   try{await withFieldSalesWrite(String((req as any).workspaceId),run);}finally{res.json=json;}
   if(respond)res.json(payload);
  }else await run();
 } catch(e:any) { const status=e.code===11000?409:e.status||(['ValidationError','CastError'].includes(e.name)?400:500);
 if(status===500) console.error('[fieldSales]',e);
 if(res.headersSent)return;
 let message=status===500?'Unable to process field sales request. Please retry.':e.message,errors=e.errors||undefined;
 if(e.name==='ValidationError')errors=Object.fromEntries(Object.entries(e.errors).map(([key,value]:any)=>[key,value.message]));
 if(e.code===11000){const key=Object.keys(e.keyPattern||{});const field=key.includes('scheduleSlots')?'scheduledStart':key.includes('activeKey')?'status':key.includes('originatingDealId')?'dealId':'name';message=field==='scheduledStart'?'This salesperson already has a visit or travel reservation at this time.':field==='status'?'This salesperson is already checked in to another visit.':field==='dealId'?'This deal already has an originating visit.':'A territory with this name already exists.';errors={[field]:message};}
 res.status(status).json({message,errors}); }
};
async function settings(c:any) { return await FieldSalesSettings.findOne({workspaceId:c.workspaceId}).select('-history').lean() || {locationMode:'off',timezone:'Asia/Kolkata',travelBufferMinutes:0,liveTracking:false,trackingIntervalSeconds:30,geofenceMode:'off',geofenceRadiusMeters:200,version:0}; }
async function notify(_c:any,v:any,_event:string) {
 try{await deliverVisitNotifications(v._id);}catch(e){console.error('[fieldSales notification queued for retry]',e);}
}
async function checkReservation(c:any,person:any,start:Date,end:Date,buffer:number,exclude?:any){
 const f:any={workspaceId:c.workspaceId,isDeleted:false,ownerId:person.ownerId,ownerModel:person.ownerModel,status:{$nin:['Cancelled','No Show']},scheduledStart:{$lt:reservationEnd(end,buffer)},$or:[{reservationUntil:{$gt:start}},{reservationUntil:{$exists:false},scheduledEnd:{$gt:new Date(+start-buffer*60000)}}]};
 if(exclude)f._id={$ne:exclude};
 if(await FieldVisit.exists(f))fieldError('scheduledStart','This salesperson has an overlapping visit or a reserved travel buffer.',409);
}
async function save(req:Request,c:any,v:any,patch:any,action:string) {
 if(Number(req.body.version)!==v.version) invalid('This visit changed. Refresh before saving.',409);
 const unset:any={}; for(const k of ['activeKey','originatingDealId']) if(patch[k]===null){unset[k]=1;delete patch[k];}
 const delta=changedValues(v,patch);
 const moved=patch.ownerId&&(String(patch.ownerId)!==String(v.ownerId)||patch.ownerModel!==v.ownerModel);
 const updated={...v,...patch,version:v.version+1};
 const events=[notificationEvent(updated,moved?'assigned':action.split(':')[0],c.actorId)];
 if(moved)events.push(notificationEvent(updated,'unassigned',c.actorId,[{id:v.ownerId,model:v.ownerModel}]));
 const after:any=await FieldVisit.findOneAndUpdate({...scope(c),_id:v._id,version:v.version},{$set:patch,...(Object.keys(unset).length?{$unset:unset}:{}),$inc:{version:1},$push:{history:audit(req,c,action,delta.before,delta.after),notifications:{$each:events}}},{returnDocument:'after',runValidators:true}).lean();
 if(!after) invalid('This visit changed. Refresh before saving.',409);delete after.notifications;delete after.scheduleSlots;return after;
}
export const options=handle(async(req,res)=>{
 const c=await fieldContext(req),cfg=await settings(c);
 const members:any[]=await TeamMember.find({invitedBy:c.workspaceId,isDeleted:{$ne:true},status:{$nin:['suspended','archived']},...(!c.full?{_id:{$in:c.visibleIds||[]}}:{})}).select('name role permissions').populate('role','accessLevel').lean();
 const people=members.map(m=>({id:String(m._id),model:'TeamMember',name:m.name,accessLevel:m.role?.accessLevel,canReadFieldSales:canReadFieldSales(m)}));
 if(c.full){const u=await User.findById(c.workspaceId).select('name').lean();if(u)people.unshift({id:c.workspaceId,model:'User',name:u.name,accessLevel:'Admin',canReadFieldSales:true});}
 const crmPermissions:any={}; for(const [kind,module] of Object.entries({Lead:'leads',Deal:'deals',Client:'clients'}))crmPermissions[kind]=await hasModulePermission(req,module,'read');
 res.json({mapsApiKey:process.env.GOOGLE_MAPS_API_KEY||'',crmPermissions,people,settings:cfg,statuses:STATUSES,outcomes:OUTCOMES,manager:c.manager,full:c.full,actorId:c.actorId,actorModel:c.actorId===c.workspaceId?'User':'TeamMember',checkInEarlyMinutes:CHECK_IN_EARLY_MINUTES});
});
export const records=handle(async(req,res)=>{
 const kind=String(req.params.kind),q=text(req.query.q,100),filter:any=await crmFilter(req,kind);
 if(q){
  const re=q.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const fields=kind==='Lead'?['name','company','email','phone']:
   kind==='Deal'?['dealName','company','contactName','contactEmail','contactPhone']:
   ['company','companyName','contactName','contactEmail','contactPhone'];
  // Apply search before skip/limit so each page is drawn from the full,
  // access-scoped CRM record set. Keep it in $and so future access filters
  // that use $or cannot be overwritten by the search condition.
  (filter.$and??=[]).push({$or:fields.map(k=>({[k]:{$regex:re,$options:'i'}}))});
 }
 if(req.query.recordId)filter._id=objectId(String(req.query.recordId));
 if(kind==='Deal'&&req.query.visitId){
  const v=await getVisit(await fieldContext(req),req.query.visitId);
  if(v.recordModel==='Deal'){(filter.$and??=[]).push({_id:v.recordId});}else if(v.recordModel==='Lead')filter.fromLeadId=v.recordId;else filter.clientId=v.recordId;
 }
 const page=Math.max(1,Math.min(10000,Math.floor(Number(req.query.page)||1)));
 const query=recordModels[kind].find(filter).select('name company companyName dealName contactName email phone contactEmail contactPhone address stage').sort({_id:1});
 const rows:any[]=await query.skip((page-1)*50).limit(50).lean();
 const result=rows.map(r=>({id:r._id,name:r.dealName||r.companyName||r.company||r.name,company:r.company||r.companyName||'',stage:r.stage,contactName:r.contactName||r.name||'',email:r.email||r.contactEmail||'',phone:r.phone||r.contactPhone||'',address:cleanVisitAddress(r.address)}));
 if(req.query.page!==undefined){const total=await recordModels[kind].countDocuments(filter);res.json({rows:result,total,page,pages:Math.ceil(total/50)});}else res.json(result);
});
async function visitFilter(req:Request,c:any) {
 const f:any=scope(c),cfg=await settings(c),q=req.query;
 f.archived=q.archived==='true';
 if(q.status){if(!STATUSES.includes(String(q.status) as any))invalid('Invalid status');f.status=q.status;}
 if(q.ownerId)f.$and=[{ownerId:objectId(String(q.ownerId))}];
 if(q.mine==='true'){
  const ownerModel=c.actorId===c.workspaceId?'User':'TeamMember';
  (f.$and??=[]).push({ownerId:c.actorId,ownerModel});
 }
 if(q.territoryId)f.territoryId=objectId(String(q.territoryId));
 if(q.from||q.to){
  f.scheduledStart={};
  for(const [key,value] of [['$gte',q.from],['$lt',q.to]] as const){
   if(!value)continue;
   const day=String(value);
   if(!/^\d{4}-\d{2}-\d{2}$/.test(day))invalid('Use YYYY-MM-DD date filters');
   const utc=new Date(day+'T12:00:00Z');
   if(!Number.isFinite(+utc)||utc.toISOString().slice(0,10)!==day)invalid('Invalid calendar day');
   if(key==='$lt')utc.setUTCDate(utc.getUTCDate()+1);
   const d=fromZonedTime(`${utc.toISOString().slice(0,10)}T00:00:00`,cfg.timezone);
   if(!Number.isFinite(+d))invalid('Invalid date filter');f.scheduledStart[key]=d;
  }
  if(f.scheduledStart.$gte&&f.scheduledStart.$lt&&+f.scheduledStart.$gte>=+f.scheduledStart.$lt)invalid('End date must not precede start date');
 }
 if(q.upcoming==='true'){
  (f.$and??=[]).push({$or:[
   {scheduledEnd:{$gte:new Date()},status:{$in:['Planned','Confirmed']}},
   {status:{$in:['On Route','Checked In','In Meeting','Checked Out']}},
  ]});
 }
 if(q.recordId)f.recordId=objectId(String(q.recordId));
 if(q.q)f.customerName={$regex:text(q.q,100).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),$options:'i'};
 return f;
}
export const list=handle(async(req,res)=>{
 const c=await fieldContext(req),f=await visitFilter(req,c),page=Math.max(1,Math.min(10000,Math.floor(Number(req.query.page)||1))),limit=50;
 const [rows,total]=await Promise.all([FieldVisit.find(f).select('-history -activities -checkinLocation -checkoutLocation -scheduleSlots -notifications').sort({scheduledStart:1,_id:1}).skip((page-1)*limit).limit(limit).lean(),FieldVisit.countDocuments(f)]);
 res.json({rows,total,page,pages:Math.ceil(total/limit)});
});
export const detail=handle(async(req,res)=>{const c=await fieldContext(req),v=await getVisit(c,req.params.id);v.history=await historyNames(c,v.history);res.json(v);});
export const create=handle(async(req,res)=>{
 const c=await fieldContext(req),b=req.body;validateVisitBody(b);const cfg=await settings(c),person=await visitAssignee(c,b.ownerId,b.ownerModel),record=await customer(req,b.recordModel,b.recordId);
 const start=fieldDate(b.scheduledStart,'scheduledStart','Visit start time'),end=fieldDate(b.scheduledEnd,'scheduledEnd','Visit end time');validateSchedule(start,end);
 await checkReservation(c,person,start,end,cfg.travelBufferMinutes);
 const patch={...record,ownerId:person.ownerId,ownerModel:person.ownerModel,ownerName:person.name,scheduledStart:start,scheduledEnd:end,scheduleSlots:slots(start,end,cfg.travelBufferMinutes),scheduleBufferMinutes:cfg.travelBufferMinutes,reservationUntil:reservationEnd(end,cfg.travelBufferMinutes),territoryId:await territoryCheck(c,b.territoryId,person.ownerId,person.ownerModel,start,end),purpose:fieldText(b.purpose,'purpose','Visit purpose',300,true),expectedOutcome:text(b.expectedOutcome),address:fieldText(cleanVisitAddress(b.address === undefined ? record.address : b.address),'address','Customer address',2000,true),addressGeo:addressGeo(b.addressGeo),notes:text(b.notes,12000),status:'Planned' as const};
 const v=await FieldVisit.create({...patch,workspaceId:c.workspaceId,visitNumber:`FV-${randomUUID()}`,createdBy:c.actorId,history:[audit(req,c,'created',null,patch)],notifications:[notificationEvent({...patch,version:0},'created',c.actorId)]});await notify(c,v,'created');const response=v.toObject();delete (response as any).notifications;delete (response as any).scheduleSlots;res.status(201).json(response);
});
export const edit=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id),b=req.body,cfg=await settings(c);
 if(!['Planned','Confirmed'].includes(v.status))invalid('Only planned or confirmed visits can be rescheduled or reassigned');validateVisitBody(b,true);
 const ownerId=b.ownerId||String(v.ownerId),ownerModel=b.ownerModel||v.ownerModel;
 const person=await visitAssignee(c,ownerId,ownerModel,String(ownerId)!==String(v.ownerId)||ownerModel!==v.ownerModel);
 const start=b.scheduledStart?fieldDate(b.scheduledStart,'scheduledStart','Visit start time'):v.scheduledStart;
 const end=b.scheduledEnd?fieldDate(b.scheduledEnd,'scheduledEnd','Visit end time'):v.scheduledEnd;
 const keepExistingTime=+start===+v.scheduledStart&&+end===+v.scheduledEnd;
 validateSchedule(start,end,new Date(),keepExistingTime);
 await checkReservation(c,person,start,end,cfg.travelBufferMinutes,v._id);
 const patch={ownerId:person.ownerId,ownerModel:person.ownerModel,ownerName:person.name,scheduledStart:start,scheduledEnd:end,scheduleSlots:slots(start,end,cfg.travelBufferMinutes),scheduleBufferMinutes:cfg.travelBufferMinutes,reservationUntil:reservationEnd(end,cfg.travelBufferMinutes),territoryId:await territoryCheck(c,b.territoryId===undefined?v.territoryId:b.territoryId,person.ownerId,person.ownerModel,start,end),purpose:text(b.purpose??v.purpose,300,true),address:fieldText(cleanVisitAddress(b.address??v.address),'address','Customer address',2000,true),addressGeo:b.addressGeo!==undefined?addressGeo(b.addressGeo):(b.address!==undefined&&cleanVisitAddress(b.address)!==v.address?null:(v.addressGeo??null)),expectedOutcome:text(b.expectedOutcome??v.expectedOutcome),notes:text(b.notes??v.notes,12000)};
 text(b.reason,1000,true);const after=await save(req,c,v,patch,`rescheduled: ${b.reason}`);await notify(c,after,'rescheduled');res.json(after);
});
/** Attach the distance from the customer's coordinates; block check-in outside the fence when the workspace says so. */
function withGeofence(loc:any,v:any,cfg:any,enforce:boolean){
 const g=geofenceCheck(loc,v.addressGeo,cfg.geofenceMode||'off',cfg.geofenceRadiusMeters||200);
 if(g.state==='unchecked')return loc;
 if(enforce&&cfg.geofenceMode==='block'){
  if(g.state==='unverified')fieldError('location','This workspace requires your location to be verified at the customer site. Allow location permission and try again.');
  if(g.state==='outside')fieldError('location',`You are about ${g.distanceMeters} m from the customer address. Check in within ${g.radiusMeters} m of the visit location.`,409);
 }
 return {...loc,geofence:g.state,...('distanceMeters' in g?{distanceMeters:g.distanceMeters,radiusMeters:g.radiusMeters}:{})};
}
export const action=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id),b=req.body,now=new Date(),cfg=await settings(c),action=String(req.params.action);
 const map:any={confirm:'Confirmed',start:'On Route','check-in':'Checked In',meeting:'In Meeting','check-out':'Checked Out',complete:'Completed',cancel:'Cancelled','no-show':'No Show'};
 if(!map[action])invalid('Unknown visit action');transition(v.status,map[action]);
 if(v.archived)invalid('Archived visits cannot change status');
 const patch:any={status:map[action]};
 const actorModel=c.actorId===c.workspaceId?'User':'TeamMember';
 if(ASSIGNEE_ONLY_ACTIONS.includes(action)&&(String(v.ownerId)!==c.actorId||v.ownerModel!==actorModel))
  invalid(`Only ${v.ownerName||'the assigned salesperson'} can do this step. Managers and HR can follow the visit on the map but cannot start travel, check in, check out or complete it for them.`,403);
 if(action==='start'){
  // Travel cannot begin without the device location when the workspace tracks people.
  if(cfg.liveTracking||cfg.locationMode==='required')patch.startLocation=location(b.location,'required');
  else if(cfg.locationMode!=='off')patch.startLocation=location(b.location,cfg.locationMode);
 }
 if(action==='check-in'){
  if(+now<+v.scheduledStart-CHECK_IN_EARLY_MINUTES*60000)
   fieldError('status',`Check-in opens ${CHECK_IN_EARLY_MINUTES} minutes before the scheduled start.`,409);
  patch.checkinAt=now;patch.activeKey=`${c.workspaceId}:${v.ownerModel}:${v.ownerId}`;patch.checkinLocation=withGeofence(location(b.location,cfg.locationMode),v,cfg,true);}
 if(action==='check-out'){const out=checkoutFields(b,v.checkinAt,now); const {notes,...values}=out;Object.assign(patch,values,{checkoutNotes:notes,activeKey:null,reservationUntil:reservationEnd(v.scheduledEnd,v.scheduleBufferMinutes??cfg.travelBufferMinutes,now),checkoutLocation:withGeofence(location(b.location,cfg.locationMode),v,cfg,false)});}
 if(action==='complete'&&!v.outcome)invalid('Record an outcome before completing the visit');
 if(action==='cancel'||action==='no-show'){fieldText(b.reason,'reason','Reason',1000,true);patch.nextAction=b.reason;patch.scheduleSlots=[];if(action==='no-show'&&+now<+v.scheduledEnd)fieldError('status','A visit can be marked No Show only after its scheduled end time.');}
 const after=await save(req,c,v,patch,action);await notify(c,after,action);res.json(after);
});
export const activity=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id),b=req.body;
 if(!['Meeting','Call','Demo','Proposal','Note','Task'].includes(b.kind))invalid('Invalid activity type');
 // Keep the version/audit update and activity append in the same document write.
 if(Number(b.version)!==v.version)invalid('Refresh before adding activity',409);
 const item={kind:b.kind,text:fieldText(b.text,'text','Activity details',12000,true),actorId:c.actorId,at:new Date()};
 const after=await FieldVisit.findOneAndUpdate({...scope(c),_id:v._id,version:v.version},{$push:{activities:item,history:audit(req,c,'activity',null,item)},$inc:{version:1}},{returnDocument:'after',runValidators:true}).lean();
 if(!after)invalid('Visit changed; refresh and retry',409);delete (after as any).notifications;delete (after as any).scheduleSlots;res.json(after);
});
export const followup=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id),b=req.body;
 if(v.archived)invalid('Restore this visit before changing its follow-up',409);
 if(!['Checked Out','Completed'].includes(v.status))invalid('Follow-ups are available after checkout');
 let patch:any;
 if(b.completed===true){if(!v.nextFollowupAt||v.followupStatus==='Completed')invalid('No pending follow-up',409);patch={followupStatus:'Completed'};}
 else {const due=fieldDate(b.dueAt,'dueAt','Follow-up due date');if(+due<=Date.now())fieldError('dueAt','Follow-up due date must be in the future.');patch={nextAction:fieldText(b.nextAction,'nextAction','Next action',2000,true),nextFollowupAt:due,followupStatus:'Pending'};}
 res.json(await save(req,c,v,patch,'follow-up'));
});
export const archive=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id);
 if(!['Completed','Cancelled','No Show'].includes(v.status))invalid('Only finished visits can be archived');
 res.json(await save(req,c,v,{archived:!v.archived},v.archived?'restored':'archived'));
});
export const remove=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id);
 if(v.checkinAt)invalid('Visited customers must be retained. Archive this visit instead.');
 res.json(await save(req,c,v,{isDeleted:true,scheduleSlots:[],activeKey:null},'deleted'));
});
export const attribution=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id);
 if(v.status!=='Completed')invalid('Complete the visit before linking its originating deal');
 const d=await customer(req,'Deal',req.body.dealId);
 const deal:any=await Deal.findOne({_id:d.recordId,workspaceId:c.workspaceId}).select('fromLeadId clientId').lean();
 const matches=v.recordModel==='Deal'?String(v.recordId)===String(d.recordId):v.recordModel==='Lead'?String(deal.fromLeadId)===String(v.recordId):String(deal.clientId)===String(v.recordId);
 if(!matches)invalid('Deal must belong to this visit’s lead, deal or client');
 if(v.originatingDealId)invalid('This visit already has an originating deal. Attribution is retained for audit.',409);
 res.json(await save(req,c,v,{originatingDealId:d.recordId},'deal-linked'));
});
export const getSettings=handle(async(req,res)=>{const c=await fieldContext(req);if(!c.full)invalid('Admin access required',403);res.json(await settings(c));});
export const putSettings=handle(async(req,res)=>{
 const c=await fieldContext(req);if(!c.full)invalid('Admin access required',403);const old:any=await settings(c),b=req.body;
 if(!['off','optional','required'].includes(b.locationMode))fieldError('locationMode','Choose Off, Optional or Required location capture.');
 try{new Intl.DateTimeFormat('en',{timeZone:b.timezone}).format();}catch{fieldError('timezone','Enter a valid timezone, such as Asia/Kolkata.');}
 const buffer=Number(b.travelBufferMinutes);if(!Number.isInteger(buffer)||buffer<0||buffer>120)fieldError('travelBufferMinutes','Travel buffer must be a whole number between 0 and 120 minutes.');
 if(buffer!==old.travelBufferMinutes && await FieldVisit.exists({workspaceId:c.workspaceId,isDeleted:false,status:{$in:['Planned','Confirmed','On Route','Checked In','In Meeting']}}))invalid('Change travel buffer only when no open visits remain');
 if(Number(b.version)!==old.version)invalid('Settings changed; refresh',409);
 const geofenceMode=b.geofenceMode===undefined?(old.geofenceMode||'off'):b.geofenceMode;
 if(!(GEOFENCE_MODES as readonly string[]).includes(geofenceMode))fieldError('geofenceMode','Choose Off, Warn or Block for the check-in geofence.');
 const radius=b.geofenceRadiusMeters===undefined?(old.geofenceRadiusMeters||200):Number(b.geofenceRadiusMeters);
 if(!Number.isInteger(radius)||radius<25||radius>5000)fieldError('geofenceRadiusMeters','Geofence radius must be a whole number between 25 and 5000 metres.');
 if(geofenceMode!=='off'&&b.locationMode==='off')fieldError('geofenceMode','Turn location capture on before enabling the geofence.');
 const interval=b.trackingIntervalSeconds===undefined?(old.trackingIntervalSeconds||30):Number(b.trackingIntervalSeconds);
 if(!Number.isInteger(interval)||interval<10||interval>300)fieldError('trackingIntervalSeconds','Tracking interval must be a whole number between 10 and 300 seconds.');
 const liveTracking=b.liveTracking===undefined?!!old.liveTracking:b.liveTracking;
 if(typeof liveTracking!=='boolean')fieldError('liveTracking','Live tracking must be on or off.');
 const patch={locationMode:b.locationMode,timezone:fieldText(b.timezone,'timezone','Workspace timezone',80,true),travelBufferMinutes:buffer,liveTracking,trackingIntervalSeconds:interval,geofenceMode,geofenceRadiusMeters:radius};
 const saved=await FieldSalesSettings.findOneAndUpdate({workspaceId:c.workspaceId,version:old.version},{$set:patch,$inc:{version:1},$push:{history:audit(req,c,'settings',old,patch)}},{upsert:!('_id' in old),returnDocument:'after',runValidators:true}).select('-history').lean();
 if(!saved)invalid('Settings changed; refresh',409);res.json(saved);
});
/**
 * Live tracking. Pings are only accepted from the assigned salesperson while the visit is
 * On Route / Checked In / In Meeting, so tracking stops by itself at check-out.
 * They deliberately skip the workspace write lock + visit version (see FieldVisitPing).
 */
export const recordTrack=async(req:Request,res:Response)=>{
 try{
  const c=await fieldContext(req),cfg:any=await settings(c),v=await getVisit(c,req.params.id),b=req.body;
  const actorModel=c.actorId===c.workspaceId?'User':'TeamMember';
  if(String(v.ownerId)!==c.actorId||v.ownerModel!==actorModel)invalid('Only the assigned salesperson can share live location for this visit',403);
  if(!cfg.liveTracking)invalid('Live tracking is turned off for this workspace',409);
  if(!TRACKING_STATUSES.includes(v.status))invalid('Live location is shared only while the visit is On Route, Checked In or In Meeting',409);
  if(!Array.isArray(b.points)||!b.points.length||b.points.length>MAX_PING_BATCH)fieldError('points',`Send between 1 and ${MAX_PING_BATCH} location points.`);
  const now=new Date(),interval=cfg.trackingIntervalSeconds||30;
  const points:any[]=b.points.map((p:any)=>pingPoint(p,now)).filter((p:any)=>p&&p.accuracy<=MAX_PING_ACCURACY_METERS).sort((x:any,y:any)=>+x.at-+y.at);
  // Throttle: drop points closer than half an interval to the previous stored one (misbehaving or duplicate clients).
  const last:any=await FieldVisitPing.findOne({workspaceId:c.workspaceId,visitId:v._id}).sort({at:-1}).select('at').lean();
  let prev=last?+last.at:0;const keep=points.filter((p:any)=>{if(+p.at-prev<interval*500)return false;prev=+p.at;return true;});
  if(keep.length)await FieldVisitPing.insertMany(keep.map((p:any)=>({...p,workspaceId:c.workspaceId,visitId:v._id,ownerId:v.ownerId,ownerModel:v.ownerModel})),{ordered:false});
  res.json({accepted:keep.length,dropped:b.points.length-keep.length,intervalSeconds:interval});
 }catch(e:any){
  const status=e.status||(['ValidationError','CastError'].includes(e.name)?400:500);
  if(status===500)console.error('[fieldSales track]',e);
  if(!res.headersSent)res.status(status).json({message:status===500?'Unable to record location. Please retry.':e.message,errors:e.errors||undefined});
 }
};
export const getTrack=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id),cfg:any=await settings(c);
 const f:any={workspaceId:c.workspaceId,visitId:v._id};
 if(req.query.since){const since=new Date(String(req.query.since));if(!Number.isFinite(+since))fieldError('since','since must be a valid ISO date.');f.at={$gt:since};}
 const rows:any[]=await FieldVisitPing.find(f).sort({at:-1}).limit(2000).select('latitude longitude accuracy speed heading at -_id').lean();
 res.json({enabled:!!cfg.liveTracking,live:TRACKING_STATUSES.includes(v.status),intervalSeconds:cfg.trackingIntervalSeconds||30,points:rows.reverse()});
});
/**
 * Live map for managers/HR: every open visit in the caller's scope with the newest GPS point
 * of the assigned person. Salespeople only ever get their own visits (see scope()).
 */
export const live=handle(async(req,res)=>{
 const c=await fieldContext(req),cfg:any=await settings(c);
 const visits:any[]=await FieldVisit.find({...scope(c),archived:false,status:{$in:TRACKING_STATUSES}}).select('customerName purpose status ownerId ownerModel ownerName scheduledStart scheduledEnd address addressGeo startLocation checkinAt').sort({scheduledStart:1}).limit(500).lean();
 const latest:any[]=visits.length?await FieldVisitPing.aggregate([
  {$match:{workspaceId:new mongoose.Types.ObjectId(String(c.workspaceId)),visitId:{$in:visits.map(v=>v._id)}}},
  {$sort:{at:-1}},{$group:{_id:'$visitId',latitude:{$first:'$latitude'},longitude:{$first:'$longitude'},accuracy:{$first:'$accuracy'},at:{$first:'$at'}}}]):[];
 const byVisit=new Map(latest.map(p=>[String(p._id),{latitude:p.latitude,longitude:p.longitude,accuracy:p.accuracy,at:p.at}]));
 res.json({enabled:!!cfg.liveTracking,intervalSeconds:cfg.trackingIntervalSeconds||30,visits:visits.map(v=>({...v,position:byVisit.get(String(v._id))||null}))});
});
export const territories=handle(async(req,res)=>{
 const c=await fieldContext(req),f:any={workspaceId:c.workspaceId};
 if(!c.full)f.$or=[{managerId:c.actorId},{'assignments.ownerId':{$in:c.visibleIds}}];
 const rows:any[]=await FieldTerritory.find(f).select('-history').sort({name:1}).limit(501).lean();if(rows.length>500)invalid('Too many territories; narrow the workspace configuration',422);
 res.json(rows.map(t=>c.full||String(t.managerId)===c.actorId?t:{...t,assignments:t.assignments.filter((a:any)=>c.visibleIds?.includes(String(a.ownerId)))}));
});
export const saveTerritory=handle(async(req,res)=>{
 const c=await fieldContext(req);management(c);const b=req.body;
 const before:any=req.params.id?await FieldTerritory.findOne({_id:objectId(String(req.params.id)),workspaceId:c.workspaceId}).lean():null;
 if(req.params.id&&!before)invalid('Territory not found',404);
 if(!c.full&&before&&String(before.managerId)!==c.actorId)invalid('Only the territory manager or admin can edit it',403);
 if(!Array.isArray(b.assignments)||b.assignments.length>200)fieldError('assignments','Select no more than 200 territory assignments.');
 fieldText(b.name,'name','Territory name',150,true);
 const assignments:any[]=[];
 for(const a of b.assignments){const p=await assignee(c,a.ownerId,a.ownerModel),startDate=a.startDate?fieldDate(a.startDate,'assignments',`Assignment start for ${p.name}`):null,endDate=a.endDate?fieldDate(a.endDate,'assignments',`Assignment end for ${p.name}`):null;if(startDate&&endDate&&+endDate<=+startDate)fieldError('assignments',`Assignment end for ${p.name} must be after its start.`);if(assignments.some(x=>x.ownerModel===p.ownerModel&&String(x.ownerId)===String(p.ownerId)))invalid('Duplicate territory assignment');assignments.push({...p,startDate,endDate});}
 const manager=await assignee(c,b.managerId||c.actorId,b.managerModel||(c.full&&c.actorId===c.workspaceId?'User':'TeamMember'));
 if(manager.ownerModel==='TeamMember'){const m=await TeamMember.findById(manager.ownerId).populate('role','accessLevel').lean();if(!['Admin','Manager'].includes((m?.role as any)?.accessLevel))invalid('Choose a manager or admin as territory manager');}
 if(!c.full&&String(manager.ownerId)!==c.actorId)invalid('Managers may only manage their own territories',403);
 const patch={name:fieldText(b.name,'name','Territory name',150,true),description:text(b.description),region:text(b.region,150),country:text(b.country,100),state:text(b.state,100),city:text(b.city,100),active:b.active!==false,managerId:manager.ownerId,managerModel:manager.ownerModel,assignments};
 if(before){if(Number(b.version)!==before.version)invalid('Territory changed; refresh',409);
 // Historical visits keep their territory. Changes cannot invalidate future open reservations.
 const open:any[]=await FieldVisit.find({workspaceId:c.workspaceId,territoryId:before._id,isDeleted:false,status:{$in:['Planned','Confirmed','On Route','Checked In','In Meeting']}}).select('ownerId ownerModel scheduledStart scheduledEnd').limit(2001).lean();
 if(open.length>2000)invalid('Complete open territory visits before changing assignments',422);
 if(open.some(v=>!patch.active||!assignments.some(a=>String(a.ownerId)===String(v.ownerId)&&a.ownerModel===v.ownerModel&&(!a.startDate||+a.startDate<=+v.scheduledStart)&&(!a.endDate||+a.endDate>=+v.scheduledEnd))))invalid('Reassign or complete open visits before changing their territory coverage');
 const delta=changedValues(before,patch);
 const after=await FieldTerritory.findOneAndUpdate({_id:before._id,workspaceId:c.workspaceId,version:before.version},{$set:patch,$inc:{version:1},$push:{history:audit(req,c,'territory-updated',delta.before,delta.after)}},{returnDocument:'after',runValidators:true}).select('-history').lean();if(!after)invalid('Territory changed; refresh',409);res.json(after);
 }else res.status(201).json(await FieldTerritory.create({...patch,workspaceId:c.workspaceId,history:[audit(req,c,'territory-created',null,patch)]}));
});
export const reports=handle(async(req,res)=>{
 const c=await fieldContext(req),filter=await visitFilter(req,c);
 const visits:any[]=await FieldVisit.find(filter).select('status outcome ownerId ownerModel ownerName territoryId originatingDealId recordModel recordId scheduledStart nextFollowupAt followupStatus checkinAt scheduledEnd').limit(10001).lean();
 if(visits.length>10000)invalid('Narrow report dates to at most 10,000 visits',422);
 const attributedIds=new Set(visits.filter(v=>v.originatingDealId).map(v=>String(v.originatingDealId)));
 const dealIds=new Set(attributedIds);
 for(const visit of visits)if(visit.status==='Completed'&&visit.recordModel==='Deal'&&visit.recordId)dealIds.add(String(visit.recordId));
 const canReadDeals=await hasModulePermission(req,'deals','read');
 const deals:any[]=canReadDeals?await Deal.find({...await crmFilter(req,'Deal'),_id:{$in:[...dealIds]}}).select('stage value').lean():[];
 const owner=await User.findById(c.workspaceId).select('currency').lean();
 const wonByCurrency:any={};let unparsedWonValues=0;
 for(const d of deals.filter(d=>d.stage==='won')){const money=parseMoney(d.value,owner?.currency||'INR');if(money)wonByCurrency[money.currency]=(wonByCurrency[money.currency]||0)+money.amount;else unparsedWonValues++;}
 const counts:any={};for(const s of STATUSES)counts[s]=visits.filter(v=>v.status===s).length;
 const cfg=await settings(c);
 const day=(d:Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:cfg.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(d);
 const today=day(new Date()),month=today.slice(0,7);
 const territoryRows:any[]=await FieldTerritory.find({workspaceId:c.workspaceId,_id:{$in:visits.map(v=>v.territoryId).filter(Boolean)}}).select('name').lean();
 const territoryNames=new Map(territoryRows.map(t=>[String(t._id),t.name]));
 const territoryGroups:any={};for(const v of visits){const key=String(v.territoryId||'unassigned');const g=territoryGroups[key]||={name:territoryNames.get(key)||'No territory',visits:0,completed:0};g.visits++;if(v.status==='Completed')g.completed++;}
 const now=new Date();const overduePending=visits.filter(v=>overdueCategory(v,now)==='pending').length,overdueMeetings=visits.filter(v=>overdueCategory(v,now)==='meeting').length,completionPending=visits.filter(v=>overdueCategory(v,now)==='completion').length;
 const groups:any={};for(const v of visits){const key=`${v.ownerModel}:${v.ownerId}`;const row=groups[key]||={name:v.ownerName,visits:0,completed:0};row.visits++;if(v.status==='Completed')row.completed++;}
 // Values may include currency symbols/strings; do not combine currencies or invent paid revenue.
 res.json({todayVisits:visits.filter(v=>day(v.scheduledStart)===today).length,monthVisits:visits.filter(v=>day(v.scheduledStart).slice(0,7)===month).length,meetings:visits.filter(v=>v.checkinAt).length,territories:Object.values(territoryGroups),total:visits.length,counts,completionPercentage:visits.length?Math.round(counts.Completed/visits.length*10000)/100:0,overdue:overduePending,overduePending,overdueMeetings,completionPending,pendingFollowups:visits.filter(v=>v.nextFollowupAt&&v.followupStatus==='Pending').length,overdueFollowups:visits.filter(v=>v.nextFollowupAt&&+v.nextFollowupAt<Date.now()&&v.followupStatus==='Pending').length,wonByCurrency,unparsedWonValues,dealMetricsAvailable:canReadDeals,originatingDeals:deals.filter(d=>attributedIds.has(String(d._id))).length,linkedDeals:deals.length,dealsWon:deals.filter(d=>d.stage==='won').length,wonDealValues:deals.filter(d=>d.stage==='won').map(d=>({id:d._id,value:d.value})),outcomes:OUTCOMES.map(outcome=>({outcome,count:visits.filter(v=>v.outcome===outcome).length})),salespeople:Object.values(groups)});
});

export const activities=handle(async(req,res)=>{
 const c=await fieldContext(req),page=Math.max(1,Math.floor(Number(req.query.page)||1));
 const match=FieldVisit.find({...scope(c),archived:{$ne:true}}).cast(FieldVisit as any);
 const [result]=await FieldVisit.aggregate([{$match:match},{$unwind:'$activities'},{$sort:{'activities.at':-1}},{$facet:{rows:[{$skip:(page-1)*50},{$limit:50},{$project:{visitId:'$_id',customerName:1,ownerName:1,activity:'$activities'}}],total:[{$count:'count'}]}}]);
 res.json({rows:result.rows,total:result.total[0]?.count||0,page,pages:Math.ceil((result.total[0]?.count||0)/50)});
});

export const territoryHistory=handle(async(req,res)=>{
 const c=await fieldContext(req);const t:any=await FieldTerritory.findOne({_id:objectId(String(req.params.id)),workspaceId:c.workspaceId}).select('managerId history').lean();
 if(!t||(!c.full&&String(t.managerId)!==c.actorId))invalid('Territory audit is restricted to its manager or admin',403);res.json(await historyNames(c,t.history));
});
