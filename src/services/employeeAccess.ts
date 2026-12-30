import {Application} from '../models/Recruitment';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose, { Schema } from 'mongoose';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import { checkPassword } from '../utils/registrationValidation';
import { getEmailProvider } from './emailProvider';
import { isLiveEmailProvider } from './emailProviderNames';
import { simpleEmailHtml } from './emailLayout';
import { workspaceBrandName } from './emailTemplateRenderer';
const AccessEvent = mongoose.models.EmployeeAccessEvent || mongoose.model('EmployeeAccessEvent', new Schema({
 workspaceId: {type:Schema.Types.ObjectId,required:true,index:true}, memberId:{type:Schema.Types.ObjectId,required:true,index:true},
 actorId:Schema.Types.ObjectId, actorName:String, action:String, at:{type:Date,default:Date.now}, method:String
}));
export function accessError(message:string,status=400):never {throw Object.assign(new Error(message),{status});}
export const setupDigest=(token:string)=>crypto.createHash('sha256').update(token).digest('hex');
export function validateAccessInput(body:any){
 if(!['password','link'].includes(body.credentialType))accessError('Choose Temporary password or Send setup link.');
 if(body.credentialType==='password'){
  const valid=checkPassword(body.tempPassword,'tempPassword','Temporary password');
  if(valid.error!==undefined)accessError(valid.error);
 }
 if(body.credentialType==='link'){
  const raw=process.env.CLIENT_URL||process.env.FRONTEND_URL;
  if(!raw)accessError('Configure CLIENT_URL before sending account setup emails.',503);
  let url:URL;try{url=new URL(raw!);}catch{accessError('CLIENT_URL must be an absolute frontend URL.',503);}
  if(!['http:','https:'].includes(url!.protocol)||url!.username||url!.password||url!.search||url!.hash)accessError('Configure a valid frontend URL without credentials or query parameters.',503);
  const provider=getEmailProvider();
  if(!isLiveEmailProvider(provider.name)&&process.env.NODE_ENV!=='development')accessError('Enable SMTP delivery before sending setup emails.',503);
 }
}
const versionFilter=(version:number)=>version?{accessVersion:version}:{$or:[{accessVersion:0},{accessVersion:{$exists:false}}]};
export async function accessEvent(member:any,action:string,actorId?:any,method?:string){
 const actor=String(actorId)===String(member._id)?member:(await User.findById(actorId).select('name').lean()||await TeamMember.findById(actorId).select('name').lean());
 await AccessEvent.create({workspaceId:member.invitedBy,memberId:member._id,actorId,actorName:actor?.name||'System',action,method});
}
async function recordAccessEvent(member: { _id: unknown; invitedBy: unknown; name?: string }, action: string, actorId: unknown, method: string) {
  try {
    await accessEvent(member, action, actorId, method);
  } catch (error) {
    // Credentials and email delivery are handled separately from activity logging.
    console.error('[employeeAccess] Failed to record access event', action, String(member._id), error);
  }
}

export function recordEmployeeActivation(member: { _id: unknown; invitedBy: unknown; name?: string }, method: 'link' | 'password') {
  return recordAccessEvent(member, 'Employee account activated', member._id, method);
}

async function recordSetupDelivery(memberId: mongoose.Types.ObjectId, version: number, delivery: 'sent' | 'simulated' | 'failed') {
  try {
    await TeamMember.updateOne({ _id: memberId, accessVersion: version }, { $set: { accessDelivery: delivery } });
  } catch (error) {
    console.error('[employeeAccess] Failed to save setup delivery status', delivery, String(memberId), error);
  }
}

