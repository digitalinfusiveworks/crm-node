import { Request } from 'express';
import { context, objectId, resolvePerson } from './salesTargetAccess';
import { FieldVisit, FieldTerritory } from '../models/FieldSales';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import Lead from '../models/Lead';
import Deal from '../models/Deal';
import Client from '../models/Client';
import { getAssigneeAccessFilter } from '../utils/recordVisibility';
import { modulePermission } from '../middleware/auth';
import { cleanVisitAddress, fieldError, invalid } from '../utils/fieldSalesRules';
export async function fieldContext(req:Request) {
 const c=await context(req);
 if(!c.manager) c.visibleIds=[c.actorId];
 const actor=c.actorId===c.workspaceId?await User.findById(c.actorId).select('name').lean():await TeamMember.findOne({_id:c.actorId,invitedBy:c.workspaceId}).select('name').lean();
 return {...c,actorName:actor?.name||'Workspace member'};
}
export type FieldContext=Awaited<ReturnType<typeof fieldContext>>;
export function scope(c:FieldContext):any { return {workspaceId:c.workspaceId,isDeleted:false,...(!c.full?{ownerModel:'TeamMember',ownerId:{$in:c.visibleIds}}:{})}; }
export async function getVisit(c:FieldContext,id:unknown) {
 const v:any=await FieldVisit.findOne({...scope(c),_id:objectId(String(id))}).select('-notifications -scheduleSlots').lean();
 if(!v) invalid('Visit not found',404); return v;
}
export async function assignee(c:FieldContext,id:unknown,model:unknown) {
 if(!c.manager && (String(id)!==c.actorId || model!=='TeamMember')) invalid('Only managers can assign visits to others',403);
 const person=await resolvePerson(c,id,model);return {...person,ownerModel:person.ownerModel as 'User'|'TeamMember'};
}
export function canReadFieldSales(member: {role?: {accessLevel?: string}; permissions?: {module:string;permission?:{read?:boolean}}[]}){
 return member.role?.accessLevel==='Admin'||modulePermission(member.permissions,'fieldSales')?.permission?.read===true;
}
export async function visitAssignee(c:FieldContext,id:unknown,model:unknown,requireRead=true){
 const person=await assignee(c,id,model);
 if(requireRead&&person.ownerModel==='TeamMember'){
  const member=await TeamMember.findOne({_id:person.ownerId,invitedBy:c.workspaceId,isDeleted:{$ne:true},status:{$nin:['suspended','archived']}})
   .select('permissions role').populate('role','accessLevel').lean();
  if(!member||!canReadFieldSales({role:member.role as any,permissions:member.permissions}))
   fieldError('ownerId','This salesperson needs Field Sales read access before a visit can be assigned.');
 }
 return person;
}
export const recordModels:any={Lead,Deal,Client};
export async function crmFilter(req:Request,kind:string) {
 const c=await fieldContext(req); if(!Object.prototype.hasOwnProperty.call(recordModels,kind)) invalid('Select Lead, Deal or Client');
 const [id,model]=kind==='Lead'?['assignedToId','assignedToModel']:kind==='Deal'?['ownerId','ownerModel']:['accountManagerId','accountManagerModel'];
 const filter:any=await getAssigneeAccessFilter(req,c.workspaceId,id,model);
 if(!c.manager && !c.full) {filter[id]=c.actorId;filter[model]='TeamMember';}
 return {...filter,isDeleted:{$ne:true},isSpam:{$ne:true}};
}
export async function customer(req:Request,kind:string,id:unknown) {
 const r:any=await recordModels[kind]?.findOne({...await crmFilter(req,kind),_id:objectId(String(id))}).lean();
 if(!r) invalid('CRM record is unavailable or outside your access',404);
 return {recordId:r._id,recordModel:kind as 'Lead'|'Deal'|'Client',customerName:r.companyName||r.company||r.name||r.dealName,contactName:r.contactName||r.name||'',contactEmail:r.contactEmail||r.email||'',contactPhone:r.contactPhone||r.phone||'',address:cleanVisitAddress(r.address)};
}
export async function territoryCheck(c:FieldContext,id:unknown,ownerId:unknown,ownerModel:string,start:Date,end:Date) {
 if(!id) return null;
 const t:any=await FieldTerritory.findOne({_id:objectId(String(id)),workspaceId:c.workspaceId,active:true}).lean();
 if(!t || !t.assignments.some((a:any)=>String(a.ownerId)===String(ownerId)&&a.ownerModel===ownerModel&&(!a.startDate||+a.startDate<=+start)&&(!a.endDate||+a.endDate>=+end))) invalid('Salesperson must have an active territory assignment covering the visit');
 return t._id;
}
export function audit(req:Request,c:FieldContext,action:string,before:any,after:any) {
 return {actorId:c.actorId,actorName:c.actorName,action,at:new Date(),ip:req.ip,userAgent:String(req.headers['user-agent']||'').slice(0,500),before,after};
}
/** Resolve legacy actor IDs inside an already-authorized record's history. */
export async function historyNames(c:FieldContext,entries:any[]=[]){
 const missing=[...new Set(entries.filter(e=>!e.actorName&&e.actorId).map(e=>String(e.actorId)))];
 if(!missing.length)return entries;
 const members:any[]=await TeamMember.find({_id:{$in:missing},invitedBy:c.workspaceId}).select('name').lean();
 const names=new Map(members.map(m=>[String(m._id),m.name]));
 if(missing.includes(c.workspaceId)){const owner=await User.findById(c.workspaceId).select('name').lean();if(owner)names.set(c.workspaceId,owner.name);}
 return entries.map(e=>({...e,actorName:e.actorName||names.get(String(e.actorId))||'Unavailable team member'}));
}
