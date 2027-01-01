import test from "node:test";
import assert from "node:assert/strict";
import {createHash,generateKeyPairSync} from "node:crypto";
import {registerHooks} from "node:module";
// The real checkpoint and receipt code is loaded; SQL transport is mocked.
// A real DB import or connection is prohibited in this standalone fixture.
const hook=registerHooks({resolve(specifier,context,nextResolve){
 if(specifier==="@workspace/db")return {url:"data:text/javascript,export const db={execute(){throw Error('LIVE_DB_DENIED')}};",shortCircuit:true};
 if(specifier==="drizzle-orm")return {url:"data:text/javascript,export const sql=(strings,...values)=>({text:strings.join('?'),values});",shortCircuit:true};
 if(/\/(gpt02PersistedPartialCheckpoint|gpt02DeepSeekReviewCommand)\.ts$/.test(context.parentURL||"")&&["./devSopCheckpointIssuer.js","./deepSeekReviewAttestation.js","./gpt02DeepSeekReviewCommand.js"].includes(specifier)){
  return {url:new URL(specifier.replace(/\.js$/,".ts"),context.parentURL).href,shortCircuit:true};
 }
 return nextResolve(specifier,context);
}});
const svc=await import("../../artifacts/api-server/src/services/gpt02PersistedPartialCheckpoint.ts");
const {issueVerifiedDevSopCheckpoint}=await import("../../artifacts/api-server/src/services/devSopCheckpointIssuer.ts");
const {gpt02ReviewTaskId}=await import("../../artifacts/api-server/src/services/gpt02DeepSeekReviewCommand.ts");
hook.deregister();
const {gpt02PartialDigest,gpt02PartialWakeEventId,verifyPersistedGpt02PartialCheckpoint,buildGpt02PartialFromVerifiedSop,assertGpt02PartialAtomicQueueAdmission}=svc;
const keys=["APP_ENV","NODE_ENV","AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED","AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64","AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED","AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID"];
const sha=x=>createHash("sha256").update(x).digest("hex");
const pairing={ownerChannel:"ai-engine-oauth:"+"a".repeat(64),targetConversationId:"c816f67b-d56b-4c27-8391-44c082c7e6a1",workerId:"openclaw-dell-chatgpt-wake-dev",bindingFingerprint:"b".repeat(64)};
function fixture(t,{reviewFirst=false,sourceBound=true}={}){
 const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 t.after(()=>{for(const k of keys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}});
 const {privateKey}=generateKeyPairSync("ed25519"),key=privateKey.export({type:"pkcs8",format:"der"}).toString("base64");
 Object.assign(process.env,{APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED:"true",AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64:key,AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:reviewFirst?"true":"false",AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:"openclaw-pc-worker-dev"});
 const intent={jobId:"GPT02-SYNTHETIC",checkpointRevision:4,reportSummary:"Synthetic checkpoint for offline testing only.",nextStep:"Verify the bounded signed receipt.",...(sourceBound?{sourceSha:"a".repeat(40),reviewEvidenceSha256:"d".repeat(64)}:{})};
 const now=Date.now(),commandId="22222222-2222-4222-8222-222222222222",correlationId="22222222-2222-4222-8222-333333333333",nextStepId="verify-receipt";
 const checkpoint={kind:"GPT02_PARTIAL_CHECKPOINT_V1",action:"CONTINUE_PARTIAL_JOB",environment:"CST_DEV",reportStatus:"PARTIAL",...intent,checkpointId:gpt02PartialDigest(intent,pairing,nextStepId),sopVersion:"GPT02-PARTIAL-V1",nextStepId};
 const sop={...checkpoint,kind:"SOP_CHECKPOINT",status:"PAUSED",commandId,correlationId};
 const message=JSON.stringify(sop);
 const receipt=issueVerifiedDevSopCheckpoint({message,intent:sop,verifiedAssistantReceipt:true,assistantResponseHash:sha(message),commandId,correlationId,privateKeyPkcs8DerBase64:key,issuedAt:new Date(now).toISOString()});
 const row={command_id:commandId,response_kind:"CHECKPOINT",command_source:"ai-core",command_type:"EXTERNAL_AGENT_WORK",command_status:"FAILED",created_at:new Date(now),checkpoint_json:checkpoint,response_metadata:{verified:true,checkpointVerified:true,verifiedAssistantReply:true,jobId:intent.jobId,sopVersion:checkpoint.sopVersion,checkpointReceipt:receipt,attestation:{algorithm:"Ed25519",signature:receipt.signature}},command_metadata:{devOnly:true,capability:"chatgpt:wake",completedBy:pairing.workerId,statusCode:"FAILED",assignedClientId:pairing.workerId,conversationId:pairing.ownerChannel,targetConversationId:pairing.targetConversationId,wakeBinding:{bindingFingerprint:pairing.bindingFingerprint}}};
 const taskId=gpt02ReviewTaskId(intent);
 const review={commandId:"11111111-1111-4111-8111-111111111111",responseId:"33333333-3333-4333-8333-333333333333",taskId,externalCommandId:"deepseek-review:"+taskId+":1",sourceSha:intent.sourceSha,workerId:"openclaw-pc-worker-dev",browserProfile:"deepseek-dev"};
 function tx(reviewRows=[]){
  const calls=[];
  return {calls,execute:async query=>{calls.push(query.text);if(query.text.includes("SELECT r.command_id"))return {rows:[row]};if(query.text.includes("JOIN LATERAL"))return {rows:reviewRows};return {rows:[]};}};
 }
 return {intent,pairing,row,key,checkpoint,sop,now,review,tx};
}
test("legacy checkpoint digest and admission remain valid with review-first off",async t=>{
 const f=fixture(t,{sourceBound:false});const x=f.tx();await assertGpt02PartialAtomicQueueAdmission(x,{intent:f.intent,pairing});
 assert.equal(x.calls.length,3);assert.match(x.calls[1],/NOWAIT/);
});
test("source commit is included in the existing signed checkpoint digest",t=>{
 const f=fixture(t);assert.deepEqual(buildGpt02PartialFromVerifiedSop(f.sop,pairing),f.checkpoint);
 assert.equal(verifyPersistedGpt02PartialCheckpoint(f.intent,pairing,f.row,{nowMs:f.now,issuerPrivateKeyDerBase64:f.key}),true);
 for(const sourceSha of ["c".repeat(40),undefined])assert.equal(verifyPersistedGpt02PartialCheckpoint({...f.intent,sourceSha},pairing,f.row,{nowMs:f.now,issuerPrivateKeyDerBase64:f.key}),false);
});
test("review-first requires correlated receipt before acquiring any lock",async t=>{
 const f=fixture(t,{reviewFirst:true});const x=f.tx();await assert.rejects(assertGpt02PartialAtomicQueueAdmission(x,{intent:f.intent,pairing}),/REVIEW_REQUIRED/);assert.equal(x.calls.length,0);
});
test("review-first off rejects a review proof instead of silently ignoring it",async t=>{
 const f=fixture(t);const x=f.tx();await assert.rejects(assertGpt02PartialAtomicQueueAdmission(x,{intent:f.intent,pairing,review:f.review}),/REVIEW_DISABLED/);assert.equal(x.calls.length,0);
});
test("review-first checks latest persisted receipt only after locks and signed checkpoint",async t=>{
 const f=fixture(t,{reviewFirst:true});const x=f.tx();await assert.rejects(assertGpt02PartialAtomicQueueAdmission(x,{intent:f.intent,pairing,review:f.review}),/REVIEW_DENIED/);
 assert.equal(x.calls.length,4);assert.match(x.calls[1],/NOWAIT/);assert.match(x.calls[2],/SELECT r.command_id/);assert.match(x.calls[3],/JOIN LATERAL/);assert.match(x.calls[3],/ORDER BY created_at DESC,id DESC LIMIT 1/);
});
test("a wrong source, mismatched task or unexpected reviewer never reaches review query",async t=>{
 const f=fixture(t,{reviewFirst:true});for(const bad of [{sourceSha:"c".repeat(40)},{taskId:"99999999-9999-4999-8999-999999999999"},{workerId:"openclaw-pchp-dev"}]){
  const x=f.tx();await assert.rejects(assertGpt02PartialAtomicQueueAdmission(x,{intent:f.intent,pairing,review:{...f.review,...bad}}),/REVIEW_DENIED/);assert.equal(x.calls.length,3);
 }
});
test("PROD guard remains absolute even when review-first and signed checkpoint flags are true",async t=>{
 const f=fixture(t,{reviewFirst:true});process.env.NODE_ENV="production";const x=f.tx();await assert.rejects(assertGpt02PartialAtomicQueueAdmission(x,{intent:f.intent,pairing,review:f.review}),/ATOMIC_DISABLED/);assert.equal(x.calls.length,0);
});

test("signed review evidence cannot be removed or substituted",async t=>{
 const f=fixture(t,{reviewFirst:true});
 for(const reviewEvidenceSha256 of ["e".repeat(64),undefined]){
  assert.equal(verifyPersistedGpt02PartialCheckpoint({...f.intent,reviewEvidenceSha256},pairing,f.row,{nowMs:f.now,issuerPrivateKeyDerBase64:f.key}),false);
  assert.equal(buildGpt02PartialFromVerifiedSop({...f.sop,reviewEvidenceSha256},pairing),null);
 }
 const x=f.tx();await assert.rejects(assertGpt02PartialAtomicQueueAdmission(x,{intent:{...f.intent,reviewEvidenceSha256:undefined},pairing,review:f.review}),/REVIEW_REQUIRED/);assert.equal(x.calls.length,0);
});
