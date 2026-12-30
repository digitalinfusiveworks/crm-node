import FileAsset from '../models/FileAsset';
import { FieldVisit, FieldSalesTransfer } from '../models/FieldSales';
import { fieldContext, getVisit, audit } from '../services/fieldSalesAccess';
import { objectId } from '../services/salesTargetAccess';
import { text, invalid, fieldError } from '../utils/fieldSalesRules';
import { validateFileUpload } from '../config/fileUploads';
import { buildObjectKey,getBucketName,getPresignedUploadUrl,getPresignedDownloadUrl,headObject,readObjectHeader,sealBrandAssetObject } from '../services/s3Service';
import { ensureTransfer } from '../services/fieldSalesStorage';
import { handle } from './fieldSales';
export const files=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id);
 res.json(await FileAsset.find({workspaceId:c.workspaceId,entityId:v._id,module:'fieldVisit',status:'confirmed'}).select('_id originalName mimeType sizeBytes createdAt').sort({createdAt:-1}).limit(200).lean());
});
export const upload=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id),b=req.body;
 const name=text(b.fileName,200,true).replace(/[\x00-\x1f\x7f/\\]/g,'_');
 if(!Number.isInteger(b.sizeBytes)||b.sizeBytes<1)fieldError('file','Select a non-empty attachment.');
 const error=validateFileUpload('fieldVisit',b.mimeType,b.sizeBytes);if(error)fieldError('file',error);
 if(await FileAsset.countDocuments({workspaceId:c.workspaceId,entityId:v._id,module:'fieldVisit',status:{$ne:'deleted'}})>=200)invalid('Maximum 200 attachments per visit');
 const key=buildObjectKey({workspaceId:c.workspaceId,module:'fieldVisit',entityId:String(v._id),fileName:name});
 const url=await getPresignedUploadUrl({key,contentType:b.mimeType});
 const file=await FileAsset.create({workspaceId:c.workspaceId,module:'fieldVisit',entityId:v._id,bucket:getBucketName(),key,originalName:name,mimeType:b.mimeType,sizeBytes:b.sizeBytes,uploadedBy:c.actorId,uploadedByModel:(req as any).accountType==='member'?'TeamMember':'User',status:'pending'});
 await ensureTransfer(file);
 res.status(201).json({fileId:file._id,uploadUrl:url});
});
export const fileAction=handle(async(req,res)=>{
 const c=await fieldContext(req),v=await getVisit(c,req.params.id),f=await FileAsset.findOne({_id:objectId(String(req.params.fileId)),workspaceId:c.workspaceId,entityId:v._id,module:'fieldVisit',status:{$ne:'deleted'}});
 if(!f)invalid('Attachment not found',404);
 const action=req.params.fileAction;
 if(action==='confirm'){
  if(String(f.uploadedBy)!==c.actorId&&!c.full)invalid('Only uploader or admin may confirm',403);
  if(f.status==='confirmed'){res.json({ok:true});return;}
  const head=await headObject(f.key);if(!head)invalid('Finish uploading before confirmation');
  const err=validateFileUpload('fieldVisit',head.contentType||'',head.sizeBytes);if(err||head.sizeBytes!==f.sizeBytes||head.contentType!==f.mimeType)fieldError('file',err||'Uploaded file does not match its declared type or size. Upload it again.');
  const bytes=await readObjectHeader(f.key,head.etag);
  const pdf=f.mimeType==='application/pdf'&&bytes.subarray(0,5).toString()==='%PDF-';
  const png=f.mimeType==='image/png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const jpg=f.mimeType==='image/jpeg'&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
  const webp=f.mimeType==='image/webp'&&bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP';
  if(!pdf&&!png&&!jpg&&!webp)fieldError('file','The file content must match PDF, PNG, JPEG or WebP. Changing its extension is not sufficient.');
  if(!head.etag)invalid('Storage did not return an object version; retry confirmation',409);
  const transfer=await ensureTransfer(f);if(!transfer)invalid('Upload tracking unavailable',409);
  const original=f.key,sealed=transfer.sealedKey;
  await sealBrandAssetObject(original,sealed,head.etag);
  const saved=await FileAsset.findOneAndUpdate({_id:f._id,status:'pending',key:original},{$set:{key:sealed,status:'confirmed'}},{returnDocument:'after'});
  if(!saved){await FieldSalesTransfer.updateOne({fileId:f._id},{$set:{state:'removed',cleanupAfter:new Date(Date.now()+15*60000)}});invalid('Attachment changed or was removed; confirmation was not saved',409);}
  await FieldSalesTransfer.updateOne({fileId:f._id},{$set:{state:'confirmed',cleanupAfter:new Date(Date.now()+15*60000)}});
  await FieldVisit.updateOne({_id:v._id,workspaceId:c.workspaceId},{$push:{history:audit(req,c,'attachment-confirmed',null,{fileId:f._id,name:f.originalName})}});
  res.json({ok:true});return;
 }
 if(action==='url'){if(f.status!=='confirmed')invalid('Attachment is not confirmed');res.json({url:await getPresignedDownloadUrl({key:f.key,downloadFileName:f.originalName,expiresInSeconds:120})});return;}
 if(action==='remove'){
  if(String(f.uploadedBy)!==c.actorId&&!c.manager)invalid('Only uploader or manager may remove attachments',403);
  // Retain physical evidence; normal users cannot erase objects or audit history.
  await ensureTransfer(f);
  const result=await FileAsset.updateOne({_id:f._id,workspaceId:c.workspaceId,status:f.status,key:f.key},{$set:{status:'deleted',deletedAt:new Date()}});
  if(!result.modifiedCount)invalid('Attachment changed; refresh before removing',409);
  await FieldSalesTransfer.updateOne({fileId:f._id},{$set:{state:'removed',cleanupAfter:new Date(Date.now()+15*60000)}});
  await FieldVisit.updateOne({_id:v._id,workspaceId:c.workspaceId},{$push:{history:audit(req,c,'attachment-removed',{fileId:f._id},null)}});res.json({ok:true});return;
 }
 invalid('Invalid attachment action');
});
