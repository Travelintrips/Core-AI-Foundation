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
 "../services/gpt02PersistedPartialCheckpoint.js":"import {createHash} from 'node:crypto'; export function gpt02PartialWakeEventId(i){return createHash('sha256').update(['CST-DEV/gpt02/partial-continuation/v1',i.jobId,String(i.checkpointRevision)].join('|')).digest('hex')} export function readVerifiedGpt02PartialFromDb(){throw Error('REAL_DB_DENIED')}"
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
const envKeys=["APP_ENV","NODE_ENV","AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED","AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED","AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID"];
function setup(t,{state=null}={}){
 const old=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
 t.after(()=>{for(const k of envKeys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k]}});
 Object.assign(process.env,{APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED:"true",AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:"true",AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:"openclaw-pc-worker-dev"});
 let reads=0,queued=0;
 const router=createGpt02ContinuePartialRouter({readReviewResult:async()=>{reads++;return state;},resolveTarget:async()=>{throw Error("UNEXPECTED_TARGET_LOOKUP")},readTrustedCheckpoint:async()=>{throw Error("UNEXPECTED_CHECKPOINT_LOOKUP")},enqueue:async()=>{queued++;throw Error("REAL_QUEUE_DENIED")}});
 async function call({route="/after-review",hostname="dev.cstlogistic.co.id",service="openclaw-pc-worker-dev",body={reviewCommandId,reviewResponseId}}={}){
  const result={status:0,body:null};
  const res={locals:{aiAgentService:{id:"synthetic-id",name:service,scopes:["agent:work"]}},setHeader(){},status(code){result.status=code;return this},json(body){result.body=body;return this}};
  await router.routes.get(route)({hostname,body},res);return {...result,reads,queued};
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
