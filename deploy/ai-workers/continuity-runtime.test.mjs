import test from 'node:test';import assert from 'node:assert/strict';import {DevContinuityRuntime} from './continuity-runtime.mjs';import {RecoveryInbox} from './recovery-inbox.mjs';
const now=900000;const source={workerId:'dell',environment:'DEV',lastHeartbeatAt:1};const target={workerId:'travel',environment:'DEV',lastHeartbeatAt:now,authorized:true,capabilities:['browser']};
function runtime(){const inbox=new RecoveryInbox(':memory:');const sent=[];const r=new DevContinuityRuntime({registry:{get:async()=>source,list:async()=>[source,target]},dispatcher:{dispatch:async x=>{sent.push(x);return {commandId:'command1'};}},checkpoints:{claimResume:()=>({checkpointSha:'abc'})},inbox,sopSender:{send:async()=>({deliveryId:'delivery1',ackVerified:false})}});return {r,inbox,sent};}
const job={environment:'DEV',jobId:'job1',capability:'browser',checkpointVerified:true,checkpointSha:'abc',commitSha:'abc'};
test('dispatches to healthy authorized replacement once lease granted',async()=>{const {r,sent}=runtime();const x=await r.recover({sourceWorkerId:'dell',job,now});assert.equal(x.commandId,'command1');assert.equal(sent.length,1);});
test('blocks PROD dispatch',async()=>{const {r,sent}=runtime();assert.equal((await r.recover({sourceWorkerId:'dell',job:{...job,environment:'PROD'},now})).action,'BLOCKED');assert.equal(sent.length,0);});
test('blocker SOP receipt is not an ACK',async()=>{const {r}=runtime();const x=await r.blocker({environment:'DEV',type:'BLOCKER',blockerId:'b1'});assert.equal(x.sent,true);assert.equal(x.ackVerified,false);});
test('terminal requires verified evidence, callback and lease',()=>{const {r,inbox}=runtime();const ev={environment:'DEV',jobId:'job1',eventId:'ev1',status:'COMPLETED'};assert.equal(r.terminal({...job,criteria:[]},ev).accepted,false);const good={...job,criteria:[{id:'criterion1',pass:true,evidenceId:'e1',verifier:'trusted'}],callbackVerified:true,leaseFinalized:true};assert.equal(r.terminal(good,ev).accepted,true);assert.equal(inbox.pending().length,1);});
test('does not forge conversation ACK',()=>{const {r,inbox}=runtime();const ev={environment:'DEV',jobId:'job1',eventId:'ev1',status:'FAILED'};const key=r.terminal(job,ev).key;assert.equal(r.acknowledge(key,{verified:true,attestationVerified:false,environment:'DEV',conversationId:'c1'}),false);assert.equal(inbox.pending().length,1);});

import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DurableCallbackReceipts} from './durable-callback-receipts.mjs';
import {newCorrelation} from './callback-correlation-gate.mjs';
import {verifyJ04NativeAck} from './continuity-runtime.mjs';

