import test from "node:test";
import assert from "node:assert/strict";
import {createHash,createHmac,randomBytes,randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {dirname,join} from "node:path";
import {
  createPhase0CutoverIntent,CUTOVER_PURPOSE,CUTOVER_ACTION,
  CUTOVER_PROJECT,CUTOVER_SOURCE_SHA,CUTOVER_ORIGIN
} from "./issue1947_phase0_cutover_intent.mjs";
const sha=x=>createHash("sha256").update(x,"utf8").digest("hex");
const mac=(key,x)=>createHmac("sha256",key).update(x,"utf8").digest("hex");
const keyBytes=randomBytes(32), key=keyBytes.toString("base64url");
const digest=sha("TEST_ISOLATED_BUNDLE_ONLY");
const token=("a".repeat(30)+"."+"b".repeat(30)+"."+"c".repeat(30));
const origin=CUTOVER_ORIGIN,csrf=sha("CST_DEV_PHASE0_CUTOVER_CSRF_V1:"+token);
const NOW=1796730000000;
const baseOwner={identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
  ownerLinked:true,role:"owner",accountType:"internal",status:"active",
  mustChangePassword:false,ownerId:27,email:"owner@example.test",verifiedAtMs:NOW};
const input=(patch={})=>({token,origin,csrf,explicitAction:CUTOVER_ACTION,...patch});
function fixture(opts={}) {
  const rows=new Map(),receipts=new Map(),messages=[];
  let authCount=0,verified=0;
  let liveOwner={...baseOwner};
  let sourceApproved=true;
  const last={};
  const same=(a,b)=>[
    "challengeId","ownerId","purpose","action","project","sourceSha",
    "buildDigestSha256","contextSha256","sessionSha256","emailHmac","otpHmac"
  ].every(k=>a[k]===b[k]);
  const receiptFor=(row)=>{
    const receiptId=randomUUID(),receiptSha256=sha(JSON.stringify([
      row.challengeId,row.purpose,row.sourceSha,row.ownerId,row.contextSha256
    ]));
    const receiptMacSha256=mac(keyBytes,JSON.stringify([
      "CST_DEV_PHASE0_CUTOVER_RECEIPT_V1",row.challengeId,row.ownerId,
      row.purpose,row.sourceSha,row.buildDigestSha256,row.contextSha256,
      row.sessionSha256,row.emailHmac,receiptId,receiptSha256
    ]));
    return {code:"RECORDED",receiptId,receiptSha256,receiptMacSha256};
  };
  const store={
    async issue(row){
      if(opts.storeUnavailable)return null;
      assert.equal(row.purpose,CUTOVER_PURPOSE);
      assert.equal(row.sourceSha,CUTOVER_SOURCE_SHA);
      assert.equal(row.buildDigestSha256,digest);
      assert.equal(row.project,CUTOVER_PROJECT);
      if(rows.has(row.challengeId))return null;
      rows.set(row.challengeId,{row,sent:false});
      return {stored:true};
    },
    async markSent(id){
      if(opts.markSentFails)return false;
      const x=rows.get(id);
      if(!x)return false;
      x.sent=true;
      return true;
    },
    async invalidate(id){rows.delete(id);last.invalidated=id},
    async consumeOnce(check){
      const x=rows.get(check.challengeId);
      rows.delete(check.challengeId); // atomic burn before OTP comparison
      if(!x||!x.sent||x.row.expiresAtMs<=NOW||!same(x.row,check))
        return {code:"OTP_INVALID"};
      const receipt=receiptFor(x.row);
      receipts.set(check.challengeId,{check,receipt});
      return opts.badMac?{...receipt,receiptMacSha256:"0".repeat(64)}:receipt;
    },
    async receiptReadback(check){
      const x=receipts.get(check.challengeId);
      if(!x||!same(x.check,check))return {code:"CONTEXT_MISMATCH"};
      return opts.badReadback?{...x.receipt,receiptSha256:"0".repeat(64)}:x.receipt;
    }
  };
  const ports={
    enabled:true,secretBase64url:key,expectedOwnerId:27,
    buildDigestSha256:digest,
    verifyHubOwner:async(t)=>{authCount++;assert.equal(typeof t,"string");return liveOwner},
    verifyCurrentGithubReview:async(scope)=>{
      verified++;
      assert.deepEqual(Object.keys(scope).sort(),
        ["action","buildDigestSha256","project","purpose","sourceSha"]);
      assert.equal(scope.sourceSha,CUTOVER_SOURCE_SHA);
      return sourceApproved;
    },
    sendOtp:async(email,code,scope)=>{
      messages.push({email,code,scope});
      return {ok:opts.mailFails!==true};
    },
    store,
    clock:()=>NOW
  };
  const api=createPhase0CutoverIntent(ports);
  return {api,store,messages,ports,rows,receipts,
    setOwner:o=>{liveOwner=o},
    revoke:()=>{sourceApproved=false},
    getAuth:()=>authCount,getVerified:()=>verified};
}
const noPrivilege=x=>{
  for(const f of [
    "releaseAuthorized","schemaAuthorized","loginRoleAuthorized",
    "workerDispatchAuthorized","prodAuthorized","devRuntimeActivated"
  ])assert.equal(x[f],false, f);
};
async function issued(f){const out=await f.api.issue(input());assert.equal(out.code,"CUTOVER_OTP_SENT");return out}
test("default OFF refuses with zero trusted ports or side effects",async()=>{
  const c=createPhase0CutoverIntent();noPrivilege(await c.issue());assert.equal((await c.confirm()).code,"CUTOVER_DEFAULT_OFF");
});
test("enabled mode refuses absent distinct 32-byte key",()=>{
  assert.throws(()=>createPhase0CutoverIntent({enabled:true}),/CUTOVER_DISTINCT_SECRET_REQUIRED/);
});
test("requires actual trusted functions and atomic store ports",()=>{
  assert.throws(()=>createPhase0CutoverIntent({enabled:true,secretBase64url:key}),/CUTOVER_TRUSTED_PORTS_REQUIRED/);
});
test("wrong owner ID or missing digest denies construction",()=>{
  const f=fixture();
  assert.throws(()=>createPhase0CutoverIntent({...f.ports,expectedOwnerId:0}),/CUTOVER_TRUSTED_PORTS_REQUIRED/);
  assert.throws(()=>createPhase0CutoverIntent({...f.ports,buildDigestSha256:"x"}),/CUTOVER_TRUSTED_PORTS_REQUIRED/);
});
test("issue sends exactly one separate-purpose OTP to verified owner",async()=>{
  const f=fixture();const out=await issued(f);
  assert.equal(f.messages.length,1);
  assert.equal(f.messages[0].email,baseOwner.email);
  assert.match(f.messages[0].code,/^[0-9]{8}$/);
  assert.equal(f.messages[0].scope.purpose,CUTOVER_PURPOSE);
  assert.equal(out.otp,undefined);
  assert.equal(out.cutoverIntentRecorded,false);noPrivilege(out);
});
test("verified OTP records only an intent, never a release",async()=>{
  const f=fixture();const out=await issued(f);
  const result=await f.api.confirm(input({challengeId:out.challengeId,otp:f.messages[0].code}));
  assert.equal(result.code,"CUTOVER_INTENT_RECORDED");
  assert.equal(result.cutoverIntentRecorded,true);noPrivilege(result);
  assert.match(result.receiptSha256,/^[a-f0-9]{64}$/);
  assert.equal((await f.api.confirm(input({challengeId:out.challengeId,otp:f.messages[0].code}))).code,"CUTOVER_OTP_OR_RECEIPT_DENIED");
});
test("wrong code burns challenge atomically and correct replay still denied",async()=>{
  const f=fixture();const out=await issued(f);
  assert.equal((await f.api.confirm(input({challengeId:out.challengeId,otp:"99999999"===f.messages[0].code?"88888888":"99999999"}))).code,"CUTOVER_OTP_OR_RECEIPT_DENIED");
  assert.equal((await f.api.confirm(input({challengeId:out.challengeId,otp:f.messages[0].code}))).code,"CUTOVER_OTP_OR_RECEIPT_DENIED");
});
test("wrong CSRF and origin deny before trusted email or store use",async()=>{
  const f=fixture();
  assert.equal((await f.api.issue(input({csrf:"not-valid"}))).code,"CUTOVER_OWNER_NOT_VERIFIED");
  assert.equal((await f.api.issue(input({origin:"https://prod.example"}))).code,"CUTOVER_OWNER_NOT_VERIFIED");
  assert.equal(f.messages.length,0);
});
test("caller cannot forge action or alternate purpose",async()=>{
  const f=fixture();assert.equal((await f.api.issue(input({explicitAction:"REQUEST_DEV_ONLY_NOLOGIN_SCHEMA_BOOTSTRAP"}))).code,"CUTOVER_ACTION_INVALID");
  assert.equal(f.messages.length,0);
});
test("invalid bearer and cookie-style input cannot authenticate",async()=>{
  const f=fixture();assert.equal((await f.api.issue(input({token:"cookie=value"}))).code,"CUTOVER_OWNER_NOT_VERIFIED");
  assert.equal(f.messages.length,0);
});
test("revoked GitHub review denies issue with no email",async()=>{
  const f=fixture();f.revoke();
  assert.equal((await f.api.issue(input())).code,"CUTOVER_CURRENT_REVIEW_REQUIRED");
  assert.equal(f.messages.length,0);
});
test("revoked review between issue and confirm denies receipt",async()=>{
  const f=fixture();const out=await issued(f);f.revoke();
  const r=await f.api.confirm(input({challengeId:out.challengeId,otp:f.messages[0].code}));
  assert.equal(r.code,"CUTOVER_CURRENT_REVIEW_REQUIRED");noPrivilege(r);
});
test("Owner suspension between issue and confirm denies receipt",async()=>{
  const f=fixture();const out=await issued(f);f.setOwner({...baseOwner,status:"suspended"});
  assert.equal((await f.api.confirm(input({challengeId:out.challengeId,otp:f.messages[0].code}))).code,"CUTOVER_OWNER_NOT_VERIFIED");
});
test("Owner email switch cannot redeem initial challenge",async()=>{
  const f=fixture();const out=await issued(f);f.setOwner({...baseOwner,email:"other@example.test"});
  assert.equal((await f.api.confirm(input({challengeId:out.challengeId,otp:f.messages[0].code}))).code,"CUTOVER_OTP_OR_RECEIPT_DENIED");
});
test("stale Google proof is denied, even with Owner role",async()=>{
  const f=fixture();f.setOwner({...baseOwner,verifiedAtMs:NOW-500_000});
  assert.equal((await f.api.issue(input())).code,"CUTOVER_OWNER_NOT_VERIFIED");
});
test("wrong Owner or unlinked Google identity is denied",async()=>{
  const f=fixture();f.setOwner({...baseOwner,ownerLinked:false});
  assert.equal((await f.api.issue(input())).code,"CUTOVER_OWNER_NOT_VERIFIED");
  f.setOwner({...baseOwner,ownerId:28});
  assert.equal((await f.api.issue(input())).code,"CUTOVER_OWNER_NOT_VERIFIED");
});
test("SMTP failure invalidates stored challenge, no authorization",async()=>{
  const f=fixture({mailFails:true});const r=await f.api.issue(input());
  assert.equal(r.code,"CUTOVER_MAIL_UNAVAILABLE");
  assert.equal(f.rows.size,0);noPrivilege(r);
});
test("failed send marker invalidates, no authorization",async()=>{
  const f=fixture({markSentFails:true});const r=await f.api.issue(input());
  assert.equal(r.code,"CUTOVER_STORE_UNAVAILABLE");
  assert.equal(f.rows.size,0);noPrivilege(r);
});
test("store write failure denies without sending an email",async()=>{
  const f=fixture({storeUnavailable:true});const r=await f.api.issue(input());
  assert.equal(r.code,"CUTOVER_STORE_UNAVAILABLE");assert.equal(f.messages.length,0);
});
test("invalid receipt MAC cannot create intent",async()=>{
  const f=fixture({badMac:true});const out=await issued(f);
  const r=await f.api.confirm(input({challengeId:out.challengeId,otp:f.messages[0].code}));
  assert.equal(r.code,"CUTOVER_OTP_OR_RECEIPT_DENIED");noPrivilege(r);
});
test("altered readback refuses recorded intent",async()=>{
  const f=fixture({badReadback:true});const out=await issued(f);
  const r=await f.api.confirm(input({challengeId:out.challengeId,otp:f.messages[0].code}));
  assert.equal(r.code,"CUTOVER_RECEIPT_READBACK_DENIED");noPrivilege(r);
});
test("no runtime import, SMTP account, database migration or privilege switch",()=>{
  const dir=dirname(fileURLToPath(import.meta.url));
  const s=readFileSync(join(dir,"issue1947_phase0_cutover_intent.mjs"),"utf8");
  assert.doesNotMatch(s,/\bapp\.listen\s*\(|\bexecFile\s*\(|\bnew Pool\s*\(/);
  assert.doesNotMatch(s,/['"](?:node:fs|nodemailer|pg|express)['"]/);
  assert.match(s,/releaseAuthorized:false/);
  assert.match(s,/CUTOVER_PURPOSE/);
  assert.notEqual(CUTOVER_PURPOSE,"ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY");
  assert.notEqual(CUTOVER_PURPOSE,"CST_DEV_POLICY_B_BOOTSTRAP_SCHEMA_NOLOGIN_ONLY_V1");
});
