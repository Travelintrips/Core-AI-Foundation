// Receipt-only DEV transport. No queue dispatch, inference, execution or browser ACK.
import {readFileSync,openSync,closeSync,fstatSync,lstatSync,existsSync,constants} from 'node:fs';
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

// Separate, default-off, owner-bound receipt delivery. Existing transport
// custody is read-only input; the approved delivery ledger is a dedicated
// working copy with the prior receipt, not the sealed native evidence.
export async function withJ04ConversationCustody({env,host,ownerChannel,commandId,run}){
 if(env.APP_ENV!=='development'||host!=='dev.cstlogistic.co.id'||
    env.AI_CORE_J04_CONVERSATION_ENABLED!=='true') return {blocked:true,reason:'j04_conversation_disabled'};
 if(!valid(ownerChannel,/^ai-engine-oauth:[a-f0-9]{64}$/)||!valid(commandId,UUID))
  return {blocked:true,reason:'j04_direct_owner_required'};
 let ledger;
 try {
  const sourcePath=env.AI_CORE_J04_RECEIPT_BINDING_PATH, sourceLedgerPath=env.AI_CORE_J04_RECEIPT_LEDGER_PATH;
  const deliveryPath=env.AI_CORE_J04_CONVERSATION_BINDING_PATH, ledgerPath=env.AI_CORE_J04_CONVERSATION_LEDGER_PATH;
  // A receipt transport binding may have expired after the actual accepted
  // worker receipt. This never reauthorizes the original transport.
  const source=JSON.parse(readProtected(sourcePath,16384).toString('utf8'));
  const delivery=JSON.parse(readProtected(deliveryPath,16384).toString('utf8'));
  if(!validBinding(source,0)||source.commandId!==commandId||
     delivery?.purpose!=='J04_RECEIPT_CONVERSATION_V1'||delivery.environment!=='DEV'||
     delivery.workerId!==WORKER||delivery.ownerChannel!==ownerChannel||
     delivery.commandId!==commandId||delivery.resultId!==source.nativeEvidence.sha256||
     ![delivery.callbackId,delivery.responseId,delivery.conversationId].every(v=>valid(v,UUID))||
     !Number.isSafeInteger(delivery.expiresAt)||delivery.expiresAt<=Date.now())
   return {blocked:true,reason:'j04_delivery_binding_required'};
  // Never mutate the preserved original transport ledger or any input file.
  const paths=[sourcePath,sourceLedgerPath,deliveryPath,ledgerPath,source.receiptPath];
  if(new Set(paths).size!==paths.length) return {blocked:true,reason:'custody_path_collision'};
  if(['-wal','-shm','-journal'].some(s=>existsSync(sourceLedgerPath+s)))
   return {blocked:true,reason:'j04_source_ledger_not_sealed'};
  const stats=paths.map(protectedFile);
  if(stats.some((s,i)=>stats.slice(0,i).some(t=>t.dev===s.dev&&t.ino===s.ino)))
   return {blocked:true,reason:'custody_path_collision'};
  // Approved binding pins the exact sealed transport ledger digest and copied
  // worker receipt. Opening the original with readOnly cannot initialize it.
  const {createHash}=await import('node:crypto');
  if(!valid(delivery.sourceLedgerSha256,DIGEST)||
     createHash('sha256').update(readProtected(sourceLedgerPath,1048576)).digest('hex')!==delivery.sourceLedgerSha256)
   return {blocked:true,reason:'j04_source_ledger_digest_mismatch'};
  // A working copy may acquire delivery rows but must retain exactly the
  // original accepted receipt row. No claim or enqueue is performed here.
  const {DatabaseSync}=await import('node:sqlite');
  const original=new DatabaseSync(sourceLedgerPath,{readOnly:true});
  let exact;
  try {if(original.prepare('SELECT count(*) AS n FROM dev_callback_receipts').get().n!==1) return {blocked:true,reason:'j04_original_receipt_not_unique'};
   exact=original.prepare('SELECT command_id,callback_id,result_id,created_at FROM dev_callback_receipts WHERE command_id=? AND callback_id=? AND result_id=?')
    .get(commandId,delivery.callbackId,delivery.resultId);}
  finally {original.close();}
  if(!exact) return {blocked:true,reason:'j04_original_receipt_missing'};
  const working=new DatabaseSync(ledgerPath,{readOnly:true});
  let copy;
  try {if(working.prepare('SELECT count(*) AS n FROM dev_callback_receipts').get().n!==1) return {blocked:true,reason:'j04_working_receipt_not_unique'};
   copy=working.prepare('SELECT command_id,callback_id,result_id,created_at FROM dev_callback_receipts WHERE command_id=? AND callback_id=? AND result_id=?')
    .get(commandId,delivery.callbackId,delivery.resultId);}
  finally {working.close();}
  if(!copy||copy.created_at!==exact.created_at) return {blocked:true,reason:'j04_working_receipt_missing'};
  const binding={...delivery,nativeEvidence:source.nativeEvidence};
  const receiptBytes=readProtected(source.receiptPath,65536);
  ledger=new DurableCallbackReceipts(ledgerPath);
  return await run({binding,receiptBytes,ledger});
 }catch{return {blocked:true,reason:'j04_conversation_custody_unavailable'};}
 finally{ledger?.close();}
}


// The callbacks below are supplied by the authenticated server route, not by
// the caller. They independently revalidate active pairing and signed proof.
export async function runJ04ConversationTransport(input){
 return withJ04ConversationCustody({...input,run:async({binding,receiptBytes,ledger})=>{
  if(input.operation!=='offer'&&input.operation!=='ack') return {blocked:true,reason:'j04_operation_invalid'};
  if(input.operation==='ack'&&input.responseId!==binding.responseId) return {blocked:true,reason:'j04_response_binding_mismatch'};
  const runtime=new DevContinuityRuntime({j04Conversation:{
   readDeliveryBinding:async()=>binding,readNativeReceipt:async()=>receiptBytes,receipts:ledger,
   verifyPairing:async()=>input.verifyPairing(binding),
   verifyReceiver:async(_transport,b,stored)=>input.verifyReceiver(b,stored),
  }});
  if(input.operation==='ack') return runtime.acknowledgeJ04ConversationReceipt(input.commandId,undefined);
  const result=await runtime.offerJ04ConversationReceipt(input.commandId,undefined);
  if(!result.offered) return result;
  const context=await input.formatOffer(binding,{offeredAt:result.offeredAt});
  return context?{...result,...context}:{blocked:true,reason:'j04_offer_pairing_unavailable'};
 }});
}
