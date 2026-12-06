/**
 * CST-DEV Issue #1947: isolated Express Policy-B route, synthetic identity,
 * fake email and fake DB only. Not a live approval/deployment test.
 * Runs with tsx and node:test (NO Vitest / native Rollup dependency).
 */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import supertest from "supertest";
import {createHash,createHmac,randomUUID} from "node:crypto";
import {createStage2PolicyBHttpRouter} from "../../routes/engineering-stage2-policy-b-http.js";
import {
 POLICY_B_ORIGIN,POLICY_B_ID,POLICY_B_PROJECT,POLICY_B_PURPOSE,
 POLICY_B_BASELINE,POLICY_B_PROPOSAL_SHA256,POLICY_B_RISK_NOTICE,
 type PolicyBIssueRow,type PolicyBConsumeInput,type PolicyBReadbackInput,
 type PolicyBOwnerStore,type PolicyBStoreReceipt
} from "../engineeringStage2PolicyBOwnerConsentCore.js";

const TOKEN="synthetic-Hub-bearer-token-with-valid-Owner-session-".repeat(2);
const EMAIL="owner@example.test";
const SECRET=Buffer.alloc(32,57);
const ACCEPT="ACCEPT_REDUCED_REVIEWER_PROVENANCE";
const RECEIPT="CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY";
const SHA="a".repeat(40),REPORT="b".repeat(64);
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
const mac=(s:string)=>createHmac("sha256",SECRET).update(s).digest("hex");
const evidence={
 policyId:POLICY_B_ID,purpose:POLICY_B_PURPOSE,project:POLICY_B_PROJECT,
 environment:"development" as const,baselineSha:POLICY_B_BASELINE,
 proposalDigestSha256:POLICY_B_PROPOSAL_SHA256,
 prHeadSha:SHA,reviewerReportSha256:REPORT,
 reviewerRunId:"synthetic-openclaw-run-20261206",
 reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY" as const,
 reviewerProvenanceCryptographicallyVerified:false as const,
};
const owner=()=>({id:27,email:EMAIL,role:"owner",accountType:"internal",
 status:"active",mustChangePassword:false});
const actor=()=>({
 id:"google_policy_b_synthetic_test",
 email:EMAIL,role:"super_admin",authSource:"supabase_google_identity",
 authSupabaseId:"11111111-1111-4111-8111-111111111111",
 authVerifiedAt:Date.now()
});