export async function issueEmployeeAccess(member:any,body:any,actorId:any,reset=false){
 if(!['pending','active'].includes(member.status)||member.isDeleted)accessError('Restore this account before setting login access.',409);
 if(!reset&&(member.accessIssuedAt||member.credentialType==='password'||member.status==='active'))return {preserved:true,message:'Existing account access was preserved. Use Employee Profile to resend or reset access.'};
 validateAccessInput(body);
 if(reset&&body.credentialType==='password'&&member.tempPassword&&await bcrypt.compare(body.tempPassword,member.tempPassword))accessError('Choose a temporary password different from the current password.');
 // Owners and members share the login screen. Do not issue unusable credentials for an owner email.
 if(await User.exists({email:member.email}))accessError('This email belongs to an owner account. Use a different employee email.',409);
 const token=crypto.randomBytes(32).toString('hex'),version=Number(member.accessVersion||0);
 const expires=new Date(Date.now()+24*60*60*1000);
 const updated:any=await TeamMember.findOneAndUpdate({_id:member._id,isDeleted:{$ne:true},status:{$in:['pending','active']},...versionFilter(version)},{$set:{
  credentialType:body.credentialType,firstLogin:true,passwordChangeRequired:true,accessVersion:version+1,accessIssuedAt:new Date(),accessExpiresAt:expires,
  setupTokenHash:body.credentialType==='link'?setupDigest(token):null,
  ...(body.credentialType==='password'?{tempPassword:await bcrypt.hash(body.tempPassword,10)}:{}),
  accessDelivery:body.credentialType==='link'?'pending':'manual'
 },...(body.credentialType==='link'?{$unset:{tempPassword:1}}:{})},{returnDocument:'after'});
 if(!updated)accessError('Account access changed. Reload before trying again.',409);
 await recordAccessEvent(updated, reset ? 'Login access reset' : 'Login access issued', actorId, body.credentialType);
 if(body.credentialType==='password')return {method:'password',expiresAt:expires,message:'Temporary password saved. Share the login URL and credentials securely. Password change is required at first login.'};
 const origin=(process.env.CLIENT_URL||process.env.FRONTEND_URL)!.replace(/\/$/,'');
 const link=`${origin}/employee-setup?member=${member._id}&token=${token}`;
 const provider=getEmailProvider();
 const simulated=!isLiveEmailProvider(provider.name);
 if(simulated&&process.env.NODE_ENV!=='development')accessError('Real email delivery is required outside development.',503);
 try{
  await provider.send({workspaceId:String(member.invitedBy),toTeam:true,to:member.email,subject:'Set up your Cubigent employee account',text:`Set your password using this single-use link. It expires in 24 hours.\n\n${link}\n\nIf you did not expect this invitation, contact your HR team.`,html:simpleEmailHtml({brandName:await workspaceBrandName(member.invitedBy),external:true,title:'Set up your employee account',text:`${member.name?`Hello ${member.name},\n\n`:''}Your employee account is ready. Set your password using the link below. It expires in 24 hours and can be used once.\n\nIf you did not expect this invitation, contact your HR team.`,cta:{text:'Set up employee account',url:link},reason:'You received this email because an employee account was created for you.'})});
 } catch {
  await recordSetupDelivery(updated._id, version + 1, 'failed');
  await recordAccessEvent(updated, 'Setup email failed', actorId, 'link');
  return {method:'link',failed:true,message:'Account saved, but email delivery failed. Use Resend setup link to try again.'};
 }
 await recordSetupDelivery(updated._id, version + 1, simulated ? 'simulated' : 'sent');
 await recordAccessEvent(updated, simulated ? 'Setup email simulated' : 'Setup email accepted by provider', actorId, 'link');
 return {method:'link',simulated,expiresAt:expires,...(simulated&&process.env.NODE_ENV==='development'?{setupLink:link}:{}),message:simulated?'Development simulation only; no real email was delivered.':'Setup email accepted by provider. Ask the employee to check their inbox.'};
}
export async function consumeEmployeeSetup(memberId:unknown,token:unknown,password:unknown){
 if(!mongoose.isValidObjectId(memberId)||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))accessError('This setup link is invalid or expired.',400);
 const valid=checkPassword(password,'password','Password');if(valid.error!==undefined)accessError(valid.error);
 const id=new mongoose.Types.ObjectId(String(memberId)),digest=setupDigest(token as string),hash=await bcrypt.hash(password as string,10),now=new Date();
 const live={isDeleted:{$ne:true},status:{$in:['pending','active']}};
 // 1) first-time setup link (an invite or a "resend setup link")
 let member:any=await TeamMember.findOneAndUpdate({_id:id,credentialType:'link',setupTokenHash:digest,accessExpiresAt:{$gt:now},...live} as any,{$set:{tempPassword:hash,credentialType:'password',firstLogin:false,passwordChangeRequired:false,status:'active',setupTokenHash:null,accessExpiresAt:null,resetTokenHash:null,resetExpiresAt:null},$inc:{accessVersion:1}},{returnDocument:'after'});
 // 2) forgot-password link: the old password kept working until now, and now every old session ends too
 if(!member){
  member=await TeamMember.findOneAndUpdate({_id:id,resetTokenHash:digest,resetExpiresAt:{$gt:now},...live} as any,{$set:{tempPassword:hash,credentialType:'password',firstLogin:false,passwordChangeRequired:false,status:'active',setupTokenHash:null,accessExpiresAt:null,resetTokenHash:null,resetExpiresAt:null},$inc:{accessVersion:1}},{returnDocument:'after'});
 }
 if(!member)accessError('This setup link is invalid, expired or already used. Ask HR for a new link.',400);
 await recordEmployeeActivation(member,'link');
 return member;
}
/** How long a forgot-password link lives, and how soon another may be requested (D-12). */
export const MEMBER_RESET_TTL_MS=60*60*1000;
export const MEMBER_RESET_COOLDOWN_MS=60*1000;
/**
 * Forgot-password for an invited team member. Unlike issueEmployeeAccess(reset=true) this does NOT touch the
 * current password, credential type or sessions — asking for a reset is unauthenticated, so anyone who knew a
 * colleague's email could otherwise lock them out. The password only changes when the emailed link is used
 * (consumeEmployeeSetup). Never throws and never reveals anything: the caller answers the same either way.
 */
