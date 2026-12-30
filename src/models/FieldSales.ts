import { Schema, model } from 'mongoose';
import { STATUSES, OUTCOMES, GEOFENCE_MODES } from '../utils/fieldSalesRules';
const oid=Schema.Types.ObjectId;
const audit=new Schema({actorId:oid,actorName:String,action:String,at:{type:Date,default:Date.now},ip:String,userAgent:String,before:Schema.Types.Mixed,after:Schema.Types.Mixed},{_id:false});
const visit=new Schema({
 workspaceId:{type:oid,required:true},visitNumber:{type:String,required:true},ownerId:{type:oid,required:true},ownerModel:{type:String,enum:['User','TeamMember'],required:true},ownerName:String,
 recordId:{type:oid,required:true},recordModel:{type:String,enum:['Lead','Deal','Client'],required:true},customerName:String,contactName:String,contactEmail:String,contactPhone:String,
 territoryId:{type:oid,default:null},scheduledStart:{type:Date,required:true},scheduledEnd:{type:Date,required:true},scheduleSlots:[Number],scheduleBufferMinutes:Number,reservationUntil:Date,purpose:{type:String,required:true},expectedOutcome:String,address:String,addressGeo:{type:new Schema({latitude:Number,longitude:Number,placeId:String},{_id:false}),default:undefined},notes:String,checkoutNotes:String,
 status:{type:String,enum:STATUSES,default:'Planned'},outcome:{type:String,enum:OUTCOMES},checkinAt:Date,checkoutAt:Date,durationSeconds:Number,startLocation:Schema.Types.Mixed,checkinLocation:Schema.Types.Mixed,checkoutLocation:Schema.Types.Mixed,
 activeKey:String,originatingDealId:oid,nextAction:String,nextFollowupAt:Date,followupStatus:{type:String,enum:['Pending','Completed'],default:'Pending'},
 notifications:[{key:{type:String,required:true},event:String,actorId:oid,owners:[{id:oid,model:String}],customerName:String,purpose:String,createdAt:{type:Date,default:Date.now},deliveredAt:Date,nextAttemptAt:{type:Date,default:Date.now},attempts:{type:Number,default:0},lastError:String}],
 activities:[{kind:String,text:String,actorId:oid,at:{type:Date,default:Date.now}}],history:[audit],
 version:{type:Number,default:0},isDeleted:{type:Boolean,default:false},archived:{type:Boolean,default:false},createdBy:oid
},{timestamps:true});
visit.index({workspaceId:1,ownerModel:1,ownerId:1,scheduledStart:1});
// Atomic reservation: concurrent scheduling requests cannot overlap for an assignee.
visit.index({workspaceId:1,ownerModel:1,ownerId:1,scheduleSlots:1},{unique:true,partialFilterExpression:{'scheduleSlots.0':{$exists:true}}});
visit.index({activeKey:1},{unique:true,partialFilterExpression:{activeKey:{$type:'string'}}});
visit.index({workspaceId:1,originatingDealId:1},{unique:true,partialFilterExpression:{originatingDealId:{$type:'objectId'}}});
visit.index({workspaceId:1,visitNumber:1},{unique:true});
visit.index({workspaceId:1,nextFollowupAt:1,followupStatus:1});
visit.index({'notifications.nextAttemptAt':1});
export const FieldVisit=model('FieldVisit',visit);
const territory=new Schema({workspaceId:{type:oid,required:true},name:{type:String,required:true},region:String,country:String,state:String,city:String,description:String,
 managerId:oid,managerModel:String,assignments:[{ownerId:oid,ownerModel:String,name:String,startDate:Date,endDate:Date}],active:{type:Boolean,default:true},version:{type:Number,default:0},history:[audit]},{timestamps:true});
territory.index({workspaceId:1,name:1},{unique:true});
export const FieldTerritory=model('FieldTerritory',territory);
const settings=new Schema({workspaceId:{type:oid,required:true,unique:true},locationMode:{type:String,enum:['off','optional','required'],default:'off'},timezone:{type:String,default:'Asia/Kolkata'},travelBufferMinutes:{type:Number,default:0,min:0,max:120},liveTracking:{type:Boolean,default:false},trackingIntervalSeconds:{type:Number,default:30,min:10,max:300},geofenceMode:{type:String,enum:GEOFENCE_MODES,default:'off'},geofenceRadiusMeters:{type:Number,default:200,min:25,max:5000},version:{type:Number,default:0},history:[audit]},{timestamps:true});
export const FieldSalesSettings=model('FieldSalesSettings',settings);
const coordination=new Schema({workspaceId:{type:oid,unique:true,required:true},token:{type:String,default:null},acquiredAt:Date,processId:Number,workerScope:String,processStart:String},{timestamps:true});
export const FieldSalesCoordination=model('FieldSalesCoordination',coordination);
// Every staging and sealed key is recorded BEFORE a signed upload or copy starts.
const transfer=new Schema({workspaceId:{type:oid,required:true},visitId:{type:oid,required:true},fileId:{type:oid,unique:true,required:true},stagingKey:{type:String,required:true},sealedKey:{type:String,required:true},state:{type:String,enum:['pending','confirmed','removed'],default:'pending'},cleanupAfter:{type:Date,required:true},stagingCleanedAt:Date,sealedCleanedAt:Date,lastError:String},{timestamps:true});
transfer.index({cleanupAfter:1,state:1});
export const FieldSalesTransfer=model('FieldSalesTransfer',transfer);

// Live GPS trail. One document per ping, kept out of FieldVisit so frequent writes never
// touch the visit's version / audit history. Expires automatically (retention below).
export const PING_RETENTION_DAYS=180;
const ping=new Schema({workspaceId:{type:oid,required:true},visitId:{type:oid,required:true},ownerId:{type:oid,required:true},ownerModel:{type:String,enum:['User','TeamMember'],required:true},
 latitude:{type:Number,required:true},longitude:{type:Number,required:true},accuracy:{type:Number,required:true},speed:Number,heading:Number,at:{type:Date,required:true}},{timestamps:false});
ping.index({workspaceId:1,visitId:1,at:1});
ping.index({at:1},{expireAfterSeconds:PING_RETENTION_DAYS*86400});
export const FieldVisitPing=model('FieldVisitPing',ping);