function createFixture({enabled=true}={}){
 const pending=new Map<string,{row:PolicyBIssueRow;status:string;attempts:number}>();
 const receipts=new Map<string,PolicyBStoreReceipt>();
 const state={authOk:true,hubLinkOk:true,reviewOk:true,mailOk:true,
   sent:[] as string[],authCalls:0,reviewCalls:0,storeCalls:0};
 const store:PolicyBOwnerStore={
  async issue(row){
   state.storeCalls++;
   pending.set(row.challengeId,{row,status:"PENDING",attempts:0});
   return {expiresAt:new Date(Date.now()+4*60_000).toISOString()};
  },
  async markSent(id){
   const p=pending.get(id);
   if(!p||p.status!=="PENDING")return false;
   p.status="SENT";return true;
  },
  async invalidate(id){if(pending.has(id))pending.get(id)!.status="INVALIDATED"},
  async consumeOnce(q:PolicyBConsumeInput){
   const p=pending.get(q.challengeId);
   if(!p||p.status!=="SENT")return {code:"EXPIRED_OR_REPLAYED" as const};
   if(p.row.ownerId!==q.ownerId||p.row.decision!==q.decision||
     p.row.sessionSha256!==q.sessionSha256||
     p.row.contextSha256!==q.contextSha256||
     p.row.emailHmac!==q.emailHmac)return {code:"CONTEXT_MISMATCH" as const};
   p.attempts++;
   if(p.row.otpHmac!==q.otpHmac)return {code:"OTP_INVALID" as const};
   p.status="CONSUMED";
   const receiptId=randomUUID();
   const receiptSha256=sha([q.challengeId,receiptId,q.decision].join("|"));
   const receiptMacSha256=mac(JSON.stringify([RECEIPT,
     q.challengeId,q.ownerId,q.decision,q.contextSha256,
     q.sessionSha256,q.emailHmac,receiptId,receiptSha256]));
   const value:PolicyBStoreReceipt={code:"RECORDED",purpose:RECEIPT,
    receiptId,receiptSha256,receiptMacSha256,decision:q.decision};
   receipts.set(q.challengeId,value);
   return value;
  },
  async receiptReadback(q:PolicyBReadbackInput){
   const p=pending.get(q.challengeId);
   if(!p||p.status!=="CONSUMED")return {code:"EXPIRED_OR_REPLAYED" as const};
   if(p.row.ownerId!==q.ownerId||p.row.contextSha256!==q.contextSha256 ||
     p.row.sessionSha256!==q.sessionSha256||p.row.emailHmac!==q.emailHmac||
     p.row.proposalSha256!==q.proposalSha256||
     p.row.prHeadSha!==q.prHeadSha)return {code:"CONTEXT_MISMATCH" as const};
   return receipts.get(q.challengeId)??{code:"EXPIRED_OR_REPLAYED" as const};
  }
 };
 const config={
  enabled,environment:"development" as const,project:POLICY_B_PROJECT,
  expectedOwnerId:27,evidence,
  otpKeyBase64url:SECRET.toString("base64url"),store,
  async verifyHubGoogleSession(token:string){
   state.authCalls++;
   if(!state.authOk || token!==TOKEN)throw Error("SYNTHETIC_OWNER_REJECTED");
   return actor();
  },
  async verifyHubOwnerLink(a:ReturnType<typeof actor>,token:string){
   return state.hubLinkOk&&a.email===EMAIL&&token===TOKEN;
  },
  async findInternalOwnerByEmail(email:string){
   return state.authOk&&email===EMAIL?owner():null;
  },
  async verifyCurrentSourceReview(){
   state.reviewCalls++;
   return state.reviewOk;
  },
  async sendOtp(_email:string,otp:string,details:{
    purpose:typeof POLICY_B_PURPOSE;proposalSha256:string;
    riskNotice:typeof POLICY_B_RISK_NOTICE
  }){
   if(details.purpose!==POLICY_B_PURPOSE ||
      details.proposalSha256!==POLICY_B_PROPOSAL_SHA256 ||
      details.riskNotice!==POLICY_B_RISK_NOTICE)return {ok:false};
   state.sent.push(otp);
   return {ok:state.mailOk};
  }
 };
 const app=express();
 app.set("trust proxy","loopback");
 app.disable("x-powered-by");
 app.use(express.json({limit:"8kb",strict:true}));
 if(enabled)app.use("/api/policy-b",createStage2PolicyBHttpRouter(config));
 const client=supertest(app);
 const request=()=>{
  const post=(path:string,body:object,options:{
   csrf?:string;token?:string;host?:string;origin?:string;
   tls?:boolean;cookie?:string
  }={})=>{
   const t=options.token??TOKEN;
   let req=client.post("/api/policy-b"+path)
     .set("Host",options.host??"dev-ai-task.cstlogistic.co.id")
     .set("Origin",options.origin??POLICY_B_ORIGIN)
     .set("Authorization","Bearer "+t)
     .set("Content-Type","application/json")
     .set("X-CST-Owner-CSRF",options.csrf??sha("CST_DEV_STAGE2_POLICY_B_CSRF_V1:"+t));
   if(options.tls!==false)req=req.set("X-Forwarded-Proto","https");
   if(options.cookie)req=req.set("Cookie",options.cookie);
   return req.send(body);
  };
  const get=(path:string,options:{token?:string;tls?:boolean}={})=>{
   let req=client.get("/api/policy-b"+path)
     .set("Host","dev-ai-task.cstlogistic.co.id")
     .set("Authorization","Bearer "+(options.token??TOKEN));
   if(options.tls!==false)req=req.set("X-Forwarded-Proto","https");
   return req;
  };
  return {post,get};
 };
 return {config,state,pending,receipts,request:request(),client};
}
const noRelease=(o:Record<string,unknown>)=>{
 for(const k of ["implementationAuthorized","mergePermitted","deployPermitted",
   "dispatchPermitted","prodAuthorized","reviewerProvenanceVerified",
   "independentReviewerSignatureVerified"])assert.equal(o[k],false,k);
 assert.equal(o["releaseDecision"],"NO_GO");
};
test("default-off router constructor refuses activation",()=>{
 const f=createFixture({enabled:false});
 assert.throws(()=>createStage2PolicyBHttpRouter(f.config),
   /DEFAULT_OFF_OR_PORTS_MISSING/);
});
test("authenticated summary is design-only and contains a session CSRF",async()=>{
 const f=createFixture();
 const response=await f.request.get("/summary");
 assert.equal(response.status,200,JSON.stringify(response.body));
 assert.match(response.body.csrf,/^[a-f0-9]{64}$/);
 assert.equal(response.body.purpose,POLICY_B_PURPOSE);
 assert.equal(response.body.readOnly,true);
 noRelease(response.body);
 assert.equal(f.state.storeCalls,0);
});
test("full isolated Express issue/confirm/readback/replay never grants release",async()=>{
 const f=createFixture();
 const issued=await f.request.post("/issue",{
   decision:ACCEPT,riskNoticeAcknowledged:true
 });
 assert.equal(issued.status,202,JSON.stringify(issued.body));
 assert.equal(issued.body.ownerPolicyApprovalRecorded,false);
 assert.equal(f.state.sent.length,1);
 const id=issued.body.challengeId;
 const code=f.state.sent[0]!;
 assert.ok(!JSON.stringify(issued.body).includes(code));
 const wrong=await f.request.post("/confirm",{
  challengeId:id,decision:ACCEPT,otp:code==="00000000"?"11111111":"00000000"
 });
 assert.equal(wrong.status,401);noRelease(wrong.body);
 const ok=await f.request.post("/confirm",{challengeId:id,decision:ACCEPT,otp:code});
 assert.equal(ok.status,200,JSON.stringify(ok.body));
 assert.equal(ok.body.ownerPolicyApprovalRecorded,true);
 noRelease(ok.body);
 const read=await f.request.post("/readback",{challengeId:id});
 assert.equal(read.status,200);
 assert.equal(read.body.receiptSha256,ok.body.receiptSha256);
 noRelease(read.body);
 const replay=await f.request.post("/confirm",{challengeId:id,decision:ACCEPT,otp:code});
 assert.equal(replay.status,409);noRelease(replay.body);
 assert.equal(f.receipts.size,1);
});
test("untrusted bearer denied without storing or mailing OTP",async()=>{
 const f=createFixture();
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true},
  {token:"untrusted_test_bearer_".repeat(4)});
 assert.equal(r.status,403);
 assert.equal(f.state.sent.length,0);
 assert.equal(f.state.storeCalls,0);
});
test("login proof revoked before request blocks OTP",async()=>{
 const f=createFixture();f.state.authOk=false;
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true});
 assert.equal(r.status,403);
 assert.equal(f.state.sent.length,0);
});
test("missing origin prevents issuing OTP",async()=>{
 const f=createFixture();
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true},
  {origin:"https://evil.invalid"});
 assert.equal(r.status,403);
 assert.equal(f.state.sent.length,0);
});
test("wrong host blocks transport before any session verification",async()=>{
 const f=createFixture();
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true},
  {host:"attacker.invalid"});
 assert.equal(r.status,404);
 assert.equal(f.state.authCalls,0);
});
test("unencrypted (non-HTTPS) proxy request denied",async()=>{
 const f=createFixture();
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true},
  {tls:false});
 assert.equal(r.status,404);
 assert.equal(f.state.storeCalls,0);
});
test("session cookie conflicts are refused",async()=>{
 const f=createFixture();
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true},
  {cookie:"internal_session=synthetic"});
 assert.equal(r.status,404);
 assert.equal(f.state.authCalls,0);
});
test("invalid CSRF never consumes OTP",async()=>{
 const f=createFixture();
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true},
  {csrf:"f".repeat(64)});
 assert.equal(r.status,403);
 assert.equal(f.state.sent.length,0);
});
test("forged requester flags never create Owner approval",async()=>{
 const f=createFixture();
 const r=await f.request.post("/issue",{
   decision:ACCEPT,riskNoticeAcknowledged:true,ownerApproved:true
 });
 assert.equal(r.status,400);
 assert.equal(f.state.sent.length,0);
});
test("review revoked before issue blocks challenge",async()=>{
 const f=createFixture();f.state.reviewOk=false;
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true});
 assert.equal(r.status,409);
 assert.equal(f.state.sent.length,0);
});
test("SMTP failure returns MAIL_UNAVAILABLE and no receipt",async()=>{
 const f=createFixture();f.state.mailOk=false;
 const r=await f.request.post("/issue",{decision:ACCEPT,riskNoticeAcknowledged:true});
 assert.equal(r.status,503);
 assert.equal(r.body.code,"MAIL_UNAVAILABLE");
 assert.equal(f.receipts.size,0);
 noRelease(r.body);
});
test("unknown route cannot create grant",async()=>{
 const f=createFixture();
 const r=await f.request.post("/prod-deploy",{decision:ACCEPT,riskNoticeAcknowledged:true});
 assert.equal(r.status,404);
 assert.equal(f.state.sent.length,0);
});