function j04Fixture(path) {
 const model={provider:'j04-local',model:'qwen3:4b'};
 const text='J04_FINAL_ACK hostname=pchp exitCode=0';
 const native={runId:'ack-run',status:'ok',summary:'completed',result:{meta:{
  agentMeta:{...model,sessionId:'session',terminalReceipt:{runId:'ack-run',sessionId:'session',
   requested:model,effective:{...model,responseModel:'qwen3:4b'},rerouted:false,
   successfulToolNames:[],terminalDisposition:'visible'}},
  aborted:false,replayInvalid:false,executionTrace:{fallbackUsed:false},
  terminalReply:{disposition:'visible',text},finalAssistantVisibleText:text}}};
 const bytes=Buffer.from(JSON.stringify(native));
 const sha256=createHash('sha256').update(bytes).digest('hex');
 const command={...newCorrelation({jobId:'qa-j04'}),kind:'J04_NATIVE_ACK',workerId:'qa-pchp',
  nativeEvidence:{sessionId:'session',executionRunId:'exec-run',ackRunId:'ack-run',sha256}};
 const event={environment:'DEV',jobId:command.jobId,commandId:command.commandId,nonce:command.nonce,
  callbackId:'callback',resultId:sha256,ackSource:'ai-core-dev-runtime',sessionId:'session',
  executionRunId:'exec-run',ackRunId:'ack-run'};
 const receipts=new DurableCallbackReceipts(path);
 const authorized={};
 const ports={authenticateWorker:async transport=>transport===authorized?{environment:'DEV',workerId:'qa-pchp'}:null,
  findCommand:async id=>id===command.commandId?command:null,readNativeReceipt:async()=>bytes,receipts};
 const r=new DevContinuityRuntime({j04Callback:ports});
 return {r,command,event,bytes,receipts,authorized,ports,native};
}
test('J04 receipt-only integration authenticates, correlates, persists, and never asserts conversation E2E',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'j04-callback-')), path=join(dir,'receipts.sqlite');
 let f=j04Fixture(path);
 try {
  const a=await f.r.acceptJ04Callback(f.event,f.authorized);
  assert.equal(a.accepted,true);assert.equal(a.nativeAckVerified,true);
  assert.equal(a.statusCode,'CALLBACK_RECEIVED');assert.equal(a.conversationAckVerified,false);
  assert.equal(a.e2eCode,'UNKNOWN_UNVERIFIED');
  assert.equal((await f.r.acceptJ04Callback(f.event,f.authorized)).reason,'duplicate_callback');
  f.receipts.close();f.receipts=new DurableCallbackReceipts(path);f.ports.receipts=f.receipts;
  assert.equal((await f.r.acceptJ04Callback(f.event,f.authorized)).reason,'duplicate_callback');
  assert.equal((await f.r.acceptJ04Callback({...f.event,callbackId:'other'},f.authorized)).reason,'conflicting_callback');
 } finally {f.receipts.close();rmSync(dir,{recursive:true,force:true});}
});
test('J04 rejects unauthenticated payload flags, wrong worker, PROD, wrong nonce, run or digest',async()=>{
 const f=j04Fixture(':memory:');
 try {
  assert.equal((await f.r.acceptJ04Callback({...f.event,authenticated:true,correlationVerified:true},{})).accepted,false);
  for(const change of [{environment:'PROD'},{nonce:'bad'},{jobId:'other'},{sessionId:'other'},
   {executionRunId:'other'},{ackRunId:'other'},{resultId:'bad'},{ackSource:'text'}])
   assert.equal((await f.r.acceptJ04Callback({...f.event,...change},f.authorized)).accepted,false);
  const auth=f.ports.authenticateWorker;f.ports.authenticateWorker=async()=>({workerId:'wrong',environment:'DEV'});
  assert.equal((await f.r.acceptJ04Callback(f.event,f.authorized)).accepted,false);f.ports.authenticateWorker=auth;
  f.ports.readNativeReceipt=async()=>Buffer.from('tampered');
  assert.equal((await f.r.acceptJ04Callback(f.event,f.authorized)).reason,'native_evidence_invalid');
  f.ports.readNativeReceipt=async()=>f.bytes;
  assert.equal((await f.r.acceptJ04Callback(f.event,f.authorized)).accepted,true);
 } finally {f.receipts.close();}
});
test('native ACK validation rejects even a correctly hashed receipt with fallback, tools, or nonterminal state',()=>{
 const f=j04Fixture(':memory:');
 try {
  assert.equal(verifyJ04NativeAck(f.bytes,f.command.nativeEvidence),true);
  for(const modify of [
   x=>x.status='error',
   x=>x.result.meta.executionTrace.fallbackUsed=true,
   x=>x.result.meta.agentMeta.terminalReceipt.rerouted=true,
   x=>x.result.meta.agentMeta.terminalReceipt.successfulToolNames=['exec'],
   x=>x.result.meta.terminalReply.text='forged',
  ]) {
   const x=structuredClone(f.native);modify(x);const b=Buffer.from(JSON.stringify(x));
   assert.equal(verifyJ04NativeAck(b,{...f.command.nativeEvidence,sha256:createHash('sha256').update(b).digest('hex')}),false);
  }
 } finally {f.receipts.close();}
});
test('J04 rejects reuse of one native digest under a second valid command binding',async()=>{
 const f=j04Fixture(':memory:');
 try{
  assert.equal((await f.r.acceptJ04Callback(f.event,f.authorized)).accepted,true);
  const correlation=newCorrelation({jobId:'qa-j04-other'});
  const second={...f.command,...correlation};
  f.ports.findCommand=async id=>id===second.commandId?second:null;
  const event={...f.event,...correlation,callbackId:'other'};
  assert.equal((await f.r.acceptJ04Callback(event,f.authorized)).reason,'native_result_already_claimed');
 }finally{f.receipts.close();}
});

