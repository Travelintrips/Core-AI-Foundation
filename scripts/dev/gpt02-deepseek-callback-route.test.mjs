import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks,createRequire} from "node:module";
import {pathToFileURL} from "node:url";
// Dependencies may be reused from an existing installed worktree without
// writing to it. All service/HTTP execution in this harness is in-memory.
const apiPackage=process.env.CST_TEST_API_PACKAGE_JSON || new URL("../../artifacts/api-server/package.json",import.meta.url);
const require=createRequire(apiPackage);
const zod=pathToFileURL(require.resolve("zod")).href;
const stub={
 express:"export function Router(){return {routes:new Map(),post(path,...handlers){this.routes.set(path,handlers.at(-1));}};}",
 "../middleware/agentServiceAuth.js":"export function requireAgentServiceScope(){return ()=>{};}",
 "../services/devChatGptWakeBindingService.js":"export const DEV_WAKE_DELL_WORKER='openclaw-dell-chatgpt-wake-dev';",
 "../services/devChatGptWakeService.js":"export function queueDevBrowserWake(){throw Error('REAL_QUEUE_DENIED')} export function resolveVerifiedDevWakeTarget(){throw Error('REAL_BINDING_DENIED')}",
 "../services/gpt02PersistedPartialCheckpoint.js":"import {createHash} from 'node:crypto'; export function gpt02PartialWakeEventId(i){return createHash('sha256').update(['CST-DEV/gpt02/partial-continuation/v1',i.jobId,String(i.checkpointRevision)].join('|')).digest('hex')} export function gpt02ReviewPrepareAllowed(){return process.env.AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED==='true'} export function readVerifiedGpt02PartialFromDb(){throw Error('REAL_DB_DENIED')} export function readGpt02DeepSeekReviewBatchPreflight(){throw Error('REAL_DB_DENIED')} export function readGpt02DeepSeekReviewBatchReceipt(){throw Error('REAL_DB_DENIED')} export function readGpt02DeepSeekBatchClaimPreflight(){throw Error('REAL_DB_DENIED')} export function readGpt02DeepSeekBatchReceiptFromAnchor(){throw Error('REAL_DB_DENIED')}"
};
const hook=registerHooks({resolve(specifier,context,nextResolve){
 if(context.parentURL?.endsWith("/gpt02-continue-partial-job.ts")){
  if(specifier==="zod")return {url:zod,shortCircuit:true};
  if(stub[specifier])return {url:"data:text/javascript,"+encodeURIComponent(stub[specifier]),shortCircuit:true};
  if(specifier==="../services/deepSeekReviewAttestation.js")return {url:new URL(specifier.replace(/\.js$/,".ts"),context.parentURL).href,shortCircuit:true};
  throw Error("UNEXPECTED_ROUTE_IMPORT "+specifier);
 }
 return nextResolve(specifier,context);
}});
const {createGpt02ContinuePartialRouter}=await import("../../artifacts/api-server/src/routes/gpt02-continue-partial-job.ts");
hook.deregister();
const reviewCommandId="11111111-1111-4111-8111-111111111111",reviewResponseId="33333333-3333-4333-8333-333333333333";
const envKeys=["APP_ENV","NODE_ENV","AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED","AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID","AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED"];
function setup(t,{state=null,prepare=false,batch=false,batchDenied=false,receipt=false,receiptDenied=false,claimPreflight=false}={}){
 const old=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
 t.after(()=>{for(const k of envKeys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k]}});
 Object.assign(process.env,{APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED:"true",AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:"true",AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:"openclaw-pc-worker-dev"});
 let reads=0,queued=0,prepared=0,preflight=0,receiptReads=0,claimReads=0;
 if(claimPreflight)process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED="true";else delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED;
 if(receipt)process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED="true";else delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED;
 if(batch)process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED="true";else delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED;
 if(prepare)process.env.AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED="true";else delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED;
 const router=createGpt02ContinuePartialRouter({readReviewResult:async()=>{reads++;return state;},resolveTarget:async()=>{if(!prepare&&!receipt)throw Error("UNEXPECTED_TARGET_LOOKUP");return {ownerChannel:"synthetic",targetConversationId:"c816f67b-d56b-4c27-8391-44c082c7e6a1",workerId:"openclaw-dell-chatgpt-wake-dev",wakeBinding:{accountAlias:"GPT02",bindingFingerprint:"b".repeat(64)}}},prepareReview:async()=>{prepared++;return {command:{id:reviewCommandId},created:true}},preflightBatch:async()=>{preflight++;if(batchDenied)throw Error("SYNTHETIC_CHECKPOINT_DENIED");return {manifestSha256:"b".repeat(64),sourceSha:"a".repeat(40),sourceDiffSha256:"c".repeat(64),sourceDiffBytes:253602,parts:[]}},preflightBatchClaim:async proof=>{claimReads++;return {...proof,sourceSha:"a".repeat(40),taskId:"55555555-5555-4555-8555-555555555555",partIndex:1,partCount:2}},readBatchReceiptFromAnchor:async proof=>{receiptReads++;if(receiptDenied)throw Error("UNVERIFIED");return {manifestSha256:proof.manifestSha256,aggregateSha256:"c".repeat(64),decision:"REVISE",verifiedParts:2,taskId:"55555555-5555-4555-8555-555555555555",sourceSha:"a".repeat(40)}},readBatchReceipt:async proof=>{receiptReads++;if(receiptDenied)throw Error("UNVERIFIED");return {manifestSha256:proof.manifestSha256,aggregateSha256:"c".repeat(64),decision:"REVISE",verifiedParts:2,taskId:proof.intent.reviewTaskId,sourceSha:proof.intent.sourceSha}},readTrustedCheckpoint:async()=>{throw Error("UNEXPECTED_CHECKPOINT_LOOKUP")},enqueue:async()=>{queued++;throw Error("REAL_QUEUE_DENIED")}});
 async function call({route="/after-review",hostname="dev.cstlogistic.co.id",service="openclaw-pc-worker-dev",body={reviewCommandId,reviewResponseId}}={}){
  const result={status:0,body:null};
  const res={locals:{aiAgentService:{id:"synthetic-id",name:service,scopes:["agent:work"]}},setHeader(){},status(code){result.status=code;return this},json(body){result.body=body;return this}};
  await router.routes.get(route)({hostname,body},res);return {...result,reads,queued,prepared,preflight,receiptReads,claimReads};
 }
 return {call};
}
test("callback is default off and never reads or enqueues",async t=>{
 const r=setup(t);delete process.env.AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED;const result=await r.call();assert.equal(result.status,409);assert.equal(result.body.error,"DEEPSEEK_REVIEW_FIRST_DISABLED");assert.equal(result.reads,0);assert.equal(result.queued,0);
});
test("wrong token identity and PROD cannot enter callback",async t=>{
 const r=setup(t);let result=await r.call({service:"openclaw-pchp-dev"});assert.equal(result.status,403);assert.equal(result.reads,0);process.env.NODE_ENV="production";result=await r.call();assert.equal(result.status,403);assert.equal(result.reads,0);assert.equal(result.queued,0);
});
test("exact response identity is mandatory; legacy command-only callback denied",async t=>{
 const r=setup(t);const result=await r.call({body:{reviewCommandId}});assert.equal(result.status,400);assert.equal(result.reads,0);assert.equal(result.queued,0);
});
test("missing persisted receipt fails without enqueue",async t=>{
 const r=setup(t);const result=await r.call();assert.equal(result.status,409);assert.equal(result.reads,1);assert.equal(result.queued,0);
});
test("direct legacy continuation cannot bypass review-first mode",async t=>{
 const r=setup(t);const result=await r.call({route:"/",service:"openclaw-vps-dev-consumer",body:{action:"CONTINUE_PARTIAL_JOB",environment:"CST_DEV",reportStatus:"PARTIAL",jobId:"GPT02-SYNTHETIC",checkpointRevision:1,reportSummary:"Synthetic report, no real data.",nextStep:"Validate synthetic review."}});assert.equal(result.status,409);assert.equal(result.body.error,"GPT02_SIGNED_REVIEW_REQUIRED");assert.equal(result.queued,0);
});

