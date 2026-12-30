import {Application} from '../../src/models/Recruitment';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import TeamMember from '../../src/models/TeamMember';
import User from '../../src/models/User';
import {getEmailProvider} from '../../src/services/emailProvider';
import {issueEmployeeAccess,issueMemberResetLink,consumeEmployeeSetup,setupDigest,recruitmentEmployeeAccess,employeeAccessSummary} from '../../src/services/employeeAccess';
import {requireAuth} from '../../src/middleware/auth';
jest.mock('../../src/models/Recruitment',()=>({Application:{exists:jest.fn()}}));
jest.mock('../../src/models/TeamMember',()=>({__esModule:true,default:{findOneAndUpdate:jest.fn(),updateOne:jest.fn(),findById:jest.fn()}}));
jest.mock('../../src/models/User',()=>({__esModule:true,default:{exists:jest.fn(),findById:jest.fn()}}));
jest.mock('../../src/services/emailProvider',()=>({getEmailProvider:jest.fn()}));
jest.mock('../../src/services/entitlementService',()=>({memberHasSeat:jest.fn().mockResolvedValue({ok:true})}));
jest.mock('../../src/services/tokenRevocation',()=>({isTokenRevoked:async()=>false}));
const member={_id:'507f1f77bcf86cd799439011',invitedBy:'507f1f77bcf86cd799439012',email:'asha@example.com',name:'Asha',status:'pending',credentialType:'link',accessVersion:0};
const send=jest.fn();
beforeEach(()=>{
 jest.clearAllMocks();process.env.CLIENT_URL='https://crm.example.test';process.env.NODE_ENV='test';process.env.JWT_SECRET='employee-access-test-secret';
 (User.exists as jest.Mock).mockResolvedValue(null);
 (User.findById as jest.Mock).mockReturnValue({select:()=>({lean:async()=>({name:'HR'})})});
 (getEmailProvider as jest.Mock).mockReturnValue({name:'brevo-smtp',send});send.mockResolvedValue({messageId:'mail-1'});
 (TeamMember.findOneAndUpdate as jest.Mock).mockResolvedValue({...member,accessVersion:1});
 (TeamMember.updateOne as jest.Mock).mockResolvedValue({modifiedCount:1});
 jest.spyOn(mongoose.models.EmployeeAccessEvent,'create').mockResolvedValue({} as never);
});
afterEach(()=>jest.restoreAllMocks());
it('stores a hashed temporary password and requires a change with an expiry',async()=>{
 await issueEmployeeAccess(member,{credentialType:'password',tempPassword:'Temporary123'},member._id);
 const [filter,update]=(TeamMember.findOneAndUpdate as jest.Mock).mock.calls[0];
 expect(filter._id).toBe(member._id);expect(update.$set.passwordChangeRequired).toBe(true);
 expect(update.$set.accessVersion).toBe(1);expect(update.$set.accessExpiresAt.getTime()).toBeGreaterThan(Date.now());
 expect(update.$set.tempPassword).not.toBe('Temporary123');expect(await bcrypt.compare('Temporary123',update.$set.tempPassword)).toBe(true);
 expect(send).not.toHaveBeenCalled();
});
it('emails a single-use link while storing only its digest',async()=>{
 const response=await issueEmployeeAccess(member,{credentialType:'link'},member._id);
 const token=/token=([a-f0-9]{64})/.exec(send.mock.calls[0][0].text)![1];
 const update=(TeamMember.findOneAndUpdate as jest.Mock).mock.calls[0][1];
 expect(update.$set.setupTokenHash).toBe(setupDigest(token));expect(update.$unset).toEqual({tempPassword:1});
 expect(response).not.toHaveProperty('setupLink');expect(response).not.toHaveProperty('token');
});
it.each(['ses','ses+brevo'])('setup and reset links are really emailed when the provider is %s',async(name)=>{
 (getEmailProvider as jest.Mock).mockReturnValue({name,send});
 const response:any=await issueEmployeeAccess(member,{credentialType:'link'},member._id);
 expect(response.simulated).toBe(false);expect(send).toHaveBeenCalledTimes(1);
 await issueMemberResetLink({...member,status:'active'});
 expect(send).toHaveBeenCalledTimes(2);expect(send.mock.calls[1][0]).toMatchObject({to:member.email,urgent:true});
});
it('preserves an existing password account during handover',async()=>{
 await issueEmployeeAccess({...member,credentialType:'password',status:'active'},{credentialType:'link'},member._id);
 expect(TeamMember.findOneAndUpdate).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();
});
it('rejects weak passwords before changing account access',async()=>{
 await expect(issueEmployeeAccess(member,{credentialType:'password',tempPassword:'abc'},member._id)).rejects.toThrow('at least 8');
 expect(TeamMember.findOneAndUpdate).not.toHaveBeenCalled();
});
it('records delivery failures without claiming the email was delivered',async()=>{
 send.mockRejectedValue(new Error('SMTP down'));
 const response=await issueEmployeeAccess(member,{credentialType:'link'},member._id);
 expect(response.failed).toBe(true);expect(TeamMember.updateOne).toHaveBeenCalledWith(expect.anything(),{$set:{accessDelivery:'failed'}});
});
it('keeps accepted email delivery successful when the audit write fails', async () => {
  jest.mocked(mongoose.models.EmployeeAccessEvent.create)
    .mockResolvedValueOnce({} as never)
    .mockRejectedValueOnce(new Error('Audit write failed'));
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const response = await issueEmployeeAccess(member, { credentialType: 'link' }, member._id);
  expect(response).toMatchObject({ method: 'link', message: expect.stringContaining('accepted by provider') });
  expect(response).not.toHaveProperty('failed');
  expect(send).toHaveBeenCalledTimes(1);
  expect(TeamMember.updateOne).toHaveBeenCalledTimes(1);
  expect(TeamMember.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: { accessDelivery: 'sent' } });
});
it('atomically consumes a live token and rejects reuse',async()=>{
 const token='a'.repeat(64);
 (TeamMember.findOneAndUpdate as jest.Mock).mockResolvedValueOnce({...member,accessVersion:2})
  .mockResolvedValueOnce(null).mockResolvedValueOnce(null); // reuse: neither the setup link nor the reset link matches
 await consumeEmployeeSetup(member._id,token,'Permanent123');
 const [filter,update]=(TeamMember.findOneAndUpdate as jest.Mock).mock.calls[0];
 expect(filter.setupTokenHash).toBe(setupDigest(token));expect(filter.accessExpiresAt.$gt).toBeInstanceOf(Date);
 expect(update.$set).toMatchObject({setupTokenHash:null,credentialType:'password',status:'active',passwordChangeRequired:false,firstLogin:false});
 await expect(consumeEmployeeSetup(member._id,token,'Permanent123')).rejects.toThrow('already used');
});
it('returns successful setup when the activation audit write fails', async () => {
  const auditError = new Error('Audit write failed');
  jest.mocked(mongoose.models.EmployeeAccessEvent.create).mockRejectedValueOnce(auditError);
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});

  await expect(consumeEmployeeSetup(member._id, 'a'.repeat(64), 'Permanent123'))
    .resolves.toMatchObject({ _id: member._id });
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Failed to record access event'), 'Employee account activated', member._id, auditError);
});
it('uses the current access version when replacing credentials',async()=>{
 await issueEmployeeAccess({...member,accessVersion:4,status:'active'},{credentialType:'password',tempPassword:'Temporary123'},member._id,true);
 const [filter,update]=(TeamMember.findOneAndUpdate as jest.Mock).mock.calls[0];
 expect(filter.accessVersion).toBe(4);expect(update.$set.accessVersion).toBe(5);
});
async function auth(path:string,version:number,current:any){
 (TeamMember.findById as jest.Mock).mockReturnValue({select:()=>({lean:async()=>current})});
 const req:any={headers:{authorization:'Bearer '+jwt.sign({id:member._id,invitedBy:member.invitedBy,accountType:'member',accessVersion:version},process.env.JWT_SECRET!)},originalUrl:path};
 const res:any={status:jest.fn().mockReturnThis(),json:jest.fn()},next=jest.fn();
 await requireAuth(req,res,next);return {res,next};
}
it('blocks dashboard APIs until mandatory password change, but allows password change',async()=>{
 const pending={status:'pending',accessVersion:1,passwordChangeRequired:true};
 const blocked=await auth('/api/employees',1,pending);expect(blocked.res.status).toHaveBeenCalledWith(403);expect(blocked.next).not.toHaveBeenCalled();
 const allowed=await auth('/api/auth/change-password',1,pending);expect(allowed.next).toHaveBeenCalled();
});
it('revokes previously issued sessions after HR resets access',async()=>{
 const result=await auth('/api/auth/me',1,{status:'active',accessVersion:2,passwordChangeRequired:false});
 expect(result.res.status).toHaveBeenCalledWith(401);expect(result.next).not.toHaveBeenCalled();
});
it('rejects expired temporary access even on the password-change endpoint',async()=>{
 const result=await auth('/api/auth/change-password',1,{status:'pending',accessVersion:1,passwordChangeRequired:true,accessExpiresAt:new Date(0)});
 expect(result.res.status).toHaveBeenCalledWith(403);expect(result.next).not.toHaveBeenCalled();
});
it('does not allow a reset to reuse the current password',async()=>{
 const current=await bcrypt.hash('Temporary123',10);
 await expect(issueEmployeeAccess({...member,tempPassword:current,credentialType:'password'},{credentialType:'password',tempPassword:'Temporary123'},member._id,true)).rejects.toThrow('different');
 expect(TeamMember.findOneAndUpdate).not.toHaveBeenCalled();
});
it('does not issue access to suspended accounts',async()=>{
 await expect(issueEmployeeAccess({...member,status:'suspended'},{credentialType:'password',tempPassword:'Temporary123'},member._id,true)).rejects.toThrow('Restore');
 expect(TeamMember.findOneAndUpdate).not.toHaveBeenCalled();
});

it('checks recruitment provenance within the employee workspace',async()=>{
 (Application.exists as jest.Mock).mockResolvedValue({_id:'application'});
 expect(await recruitmentEmployeeAccess(member._id,member.invitedBy)).toBe(true);
 expect(Application.exists).toHaveBeenCalledWith({employeeId:member._id,workspaceId:member.invitedBy});
});
it('does not expose login setup for manually added employees',async()=>{
 (Application.exists as jest.Mock).mockResolvedValue(null);
 expect(await employeeAccessSummary(member._id,member.invitedBy)).toEqual({eligible:false});
 expect(TeamMember.findById).not.toHaveBeenCalled();
});
