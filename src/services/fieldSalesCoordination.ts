import { createHash, randomUUID } from 'crypto';
import { execFile } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
import { FieldSalesCoordination } from '../models/FieldSales';
import { invalid } from '../utils/fieldSalesRules';

function linuxWorkerScope() {
 if(process.platform!=='linux')return null;
 try{
  const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  return `${hostname()}:${boot}:${readlinkSync('/proc/self/ns/pid')}`;
 }catch{return null;}
}

const runProcess=promisify(execFile);
async function windowsValue(script:string){
 try{
  const {stdout}=await runProcess('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
   {encoding:'utf8',timeout:3500,windowsHide:true});
  return stdout.trim()||null;
 }catch{return null;}
}

async function windowsWorkerScope(){
 if(process.platform!=='win32')return null;
 const identity=await windowsValue(
  "$id = (Get-ItemProperty -ErrorAction Stop 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid; "+
  "$os = Get-CimInstance -ErrorAction Stop Win32_OperatingSystem; "+
  "if ($id -and $os.LastBootUpTime) { Write-Output ($id + ':' + $os.LastBootUpTime.ToUniversalTime().Ticks) }",
 );
 return identity?`${hostname()}:windows:${createHash('sha256').update(identity).digest('hex')}`:null;
}

function missingProcess(pid:number):null|undefined{
 // A restricted process listing can hide a living process. ESRCH confirms it is gone.
 try{process.kill(pid,0);}
 catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')return null;}
 return undefined;
}

async function processStart(pid:number):Promise<string|null|undefined>{
 if(!Number.isSafeInteger(pid)||pid<=0)return undefined;
 if(process.platform==='win32'){
  const start=await windowsValue(`(Get-Process -ErrorAction Stop -Id ${pid}).StartTime.ToUniversalTime().Ticks`);
  return start&&/^\d+$/.test(start)?start:missingProcess(pid);
 }
 try{
  const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
  const fields=stat.slice(stat.lastIndexOf(')')+1).trim().split(/\s+/);
  return fields[19]||undefined;
 }catch(error){
  return (error as NodeJS.ErrnoException).code==='ENOENT'?missingProcess(pid):undefined;
 }
}

async function readWorkerIdentity(){
 const workerScope=linuxWorkerScope()||await windowsWorkerScope();
 const start=workerScope?await processStart(process.pid):null;
 return workerScope&&start?{workerScope,processStart:start}:null;
}
let workerIdentity:ReturnType<typeof readWorkerIdentity>|undefined;
const clearedOwner={acquiredAt:1,processId:1,workerScope:1,processStart:1};

/** Serialize writes per workspace. Reclaim only when the original process
 * is proven gone within the same host boot and process scope. */
export async function withFieldSalesWrite<T>(workspaceId:string,operation:()=>Promise<T>):Promise<T>{
 try{
  await FieldSalesCoordination.updateOne({workspaceId},{$setOnInsert:{workspaceId,token:null}},{upsert:true});
 }catch(e:any){if(e.code!==11000)throw e;}
 const worker=await (workerIdentity??=readWorkerIdentity());
 const token=randomUUID();
 const ownership={token,acquiredAt:new Date(),processId:process.pid,...worker};
 let acquired=await FieldSalesCoordination.findOneAndUpdate({workspaceId,token:null},{$set:ownership},{returnDocument:'after'}).lean();
 if(!acquired&&worker){
  const previous=await FieldSalesCoordination.findOne({workspaceId,workerScope:worker.workerScope,token:{$type:'string'}}).lean();
  if(previous?.processId&&previous.processStart){
   const runningStart=previous.processId===process.pid?worker.processStart:await processStart(previous.processId);
   if(runningStart!==undefined&&runningStart!==previous.processStart){
    acquired=await FieldSalesCoordination.findOneAndUpdate(
     {workspaceId,token:previous.token},{$set:ownership},{returnDocument:'after'},
    ).lean();
   }
  }
 }
 if(!acquired)invalid('Another Field Sales update is running. Retry shortly. For a lock left by a stopped worker, contact your administrator.',409);
 try{return await operation();}
 finally{await FieldSalesCoordination.updateOne({workspaceId,token},{$set:{token:null},$unset:clearedOwner});}
}
