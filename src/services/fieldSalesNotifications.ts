import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { FieldVisit } from '../models/FieldSales';
import Notification from '../models/Notification';
import TeamMember from '../models/TeamMember';
import { canReadFieldSales } from './fieldSalesAccess';
import { getReportingSubtreeIds } from '../utils/recordVisibility';
import { pingRecipients } from '../realtime/socket';
import { queueEmailsForNotification } from './emailNotificationService';
/** Persist in-app delivery under a deterministic ID; retrying after any crash
 * cannot create another notification. Optional email follows the central policy.
 */
export async function deliverVisitNotifications(visitId:any,now=new Date()){
 const v:any=await FieldVisit.findById(visitId).select('workspaceId ownerId ownerModel isDeleted notifications').lean();if(!v)return;
 for(const event of v.notifications||[]){
  if(event.deliveredAt||+new Date(event.nextAttemptAt)>+now)continue;
  try{
   const ownerIds=event.owners.map((o:any)=>String(o.id));
   const owners:any[]=await TeamMember.find({_id:{$in:ownerIds},invitedBy:v.workspaceId}).select('reportingManager').lean();
   const ids=event.event==='unassigned'?ownerIds:[...new Set([...ownerIds,...owners.map(o=>o.reportingManager?String(o.reportingManager):'').filter(Boolean)])];
   const members:any[]=await TeamMember.find({_id:{$in:ids},invitedBy:v.workspaceId,isDeleted:{$ne:true},status:{$nin:['suspended','archived']}}).select('permissions role').populate('role','accessLevel').lean();
   const direct:string[]=[], overview:string[]=[];
   for(const member of members){
    const id=String(member._id);
    if(id===String(event.actorId)||!canReadFieldSales(member))continue;
    const role=member.role?.accessLevel;
    const canOpen=!v.isDeleted&&event.event!=='unassigned'&&(role==='Admin'||(v.ownerModel==='TeamMember'&&(
     id===String(v.ownerId)||(role==='Manager'&&(await getReportingSubtreeIds(id,String(v.workspaceId))).includes(String(v.ownerId))))));
    (canOpen?direct:overview).push(id);
   }
   const workspace=String(v.workspaceId);
   if(ids.includes(workspace)&&workspace!==String(event.actorId))(!v.isDeleted&&event.event!=='unassigned'?direct:overview).push(workspace);
   for(const [kind,recipientIds] of [['visit',direct],['overview',overview]] as const){
    if(!recipientIds.length)continue;
    // Keep the original ID for visit links so already-delivered events stay idempotent.
    const suffix=kind==='overview'?':overview':'';
    const id=new Types.ObjectId(createHash('sha256').update(`field-sales:${v._id}:${event.key}${suffix}`).digest('hex').slice(0,24));
    const recipientType=recipientIds.length===1?'user':'explicit-list';
    const result=await Notification.updateOne({_id:id},{$setOnInsert:{workspaceId:v.workspaceId,recipientType,recipientIds,source:'activity',senderType:'system',title:event.event==='unassigned'?'Visit reassigned':`Visit ${event.event}`,message:`${event.customerName}: ${event.purpose}`,link:kind==='visit'?`/dashboard/field-sales?openId=${v._id}`:'/dashboard/field-sales',meta:{module:'fieldSales',entityId:String(v._id),event:`field_visit.${event.event}`}}},{upsert:true});
    if(result.upsertedCount){
     pingRecipients({recipientType,recipientIds});
     const notification=await Notification.findById(id);if(notification)void queueEmailsForNotification(notification).catch(e=>console.error('[fieldSales optional email]',e));
    }
   }
   await FieldVisit.updateOne({_id:v._id,'notifications._id':event._id},{$set:{'notifications.$.deliveredAt':now},$unset:{'notifications.$.lastError':1}});
  }catch(e:any){
   const attempts=Number(event.attempts||0)+1;
   await FieldVisit.updateOne({_id:v._id,notifications:{$elemMatch:{_id:event._id,deliveredAt:null}}},{$set:{'notifications.$.attempts':attempts,'notifications.$.nextAttemptAt':new Date(+now+Math.min(3600000,30000*2**Math.min(attempts,7))),'notifications.$.lastError':String(e.message||e).slice(0,500)}});
  }
 }
}
export async function retryFieldSalesNotifications(now=new Date()){
 const cursor=FieldVisit.find({notifications:{$elemMatch:{deliveredAt:null,nextAttemptAt:{$lte:now}}}}).select('_id').cursor();
 for await(const v of cursor){try{await deliverVisitNotifications(v._id,now);}catch(e){console.error('[fieldSales outbox]',e);}}
}