test("prepare route default-off, scoped VPS principal and exact isolated profile",async t=>{
 const disabled=setup(t);const body={intent:{jobId:"GPT02-SYNTHETIC",checkpointRevision:1,reportSummary:"Synthetic fixture only.",nextStep:"Verify synthetic evidence.",sourceSha:"a".repeat(40),reviewEvidenceSha256:"b".repeat(64),reviewTaskId:"55555555-5555-4555-8555-555555555555"},browserProfile:"deepseek-dev",evidence:{sourceSha:"a".repeat(40),diff:"Synthetic diff",testEvidence:"Synthetic evidence only."}};
 const req={route:"/prepare-review",service:"openclaw-vps-dev-consumer",body};const off=await disabled.call(req);assert.equal(off.status,409);assert.equal(off.prepared,0);
 const enabled=setup(t,{prepare:true});const wrong=await enabled.call({...req,service:"openclaw-pc-worker-dev"});assert.equal(wrong.status,403);assert.equal(wrong.prepared,0);
 const bad=await enabled.call({...req,body:{...body,browserProfile:"gpt02-dell-dev"}});assert.equal(bad.status,400);assert.equal(bad.prepared,0);
 const result=await enabled.call(req);assert.equal(result.status,202);assert.equal(result.body.dispatched,false);assert.equal(result.body.browserConfirmed,false);assert.equal(result.queued,0);assert.equal(result.prepared,1);
});

