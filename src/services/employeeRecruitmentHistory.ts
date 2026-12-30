import {Application,Candidate,Job} from '../models/Recruitment';
export async function employeeRecruitmentHistory(employeeId:any,workspaceId:any){
 const applications:any[]=await Application.find({employeeId,workspaceId}).select('candidateId jobId source stage status appliedAt createdAt history interviews').sort({createdAt:-1}).limit(100).lean();
 const candidates:any[]=await Candidate.find({_id:{$in:applications.map(a=>a.candidateId)},workspaceId}).select('source createdAt profileSubmittedAt history').lean();
 const jobs:any[]=await Job.find({_id:{$in:applications.map(a=>a.jobId)},workspaceId}).select('title').lean();
 return {source:candidates[0]?.source||'Not recorded',createdAt:candidates[0]?.createdAt,history:candidates.flatMap(c=>c.history||[]),applications:applications.map(a=>({...a,jobTitle:jobs.find(j=>String(j._id)===String(a.jobId))?.title||'Former job'}))};
}
