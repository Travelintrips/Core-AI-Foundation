import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,chmodSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {acceptJ04ReceiptTransport} from './j04-receipt-transport.mjs';
import {DurableCallbackReceipts} from './durable-callback-receipts.mjs';

function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'j04-receipt-transport-'));
 const path=n=>join(dir,n), sessionId=randomUUID(),executionRunId=randomUUID(),ackRunId=randomUUID();
 const model={provider:'j04-local',model:'qwen3:4b'},text='J04_FINAL_ACK hostname=pchp exitCode=0';
 const bytes=Buffer.from(JSON.stringify({runId:ackRunId,status:'ok',summary:'completed',result:{meta:{
  agentMeta:{...model,sessionId,terminalReceipt:{runId:ackRunId,sessionId,requested:model,
   effective:{...model,responseModel:'qwen3:4b'},rerouted:false,successfulToolNames:[],terminalDisposition:'visible'}},
  aborted:false,replayInvalid:false,executionTrace:{fallbackUsed:false},terminalReply:{disposition:'visible',text},
  finalAssistantVisibleText:text}}}));
 const sha256=createHash('sha256').update(bytes).digest('hex'),principal={name:'openclaw-pchp-dev',id:randomUUID(),scopes:['agent:work']};
 const binding={purpose:'J04_RECEIPT_ONLY_V1',kind:'J04_NATIVE_ACK',environment:'DEV',state:'DISPATCHED',
  workerId:principal.name,serviceId:principal.id,commandId:randomUUID(),nonce:randomUUID(),jobId:'qa',
  expiresAt:Date.now()+60000,nativeEvidence:{sessionId,executionRunId,ackRunId,sha256},receiptPath:path('native.json')};
 const event={environment:'DEV',jobId:binding.jobId,commandId:binding.commandId,nonce:binding.nonce,
  callbackId:randomUUID(),resultId:sha256,ackSource:'ai-core-dev-runtime',sessionId,executionRunId,ackRunId};
 const env={APP_ENV:'development',AI_CORE_J04_RECEIPT_TRANSPORT_ENABLED:'true',
  AI_CORE_J04_RECEIPT_BINDING_PATH:path('binding.json'),AI_CORE_J04_RECEIPT_LEDGER_PATH:path('ledger.sqlite')};
 writeFileSync(binding.receiptPath,bytes,{mode:0o600});
 const writeBinding=()=>writeFileSync(env.AI_CORE_J04_RECEIPT_BINDING_PATH,JSON.stringify(binding),{mode:0o600});
 writeBinding();writeFileSync(env.AI_CORE_J04_RECEIPT_LEDGER_PATH,'',{mode:0o600});
 new DurableCallbackReceipts(env.AI_CORE_J04_RECEIPT_LEDGER_PATH).close();
 const request={env,host:'dev.cstlogistic.co.id',principal,event};
 return {request,binding,writeBinding,cleanup:()=>rmSync(dir,{recursive:true,force:true}),path};
}
test('receipt-only transport persists authenticated correlated result and rejects repeat without claiming E2E',async()=>{
 const f=fixture();try{
  const x=await acceptJ04ReceiptTransport(f.request);
  assert.equal(x.status,200);assert.equal(x.body.nativeAckVerified,true);
  assert.equal(x.body.conversationAckVerified,false);assert.equal(x.body.historicalDispatchVerified,false);
  assert.equal(x.body.e2eCode,'UNKNOWN_UNVERIFIED');
  const y=await acceptJ04ReceiptTransport(f.request);assert.equal(y.status,409);assert.equal(y.body.reason,'duplicate_callback');
 }finally{f.cleanup();}
});
test('default off, wrong environment, host, service identity or scope fails closed',async()=>{
 const f=fixture(),r=f.request;try{
  for(const variant of [
   {...r,env:{...r.env,AI_CORE_J04_RECEIPT_TRANSPORT_ENABLED:'false'}},
   {...r,env:{...r.env,APP_ENV:'production'}},{...r,host:'cstlogistic.co.id'},
   {...r,principal:undefined},{...r,principal:{...r.principal,name:'other'}},
   {...r,principal:{...r.principal,id:randomUUID()}},{...r,principal:{...r.principal,scopes:['*']}},
   {...r,event:{...r.event,authenticated:true}},
  ]) assert.equal((await acceptJ04ReceiptTransport(variant)).body.accepted,false);
  assert.equal((await acceptJ04ReceiptTransport(r)).status,200);
 }finally{f.cleanup();}
});
test('binding expiry, incorrect nonce, bad format, unprotected files and symlink are rejected',async()=>{
 const f=fixture(),r=f.request;try{
  assert.equal((await acceptJ04ReceiptTransport({...r,event:{...r.event,nonce:randomUUID()}})).status,409);
  f.binding.expiresAt=Date.now()-1;f.writeBinding();assert.equal((await acceptJ04ReceiptTransport(r)).status,409);
  f.binding.expiresAt=Date.now()+60000;f.writeBinding();
  chmodSync(f.binding.receiptPath,0o644);assert.equal((await acceptJ04ReceiptTransport(r)).body.accepted,false);
  chmodSync(f.binding.receiptPath,0o600);
  const link=f.path('link.json');symlinkSync(f.binding.receiptPath,link);f.binding.receiptPath=link;f.writeBinding();
  assert.equal((await acceptJ04ReceiptTransport(r)).body.accepted,false);
 }finally{f.cleanup();}
});
