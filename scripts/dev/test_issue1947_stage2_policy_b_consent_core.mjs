import test from "node:test";
import assert from "node:assert/strict";
import {createHash,createHmac,randomUUID} from "node:crypto";
import {
 createStage2PolicyBOwnerConsent, POLICY_B_ID, POLICY_B_PURPOSE, POLICY_B_PROJECT,
 POLICY_B_BASELINE, POLICY_B_PROPOSAL_SHA256, POLICY_B_ORIGIN, POLICY_B_RISK_NOTICE,
} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOwnerConsentCore.ts";

const SECRET=Buffer.alloc(32,127);
const B64=SECRET.toString("base64url");
const TOKEN="synthetic_owner_session_for_isolated_http_pg_test_".repeat(2);
const ACCEPT="ACCEPT_REDUCED_REVIEWER_PROVENANCE";
const RECEIPT_DOMAIN="CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY";
const sha=v=>createHash("sha256").update(v).digest("hex");
const mac=v=>createHmac("sha256",SECRET).update(v).digest("hex");
const evidence=()=>({
 policyId:POLICY_B_ID,purpose:POLICY_B_PURPOSE,environment:"development",
 project:POLICY_B_PROJECT,baselineSha:POLICY_B_BASELINE,
 proposalDigestSha256:POLICY_B_PROPOSAL_SHA256,
 prHeadSha:"a".repeat(40),reviewerReportSha256:"b".repeat(64),
 reviewerRunId:"synthetic-OpenClaw-PR-review-20261206",
 reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY",
 reviewerProvenanceCryptographicallyVerified:false,
});
const owner=()=>({
 id:27,email:"owner@example.test",role:"owner",accountType:"internal",
 status:"active",mustChangePassword:false,
});
const BLOCKED_FLAGS=[
 "reviewerProvenanceVerified","independentReviewerSignatureVerified",
 "implementationAuthorized","mergePermitted","deployPermitted",
 "dispatchPermitted","prodAuthorized"
];
const assertNoRelease=x=>{
 for(const name of BLOCKED_FLAGS)assert.equal(x[name],false,name);
 assert.equal(x.releaseDecision,"NO_GO");
};
function setup(options={}){
 const challenges=new Map(),receipts=new Map();
 const state={
  sent:[],invalidated:[],authCalls:[],reviewCalls:0,storeIssues:0,
  forceBadMac:false,forceStoreNull:false,forceDbError:false,
  forceBadExpiry:false,markSentFails:false,mailFails:false,
  reviewerGood:options.reviewGood??true,
  enabled:options.enabled??true,
  owner:options.owner===undefined?owner():options.owner,
 };
 const ports={
  enabled:state.enabled,expectedOwnerId:27,
  async authenticate(token){
   state.authCalls.push(token);
   if(token!==TOKEN)return null;
   if(options.authThrow)throw Error("fake auth failure, no real identity");
   return state.owner;
  },
  async verifyCurrentSourceReview(){
   state.reviewCalls++;
   if(options.reviewThrow)throw Error("fake GitHub verification failure");
   return state.reviewerGood;
  },
  async sendOtp(email,otp,details){
   state.sent.push({email,otp,details});
   if(state.mailFails || options.mailThrows) {
    if(options.mailThrows)throw Error("mock SMTP failure");
    return {ok:false};
   }
   return {ok:true};
  },
  onFailure(){},
  store:{
   async issue(row){
    state.storeIssues++;
    if(state.forceDbError)throw Error("synthetic DB");
    if(state.forceStoreNull)return null;
    const expiresAt=state.forceBadExpiry?
      new Date(Date.now()+20*60_000).toISOString():
      new Date(Date.now()+4*60_000).toISOString();
    challenges.set(row.challengeId,{row,expiresAt,status:"PENDING",attempts:0});
    return {expiresAt};
   },
   async markSent(id){
    if(state.markSentFails)return false;
    const entry=challenges.get(id);
    if(!entry || entry.status!=="PENDING")return false;
    entry.status="SENT";return true;
   },
   async invalidate(id){
    state.invalidated.push(id);
    if(challenges.has(id))challenges.get(id).status="INVALIDATED";
   },
   async consumeOnce(p){
    if(state.forceDbError)throw Error("synthetic DB");
    const ent=challenges.get(p.challengeId);
    if(!ent || ent.status!=="SENT" || Date.now()>=Date.parse(ent.expiresAt))
      return {code:"EXPIRED_OR_REPLAYED"};
    const row=ent.row;
    if(row.ownerId!==p.ownerId || row.decision!==p.decision ||
       row.contextSha256!==p.contextSha256 ||
       row.sessionSha256!==p.sessionSha256 || row.emailHmac!==p.emailHmac){
      return {code:"CONTEXT_MISMATCH"};
    }
    ent.attempts++;
    if(ent.attempts>5){ent.status="INVALIDATED";return {code:"EXPIRED_OR_REPLAYED"}}
    if(row.otpHmac!==p.otpHmac)return {code:"OTP_INVALID"};
    // Atomic winning transition takes place before any asynchronous operation.
    ent.status="CONSUMED";
    const receiptId=randomUUID();
    const receiptSha256=sha(JSON.stringify([row.challengeId,row.ownerId,
      row.purpose,row.project,row.proposalSha256,row.prHeadSha,
      row.contextSha256,receiptId,p.decision]));
    const signed=JSON.stringify([RECEIPT_DOMAIN,p.challengeId,p.ownerId,
      p.decision,p.contextSha256,p.sessionSha256,p.emailHmac,
      receiptId,receiptSha256]);
    const receipt={code:"RECORDED",receiptId,receiptSha256,decision:p.decision,
      purpose:RECEIPT_DOMAIN,receiptMacSha256:state.forceBadMac?"f".repeat(64):mac(signed)};
    receipts.set(p.challengeId,receipt);
    return receipt;
   },
   async receiptReadback(expected){
    if(state.forceDbError)throw Error("synthetic DB");
    const e=challenges.get(expected.challengeId);
    if(!e || e.status!=="CONSUMED")return {code:"EXPIRED_OR_REPLAYED"};
    const row=e.row;
    if(row.ownerId!==expected.ownerId || row.purpose!==expected.purpose ||
      row.project!==expected.project || row.proposalSha256!==expected.proposalSha256 ||
      row.prHeadSha!==expected.prHeadSha || row.contextSha256!==expected.contextSha256 ||
      row.sessionSha256!==expected.sessionSha256 || row.emailHmac!==expected.emailHmac)
      return {code:"CONTEXT_MISMATCH"};
    return receipts.get(expected.challengeId);
   },
  },
 };
 const core=createStage2PolicyBOwnerConsent(options.evidence??evidence(),B64,ports);
 const session={sessionToken:TOKEN,origin:POLICY_B_ORIGIN,
   csrf:core.csrfForSession(TOKEN)};
 return {core,session,state,challenges,receipts,ports};
}
async function issueApproved(f){
 const result=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(result.code,"OTP_SENT",JSON.stringify(result));
 assertNoRelease(result);
 assert.equal(result.ownerPolicyApprovalRecorded,false);
 assert.equal(f.state.sent.length,1);
 assert.equal(f.state.sent[0].details.purpose,POLICY_B_PURPOSE);
 assert.equal(f.state.sent[0].details.riskNotice,POLICY_B_RISK_NOTICE);
 assert.match(f.state.sent[0].otp,/^[0-9]{8}$/);
 return result;
}
function denyCase(name, mutate, expected){
 test(name,async()=>{
  const f=setup();
  const ctx={...f.session};
  mutate(f,ctx);
  const output=await f.core.issue(ctx,ACCEPT,true);
  assert.equal(output.code,expected,name);
  assert.equal(f.state.sent.length,0);
  assertNoRelease(output);
  assert.equal(output.ownerPolicyApprovalRecorded,false);
 });
}
test("valid offline issue+confirm+authenticated receipt readback, no release authority",async()=>{
 const f=setup();
 const i=await issueApproved(f);
 const confirm=await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 assert.equal(confirm.code,"RECEIPT_RECORDED");
 assert.equal(confirm.ownerPolicyApprovalRecorded,true);
 assertNoRelease(confirm);
 const read=await f.core.readback(f.session,i.challengeId);
 assert.equal(read.code,"RECEIPT_FOUND");
 assert.equal(read.receiptSha256,confirm.receiptSha256);
 assert.equal(read.ownerPolicyApprovalRecorded,true);
 assertNoRelease(read);
 const replay=await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 assert.equal(replay.code,"EXPIRED_OR_REPLAYED");
 assertNoRelease(replay);
 assert.equal(f.receipts.size,1);
});
test("no route registration and disabled by default in intended implementation",async()=>{
 const f=setup({enabled:false});
 const x=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(x.code,"DISABLED");
 assert.equal(f.state.storeIssues,0);
 assert.equal(f.state.sent.length,0);
 assertNoRelease(x);
});
test("all success returns are design-consent only and cannot authorize implementation",async()=>{
 const f=setup();const i=await issueApproved(f);
 const x=await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 assertNoRelease(x);
 for(const key of ["mergePermitted","dispatchPermitted","prodAuthorized","deployPermitted"])
  assert.equal(x[key],false);
});
test("invalid evidence baseline rejected before any port invocation",()=>{
 const e=evidence();e.baselineSha="d".repeat(40);
 assert.throws(()=>createStage2PolicyBOwnerConsent(e,B64,setup().ports),/POLICY_B_EVIDENCE_NOT_PINNED/);
});
test("proposal digest pinned to approved design document",()=>{
 const e=evidence();e.proposalDigestSha256="e".repeat(64);
 assert.throws(()=>createStage2PolicyBOwnerConsent(e,B64,setup().ports),/POLICY_B_EVIDENCE_NOT_PINNED/);
});
test("tampered environment rejected",()=>{
 const e=evidence();e.environment="production";
 assert.throws(()=>createStage2PolicyBOwnerConsent(e,B64,setup().ports),/POLICY_B_EVIDENCE_NOT_PINNED/);
});
test("invalid owner pepper rejected before DB connection",()=>{
 assert.throws(()=>createStage2PolicyBOwnerConsent(evidence(),"invalid",setup().ports),/POLICY_B_SECRET_FORMAT_INVALID/);
});
test("untrusted verifier callback absent cannot start",()=>{
 const f=setup();f.ports.verifyCurrentSourceReview=undefined;
 assert.throws(()=>createStage2PolicyBOwnerConsent(evidence(),B64,f.ports),/POLICY_B_TRUSTED_PORTS_REQUIRED/);
});
denyCase("wrong csrf",(_f,c)=>c.csrf="f".repeat(64),"CSRF_INVALID");
denyCase("wrong origin",(_f,c)=>c.origin="https://attacker.test","NOT_AUTHORIZED");
denyCase("untrusted user token",(f,c)=>{
 c.sessionToken="f".repeat(100);
 c.csrf=f.core.csrfForSession(c.sessionToken);
},"NOT_AUTHORIZED");
denyCase("too short session",(_f,c)=>c.sessionToken="short","CSRF_INVALID");
denyCase("Owner wrong role",f=>f.state.owner.role="admin","NOT_AUTHORIZED");
denyCase("Owner must be internal",f=>f.state.owner.accountType="external","NOT_AUTHORIZED");
denyCase("Owner status disabled",f=>f.state.owner.status="suspended","NOT_AUTHORIZED");
denyCase("Owner requires password change",f=>f.state.owner.mustChangePassword=true,"NOT_AUTHORIZED");
denyCase("Owner ID not pinned",f=>f.state.owner.id=28,"NOT_AUTHORIZED");
denyCase("Owner email missing",f=>f.state.owner.email="bad","NOT_AUTHORIZED");
denyCase("missing live source-review verification",f=>f.state.reviewerGood=false,"CONTEXT_INVALID");
test("unverified OpenClaw reviewer verdict REVISE cannot accept weakened provenance",async()=>{
 const e=evidence();e.reviewerVerdict="REVISE";
 const f=setup({evidence:e});
 const out=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(out.code,"CONTEXT_INVALID");assertNoRelease(out);
});
test("REVISE risk decision may get a synthetic OTP, never count as policy acceptance",async()=>{
 const e=evidence();e.reviewerVerdict="REVISE";const f=setup({evidence:e});
 const i=await f.core.issue(f.session,"REVISE",true);
 assert.equal(i.code,"OTP_SENT");
 const c=await f.core.confirm(f.session,i.challengeId,"REVISE",f.state.sent[0].otp);
 assert.equal(c.code,"RECEIPT_RECORDED");assert.equal(c.ownerPolicyApprovalRecorded,false);assertNoRelease(c);
});
test("malformed risk acknowledgment rejected",async()=>{
 const f=setup();
 const out=await f.core.issue(f.session,ACCEPT,"true");
 assert.equal(out.code,"INPUT_INVALID");assert.equal(f.state.sent.length,0);assertNoRelease(out);
});
test("missing risk acknowledgment rejected",async()=>{
 const f=setup();
 const out=await f.core.issue(f.session,ACCEPT,undefined);
 assert.equal(out.code,"INPUT_INVALID");assertNoRelease(out);
});
test("invented decision cannot authorize",async()=>{
 const f=setup();const out=await f.core.issue(f.session,"PROD_RELEASE",true);
 assert.equal(out.code,"INPUT_INVALID");assertNoRelease(out);
});
test("SMTP denied invalidates challenge",async()=>{
 const f=setup();f.state.mailFails=true;
 const out=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(out.code,"MAIL_UNAVAILABLE");assert.equal(f.state.invalidated.length,1);assertNoRelease(out);
});
test("SMTP exception invalidates challenge",async()=>{
 const f=setup({mailThrows:true});
 const out=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(out.code,"MAIL_UNAVAILABLE");assert.equal(f.state.invalidated.length,1);assertNoRelease(out);
});
test("PostgreSQL store failure returns STORE_UNAVAILABLE",async()=>{
 const f=setup();f.state.forceDbError=true;
 const out=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(out.code,"STORE_UNAVAILABLE");assert.equal(f.state.sent.length,0);assertNoRelease(out);
});
test("PostgreSQL issue returns null, no mail",async()=>{
 const f=setup();f.state.forceStoreNull=true;
 const out=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(out.code,"STORE_UNAVAILABLE");assert.equal(f.state.sent.length,0);assertNoRelease(out);
});
test("Store cannot return expiry longer than bounded five minutes",async()=>{
 const f=setup();f.state.forceBadExpiry=true;
 const out=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(out.code,"STORE_UNAVAILABLE");assert.equal(f.state.invalidated.length,1);
 assert.equal(f.state.sent.length,0);assertNoRelease(out);
});
test("mark sent must succeed before challenge returned",async()=>{
 const f=setup();f.state.markSentFails=true;
 const out=await f.core.issue(f.session,ACCEPT,true);
 assert.equal(out.code,"STORE_UNAVAILABLE");assertNoRelease(out);
});
test("GitHub/source verification changes after DB write, no OTP sent",async()=>{
 const f=setup();
 let checks=0;
 f.ports.verifyCurrentSourceReview=async()=>{
  checks++;return checks===1;
 };
 const core=createStage2PolicyBOwnerConsent(evidence(),B64,f.ports);
 const out=await core.issue(f.session,ACCEPT,true);
 assert.equal(out.code,"CONTEXT_INVALID");assert.equal(f.state.sent.length,0);
 assert.equal(f.state.invalidated.length,1);assertNoRelease(out);
});
test("Wrong OTP fails; original challenge stays pending until valid OTP",async()=>{
 const f=setup();const i=await issueApproved(f);
 let wrong="00000000";
 if(wrong===f.state.sent[0].otp)wrong="99999999";
 const a=await f.core.confirm(f.session,i.challengeId,ACCEPT,wrong);
 assert.equal(a.code,"OTP_INVALID");assert.equal(a.ownerPolicyApprovalRecorded,false);
 const b=await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 assert.equal(b.code,"RECEIPT_RECORDED");assertNoRelease(b);
});
test("wrong decision changes HMAC context and is denied",async()=>{
 const f=setup();const i=await issueApproved(f);
 const out=await f.core.confirm(f.session,i.challengeId,"REVISE",f.state.sent[0].otp);
 assert.equal(out.code,"CONTEXT_MISMATCH");assertNoRelease(out);
});
test("corrupt receipt MAC refuses false positive",async()=>{
 const f=setup();const i=await issueApproved(f);f.state.forceBadMac=true;
 const out=await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 assert.equal(out.code,"CONTEXT_MISMATCH");
 assert.equal(out.ownerPolicyApprovalRecorded,false);assertNoRelease(out);
});
test("expired OTP refuses even correct code",async()=>{
 const f=setup();const i=await issueApproved(f);
 f.challenges.get(i.challengeId).expiresAt=new Date(Date.now()-1000).toISOString();
 const out=await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 assert.equal(out.code,"EXPIRED_OR_REPLAYED");assertNoRelease(out);
});
test("two parallel confirmations produce exactly one recorded consent",async()=>{
 const f=setup();const i=await issueApproved(f);
 const out=await Promise.all([
  f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp),
  f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp),
 ]);
 assert.equal(out.filter(x=>x.code==="RECEIPT_RECORDED").length,1);
 assert.equal(out.filter(x=>x.code==="EXPIRED_OR_REPLAYED").length,1);
 assert.equal(f.receipts.size,1);out.forEach(assertNoRelease);
});
test("readback mismatch Owner session doesn't disclose receipt",async()=>{
 const f=setup();const i=await issueApproved(f);
 await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 const x=await f.core.readback({...f.session,sessionToken:"untrusted_new_session_".repeat(8)},i.challengeId);
 assert.equal(x.code,"CSRF_INVALID");assert.equal(x.ownerPolicyApprovalRecorded,false);
});
test("readback restores REVISE and REJECTED receipts without granting consent",async()=>{
  for(const decision of ["REVISE","REJECTED"]){
    const f=setup();
    const issued=await f.core.issue(f.session,decision,true);
    assert.equal(issued.code,"OTP_SENT");
    const confirmed=await f.core.confirm(f.session,issued.challengeId,
      decision,f.state.sent[0].otp);
    assert.equal(confirmed.code,"RECEIPT_RECORDED");
    assert.equal(confirmed.decision,decision);
    assert.equal(confirmed.ownerPolicyApprovalRecorded,false);
    assertNoRelease(confirmed);
    const read=await f.core.readback(f.session,issued.challengeId);
    assert.equal(read.code,"RECEIPT_FOUND");
    assert.equal(read.decision,decision);
    assert.equal(read.receiptSha256,confirmed.receiptSha256);
    assert.equal(read.ownerPolicyApprovalRecorded,false);
    assertNoRelease(read);
  }
});
test("readback invalid receipt MAC remains NO_GO",async()=>{
 const f=setup();const i=await issueApproved(f);
 await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 f.receipts.get(i.challengeId).receiptMacSha256="f".repeat(64);
 const out=await f.core.readback(f.session,i.challengeId);
 assert.equal(out.code,"STORE_UNAVAILABLE");
 assert.equal(out.ownerPolicyApprovalRecorded,false);assertNoRelease(out);
});
test("review revoked during atomic DB consumption is not an approved Owner decision",async()=>{
 const f=setup();const i=await issueApproved(f);
 const consume=f.ports.store.consumeOnce.bind(f.ports.store);
 f.ports.store.consumeOnce=async input=>{
   const response=await consume(input);
   f.state.reviewerGood=false;
   return response;
 };
 const x=await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 assert.equal(x.code,"CONTEXT_INVALID");
 assert.equal(x.ownerPolicyApprovalRecorded,false);
 assertNoRelease(x);
 const later=await f.core.readback(f.session,i.challengeId);
 assert.equal(later.code,"CONTEXT_INVALID");
 assert.equal(later.ownerPolicyApprovalRecorded,false);
 assertNoRelease(later);
});
test("review revoked during receipt readback is not an approved Owner decision",async()=>{
 const f=setup();const i=await issueApproved(f);
 const good=await f.core.confirm(f.session,i.challengeId,ACCEPT,f.state.sent[0].otp);
 assert.equal(good.code,"RECEIPT_RECORDED");
 const readback=f.ports.store.receiptReadback.bind(f.ports.store);
 f.ports.store.receiptReadback=async expected=>{
   const response=await readback(expected);
   f.state.reviewerGood=false;
   return response;
 };
 const out=await f.core.readback(f.session,i.challengeId);
 assert.equal(out.code,"CONTEXT_INVALID");
 assert.equal(out.ownerPolicyApprovalRecorded,false);
 assertNoRelease(out);
});
test("no actual default-on route or database credentials in this core",()=>{
 const x=createStage2PolicyBOwnerConsent(evidence(),B64,setup().ports);
 assert.deepEqual(Object.keys(x).sort(),["confirm","csrfForSession","issue","readback","summary"].sort());
 assertNoRelease(x.summary());
});
