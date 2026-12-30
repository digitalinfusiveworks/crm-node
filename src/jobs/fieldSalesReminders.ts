import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import { jobsEnabled } from '../config/jobs';
import { createHash } from 'crypto';
import mongoose from 'mongoose';
import { FieldVisit, FieldTerritory, FieldSalesSettings, FieldSalesCoordination, FieldSalesTransfer } from '../models/FieldSales';
import Notification from '../models/Notification';
import TeamMember from '../models/TeamMember';
import { retryFieldSalesNotifications } from '../services/fieldSalesNotifications';
import { adoptFieldSalesTransfers, cleanupFieldSalesStorage } from '../services/fieldSalesStorage';
import { canReadFieldSales } from '../services/fieldSalesAccess';
import { pingRecipients } from '../realtime/socket';
let running=false;
export async function runFieldSalesReminders(now=new Date()) {
 if(running)return;running=true;
 try {
  const visits=FieldVisit.find({isDeleted:false,archived:{$ne:true},followupStatus:'Pending',nextFollowupAt:{$lte:now},status:{$in:['Checked Out','Completed']}}).sort({nextFollowupAt:1}).select('workspaceId ownerId ownerModel customerName nextAction nextFollowupAt').cursor();
  // Cursor avoids a hard cap which could starve later overdue follow-ups.
  for await(const v of visits){
   try{
   if(await isSwitchedOff(v.workspaceId,'crm.sales.field-sales'))continue;
   const member:any=v.ownerModel==='TeamMember'?await TeamMember.findOne({_id:v.ownerId,invitedBy:v.workspaceId,isDeleted:{$ne:true},status:{$nin:['suspended','archived']}}).populate('role','accessLevel').lean():null;
   if(v.ownerModel==='TeamMember'&&(!member||!canReadFieldSales(member)))continue;
   const id=new mongoose.Types.ObjectId(createHash('sha256').update(`field-followup:${v._id}:${v.nextFollowupAt!.toISOString()}`).digest('hex').slice(0,24));
   const recipients=[v.ownerId];
   const result=await Notification.updateOne({_id:id},{$setOnInsert:{workspaceId:v.workspaceId,recipientType:'user',recipientIds:recipients,source:'activity',senderType:'system',title:'Field visit follow-up due',message:`${v.customerName}: ${v.nextAction||'Follow up with customer'}`,link:`/dashboard/field-sales?openId=${v._id}`,meta:{module:'fieldSales',entityId:String(v._id),event:'field_visit.followup_due'}}},{upsert:true});
   if(result.upsertedCount)pingRecipients({recipientType:'user',recipientIds:recipients.map(String)});
   }catch(e){console.error('[fieldSales follow-up retry]',e);}
  }
 }catch(e){console.error('[fieldSales reminders]',e);}finally{running=false;}
}
export async function initializeFieldSales(){
 // Build new collections/indexes before accepting writes, including on production deployments.
 await Promise.all([FieldVisit.createIndexes(),FieldTerritory.createIndexes(),FieldSalesSettings.createIndexes(),FieldSalesCoordination.createIndexes(),FieldSalesTransfer.createIndexes()]);
 await adoptFieldSalesTransfers();
 if (jobsEnabled()) {
   cron.schedule('*/5 * * * *',()=>{void runFieldSalesReminders();void cleanupFieldSalesStorage().catch(e=>console.error('[fieldSales cleanup]',e));});
   cron.schedule('* * * * *',()=>{void retryFieldSalesNotifications().catch(e=>console.error('[fieldSales retry]',e));});
   cron.schedule('17 2 * * *',()=>{void adoptFieldSalesTransfers().catch(e=>console.error('[fieldSales reconcile]',e));});
 }
}