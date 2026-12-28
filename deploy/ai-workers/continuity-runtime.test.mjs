import test from 'node:test';import assert from 'node:assert/strict';import {DevContinuityRuntime} from './continuity-runtime.mjs';import {RecoveryInbox} from './recovery-inbox.mjs';
const now=900000;const source={workerId:'dell',environment:'DEV',lastHeartbeatAt:1};const target={workerId:'travel',environment:'DEV',lastHeartbeatAt:now,authorized:true,capabilities:['browser']};
function runtime(){const inbox=new RecoveryInbox(':memory:');const sent=[];const r=new DevContinuityRuntime({registry:{get:async()=>source,list:async()=>[source,target]},dispatcher:{dispatch:async x=>{sent.push(x);return {commandId:'command1'};}},checkpoints:{claimResume:()=>({checkpointSha:'abc'})},inbox,sopSender:{send:async()=>({deliveryId:'delivery1',ackVerified:false})}});return {r,inbox,sent};}
const job={environment:'DEV',jobId:'job1',capability:'browser',checkpointVerified:true,checkpointSha:'abc',commitSha:'abc'};
test('dispatches to healthy authorized replacement once lease granted',async()=>{const {r,sent}=runtime();const x=await r.recover({sourceWorkerId:'dell',job,now});assert.equal(x.commandId,'command1');assert.equal(sent.length,1);});
test('blocks PROD dispatch',async()=>{const {r,sent}=runtime();assert.equal((await r.recover({sourceWorkerId:'dell',job:{...job,environment:'PROD'},now})).action,'BLOCKED');assert.equal(sent.length,0);});
test('blocker SOP receipt is not an ACK',async()=>{const {r}=runtime();const x=await r.blocker({environment:'DEV',type:'BLOCKER',blockerId:'b1'});assert.equal(x.sent,true);assert.equal(x.ackVerified,false);});
test('terminal requires verified evidence, callback and lease',()=>{const {r,inbox}=runtime();const ev={environment:'DEV',jobId:'job1',eventId:'ev1',status:'COMPLETED'};assert.equal(r.terminal({...job,criteria:[]},ev).accepted,false);const good={...job,criteria:[{id:'criterion1',pass:true,evidenceId:'e1',verifier:'trusted'}],callbackVerified:true,leaseFinalized:true};assert.equal(r.terminal(good,ev).accepted,true);assert.equal(inbox.pending().length,1);});
test('does not forge conversation ACK',()=>{const {r,inbox}=runtime();const ev={environment:'DEV',jobId:'job1',eventId:'ev1',status:'FAILED'};const key=r.terminal(job,ev).key;assert.equal(r.acknowledge(key,{verified:true,attestationVerified:false,environment:'DEV',conversationId:'c1'}),false);assert.equal(inbox.pending().length,1);});

import {createHash} from 'node:crypto';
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