test("batch preflight is DEV-only, scoped, default off and never queues",async t=>{
 const body={intent:{jobId:"GPT02-SYNTHETIC",checkpointRevision:1,reportSummary:"Synthetic fixture only.",nextStep:"Verify synthetic evidence.",sourceSha:"a".repeat(40),reviewEvidenceSha256:"b".repeat(64),reviewTaskId:"55555555-5555-4555-8555-555555555555"},browserProfile:"deepseek-dev",evidence:{sourceSha:"a".repeat(40),diff:"x".repeat(253602),testEvidence:"Synthetic evidence only."}};
 const req={route:"/preflight-review-batch",service:"openclaw-vps-dev-consumer",body};
 const off=setup(t,{prepare:true});let result=await off.call(req);assert.equal(result.status,409);assert.equal(result.preflight,0);
 const enabled=setup(t,{prepare:true,batch:true});
 result=await enabled.call({...req,service:"openclaw-pc-worker-dev"});assert.equal(result.status,403);assert.equal(result.preflight,0);
 result=await enabled.call({...req,hostname:"prod.cstlogistic.co.id"});assert.equal(result.status,403);assert.equal(result.preflight,0);
 result=await enabled.call({...req,body:{...body,evidence:{...body.evidence,diff:"x".repeat(384001)}}});assert.equal(result.status,400);assert.equal(result.preflight,0);
 result=await enabled.call({...req,body:{...body,browserProfile:"wrong"}});assert.equal(result.status,400);assert.equal(result.preflight,0);
 result=await enabled.call(req);assert.equal(result.status,200);assert.equal(result.body.preflightVerified,true);assert.equal(result.body.officialReceipt,false);assert.equal(result.body.prepared,false);assert.equal(result.body.dispatched,false);assert.equal(result.queued,0);assert.equal(result.prepared,0);assert.equal(result.preflight,1);
 const denied=setup(t,{prepare:true,batch:true,batchDenied:true});result=await denied.call(req);assert.equal(result.status,409);assert.equal(result.queued,0);assert.equal(result.prepared,0);
});

