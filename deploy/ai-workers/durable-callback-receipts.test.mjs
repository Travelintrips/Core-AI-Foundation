import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DurableCallbackReceipts} from './durable-callback-receipts.mjs';
test('duplicate and conflicting callbacks cannot be claimed twice, even after restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'dev-callback-idempotency-')),path=join(dir,'receipt.sqlite');
 const event={environment:'DEV',commandId:'cmd',callbackId:'cb',resultId:'result',authenticated:true,correlationVerified:true};
 try{
  const store=new DurableCallbackReceipts(path);
  assert.equal(store.claim(event).accepted,true);
  assert.equal(store.claim(event).reason,'duplicate_callback');
  assert.equal(store.claim({...event,callbackId:'other'}).reason,'conflicting_callback');
  store.close();
  const reopened=new DurableCallbackReceipts(path);
  assert.equal(reopened.claim(event).reason,'duplicate_callback');
  reopened.close();
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('cannot claim without auth, correlation or DEV scope',()=>{
 const store=new DurableCallbackReceipts(':memory:');
 try{
  const input={environment:'DEV',commandId:'cmd',callbackId:'cb',resultId:'res',authenticated:true,correlationVerified:true};
  assert.equal(store.claim({...input,authenticated:false}).accepted,false);
  assert.equal(store.claim({...input,correlationVerified:false}).accepted,false);
  assert.equal(store.claim({...input,environment:'PROD'}).accepted,false);
  assert.equal(store.claim(input).accepted,true);
 }finally{store.close();}
});
test('native result cannot be claimed across two different commands or after reopening',()=>{
 const dir=mkdtempSync(join(tmpdir(),'dev-native-result-')),path=join(dir,'receipt.sqlite');
 const first={environment:'DEV',commandId:'cmd1',callbackId:'cb1',resultId:'native-digest',authenticated:true,correlationVerified:true,uniqueResult:true};
 const second={...first,commandId:'cmd2',callbackId:'cb2'};
 const a=new DurableCallbackReceipts(path),b=new DurableCallbackReceipts(path);
 try{
  assert.equal(a.claim(first).accepted,true);
  assert.equal(b.claim(second).reason,'native_result_already_claimed');
  assert.equal(b.claim(first).reason,'duplicate_callback');
  assert.equal(b.claim({...second,resultId:'different-digest'}).accepted,true);
 }finally{a.close();b.close();}
 const c=new DurableCallbackReceipts(path);
 try{assert.equal(c.claim({...first,commandId:'cmd3'}).reason,'native_result_already_claimed');}
 finally{c.close();rmSync(dir,{recursive:true,force:true});}
});
test('generic receipt callers keep existing per-command semantics',()=>{
 const s=new DurableCallbackReceipts(':memory:');
 const input={environment:'DEV',commandId:'cmd1',callbackId:'cb1',resultId:'shared-legacy-result',authenticated:true,correlationVerified:true};
 try{assert.equal(s.claim(input).accepted,true);assert.equal(s.claim({...input,commandId:'cmd2'}).accepted,true);}
 finally{s.close();}
});
