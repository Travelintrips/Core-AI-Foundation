// Receipt-only DEV transport. No queue dispatch, inference, execution or browser ACK.
import {readFileSync,openSync,closeSync,fstatSync,lstatSync,constants} from 'node:fs';
import {isAbsolute,dirname} from 'node:path';
import {DevContinuityRuntime} from './continuity-runtime.mjs';
import {DurableCallbackReceipts} from './durable-callback-receipts.mjs';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST=/^[a-f0-9]{64}$/;
const WORKER='openclaw-pchp-dev';
const valid=(v,re)=>typeof v==='string'&&re.test(v);
const deny=(reason,status=409)=>({status,body:{accepted:false,reason}});
function protectedFile(path) {
 if(typeof path!=='string'||!isAbsolute(path)) throw Error('invalid_path');
 const parent=lstatSync(dirname(path)), st=lstatSync(path);
 // Ledger sidecars and trusted input must not be replaceable by other users.
 if(!parent.isDirectory()||(parent.mode&0o022)!==0||!st.isFile()||(st.mode&0o077)!==0)
  throw Error('unprotected_custody');
 if(typeof process.getuid==='function' &&
    ![0,process.getuid()].includes(parent.uid)) throw Error('untrusted_owner');
 if(typeof process.getuid==='function' &&
    ![0,process.getuid()].includes(st.uid)) throw Error('untrusted_owner');
 return st;
}
function readProtected(path,max){
 protectedFile(path);
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const st=fstatSync(fd);
  if(!st.isFile()||(st.mode&0o077)!==0||st.size>max||
     (typeof process.getuid==='function'&&![0,process.getuid()].includes(st.uid)))
   throw Error('unprotected_custody');
  return readFileSync(fd);
 }finally{closeSync(fd);}
}
function validBinding(b,now){
 return b?.purpose==='J04_RECEIPT_ONLY_V1'&&b.kind==='J04_NATIVE_ACK'&&
  b.environment==='DEV'&&b.state==='DISPATCHED'&&b.workerId===WORKER&&
  valid(b.serviceId,UUID)&&valid(b.commandId,UUID)&&valid(b.nonce,UUID)&&
  typeof b.jobId==='string'&&b.jobId.length>0&&b.jobId.length<=160&&
  Number.isSafeInteger(b.expiresAt)&&b.expiresAt>now&&
  valid(b.nativeEvidence?.sessionId,UUID)&&valid(b.nativeEvidence?.executionRunId,UUID)&&
  valid(b.nativeEvidence?.ackRunId,UUID)&&valid(b.nativeEvidence?.sha256,DIGEST)&&
  typeof b.receiptPath==='string'&&isAbsolute(b.receiptPath);
}
function validEvent(e){
 const keys=['environment','jobId','commandId','nonce','callbackId','resultId','ackSource','sessionId','executionRunId','ackRunId'];
 return e&&typeof e==='object'&&!Array.isArray(e)&&Object.keys(e).length===keys.length&&
  keys.every(k=>Object.hasOwn(e,k))&&e.environment==='DEV'&&
  typeof e.jobId==='string'&&e.jobId.length>0&&e.jobId.length<=160&&
  ['commandId','nonce','callbackId','sessionId','executionRunId','ackRunId'].every(k=>valid(e[k],UUID))&&
  valid(e.resultId,DIGEST)&&e.ackSource==='ai-core-dev-runtime';
}

// principal is from requireAgentServiceScope, never req.body or headers.
export async function acceptJ04ReceiptTransport({env,host,principal,event,now=Date.now()}){
 if(env.APP_ENV!=='development'||host!=='dev.cstlogistic.co.id'||
    env.AI_CORE_J04_RECEIPT_TRANSPORT_ENABLED!=='true') return deny('j04_transport_disabled',403);
 if(principal?.name!==WORKER||!valid(principal.id,UUID)||!Array.isArray(principal.scopes)||
    !principal.scopes.includes('agent:work')) return deny('j04_worker_not_authorized',403);
 if(!validEvent(event)) return deny('invalid_receipt_event',400);
 let ledger;
 try{
  const bindingPath=env.AI_CORE_J04_RECEIPT_BINDING_PATH, ledgerPath=env.AI_CORE_J04_RECEIPT_LEDGER_PATH;
  const binding=JSON.parse(readProtected(bindingPath,16384).toString('utf8'));
  if(!validBinding(binding,now)||binding.serviceId!==principal.id) return deny('receipt_binding_not_authorized');
  if(binding.commandId!==event.commandId) return deny('command_binding_required');
  if(new Set([bindingPath,ledgerPath,binding.receiptPath]).size!==3) return deny('custody_path_collision');
  const ledgerStat=protectedFile(ledgerPath), inputStat=protectedFile(bindingPath), receiptStat=protectedFile(binding.receiptPath);
  if([inputStat,receiptStat].some(s=>s.dev===ledgerStat.dev&&s.ino===ledgerStat.ino))
   return deny('custody_path_collision');
  ledger=new DurableCallbackReceipts(ledgerPath);
  const runtime=new DevContinuityRuntime({j04Callback:{
   authenticateWorker:async()=>({workerId:principal.name,environment:'DEV'}),
   findCommand:async id=>id===binding.commandId?binding:null,
   readNativeReceipt:async()=>readProtected(binding.receiptPath,65536),
   receipts:ledger,
  }});
  const result=await runtime.acceptJ04Callback(event,undefined);
  return {status:result.accepted?200:409,body:{...result,purpose:'J04_RECEIPT_ONLY_V1',historicalDispatchVerified:false}};
 }catch{return deny('j04_custody_unavailable',503);}
 finally{ledger?.close();}
}
