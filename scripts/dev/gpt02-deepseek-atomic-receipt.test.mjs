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
const {gpt02ReviewTaskId,gpt02ReviewEvidenceDigest,buildGpt02DeepSeekReviewBatchPlan,buildGpt02DeepSeekReviewBatchPartCommand}=await import("../../artifacts/api-server/src/services/gpt02DeepSeekReviewCommand.ts");
hook.deregister();
const {gpt02PartialDigest,gpt02PartialWakeEventId,verifyPersistedGpt02PartialCheckpoint,buildGpt02PartialFromVerifiedSop,assertGpt02PartialAtomicQueueAdmission,assertGpt02ReviewPrepareAdmission}=svc;
const keys=["APP_ENV","NODE_ENV","AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED","AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64","AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED","AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID","AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED","AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID","AI_DEV_SAFE_WORKERS_ENABLED","AI_DISPATCHER_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_ENABLED","AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256"];
const sha=x=>createHash("sha256").update(x).digest("hex");
const pairing={ownerChannel:"ai-engine-oauth:"+"a".repeat(64),targetConversationId:"c816f67b-d56b-4c27-8391-44c082c7e6a1",workerId:"openclaw-dell-chatgpt-wake-dev",bindingFingerprint:"b".repeat(64)};
function fixture(t,{reviewFirst=false,sourceBound=true}={}){
 const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 t.after(()=>{for(const k of keys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}});
 const {privateKey}=generateKeyPairSync("ed25519"),key=privateKey.export({type:"pkcs8",format:"der"}).toString("base64");
 Object.assign(process.env,{APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED:"true",AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64:key,AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:reviewFirst?"true":"false",AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:"openclaw-pc-worker-dev"});
 const evidence={sourceSha:"a".repeat(40),diff:"diff --git a/synthetic.txt b/synthetic.txt\n--- a/synthetic.txt\n+++ b/synthetic.txt\n@@ -1 +1 @@\n-old\n+new",testEvidence:"Synthetic offline test only."};
 const intent={jobId:"GPT02-SYNTHETIC",checkpointRevision:4,reportSummary:"Synthetic checkpoint for offline testing only.",nextStep:"Verify the bounded signed receipt.",...(sourceBound?{sourceSha:"a".repeat(40),reviewEvidenceSha256:gpt02ReviewEvidenceDigest(evidence),reviewTaskId:"55555555-5555-4555-8555-555555555555"}:{})};
 const now=Date.now(),commandId="22222222-2222-4222-8222-222222222222",correlationId="22222222-2222-4222-8222-333333333333",nextStepId="verify-receipt";
 const checkpoint={kind:"GPT02_PARTIAL_CHECKPOINT_V1",action:"CONTINUE_PARTIAL_JOB",environment:"CST_DEV",reportStatus:"PARTIAL",...intent,checkpointId:gpt02PartialDigest(intent,pairing,nextStepId),sopVersion:"GPT02-PARTIAL-V1",nextStepId};
 const sop={...checkpoint,kind:"SOP_CHECKPOINT",status:"PAUSED",commandId,correlationId};
 const message=JSON.stringify(sop);
 const receipt=issueVerifiedDevSopCheckpoint({message,intent:sop,verifiedAssistantReceipt:true,assistantResponseHash:sha(message),commandId,correlationId,privateKeyPkcs8DerBase64:key,issuedAt:new Date(now).toISOString()});
 const row={command_id:commandId,response_kind:"CHECKPOINT",command_source:"ai-core",command_type:"EXTERNAL_AGENT_WORK",command_status:"FAILED",created_at:new Date(now),checkpoint_json:checkpoint,response_metadata:{verified:true,checkpointVerified:true,verifiedAssistantReply:true,jobId:intent.jobId,sopVersion:checkpoint.sopVersion,checkpointReceipt:receipt,attestation:{algorithm:"Ed25519",signature:receipt.signature}},command_metadata:{devOnly:true,capability:"chatgpt:wake",completedBy:pairing.workerId,statusCode:"FAILED",assignedClientId:pairing.workerId,conversationId:pairing.ownerChannel,targetConversationId:pairing.targetConversationId,wakeBinding:{bindingFingerprint:pairing.bindingFingerprint}}};
 const taskId=sourceBound?gpt02ReviewTaskId(intent):"55555555-5555-4555-8555-555555555555";
 const review={commandId:"11111111-1111-4111-8111-111111111111",responseId:"33333333-3333-4333-8333-333333333333",taskId,externalCommandId:"deepseek-review:"+taskId+":1",sourceSha:intent.sourceSha,workerId:"openclaw-pc-worker-dev",browserProfile:"deepseek-dev"};
 function tx(reviewRows=[]){
  const calls=[];
  return {calls,execute:async query=>{calls.push(query.text);if(query.text.includes("SELECT r.command_id"))return {rows:[row]};if(query.text.includes("JOIN LATERAL"))return {rows:reviewRows};return {rows:[]};}};
 }
 return {intent,pairing,row,key,checkpoint,sop,now,review,tx,evidence};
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

test("prepare requires fresh signed checkpoint and actual exact-commit reviewable task under locks",async t=>{
 const f=fixture(t,{reviewFirst:true});
 Object.assign(process.env,{AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED:"true",AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false",AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:""});
 const proof={intent:f.intent,pairing,evidence:f.evidence,workerId:"openclaw-pc-worker-dev",browserProfile:"deepseek-dev"};
 const task={id:f.intent.reviewTaskId,repository:"Travelintrips/Core-AI-Foundation",commit_sha:f.intent.sourceSha,status:"READY_REVIEW"};
 const calls=[];const tx={execute:async q=>{calls.push(q.text);return {rows:q.text.includes("SELECT r.command_id")?[f.row]:q.text.includes("FROM ai_platform.ai_coding_tasks")?[task]:[]};}};
 const c=await assertGpt02ReviewPrepareAdmission(tx,proof);
 assert.equal(c.taskId,task.id);assert.equal(calls.length,5);assert.match(calls[1],/NOWAIT/);assert.match(calls[3],/FOR SHARE NOWAIT/);assert.match(calls[4],/FROM ai_platform.ai_coding_bridge_commands/);assert.match(calls[4],/reviewBatchSha256.*IS DISTINCT FROM/);
 const competing={execute:async q=>({rows:q.text.includes("SELECT r.command_id")?[f.row]:q.text.includes("FROM ai_platform.ai_coding_tasks")?[task]:q.text.includes("reviewBatchSha256")?[{id:"synthetic-competing-attempt"}]:[]})};
 await assert.rejects(assertGpt02ReviewPrepareAdmission(competing,proof),/BATCH_COMPETING_ATTEMPT_DENIED/);
 for(const patch of [{commit_sha:"b".repeat(40)},{repository:"unrelated/repo"},{status:"PENDING"},{id:"99999999-9999-4999-8999-999999999999"}]){
  const x={execute:async q=>({rows:q.text.includes("SELECT r.command_id")?[f.row]:q.text.includes("FROM ai_platform.ai_coding_tasks")?[{...task,...patch}]:[]})};
  await assert.rejects(assertGpt02ReviewPrepareAdmission(x,proof),/TASK_DENIED/);
 }
 const noTask={execute:async q=>({rows:q.text.includes("SELECT r.command_id")?[f.row]:[]})};await assert.rejects(assertGpt02ReviewPrepareAdmission(noTask,proof),/TASK_DENIED/);
 for(const flag of ["AI_DEV_SAFE_WORKERS_ENABLED","AI_DISPATCHER_ENABLED","AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"]){
  const old=process.env[flag];process.env[flag]="true";const denied=f.tx();await assert.rejects(assertGpt02ReviewPrepareAdmission(denied,proof),/PREPARE_DISABLED/);assert.equal(denied.calls.length,0);process.env[flag]=old;
 }
 delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED;const denied=f.tx();await assert.rejects(assertGpt02ReviewPrepareAdmission(denied,proof),/PREPARE_DISABLED/);assert.equal(denied.calls.length,0);
});
test("task ID is signed, not merely a caller-provided UUID",t=>{
 const f=fixture(t);const wrong="99999999-9999-4999-8999-999999999999";
 for(const reviewTaskId of [wrong,undefined]){
  assert.equal(verifyPersistedGpt02PartialCheckpoint({...f.intent,reviewTaskId},pairing,f.row,{nowMs:f.now,issuerPrivateKeyDerBase64:f.key}),false);
  assert.equal(buildGpt02PartialFromVerifiedSop({...f.sop,reviewTaskId},pairing),null);
 }
});

test("batch preflight accepts only signed checkpoint and real task binding and performs reads only",async t=>{
 const f=fixture(t,{reviewFirst:true}),proof={intent:f.intent,pairing,evidence:f.evidence,workerId:f.review.workerId,browserProfile:f.review.browserProfile};
 Object.assign(process.env,{AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED:"true",AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED:"true",AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false"});
 delete process.env.AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID;
 const calls=[];let task={id:f.review.taskId,repository:"Travelintrips/Core-AI-Foundation",commit_sha:f.intent.sourceSha,status:"PR_CREATED"};
 const tx={execute:async query=>{calls.push(query.text);assert.match(query.text,/^\s*SELECT/);return {rows:query.text.includes("SELECT r.command_id")?[f.row]:[task]};}};
 const result=await svc.assertGpt02DeepSeekReviewBatchPreflight(tx,proof);assert.equal(result.parts.length,1);assert.equal(result.sourceSha,f.intent.sourceSha);assert.equal(calls.length,2);
 task={...task,commit_sha:"f".repeat(40)};await assert.rejects(svc.assertGpt02DeepSeekReviewBatchPreflight(tx,proof),/TASK_DENIED/);
 task={...task,commit_sha:f.intent.sourceSha,status:"COMPLETED"};await assert.rejects(svc.assertGpt02DeepSeekReviewBatchPreflight(tx,proof),/TASK_DENIED/);
 await assert.rejects(svc.assertGpt02DeepSeekReviewBatchPreflight(tx,{...proof,intent:{...f.intent,checkpointRevision:f.intent.checkpointRevision+1}}),/CHECKPOINT_DENIED/);
 const before=calls.length;delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED;
 await assert.rejects(svc.assertGpt02DeepSeekReviewBatchPreflight(tx,proof),/PREPARE_DISABLED/);assert.equal(calls.length,before);
});

test("batch receipt reloads exact authoritative rows and fails closed on missing or unverified signatures",async t=>{
 const f=fixture(t,{reviewFirst:true});
 const input={intent:f.intent,pairing,evidence:f.evidence,workerId:f.review.workerId,browserProfile:f.review.browserProfile};
 const plan=buildGpt02DeepSeekReviewBatchPlan(input),proof={...input,manifestSha256:plan.manifestSha256};
 delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED;
 const disabled=f.tx();await assert.rejects(svc.assertGpt02DeepSeekReviewBatchReceipt(disabled,proof),/RECEIPT_DISABLED/);assert.equal(disabled.calls.length,0);
 process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED="true";
 const task={id:plan.taskId,repository:"Travelintrips/Core-AI-Foundation",commit_sha:plan.sourceSha,status:"READY_REVIEW"};
 const calls=[];let rows=[];
 const tx={execute:async q=>{calls.push(q.text);assert.match(q.text,/^\s*SELECT/);return {rows:q.text.includes("SELECT r.command_id")?[f.row]:q.text.includes("FROM ai_platform.ai_coding_tasks")?[task]:rows};}};
 await assert.rejects(svc.assertGpt02DeepSeekReviewBatchReceipt(tx,{...proof,manifestSha256:"f".repeat(64)}),/MANIFEST_DENIED/);assert.equal(calls.length,0);
 await assert.rejects(svc.assertGpt02DeepSeekReviewBatchReceipt(tx,proof),/BATCH_INCOMPLETE/);
 assert.equal(calls.length,3);assert.match(calls[2],/LEFT JOIN LATERAL/);assert.match(calls[2],/ORDER BY created_at DESC,id DESC LIMIT 1/);
 const c=buildGpt02DeepSeekReviewBatchPartCommand(input,{manifestSha256:plan.manifestSha256,partIndex:1});
 const row={command_id:f.review.commandId,response_id:f.review.responseId,command_task_id:c.taskId,external_command_id:c.externalCommandId,command_source:c.source,command_type:"EXTERNAL_AGENT_WORK",command_status:"COMPLETED",command_metadata:c.metadata,instruction:c.instruction,response_command_id:f.review.commandId,response_task_id:c.taskId,response_kind:"COMPLETED",response_message:"decision=PASS",response_checkpoint:{},response_metadata:{}};
 rows=[{...row,instruction:"tampered"}];await assert.rejects(svc.assertGpt02DeepSeekReviewBatchReceipt(tx,proof),/PART_BINDING_DENIED/);
 rows=[row];await assert.rejects(svc.assertGpt02DeepSeekReviewBatchReceipt(tx,proof),/RECEIPT_UNVERIFIED/);
 rows=[row,row];await assert.rejects(svc.assertGpt02DeepSeekReviewBatchReceipt(tx,proof),/BATCH_INCOMPLETE/);
});

test("batch claim preflight binds configured pin to exact persisted manifest and signed task without writes",async t=>{
 const f=fixture(t,{reviewFirst:true});
 const input={intent:f.intent,pairing,evidence:f.evidence,workerId:f.review.workerId,browserProfile:f.review.browserProfile};
 const plan=buildGpt02DeepSeekReviewBatchPlan(input),id=f.review.commandId;
 const c=buildGpt02DeepSeekReviewBatchPartCommand(input,{manifestSha256:plan.manifestSha256,partIndex:1});
 const rows=[{id,task_id:c.taskId,external_command_id:c.externalCommandId,source:c.source,command_type:"EXTERNAL_AGENT_WORK",status:"RECEIVED",instruction:c.instruction,metadata_json:c.metadata}];
 const request={targetCommandId:id,manifestSha256:plan.manifestSha256,workerId:input.workerId};
 Object.assign(process.env,{AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:id,AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false"});
 delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED;
 const denied=f.tx();await assert.rejects(svc.assertGpt02DeepSeekBatchClaimPreflight(denied,request),/PIN_DENIED/);assert.equal(denied.calls.length,0);
 process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED="true";
 const calls=[];let task={id:plan.taskId,repository:"Travelintrips/Core-AI-Foundation",commit_sha:plan.sourceSha,status:"READY_REVIEW"};
 const tx={execute:async q=>{calls.push(q.text);assert.match(q.text,/^\s*SELECT/);return {rows:q.text.includes("SELECT r.command_id")?[f.row]:q.text.includes("FROM ai_platform.ai_coding_tasks")?[task]:rows};}};
 const proof=await svc.assertGpt02DeepSeekBatchClaimPreflight(tx,request);
 assert.equal(proof.targetCommandId,id);assert.equal(proof.manifestSha256,plan.manifestSha256);assert.equal(calls.length,3);
 assert.match(calls[0],/LIMIT 41/);
 await assert.rejects(svc.assertGpt02DeepSeekBatchClaimPreflight(tx,{...request,manifestSha256:"f".repeat(64)}),/MANIFEST_DENIED/);
 const before=calls.length;await assert.rejects(svc.assertGpt02DeepSeekBatchClaimPreflight(tx,{...request,targetCommandId:f.review.responseId}),/PIN_DENIED/);assert.equal(calls.length,before);
 rows[0].status="COMPLETED";await assert.rejects(svc.assertGpt02DeepSeekBatchClaimPreflight(tx,request),/MANIFEST_DENIED/);
 rows[0].status="RECEIVED";task={...task,commit_sha:"f".repeat(40)};await assert.rejects(svc.assertGpt02DeepSeekBatchClaimPreflight(tx,request),/TASK_DENIED/);
});

test("batch claim admission locks exact manifest and checkpoint before update and rejects contention",async t=>{
 const f=fixture(t,{reviewFirst:true});
 const input={intent:f.intent,pairing,evidence:f.evidence,workerId:f.review.workerId,browserProfile:f.review.browserProfile};
 const plan=buildGpt02DeepSeekReviewBatchPlan(input),id=f.review.commandId;
 const c=buildGpt02DeepSeekReviewBatchPartCommand(input,{manifestSha256:plan.manifestSha256,partIndex:1});
 const request={targetCommandId:id,manifestSha256:plan.manifestSha256,workerId:input.workerId};
 const row={id,task_id:c.taskId,external_command_id:c.externalCommandId,source:c.source,command_type:"EXTERNAL_AGENT_WORK",status:"RECEIVED",instruction:c.instruction,metadata_json:c.metadata};
 const task={id:plan.taskId,repository:"Travelintrips/Core-AI-Foundation",commit_sha:plan.sourceSha,status:"READY_REVIEW"};
 Object.assign(process.env,{AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:id,AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false",AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED:"true",AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256:plan.manifestSha256});
 delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_ENABLED;
 const calls=[]; let contention=false;
 const tx={execute:async q=>{calls.push(q);if(contention&&q.text.includes("LOCK TABLE"))throw Error("lock not available");return {rows:q.text.includes("SELECT r.command_id")?[f.row]:q.text.includes("FROM ai_platform.ai_coding_tasks")?[task]:q.text.includes("SELECT id::text")?[row]:[]};}};
 await assert.rejects(svc.assertGpt02DeepSeekBatchClaimAdmission(tx,request),/ADMISSION_DISABLED/);assert.equal(calls.length,0);
 process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_ENABLED="true";
 await assert.rejects(svc.assertGpt02DeepSeekBatchClaimAdmission(tx,{...request,manifestSha256:"f".repeat(64)}),/ADMISSION_DISABLED/);assert.equal(calls.length,0);
 contention=true;await assert.rejects(svc.assertGpt02DeepSeekBatchClaimAdmission(tx,request),/lock not available/);assert.equal(calls.length,2);
 calls.length=0;contention=false;
 const proof=await svc.assertGpt02DeepSeekBatchClaimAdmission(tx,request);
 assert.equal(proof.targetCommandId,id);assert.equal(proof.partIndex,1);assert.equal(calls.length,5);
 assert.match(calls[0].text,/SET LOCAL lock_timeout/);assert.match(calls[1].text,/SHARE ROW EXCLUSIVE MODE NOWAIT/);assert.match(calls[4].values.at(-1).text,/FOR SHARE NOWAIT/);
 calls.length=0;row.status="PROCESSING";await assert.rejects(svc.assertGpt02DeepSeekBatchClaimAdmission(tx,request),/MANIFEST_DENIED/);assert.equal(calls.length,3);
});

test("batch aggregate anchor fails closed without all completed claimed parts and exact latest response",async t=>{
 const f=fixture(t,{reviewFirst:true});
 const input={intent:f.intent,pairing,evidence:f.evidence,workerId:f.review.workerId,browserProfile:f.review.browserProfile};
 const plan=buildGpt02DeepSeekReviewBatchPlan(input),id=f.review.commandId;
 const c=buildGpt02DeepSeekReviewBatchPartCommand(input,{manifestSha256:plan.manifestSha256,partIndex:1});
 const row={id,task_id:c.taskId,external_command_id:c.externalCommandId,source:c.source,command_type:"EXTERNAL_AGENT_WORK",status:"RECEIVED",instruction:c.instruction,metadata_json:{...c.metadata,gpt02BatchClaimVerified:true}};
 const request={reviewCommandId:id,reviewResponseId:f.review.responseId,manifestSha256:plan.manifestSha256,workerId:input.workerId,pairing};
 Object.assign(process.env,{AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:id,AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256:plan.manifestSha256,AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED:"true"});
 let anchor={response_id:f.review.responseId,kind:"ACK"};const calls=[];
 const tx={execute:async q=>{calls.push(q.text);assert.match(q.text,/^\s*SELECT/);return {rows:q.text.includes("SELECT id::text AS response_id")?[anchor]:q.text.includes("SELECT r.command_id")?[f.row]:q.text.includes("FROM ai_platform.ai_coding_tasks")?[{id:plan.taskId,repository:"Travelintrips/Core-AI-Foundation",commit_sha:plan.sourceSha,status:"READY_REVIEW"}]:q.text.includes("LEFT JOIN LATERAL")?[]:[row]};}};
 await assert.rejects(svc.assertGpt02DeepSeekBatchReceiptFromAnchor(tx,{...request,manifestSha256:"f".repeat(64)}),/ANCHOR_DENIED/);assert.equal(calls.length,0);
 await assert.rejects(svc.assertGpt02DeepSeekBatchReceiptFromAnchor(tx,request),/ANCHOR_INCOMPLETE/);assert.equal(calls.length,1);
 row.status="COMPLETED";row.metadata_json.gpt02BatchClaimVerified=false;
 await assert.rejects(svc.assertGpt02DeepSeekBatchReceiptFromAnchor(tx,request),/ANCHOR_INCOMPLETE/);
 row.metadata_json.gpt02BatchClaimVerified=true;
 await assert.rejects(svc.assertGpt02DeepSeekBatchReceiptFromAnchor(tx,{...request,pairing:{...pairing,bindingFingerprint:"f".repeat(64)}}),/ANCHOR_INCOMPLETE/);
 await assert.rejects(svc.assertGpt02DeepSeekBatchReceiptFromAnchor(tx,request),/ANCHOR_MISMATCH/);
 anchor={...anchor,kind:"COMPLETED"};
 await assert.rejects(svc.assertGpt02DeepSeekBatchReceiptFromAnchor(tx,{...request,reviewResponseId:"66666666-6666-4666-8666-666666666666"}),/ANCHOR_MISMATCH/);
 await assert.rejects(svc.assertGpt02DeepSeekBatchReceiptFromAnchor(tx,request),/BATCH_INCOMPLETE/);
});