function j04DeliveryFixture(path) {
 const f=j04Fixture(path);
 // Synthetic QA IDs, never a historical execution or production receipt.
 const sessionId=randomUUID(),executionRunId=randomUUID(),ackRunId=randomUUID();
 f.native.runId=ackRunId;f.native.result.meta.agentMeta.sessionId=sessionId;
 f.native.result.meta.agentMeta.terminalReceipt.runId=ackRunId;
 f.native.result.meta.agentMeta.terminalReceipt.sessionId=sessionId;
 const bytes=Buffer.from(JSON.stringify(f.native)),sha256=createHash('sha256').update(bytes).digest('hex');
 f.command.nativeEvidence={sessionId,executionRunId,ackRunId,sha256};
 Object.assign(f.event,{sessionId,executionRunId,ackRunId,resultId:sha256,callbackId:randomUUID()});
 f.ports.readNativeReceipt=async()=>bytes;
 const b={purpose:'J04_RECEIPT_CONVERSATION_V1',environment:'DEV',workerId:'openclaw-pchp-dev',
  commandId:f.command.commandId,callbackId:f.event.callbackId,resultId:sha256,nativeEvidence:f.command.nativeEvidence,
  ownerChannel:'ai-engine-oauth:'+'a'.repeat(64),conversationId:randomUUID(),responseId:randomUUID(),expiresAt:Date.now()+60000};
 const pairing={environment:'DEV',active:true,ownerChannel:b.ownerChannel,workerId:b.workerId,conversationId:b.conversationId,
  trustedIssuerVerified:true,browserOwnershipVerified:true,chatSessionIdVerified:true};
 const ack={source:'chatgpt-conversation-callback',receiverAuthenticated:true,attestationVerified:true,signatureFingerprint:createHash('sha256').update(Buffer.alloc(64)).digest('hex'),signedObservation:{signature:Buffer.alloc(64).toString('base64')},ownerChannel:b.ownerChannel,
  commandId:b.commandId,callbackId:b.callbackId,resultId:b.resultId,conversationId:b.conversationId,responseId:b.responseId};
 const receiver={};
 const ports={readDeliveryBinding:async()=>b,readNativeReceipt:async()=>bytes,
  verifyPairing:async t=>t===receiver?pairing:null,verifyReceiver:async t=>t===receiver?ack:null,receipts:f.receipts};
 const r=new DevContinuityRuntime({j04Conversation:ports});
 return {...f,workerRuntime:f.r,r,deliveryPorts:ports,b,pairing,ack,receiver};
}
test('J04 delivery requires existing exact receipt, then separate receipt-bound receiver proof and durable one-time ACK',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'j04-delivery-')),path=join(dir,'receipts.sqlite');const f=j04DeliveryFixture(path);
 try{
  assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,false);
  assert.equal((await f.workerRuntime.acceptJ04Callback(f.event,f.authorized)).accepted,true);
  assert.equal((await f.r.acknowledgeJ04ConversationReceipt(f.b.commandId,f.receiver)).acknowledged,false);
  const offer=await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver);
  assert.equal(offer.offered,true);assert.equal(offer.conversationAckVerified,false);assert.equal(offer.e2eCode,'UNKNOWN_UNVERIFIED');
  // A restart must not lose the exact binding or let the same receipt change owners.
  f.receipts.close();f.receipts=new DurableCallbackReceipts(path);f.deliveryPorts.receipts=f.receipts;
  const original=f.b.responseId;f.b.responseId=randomUUID();f.ack.responseId=f.b.responseId;
  assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,false);
  assert.equal((await f.r.acknowledgeJ04ConversationReceipt(f.b.commandId,f.receiver)).acknowledged,false);
  f.b.responseId=original;f.ack.responseId=original;
  const result=await f.r.acknowledgeJ04ConversationReceipt(f.b.commandId,f.receiver);
  assert.equal(result.acknowledged,true);assert.equal(result.conversationAckVerified,true);
  assert.equal(result.historicalDispatchVerified,false);assert.equal(result.e2eCode,'UNKNOWN_UNVERIFIED');
  assert.equal(f.receipts.readConversationOffer(f.b).signatureFingerprint,f.ack.signatureFingerprint);
  assert.equal((await f.r.acknowledgeJ04ConversationReceipt(f.b.commandId,f.receiver)).acknowledged,false);
  assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,false);
 }finally{f.receipts.close();rmSync(dir,{recursive:true,force:true});}
});
test('J04 conversation rejects revoked pairing, cross-owner, wrong conversation and caller flags',async()=>{
 const f=j04DeliveryFixture(':memory:');
 try {
  assert.equal((await f.workerRuntime.acceptJ04Callback(f.event,f.authorized)).accepted,true);
  assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,{authenticated:true,attestationVerified:true})).offered,false);
  for(const variant of [{active:false},{ownerChannel:'different'},{conversationId:randomUUID()},
    {workerId:'other'},{trustedIssuerVerified:false},{trustedIssuerVerified:'true'},{browserOwnershipVerified:false},{chatSessionIdVerified:false}]){
   f.deliveryPorts.verifyPairing=async()=>({...f.pairing,...variant});
   assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,false);
  }
  f.deliveryPorts.verifyPairing=async()=>f.pairing;
  assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,true);
  for(const variant of [{receiverAuthenticated:false},{receiverAuthenticated:'true'},{attestationVerified:false},{source:'prior-handshake'},
   {ownerChannel:'wrong'},{commandId:randomUUID()},{callbackId:randomUUID()},{resultId:'0'.repeat(64)},
   {conversationId:randomUUID()},{responseId:randomUUID()}]){
   f.deliveryPorts.verifyReceiver=async()=>({...f.ack,...variant});
   assert.equal((await f.r.acknowledgeJ04ConversationReceipt(f.b.commandId,f.receiver)).acknowledged,false);
  }
  f.deliveryPorts.verifyReceiver=async()=>f.ack;
  f.pairing.active=false;
  assert.equal((await f.r.acknowledgeJ04ConversationReceipt(f.b.commandId,f.receiver)).acknowledged,false);
  f.pairing.active=true;
  assert.equal((await f.r.acknowledgeJ04ConversationReceipt(f.b.commandId,f.receiver)).acknowledged,true);
 }finally{f.receipts.close();}
});
test('J04 conversation fails closed for absent ports, expired or PROD binding and tampered native bytes',async()=>{
 const f=j04DeliveryFixture(':memory:');
 try{
  assert.equal((await f.workerRuntime.acceptJ04Callback(f.event,f.authorized)).accepted,true);
  assert.equal((await new DevContinuityRuntime({}).offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,false);
  f.b.expiresAt=Date.now()-1;assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,false);
  f.b.expiresAt=Date.now()+60000;f.b.environment='PROD';assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,false);
  f.b.environment='DEV';f.deliveryPorts.readNativeReceipt=async()=>Buffer.from('tampered');
  assert.equal((await f.r.offerJ04ConversationReceipt(f.b.commandId,f.receiver)).offered,false);
 }finally{f.receipts.close();}
});
