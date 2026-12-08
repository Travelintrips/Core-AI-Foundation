/**
 * Source-only standalone composition: local synthetic configuration.
 * NO actual Google login, SMTP, GitHub, database, route registration or DEV.
 */
import test from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import type {Pool} from "@workspace/db/pg";
import {
  assertStage2PolicyBStandaloneGate,createStage2PolicyBStandaloneApp
} from "../../engineering-stage2-policy-b-standalone-runtime.js";
import {
  POLICY_B_ID,POLICY_B_PROJECT,POLICY_B_PURPOSE,POLICY_B_BASELINE,
  POLICY_B_PROPOSAL_SHA256
} from "../engineeringStage2PolicyBOwnerConsentCore.js";

const ENV={
 APP_ENV:"development",NODE_ENV:"test",
 ENGINEERING_STAGE2_POLICY_B_ENABLED:"true",
 ENGINEERING_STAGE2_POLICY_B_STANDALONE_ENABLED:"true",
 ENGINEERING_STAGE2_POLICY_B_PROJECT:POLICY_B_PROJECT,
 ENGINEERING_STAGE2_POLICY_B_BIND_HOST:"127.0.0.1",
 ENGINEERING_STAGE2_POLICY_B_PORT:"19947",
 ENGINEERING_STAGE2_POLICY_B_OWNER_ID:"27"
};
const evidence={
 policyId:POLICY_B_ID,purpose:POLICY_B_PURPOSE,
 project:POLICY_B_PROJECT,environment:"development" as const,
 baselineSha:POLICY_B_BASELINE,proposalDigestSha256:POLICY_B_PROPOSAL_SHA256,
 prHeadSha:"a".repeat(40),reviewerRunId:"offline-standalone-review-qa",
 reviewerReportSha256:"b".repeat(64),
 reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY" as const,
 reviewerProvenanceCryptographicallyVerified:false as const
};
function fixture(){
 const calls={db:0,smtp:0};
 const pool={
   options:{max:1},
   connect:async()=>{calls.db++;throw Error("NO_REAL_DATABASE_IN_TEST")}
 } as unknown as Pool;
 const c={
   enabled:true,project:POLICY_B_PROJECT,environment:"development" as const,
   expectedOwnerId:27,evidence,dedicatedPolicyBPool:pool,
   otpKeyBase64url:Buffer.alloc(32,89).toString("base64url"),
   ownerEmail:"owner@example.test",readOnlyGithubPrNumber:1947,
   readOnlyGithubBearer:"t".repeat(64),
   deliverOtp:async()=>{calls.smtp++;return {ok:false}}
 };
 return {c,calls};
}
function withRuntimeGate<T>(run:()=>T):T{
 const original=new Map(Object.keys(ENV).map(k=>[k,process.env[k]]));
 try{
  for(const [key,value] of Object.entries(ENV))process.env[key]=value;
  return run();
 }finally{
  for(const [key,value] of original){
   if(value===undefined)delete process.env[key];
   else process.env[key]=value;
  }
 }
}
test("bootstrap defaults OFF with no role, token or port access",()=>{
 assert.throws(()=>assertStage2PolicyBStandaloneGate({}),
    /POLICY_B_STANDALONE_DEFAULT_OFF/);
 for(const key of ["ENGINEERING_STAGE2_POLICY_B_ENABLED",
  "ENGINEERING_STAGE2_POLICY_B_STANDALONE_ENABLED",
  "ENGINEERING_STAGE2_POLICY_B_PROJECT",
  "ENGINEERING_STAGE2_POLICY_B_BIND_HOST","APP_ENV"]){
  const env={...ENV};delete (env as Record<string,string|undefined>)[key];
  assert.throws(()=>assertStage2PolicyBStandaloneGate(env),
    /POLICY_B_STANDALONE_DEFAULT_OFF/,key);
 }
 assert.throws(()=>assertStage2PolicyBStandaloneGate({...ENV,NODE_ENV:"production"}),
    /POLICY_B_STANDALONE_DEFAULT_OFF/);
 assert.deepEqual(assertStage2PolicyBStandaloneGate(ENV),{port:19947,ownerId:27});
});
test("bootstrap rejects generic application, legacy and invalid ports",()=>{
 for(const port of ["3000","18947","0","65536","234","8080abc"]){
  assert.throws(
    ()=>assertStage2PolicyBStandaloneGate({
      ...ENV,ENGINEERING_STAGE2_POLICY_B_PORT:port
    }),/POLICY_B_STANDALONE_PORT_OR_OWNER_INVALID/,port);
 }
 assert.throws(()=>assertStage2PolicyBStandaloneGate({
  ...ENV,ENGINEERING_STAGE2_POLICY_B_OWNER_ID:"0"
 }),/POLICY_B_STANDALONE_PORT_OR_OWNER_INVALID/);
});
test("standalone refuses to compose while disabled or using a writer pool",()=>{
 const {c}=fixture();
 assert.throws(()=>createStage2PolicyBStandaloneApp({...c,enabled:false}),
  /POLICY_B_STANDALONE_COMPOSITION_DENIED/);
 const writerPool={...c.dedicatedPolicyBPool,
  options:{max:10}} as unknown as Pool;
 assert.throws(()=>createStage2PolicyBStandaloneApp({
  ...c,dedicatedPolicyBPool:writerPool
 }),/POLICY_B_STANDALONE_COMPOSITION_DENIED/);
});
test("standalone isolates the route and denies invalid transport without side effects",
 async()=>{
 const {c,calls}=fixture();
 const app=withRuntimeGate(()=>createStage2PolicyBStandaloneApp(c));
 const missing=await supertest(app).get("/api/engineering-stage2-policy-b/summary");
 assert.equal(missing.status,404);
 assert.equal(missing.body.error,"POLICY_B_TRANSPORT_NOT_TRUSTED");
 const legacy=await supertest(app).get("/api/engineering-owner-review/summary");
 assert.equal(legacy.status,404);
 const shared=await supertest(app).get("/api/ai-tasks");
 assert.equal(shared.status,404);
 assert.deepEqual(calls,{db:0,smtp:0});
});

test("programmatic import cannot override default-off or pinned Owner",()=>{
 const {c}=fixture();
 const prior=process.env.ENGINEERING_STAGE2_POLICY_B_ENABLED;
 try{
  delete process.env.ENGINEERING_STAGE2_POLICY_B_ENABLED;
  assert.throws(()=>createStage2PolicyBStandaloneApp(c),
    /POLICY_B_STANDALONE_DEFAULT_OFF/);
 }finally{
  if(prior===undefined)delete process.env.ENGINEERING_STAGE2_POLICY_B_ENABLED;
  else process.env.ENGINEERING_STAGE2_POLICY_B_ENABLED=prior;
 }
 withRuntimeGate(()=>{
  assert.throws(()=>createStage2PolicyBStandaloneApp({...c,expectedOwnerId:28}),
    /POLICY_B_STANDALONE_OWNER_PIN_MISMATCH/);
 });
});
