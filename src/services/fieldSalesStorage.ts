import FileAsset from '../models/FileAsset';
import { FieldSalesTransfer } from '../models/FieldSales';
import { deleteObject } from './s3Service';
import { withFieldSalesWrite } from './fieldSalesCoordination';
const HOUR=3600000;
export async function ensureTransfer(file:any,now=new Date()){
 const legacySealed=file.status!=='pending'&&/\.sealed-[a-f0-9-]{36}$/.test(file.key);
 const stagingKey=legacySealed?file.key.replace(/\.sealed-[a-f0-9-]{36}$/,''):file.key;
 const sealedKey=legacySealed?file.key:`${stagingKey}.sealed-field-${file._id}`;
 return FieldSalesTransfer.findOneAndUpdate({fileId:file._id},{$setOnInsert:{fileId:file._id,workspaceId:file.workspaceId,visitId:file.entityId,stagingKey,sealedKey,state:file.status==='pending'?'pending':file.status==='confirmed'?'confirmed':'removed',cleanupAfter:new Date(Math.max(+new Date(file.createdAt||now)+24*HOUR,+now+15*60000))}},{upsert:true,returnDocument:'after'});
}
/** Upgrade v1 records and reconcile a crash between FileAsset and transfer creation. */
export async function adoptFieldSalesTransfers(){
 const files=FileAsset.find({module:'fieldVisit'}).cursor();
 for await(const file of files){try{if(!await FieldSalesTransfer.exists({fileId:file._id}))await ensureTransfer(file);}catch(e){console.error('[fieldSales legacy transfer]',e);}}
}
/** Jobs only touch recorded staging/orphan keys. Confirmed evidence remains retained. */
export async function cleanupFieldSalesStorage(now=new Date()){
 const cursor=FieldSalesTransfer.find({cleanupAfter:{$lte:now},$or:[{stagingCleanedAt:null},{sealedCleanedAt:null}]}).cursor();
 for await(const row of cursor){
  try{await withFieldSalesWrite(String(row.workspaceId),async()=>{
   const file=await FileAsset.findOne({_id:row.fileId,workspaceId:row.workspaceId,module:'fieldVisit'});
   // A confirmed/deleted asset referencing sealed bytes is retained as evidence.
   const retainSealed=!!file&&file.key===row.sealedKey&&file.status!=='pending';
   if(!row.stagingCleanedAt){
    if(file?.status==='pending')await FileAsset.updateOne({_id:file._id,status:'pending'},{$set:{status:'deleted',deletedAt:now}});
    if(row.stagingKey!==row.sealedKey)await deleteObject(row.stagingKey);
    await FieldSalesTransfer.updateOne({_id:row._id},{$set:{stagingCleanedAt:now}});
   }
   if(!row.sealedCleanedAt){
    if(!retainSealed)await deleteObject(row.sealedKey);
    await FieldSalesTransfer.updateOne({_id:row._id},{$set:{sealedCleanedAt:now},$unset:{lastError:1}});
   }
  });}catch(e:any){
   // Busy workspace is retried on the next tick; storage failures remain inspectable.
   if(e.status!==409)await FieldSalesTransfer.updateOne({_id:row._id},{$set:{lastError:String(e.message||e).slice(0,500)}});
  }
 }
}