test("aggregate callback denies wrong identity, defaults off, and never authorizes wake or release",async t=>{
 const body={intent:{jobId:"GPT02-SYNTHETIC",checkpointRevision:1,reportSummary:"Synthetic fixture only.",nextStep:"Verify synthetic evidence.",sourceSha:"a".repeat(40),reviewEvidenceSha256:"b".repeat(64),reviewTaskId:"55555555-5555-4555-8555-555555555555"},browserProfile:"deepseek-dev",evidence:{sourceSha:"a".repeat(40),diff:"Synthetic diff",testEvidence:"Synthetic evidence only."},manifestSha256:"b".repeat(64)};
 const req={route:"/after-review-batch",body};
 const off=setup(t);let result=await off.call(req);assert.equal(result.status,409);assert.equal(result.receiptReads,0);
 const enabled=setup(t,{receipt:true});
 result=await enabled.call({...req,service:"openclaw-vps-dev-consumer"});assert.equal(result.status,403);assert.equal(result.receiptReads,0);
 result=await enabled.call({...req,hostname:"prod.cstlogistic.co.id"});assert.equal(result.status,403);assert.equal(result.receiptReads,0);
 result=await enabled.call({...req,body:{...body,decision:"PASS"}});assert.equal(result.status,400);assert.equal(result.receiptReads,0);
 result=await enabled.call(req);assert.equal(result.status,200);assert.equal(result.body.verified,true);assert.equal(result.body.aggregateReceipt.decision,"REVISE");assert.equal(result.body.queued,false);assert.equal(result.body.releaseAuthorized,false);assert.equal(result.body.finalAck,false);assert.equal(result.queued,0);
 const denied=setup(t,{receipt:true,receiptDenied:true});result=await denied.call(req);assert.equal(result.status,409);assert.equal(result.body.verified,false);assert.equal(result.queued,0);
});

test("claim preflight route accepts only configured reviewer and never claims or dispatches",async t=>{
 const req={route:"/preflight-review-batch-claim",body:{targetCommandId:reviewCommandId,manifestSha256:"b".repeat(64)}};
 let r=await setup(t).call(req);assert.equal(r.status,409);assert.equal(r.claimReads,0);
 const enabled=setup(t,{claimPreflight:true});
 r=await enabled.call({...req,service:"openclaw-vps-dev-consumer"});assert.equal(r.status,403);assert.equal(r.claimReads,0);
 r=await enabled.call({...req,hostname:"prod.cstlogistic.co.id"});assert.equal(r.status,403);assert.equal(r.claimReads,0);
 r=await enabled.call({...req,body:{...req.body,workerId:"openclaw-vps-main"}});assert.equal(r.status,400);assert.equal(r.claimReads,0);
 r=await enabled.call(req);assert.equal(r.status,200);assert.equal(r.body.preflightVerified,true);assert.equal(r.body.claimed,false);assert.equal(r.body.leaseIssued,false);assert.equal(r.body.dispatched,false);assert.equal(r.queued,0);assert.equal(r.claimReads,1);
});

test("batch anchor callback accepts exact receipt identities but no verdict or wake authority",async t=>{
 const r=setup(t,{receipt:true}),body={reviewCommandId,reviewResponseId,manifestSha256:"b".repeat(64)};
 const req={route:"/after-review-batch",body};
 let result=await r.call({...req,service:"openclaw-vps-dev-consumer"});assert.equal(result.status,403);assert.equal(result.receiptReads,0);
 result=await r.call({...req,body:{...body,decision:"PASS"}});assert.equal(result.status,400);assert.equal(result.receiptReads,0);
 result=await r.call(req);assert.equal(result.status,200);assert.equal(result.body.verified,true);assert.equal(result.body.queued,false);assert.equal(result.body.finalAck,false);assert.equal(result.body.releaseAuthorized,false);assert.equal(result.queued,0);
});
