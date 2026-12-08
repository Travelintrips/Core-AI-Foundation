import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {randomUUID,createHash,createHmac} from "node:crypto";
import {
 createStage2PolicyBOwnerConsent, POLICY_B_ID,POLICY_B_PURPOSE,POLICY_B_PROJECT,
 POLICY_B_BASELINE,POLICY_B_PROPOSAL_SHA256,POLICY_B_ORIGIN
} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOwnerConsentCore.ts";
import {makeIsolatedPolicyBHttpHandler} from "./issue1947_policy_b_http_isolated.mjs";

const key=Buffer.alloc(32,14);
const token="synthetic_authorized_owner_session_".repeat(3);
const DECISION="ACCEPT_REDUCED_REVIEWER_PROVENANCE";
const RD="CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY";
const sha=x=>createHash("sha256").update(x).digest("hex");
const mac=x=>createHmac("sha256",key).update(x).digest("hex");
const evidence={
 policyId:POLICY_B_ID,purpose:POLICY_B_PURPOSE,project:POLICY_B_PROJECT,
 environment:"development",baselineSha:POLICY_B_BASELINE,
 proposalDigestSha256:POLICY_B_PROPOSAL_SHA256,
 prHeadSha:"a".repeat(40),reviewerReportSha256:"b".repeat(64),
 reviewerRunId:"synthetic-run-20261206",
 reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY",
 reviewerProvenanceCryptographicallyVerified:false,
};

async function createHarness(enabled=true){
 const map=new Map(),state={sent:[],receipts:new Map(),authCalls:0};
 const ports={
  enabled,expectedOwnerId:27,
  async authenticate(t){
   state.authCalls++;
   if(t!==token)return null;
   return {id:27,email:"owner@example.test",role:"owner",
    accountType:"internal",status:"active",mustChangePassword:false};
  },
  async verifyCurrentSourceReview(){return true},
  async sendOtp(email,code,info){state.sent.push({email,code,info});return {ok:true}},
  store:{
   async issue(row){
    map.set(row.challengeId,{row,status:"PENDING",expiresAt:new Date(Date.now()+240000).toISOString()});
    return {expiresAt:map.get(row.challengeId).expiresAt};
   },
   async markSent(id){let q=map.get(id);if(!q||q.status!=="PENDING")return false;q.status="SENT";return true},
   async invalidate(id){if(map.has(id))map.get(id).status="INVALIDATED"},
   async consumeOnce(q){
    const item=map.get(q.challengeId);
    if(!item||item.status!=="SENT"||Date.now()>Date.parse(item.expiresAt))
      return {code:"EXPIRED_OR_REPLAYED"};
    const r=item.row;
    if(q.ownerId!==r.ownerId || q.decision!==r.decision ||
      q.contextSha256!==r.contextSha256 || q.sessionSha256!==r.sessionSha256 ||
      q.emailHmac!==r.emailHmac)return {code:"CONTEXT_MISMATCH"};
    if(q.otpHmac!==r.otpHmac)return {code:"OTP_INVALID"};
    item.status="CONSUMED";
    const receiptId=randomUUID();
    const receiptSha256=sha(JSON.stringify([q.challengeId,receiptId,q.decision]));
    const signed=JSON.stringify([RD,q.challengeId,q.ownerId,q.decision,
      q.contextSha256,q.sessionSha256,q.emailHmac,receiptId,receiptSha256]);
    const row={code:"RECORDED",purpose:RD,decision:q.decision,receiptId,receiptSha256,
      receiptMacSha256:mac(signed)};
    state.receipts.set(q.challengeId,row);
    return row;
   },
   async receiptReadback(q){
    const entry=map.get(q.challengeId);
    if(!entry||entry.status!=="CONSUMED")return {code:"EXPIRED_OR_REPLAYED"};
    const r=entry.row;
    if(r.ownerId!==q.ownerId||r.contextSha256!==q.contextSha256||
      r.sessionSha256!==q.sessionSha256||r.emailHmac!==q.emailHmac||
      r.proposalSha256!==q.proposalSha256||r.prHeadSha!==q.prHeadSha)
      return {code:"CONTEXT_MISMATCH"};
    return state.receipts.get(q.challengeId);
   }
  }
 };
 const core=createStage2PolicyBOwnerConsent(evidence,key.toString("base64url"),ports);
 let handler=(req,res)=>res.end("UNINITIALIZED");
 const server=http.createServer((req,res)=>handler(req,res));
 await new Promise((resolve,reject)=>{
  server.once("error",reject);
  server.listen(0,"127.0.0.1",resolve);
 });
 const port=server.address().port;
 handler=makeIsolatedPolicyBHttpHandler(core,{enabled,expectedPort:port});
 async function close(){
  await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
 }
 function post(path,body,{headers=[],tokenOverride=token,bodyText}={}){
  const serialized=bodyText??JSON.stringify(body);
  const defaults=[
   ["Host","127.0.0.1:"+port],["Origin",POLICY_B_ORIGIN],
   ["Content-Type","application/json"],
   ["Authorization","Bearer "+tokenOverride],
   ["x-cst-owner-csrf",core.csrfForSession(tokenOverride)],
   ["Content-Length",String(Buffer.byteLength(serialized))]
  ];
  const over=new Map();
  for(const [k]of headers)over.set(k.toLowerCase(),true);
  const final=defaults.filter(([k])=>!over.has(k.toLowerCase())).concat(headers);
  return new Promise((resolve,reject)=>{
   const request=http.request({hostname:"127.0.0.1",port,path,method:"POST",
     headers:final,agent:false},response=>{
      let s="";
      response.on("data",chunk=>s+=chunk.toString());
      response.on("end",()=>{
       let parsed;try{parsed=JSON.parse(s)}catch{parsed=s}
       resolve({status:response.statusCode,headers:response.headers,body:parsed});
      });
   });
   request.once("error",reject);
   request.end(serialized);
  });
 }
 return {core,state,close,post,port};
}
const forbidden=["implementationAuthorized","mergePermitted","deployPermitted",
 "dispatchPermitted","prodAuthorized","reviewerProvenanceVerified"];
