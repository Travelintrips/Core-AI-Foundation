/**
 * Real PostgreSQL17 + HTTP + Policy B core end-to-end, disposable DELL ONLY.
 * No real Owner session, real email, live CST-DEV project, or production route.
 */
import assert from "node:assert/strict";
import http from "node:http";
import {randomUUID} from "node:crypto";
import {
 createStage2PolicyBOwnerConsent,POLICY_B_ID,POLICY_B_PURPOSE,POLICY_B_PROJECT,
 POLICY_B_BASELINE,POLICY_B_PROPOSAL_SHA256,POLICY_B_ORIGIN,POLICY_B_RISK_NOTICE
} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOwnerConsentCore.ts";
import {makeIsolatedPolicyBHttpHandler} from "./issue1947_policy_b_http_isolated.mjs";
import {createIsolatedPolicyBPg17Adapter} from "./issue1947_policy_b_pg17_local_adapter.mjs";
import {resolveEngineeringOwnerSession} from "../../artifacts/api-server/src/services/engineeringOwnerSession.ts";
import {createPolicyBExistingOwnerIdentityPort} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOwnerIdentityPort.ts";
import {createStage2PolicyBGithubReviewVerifier} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBGithubEvidenceVerifier.ts";
import {createStage2PolicyBOtpMailPort} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOtpMailPort.ts";