export async function issueMemberResetLink(member:any):Promise<void>{
 try{
  if(!member||member.isDeleted||!['pending','active'].includes(member.status))return;
  const raw=process.env.CLIENT_URL||process.env.FRONTEND_URL;if(!raw)return;
  const provider=getEmailProvider();
  const simulated=!isLiveEmailProvider(provider.name);
  if(simulated&&process.env.NODE_ENV!=='development'&&process.env.NODE_ENV!=='test')return;
  const exp=member.resetExpiresAt?new Date(member.resetExpiresAt).getTime():0;
  if(exp&&exp-Date.now()>MEMBER_RESET_TTL_MS-MEMBER_RESET_COOLDOWN_MS)return; // one link a minute
  const token=crypto.randomBytes(32).toString('hex');
  await TeamMember.updateOne({_id:member._id},{$set:{resetTokenHash:setupDigest(token),resetExpiresAt:new Date(Date.now()+MEMBER_RESET_TTL_MS)}});
  const link=`${raw.replace(/\/$/,'')}/employee-setup?member=${member._id}&token=${token}`;
  if(simulated){if(process.env.NODE_ENV==='development')console.log(`[forgot-password] DEV reset link for ${member.email}: ${link}`);return;}
  await provider.send({urgent:true,to:member.email,subject:'Reset your Cubigent password',text:`Use this single-use link to choose a new password. It expires in 1 hour.\n\n${link}\n\nIf you did not ask for this, ignore this email — your current password still works.`,html:simpleEmailHtml({brandName:await workspaceBrandName(member.invitedBy),external:true,title:'Reset your password',text:`${member.name?`Hello ${member.name},\n\n`:''}Use the link below to choose a new password. It expires in 1 hour and works once.\n\nIf you did not ask for this, ignore this email — your current password still works.`,cta:{text:'Reset password',url:link},reason:'You received this email because a password reset was requested for your account.'})});
 }catch(e){console.error('[employeeAccess] member reset link failed',e);}
}
export async function recruitmentEmployeeAccess(id:any,workspaceId:any){
 return !!(await Application.exists({employeeId:id,workspaceId}));
}
export async function employeeAccessSummary(id:any,workspaceId:any){
 if(!await recruitmentEmployeeAccess(id,workspaceId))return {eligible:false};
 const member:any=await TeamMember.findOne({_id:id,invitedBy:workspaceId,isDeleted:{$ne:true}}).select('email status credentialType firstLogin passwordChangeRequired accessIssuedAt accessExpiresAt accessDelivery');
 if(!member)accessError('Employee account not found.',404);
 const events=await AccessEvent.find({memberId:id,workspaceId}).sort({at:-1}).limit(100).select('action actorName at method -_id').lean();
 return {eligible:true,email:member.email,status:['suspended','archived'].includes(member.status)?member.status:member.passwordChangeRequired||member.credentialType==='link'||member.firstLogin?'Pending setup':'Active',method:member.credentialType,expiresAt:member.accessExpiresAt,delivery:member.accessDelivery,events};
}