function noAuthority(x){for(const field of forbidden)assert.equal(x[field],false,field)}
let h;
test.before(async()=>{h=await createHarness()});
test.after(async()=>{await h.close()});
const issue=()=>h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true});

test("HTTP Owner policy B: valid synthetic issue returns 202, never OTP in body",async()=>{
 const r=await issue();
 assert.equal(r.status,202);
 assert.equal(r.body.code,"OTP_SENT");
 assert.match(r.body.challengeId,/^[0-9a-f-]{36}$/);
 assert.equal(r.headers["cache-control"],"private, no-store");
 assert.equal(r.headers["x-content-type-options"],"nosniff");
 assert.equal(r.body.ownerPolicyApprovalRecorded,false);
 assert.equal(JSON.stringify(r.body).includes(h.state.sent.at(-1).code),false);
 noAuthority(r.body);
});
test("HTTP synthetic OTP one-use confirmation and readback, no release",async()=>{
 const i=await issue();assert.equal(i.status,202);
 const otp=h.state.sent.at(-1).code;
 let wrong="00000000";if(otp===wrong)wrong="11111111";
 const bad=await h.post("/confirm",{challengeId:i.body.challengeId,decision:DECISION,otp:wrong});
 assert.equal(bad.status,401);assert.equal(bad.body.code,"OTP_INVALID");noAuthority(bad.body);
 const good=await h.post("/confirm",{challengeId:i.body.challengeId,decision:DECISION,otp});
 assert.equal(good.status,200);assert.equal(good.body.code,"RECEIPT_RECORDED");
 assert.equal(good.body.ownerPolicyApprovalRecorded,true);noAuthority(good.body);
 const read=await h.post("/readback",{challengeId:i.body.challengeId});
 assert.equal(read.status,200);assert.equal(read.body.code,"RECEIPT_FOUND");
 assert.equal(read.body.receiptSha256,good.body.receiptSha256);noAuthority(read.body);
 const replay=await h.post("/confirm",{challengeId:i.body.challengeId,decision:DECISION,otp});
 assert.equal(replay.status,409);assert.equal(replay.body.code,"EXPIRED_OR_REPLAYED");noAuthority(replay.body);
});
test("HTTP issue missing risk acknowledgment refused",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:false});
 assert.equal(r.status,400);assert.equal(r.body.code,"INPUT_INVALID");noAuthority(r.body);
});
test("HTTP unknown body property refuses fake Owner login",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true,superAdmin:true});
 assert.equal(r.status,400);assert.equal(r.body.error,"ISSUE_BODY_SCHEMA_INVALID");
});
test("HTTP tampered JSON syntax rejected",async()=>{
 const r=await h.post("/issue",null,{bodyText:"{"});
 assert.equal(r.status,400);assert.equal(r.body.error,"BAD_JSON");
});
test("HTTP Host incorrect fails closed",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
   {headers:[["Host","attacker.test"]]});
 assert.equal(r.status,403);
});
test("HTTP wrong Origin fails closed",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
  {headers:[["Origin","https://attacker.test"]]});
 assert.equal(r.status,403);
});
test("HTTP duplicated Origin fails closed",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
  {headers:[["Origin",POLICY_B_ORIGIN],["Origin",POLICY_B_ORIGIN]]});
 assert.equal(r.status,403);
});
test("HTTP duplicated Authorization fails closed",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
  {headers:[["Authorization","Bearer "+token],["Authorization","Bearer "+token]]});
 assert.equal(r.status,403);
});
test("HTTP invalid CSRF fails closed",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
  {headers:[["x-cst-owner-csrf","invalid"]]});
 assert.equal(r.status,403);assert.equal(r.body.code,"CSRF_INVALID");noAuthority(r.body);
});
test("HTTP unknown token fails authentication",async()=>{
 const t="untrusted_synthetic_token_".repeat(5);
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
  {tokenOverride:t});
 assert.equal(r.status,403);assert.equal(r.body.code,"NOT_AUTHORIZED");noAuthority(r.body);
});
test("HTTP cookie transport rejected; no implicit mixed session",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
  {headers:[["Cookie","internal_session=synthetic"]]});
 assert.equal(r.status,403);
});
test("HTTP proxy-forged headers rejected",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
  {headers:[["X-Forwarded-Host","dev-ai-task.cstlogistic.co.id"]]});
 assert.equal(r.status,403);
});
test("HTTP missing Content-Type rejected",async()=>{
 const r=await h.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true},
  {headers:[["Content-Type","text/plain"]]});
 assert.equal(r.status,403);
});
test("HTTP unrecognized path rejected",async()=>{
 const r=await h.post("/prod-deploy",{decision:DECISION,riskNoticeAcknowledged:true});
 assert.equal(r.status,404);
});
test("HTTP policy B handler cannot start without exact local port",()=>{
 assert.throws(()=>makeIsolatedPolicyBHttpHandler(h.core,{enabled:true,expectedPort:443}),
 /ISOLATED_HTTP_TRUSTED_PORTS_REQUIRED/);
});
test("HTTP default OFF rejects even properly authenticated synthetic Owner",async()=>{
 const off=await createHarness(false);
 try{
  const r=await off.post("/issue",{decision:DECISION,riskNoticeAcknowledged:true});
  assert.equal(r.status,503);
  assert.equal(r.body.error,"ISOLATED_POLICY_B_OFF");
  assert.equal(off.state.sent.length,0);
 }finally{await off.close()}
});