if(process.env.CST_POLICY_B_QA_DISPOSABLE!=="1" ||
   process.env.PGHOST!=="127.0.0.1" ||
   process.env.PGUSER!=="policy_b_test_owner" ||
   process.env.PGDATABASE!=="postgres"){
 throw Error("POLICY_B_HTTP_PG17_DISPOSABLE_GUARD_REQUIRED");
}
const port=Number(process.env.CST_POLICY_B_QA_PORT);
const KEY=Buffer.alloc(32,69).toString("base64url");
const OWNER_TOKEN="disposable_pg17_synthetic_verified_owner_session_".repeat(2);
const B_DECISION="ACCEPT_REDUCED_REVIEWER_PROVENANCE";
const evidence={
 policyId:POLICY_B_ID,purpose:POLICY_B_PURPOSE,project:POLICY_B_PROJECT,
 environment:"development",baselineSha:POLICY_B_BASELINE,
 proposalDigestSha256:POLICY_B_PROPOSAL_SHA256,
 prHeadSha:"a".repeat(40),reviewerReportSha256:"b".repeat(64),
 reviewerRunId:"synthetic-verified-review-20261206",
 reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY",
 reviewerProvenanceCryptographicallyVerified:false
};
const pg=createIsolatedPolicyBPg17Adapter({
 psqlExe:process.env.CST_POLICY_B_QA_PSQL,
 port,keyBase64url:KEY,qaDataDir:process.env.CST_POLICY_B_QA_DATA_DIR
});
const state={sent:[],reviewValid:true,authValid:true,authCalls:0,reviewCalls:0};
const trustedOwnerActor=()=>({
  id:"google_synthetic-policy-b-owner",
  email:"owner@example.test",
  role:"super_admin",
  authSource:"supabase_google_identity",
  authSupabaseId:"11111111-1111-4111-8111-111111111111",
  authVerifiedAt:Date.now(),
});
const realOwnerResolverPort=createPolicyBExistingOwnerIdentityPort({
  enabled:true,
  mode:"VERIFIED_HUB_GOOGLE_BEARER",
  capturedToken:OWNER_TOKEN,
  resolveExistingOwner:resolveEngineeringOwnerSession,
  existingSession:{
    expectedOwnerId:27,
    verifyInternalCookie:async()=>null,
    verifyHubGoogleSession:async(token)=>{
      state.authCalls++;
      if(!state.authValid||token!==OWNER_TOKEN)throw Error("SYNTHETIC_GOOGLE_LOGIN_DENIED");
      return trustedOwnerActor();
    },
    verifyHubOwnerLink:async(actor,token)=>
      state.authValid && actor.email==="owner@example.test" && token===OWNER_TOKEN,
    findInternalUserByEmail:async(email)=>
      state.authValid && email==="owner@example.test" ?
       {id:27,email:"owner@example.test",role:"owner",accountType:"internal",
        status:"active",mustChangePassword:false}:null,
  },
});
// This is a FAKE fetch transport for local tests, but it exercises the
// actual production-candidate GitHub response validation, not a bool stub.
const reviewMarker={
  reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
  sourceSha:evidence.prHeadSha,runId:evidence.reviewerRunId,
  reviewerReportSha256:evidence.reviewerReportSha256,
  verdict:"PASS_ADVISORY_SOURCE_ONLY",
  reviewedPaths:["docs/dev/issue1947-stage2-policy-b-design-candidate-20261206.md"],
};
const apiReadMock=async(url)=>{
  const p=url.replace("https://api.github.com/repos/Travelintrips/Core-AI-Foundation","");
  const result=p==="/pulls/2100"?{
    state:"open",draft:false,merged:false,
    head:{sha:evidence.prHeadSha},base:{ref:"develop"},
    user:{login:"github-actions[bot]"},
    body:"<!-- CST_OPENCLAW_REVIEW_V1\n"+JSON.stringify(reviewMarker)+"\n-->"
  }:p==="/rulesets/28858616"?{
    enforcement:"active",conditions:{ref_name:{include:["refs/heads/develop"]}},
    bypass_actors:[],rules:[{type:"pull_request",parameters:{}},
      {type:"required_status_checks",parameters:{required_status_checks:[
        {context:"Finalize CI Verify",integration_id:15368},
        {context:"OpenClaw Advisory Evidence",integration_id:15368}
      ]}}]
  }:p==="/pulls/2100/reviews?per_page=100"?[{
    user:{login:"Travelintrips",type:"User"},state:"APPROVED",
    author_association:"OWNER",commit_id:evidence.prHeadSha
  }]:p==="/commits/"+evidence.prHeadSha+"/check-runs?per_page=100"?{
    total_count:2,check_runs:[
      {name:"Finalize CI Verify",head_sha:evidence.prHeadSha,
       status:"completed",conclusion:"success",app:{id:15368},
       completed_at:"2026-12-06T11:05:00Z"},
      {name:"OpenClaw Advisory Evidence",head_sha:evidence.prHeadSha,
       status:"completed",conclusion:state.reviewValid?"success":"failure",
       app:{id:15368},completed_at:"2026-12-06T11:06:00Z"}
    ]
  }:p==="/pulls/2100/files?per_page=100"?[{
    filename:"docs/dev/issue1947-stage2-policy-b-design-candidate-20261206.md",
    status:"added"
  }]:null;
  if(result===null)return new Response("not found",{status:404});
  return new Response(JSON.stringify(result),{
    status:200,headers:{"content-type":"application/json"}
  });
};
const trustedReviewPort=createStage2PolicyBGithubReviewVerifier({
  enabled:true,prNumber:2100,
  bearer:"synthetic_read_only_GitHub_app_credential",
  fetcher:apiReadMock
});
const trustedMailPort=createStage2PolicyBOtpMailPort({
  enabled:true,
  pinnedOwnerEmail:"owner@example.test",
  existingDelivery:async(message)=>{
    // Mock existing standalone SMTP transport. No real network or inbox.
    const code=/^Kode OTP perubahan kebijakan B CST-DEV \(DESIGN ONLY\): ([0-9]{8})/m
      .exec(message.text)?.[1];
    if(!code || !message.text.includes(POLICY_B_PURPOSE) ||
       !message.text.includes(POLICY_B_PROPOSAL_SHA256) ||
       !message.text.includes("TIDAK mengizinkan merge, deploy"))
      return {ok:false};
    state.sent.push({address:message.to,otp:code,
      meta:{purpose:POLICY_B_PURPOSE,riskNotice:POLICY_B_RISK_NOTICE}});
    return {ok:true};
  }
});
const ports={
 enabled:true,expectedOwnerId:27,store:pg.store,
 authenticate:realOwnerResolverPort.authenticate,
 verifyCurrentSourceReview:async(e)=>{
  state.reviewCalls++;
  return trustedReviewPort.verifyCurrentSourceReview(e);
 },
 sendOtp:trustedMailPort.sendOtp
};
const core=createStage2PolicyBOwnerConsent(evidence,KEY,ports);
let route;
const server=http.createServer((req,res)=>route(req,res));
await new Promise((resolve,reject)=>{
 server.once("error",reject);
 server.listen(0,"127.0.0.1",resolve);
});
const httpPort=server.address().port;
route=makeIsolatedPolicyBHttpHandler(core,{enabled:true,expectedPort:httpPort});
async function post(path,body,{token=OWNER_TOKEN,headers=[]}={}){
 const json=JSON.stringify(body);
 const defaults=[
  ["Host","127.0.0.1:"+httpPort],
  ["Origin",POLICY_B_ORIGIN],
  ["Content-Type","application/json"],
  ["Authorization","Bearer "+token],
  ["x-cst-owner-csrf",core.csrfForSession(token)],
  ["Content-Length",String(Buffer.byteLength(json))]
 ];
 const over=new Set(headers.map(([name])=>name.toLowerCase()));
 const all=defaults.filter(([name])=>!over.has(name.toLowerCase())).concat(headers);
 return await new Promise((resolve,reject)=>{
  const req=http.request({hostname:"127.0.0.1",port:httpPort,method:"POST",
   path,headers:all,agent:false},res=>{
    let text="";
    res.on("data",buf=>text+=buf.toString());
    res.on("end",()=>{
      try{resolve({status:res.statusCode,body:JSON.parse(text)})}
      catch{reject(Error("HTTP_JSON_RESPONSE_INVALID"))}
    });
  });
  req.on("error",reject);
  req.end(json);
 });
}
const noAuthority=output=>{
 for(const key of ["implementationAuthorized","mergePermitted",
  "deployPermitted","dispatchPermitted","prodAuthorized",
  "reviewerProvenanceVerified","independentReviewerSignatureVerified"]){
  assert.equal(output[key],false,"Unexpected authority "+key);
 }
 assert.equal(output.releaseDecision,"NO_GO");
};
let passed=0;
function pass(name){passed++;console.log("REAL_HTTP_PG17_"+name+"=PASS")}
async function assertStatus(path,body,status,code,options){
 const r=await post(path,body,options);
 assert.equal(r.status,status,JSON.stringify(r.body));
 assert.equal(r.body.code,code,JSON.stringify(r.body));
 noAuthority(r.body);
 return r;
}
try{
 const invalid=await post("/issue",{
  decision:B_DECISION,riskNoticeAcknowledged:true
 },{token:"untrusted_synthetic_token_".repeat(4)});
 assert.equal(invalid.status,403);
 assert.equal(invalid.body.code,"NOT_AUTHORIZED");
 pass("OWNER_AUTH_REJECTS_UNTRUSTED_SESSION");

 const missingRisk=await assertStatus("/issue",{
  decision:B_DECISION,riskNoticeAcknowledged:false
 },400,"INPUT_INVALID");
 pass("EXPLICIT_RISK_CONSENT_REQUIRED");

 const incorrectOrigin=await post("/issue",{
  decision:B_DECISION,riskNoticeAcknowledged:true
 },{headers:[["Origin","https://attacker.test"]]});
 assert.equal(incorrectOrigin.status,403);
 pass("HOST_ORIGIN_BOUND");

 let started=await assertStatus("/issue",{
   decision:B_DECISION,riskNoticeAcknowledged:true
 },202,"OTP_SENT");
 assert.equal(started.body.ownerPolicyApprovalRecorded,false);
 assert.equal(state.sent.length,1);
 const id=started.body.challengeId;
 assert.equal(state.sent[0].meta.purpose,POLICY_B_PURPOSE);
 assert.equal(state.sent[0].meta.riskNotice,POLICY_B_RISK_NOTICE);
 assert.equal(JSON.stringify(started.body).includes(state.sent[0].otp),false);
 pass("ISSUE_DB_CHALLENGE_AND_SYNTHETIC_EMAIL");

 const pending=await pg.inspect.challengeStatus(id);
 assert.equal(pending,"SENT");
 pass("DB_MARK_SENT_PERSISTED");

 let wrong="00000000";if(wrong===state.sent[0].otp)wrong="11111111";
 await assertStatus("/confirm",{challengeId:id,decision:B_DECISION,
   otp:wrong},401,"OTP_INVALID");
 assert.equal(await pg.inspect.challengeAttempts(id),1);
 pass("BAD_OTP_ATTEMPT_PERSISTS_IN_REAL_PG");

 const simultaneous=await Promise.all([
  post("/confirm",{challengeId:id,decision:B_DECISION,otp:state.sent[0].otp}),
  post("/confirm",{challengeId:id,decision:B_DECISION,otp:state.sent[0].otp})
 ]);
 assert.deepEqual(simultaneous.map(x=>x.body.code).sort(),
   ["EXPIRED_OR_REPLAYED","RECEIPT_RECORDED"]);
 simultaneous.forEach(x=>noAuthority(x.body));
 pass("PARALLEL_HTTP_CONFIRM_EXACTLY_ONE");

 const success=simultaneous.find(x=>x.body.code==="RECEIPT_RECORDED");
 assert.equal(success.status,200);
 assert.equal(success.body.ownerPolicyApprovalRecorded,true);
 assert.match(success.body.receiptId,/^[a-f0-9-]{36}$/);
 const dbCount=await pg.inspect.receiptCount(id);
 assert.equal(dbCount,1);
 pass("ONE_REAL_PG_RECEIPT");

 const back=await assertStatus("/readback",{challengeId:id},200,"RECEIPT_FOUND");
 assert.equal(back.body.receiptSha256,success.body.receiptSha256);
 assert.equal(back.body.ownerPolicyApprovalRecorded,true);
 pass("RECEIPT_HMAC_INDEPENDENT_READBACK");
 await assertStatus("/confirm",{
  challengeId:id,decision:B_DECISION,otp:state.sent[0].otp
 },409,"EXPIRED_OR_REPLAYED");
 pass("REPLAY_DENIED");

 const pending2=await assertStatus("/issue",{
  decision:B_DECISION,riskNoticeAcknowledged:true
 },202,"OTP_SENT");
 state.reviewValid=false;
 await assertStatus("/confirm",{
  challengeId:pending2.body.challengeId,decision:B_DECISION,otp:state.sent.at(-1).otp
 },409,"CONTEXT_INVALID");
 pass("REVIEW_REVOKED_BEFORE_CONFIRM_DENIED");
 const after=await pg.inspect.receiptCount(pending2.body.challengeId);
 assert.equal(after,0);
 pass("NO_DB_RECEIPT_FOR_REVOKED_REVIEW");

 // A stale review must not even release a previously valid receipt via API.
 await assertStatus("/readback",{challengeId:id},409,"CONTEXT_INVALID");
 pass("OLD_CONSENT_BLOCKED_BY_REVIEW_REVOCATION");

 state.reviewValid=true;
 state.authValid=false;
 const noOwner=await post("/readback",{challengeId:id});
 assert.equal(noOwner.status,403);
 assert.equal(noOwner.body.code,"NOT_AUTHORIZED");
 pass("OWNER_REAUTH_REQUIRED_FOR_READBACK");
 state.authValid=true;

 const roleDelete=await pg.inspect.executorCanDeleteReceipts();
 assert.equal(roleDelete,false);
 pass("EXECUTOR_ROLE_CANNOT_DELETE_RECEIPT");
 const allRows=await pg.inspect.totalReceiptCount();
 assert.equal(allRows,2); // one earlier SQL concurrency case + this new isolated HTTP case
 pass("SAME_DISPOSABLE_DATABASE_INTEROP_VERIFIED");
 console.log("DISPOSABLE_REAL_HTTP_PG17_E2E="+passed+"/"+passed+"_PASS");
} finally {
 await new Promise(resolve=>server.close(resolve));
}
