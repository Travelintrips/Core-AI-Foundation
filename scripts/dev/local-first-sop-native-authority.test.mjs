import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createNativeSopAuthority,SOP_NATIVE_SCOPES} from "./local-first-sop-native-authority.mjs";
const token="a".repeat(64),tokenHash=createHash("sha256").update(token).digest("hex"),now=Date.now(),expiresAtMs=now+60000;
const credential={id:"test-sop-credential",tokenHash,isActive:true,generation:4,scopes:[SOP_NATIVE_SCOPES.producer],expiresAtMs};
const binding={credentialId:credential.id,credentialGeneration:4,expiresAtMs,environment:"CST-DEV",role:"producer",
 jobId:"SOP-QA",eventId:"event:1",executorId:"native-qa"};
const ctx={...binding,credentialExpiresAtMs:expiresAtMs,activeExecutorCount:1,approvedActions:["read"],leaseExpiresAtMs:expiresAtMs};
const opts={enabled:true,environment:"CST-DEV",lookupCredential:async()=>credential,readBinding:async()=>binding,readAuthority:async()=>ctx,
 commitIfCurrent:async()=>"inserted",readReceipt:async()=>({jobId:binding.jobId,fingerprint:"b".repeat(64)}),now:()=>now};
test("authority is OFF unless exact DEV opt-in and all ports exist",()=>{
 assert.throws(()=>createNativeSopAuthority({...opts,enabled:false}),/DISABLED/);
 assert.throws(()=>createNativeSopAuthority({...opts,environment:"PROD"}),/DISABLED/);
 assert.throws(()=>createNativeSopAuthority({...opts,readReceipt:null}),/PORT_REQUIRED/);
});
test("explicit exact scoped credential and server-bound identity only",async()=>{
 const a=createNativeSopAuthority(opts),principal=await a.authenticate("Bearer "+token);
 assert.equal(principal.credentialId,credential.id);assert.equal(principal.credentialGeneration,4);
 assert.equal(principal.executorId,binding.executorId);assert.equal("tokenHash" in principal,false);
 assert.equal((await a.contextFor(principal)).credentialGeneration,4);
});
test("wildcard, generic worker, extra scope and expired grants denied",async()=>{
 for(const c of [{...credential,scopes:["*"]},{...credential,scopes:["agent:work"]},{...credential,scopes:[SOP_NATIVE_SCOPES.producer,"agent:work"]},
 {...credential,expiresAtMs:now-1},{...credential,isActive:false},{...credential,tokenHash:"0".repeat(64)}])
  assert.equal(await createNativeSopAuthority({...opts,lookupCredential:async()=>c}).authenticate("Bearer "+token),null);
});
test("rotated generation or wrong assigned event denies authority even with valid token",async()=>{
 const a=createNativeSopAuthority({...opts,readAuthority:async()=>({...ctx,credentialGeneration:5})});
 const p=await a.authenticate("Bearer "+token);assert.equal(await a.contextFor(p),null);
 const b=createNativeSopAuthority({...opts,readBinding:async()=>({...binding,credentialGeneration:3})});
 assert.equal(await b.authenticate("Bearer "+token),null);
});
test("CAS consumes exact credential generation + job/event context, expired denied before write",async()=>{
 let calls=0;const a=createNativeSopAuthority({...opts,commitIfCurrent:async({context})=>{calls++;assert.equal(context.credentialGeneration,4);return "conflict"}});
 const fp="b".repeat(64),evidence={jobId:binding.jobId,eventId:binding.eventId};
 assert.equal(await a.store.commitIfCurrent({context:ctx,evidence,fingerprint:fp}),"conflict");assert.equal(calls,1);
 assert.equal(await a.store.commitIfCurrent({context:{...ctx,credentialExpiresAtMs:now-1},evidence,fingerprint:fp}),"conflict");assert.equal(calls,1);
});
test("receiver exact distinct scope and event; cannot get producer assignment",async()=>{
 const c={...credential,scopes:[SOP_NATIVE_SCOPES.receiver]},b={...binding,role:"receiver"};let reads=0;
 const a=createNativeSopAuthority({...opts,lookupCredential:async()=>c,readBinding:async()=>b,readReceipt:async args=>{reads++;assert.equal(args.credentialGeneration,4);return {jobId:binding.jobId,fingerprint:"b".repeat(64)}}});
 const p=await a.authenticate("Bearer "+token);assert.equal(p.role,"receiver");
 assert.equal(await a.contextFor(p),null);assert.equal(await a.store.readBack("other",p),null);assert.equal(reads,0);
 assert.equal((await a.store.readBack(binding.eventId,p)).jobId,binding.jobId);assert.equal(reads,1);
});
