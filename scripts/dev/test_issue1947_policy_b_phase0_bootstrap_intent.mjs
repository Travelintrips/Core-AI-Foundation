import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import {
  createPolicyBPhase0BootstrapIntent,
  PHASE0_PROJECT,PHASE0_PURPOSE,PHASE0_SOURCE_SHA,
  PHASE0_MIGRATION_SHA256,PHASE0_HOST,PHASE0_EXPLICIT_ACTION
} from "./issue1947_policy_b_phase0_bootstrap_intent.mjs";

const key=Buffer.alloc(32,57).toString("base64url");
const TOKEN=["a".repeat(26),"b".repeat(37),"c".repeat(37)].join(".");
const TOKEN2=["x".repeat(26),"y".repeat(37),"z".repeat(37)].join(".");
const NOW=1796600000000;
const BASE_OWNER={
 identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
 ownerLinked:true,ownerId:27,role:"owner",accountType:"internal",
 status:"active",mustChangePassword:false,verifiedAtMs:NOW
};
const sha=s=>createHash("sha256").update(s).digest("hex");
const bad=(r,reason)=>{assert.equal(r.code,reason);assert.equal(r.bootstrapIntentRecorded,false);
 assert.equal(r.policyBOtpRecorded,false);assert.equal(r.policyBOwnerApprovalRecorded,false);
 assert.equal(r.canApplySchema,false);assert.equal(r.canEnableLogin,false);
 assert.equal(r.releaseAuthorized,false);assert.equal(r.workerDispatchAuthorized,false);
 assert.equal(r.prodAuthorized,false);};
function create(overrides={}){
 let now=NOW;
 const calls={auth:[],review:[],audit:[]};
 const p=createPolicyBPhase0BootstrapIntent({
  secretBase64url:key,
  clock:()=>now,
  verifyHubOwner:async(t)=>{calls.auth.push(t);return {...BASE_OWNER,verifiedAtMs:now};},
  verifyCurrentGithubReview:async(s)=>{calls.review.push(s);return true;},
  recordDurableIntent:async(payload,digest)=>{
   calls.audit.push({payload,digest});
   return {stored:true,exclusiveCreateSynced:true,purpose:PHASE0_PURPOSE,
     receiptId:randomUUID(),payloadSha256:digest};
  },
  ...overrides
 });
 return {p,calls,setTime:t=>{now=t}};
}
const issue=(p,bearerToken=TOKEN,origin=PHASE0_HOST)=>p.issue({bearerToken,origin});
const confirm=(p,c,bearerToken=TOKEN,extra={})=>p.confirm({
 bearerToken,origin:PHASE0_HOST,nonce:c.nonce,csrf:c.csrf,
 contextSha256:c.contextSha256,explicitAction:PHASE0_EXPLICIT_ACTION,
 ...extra
});

test("default configuration rejects empty or forged trusted ports",()=>{
 assert.throws(()=>createPolicyBPhase0BootstrapIntent(),/PHASE0_DISTINCT_SECRET_REQUIRED/);
 assert.throws(()=>createPolicyBPhase0BootstrapIntent({secretBase64url:key}),
 /PHASE0_TRUSTED_PORTS_REQUIRED/);
 assert.throws(()=>createPolicyBPhase0BootstrapIntent({secretBase64url:"a".repeat(43),
 verifyHubOwner:async()=>null,verifyCurrentGithubReview:async()=>true,
 recordDurableIntent:async()=>true}),/PHASE0_TRUSTED_PORTS_REQUIRED/);
});
test("all default authority flags are false",()=>{
 const {p}=create(),s=p.status();bad(s,"PHASE0_DEFAULT_OFF");assert.equal(s.challengeCount,0);
});
test("issue requires exact CST-DEV Origin",async()=>{
 const {p,calls}=create();bad(await issue(p,TOKEN,"https://prod.example.com"),
 "PHASE0_HOST_OR_CLOCK_DENIED");assert.deepEqual(calls.auth,[]);
});
test("client-supplied fake owner fields cannot substitute trusted verifier",async()=>{
 const {p}=create({verifyHubOwner:async()=>null});
 bad(await p.issue({bearerToken:TOKEN,origin:PHASE0_HOST,
   ownerId:27,role:"owner",approved:true}),"PHASE0_VERIFIED_OWNER_REQUIRED");
});
test("plain cookie or malformed JWT cannot be used as Google proof",async()=>{
 const {p,calls}=create();bad(await issue(p,"owner=true"),"PHASE0_VERIFIED_OWNER_REQUIRED");
 assert.equal(calls.auth.length,0);
});
test("Hub verifier must report signed Super Admin provenance, no boolean alone",async()=>{
 const {p}=create({verifyHubOwner:async()=>({...BASE_OWNER,
  identitySource:"unverified_request_json"})});
 bad(await issue(p),"PHASE0_VERIFIED_OWNER_REQUIRED");
});
test("Google Super Admin must map to one eligible internal active owner",async()=>{
 for(const update of [{role:"employee"},{accountType:"external"},{status:"suspended"},
  {mustChangePassword:true},{ownerId:0},{ownerLinked:false}]){
  const {p}=create({verifyHubOwner:async()=>({...BASE_OWNER,...update})});
  bad(await issue(p),"PHASE0_VERIFIED_OWNER_REQUIRED");
 }
});
test("Hub verified proof must be fresh, no past or future forged claims",async()=>{
 for(const time of [NOW-300001,NOW+30001]){
  const {p}=create({verifyHubOwner:async()=>({...BASE_OWNER,verifiedAtMs:time})});
  bad(await issue(p),"PHASE0_VERIFIED_OWNER_REQUIRED");
 }
});
test("current bot PR review is required before issuing challenge",async()=>{
 const {p,calls}=create({verifyCurrentGithubReview:async()=>false});
 bad(await issue(p),"PHASE0_CURRENT_REVIEW_REQUIRED");assert.equal(calls.audit.length,0);
});
test("review API errors do not bypass current-head verification",async()=>{
 const {p}=create({verifyCurrentGithubReview:async()=>{throw Error("GitHub denied")}});
 bad(await issue(p),"PHASE0_CURRENT_REVIEW_REQUIRED");
});
test("challenge binds only exact scope, source and migration digest",async()=>{
 const {p,calls}=create();
 const c=await issue(p);
 assert.equal(c.code,"PHASE0_CHALLENGE_ISSUED");
 assert.equal(c.purpose,PHASE0_PURPOSE);
 assert.equal(c.scope,"DEV_ONLY_NOLOGIN_SCHEMA");
 assert.match(c.nonce,/^[a-f0-9]{48}$/);
 assert.match(c.csrf,/^[a-f0-9]{64}$/);
 assert.match(c.contextSha256,/^[a-f0-9]{64}$/);
 assert.equal(c.canApplySchema,false);assert.equal(c.bootstrapIntentRecorded,false);
 assert.deepEqual(calls.review[0],{
  project:PHASE0_PROJECT,sourceSha:PHASE0_SOURCE_SHA,
  migrationSha256:PHASE0_MIGRATION_SHA256,purpose:PHASE0_PURPOSE
 });
});
test("confirm with synthetic trusted Owner and exclusive-sync audit remains infra-intent only",async()=>{
 const {p,calls}=create();const c=await issue(p);
 const r=await confirm(p,c);assert.equal(r.code,"PHASE0_AUTHENTICATED_INTENT_RECORDED");
 assert.equal(r.ownerAuthenticated,true);assert.equal(r.bootstrapIntentRecorded,true);
 assert.equal(r.canApplySchema,false);assert.equal(r.canEnableLogin,false);
 assert.equal(r.policyBOwnerApprovalRecorded,false);assert.equal(r.policyBOtpRecorded,false);
 assert.equal(r.prodAuthorized,false);assert.equal(r.releaseAuthorized,false);
 assert.equal(calls.audit.length,1);assert.equal(calls.audit[0].payload.roleState,"NOLOGIN");
 assert.equal(calls.audit[0].payload.purpose,PHASE0_PURPOSE);
 assert.equal(calls.audit[0].payload.action,PHASE0_EXPLICIT_ACTION);
 assert.equal(calls.audit[0].payload.ownerId,27);
 assert.equal(calls.audit[0].payload.sessionHash.length,64);
 assert.ok(!JSON.stringify(calls.audit[0]).includes(TOKEN));
});
test("normal OTP policy decision string is NOT bootstrap authorization",async()=>{
 const {p}=create();const c=await issue(p);
 bad(await confirm(p,c,TOKEN,{explicitAction:"ACCEPT_REDUCED_REVIEWER_PROVENANCE"}),
 "PHASE0_EXPIRED_REPLAY_OR_CONTEXT");
});
test("wrong CSRF consumes challenge; replay cannot restore it",async()=>{
 const {p,calls}=create();const c=await issue(p);
 bad(await confirm(p,c,TOKEN,{csrf:"f".repeat(64)}),
 "PHASE0_EXPIRED_REPLAY_OR_CONTEXT");
 bad(await confirm(p,c),"PHASE0_EXPIRED_REPLAY_OR_CONTEXT");
 assert.equal(calls.audit.length,0);
});
test("wrong context digest consumes challenge without audit",async()=>{
 const {p,calls}=create();const c=await issue(p);
 bad(await confirm(p,c,TOKEN,{contextSha256:"0".repeat(64)}),
 "PHASE0_EXPIRED_REPLAY_OR_CONTEXT");
 assert.equal(calls.audit.length,0);
});
test("different bearer with same Owner cannot consume original challenge",async()=>{
 const {p,calls}=create();const c=await issue(p);
 bad(await confirm(p,c,TOKEN2),"PHASE0_OWNER_SESSION_NOT_CURRENT");
 assert.equal(calls.audit.length,0);
});
test("Owner loses active role before confirm: denied",async()=>{
 let active=true;
 const {p,calls}=create({verifyHubOwner:async()=>({...BASE_OWNER,status:active?"active":"suspended"})});
 const c=await issue(p);active=false;
 bad(await confirm(p,c),"PHASE0_OWNER_SESSION_NOT_CURRENT");
 assert.equal(calls.audit.length,0);
});
test("GitHub source review revoked after issue: denied and not replayable",async()=>{
 let reviewed=true;
 const {p,calls}=create({verifyCurrentGithubReview:async()=>reviewed});
 const c=await issue(p);reviewed=false;
 bad(await confirm(p,c),"PHASE0_REVIEW_REVOKED");
 bad(await confirm(p,c),"PHASE0_EXPIRED_REPLAY_OR_CONTEXT");
 assert.equal(calls.audit.length,0);
});
test("expiry follows server clock, not client supplied time",async()=>{
 const {p,calls,setTime}=create();const c=await issue(p);
 setTime(NOW+120000);
 bad(await confirm(p,c),"PHASE0_EXPIRED_REPLAY_OR_CONTEXT");
 assert.equal(calls.audit.length,0);
});
test("second issue replaces first pending nonce for the same Owner",async()=>{
 const {p,calls}=create();const a=await issue(p);const b=await issue(p);
 assert.notEqual(a.nonce,b.nonce);
 bad(await confirm(p,a),"PHASE0_EXPIRED_REPLAY_OR_CONTEXT");
 assert.equal((await confirm(p,b)).code,"PHASE0_AUTHENTICATED_INTENT_RECORDED");
 assert.equal(calls.audit.length,1);
});
test("simultaneous confirms have only one successful audit",async()=>{
 const {p,calls}=create();const c=await issue(p);
 const pair=await Promise.all([confirm(p,c),confirm(p,c)]);
 assert.equal(pair.filter(r=>r.code==="PHASE0_AUTHENTICATED_INTENT_RECORDED").length,1);
 assert.equal(pair.filter(r=>r.code==="PHASE0_EXPIRED_REPLAY_OR_CONTEXT").length,1);
 assert.equal(calls.audit.length,1);
});
test("storage error refuses recorded authority, no replay",async()=>{
 const {p}=create({recordDurableIntent:async()=>{throw Error("IO denied")}});
 const c=await issue(p);bad(await confirm(p,c),"PHASE0_DURABLE_AUDIT_UNAVAILABLE");
 bad(await confirm(p,c),"PHASE0_EXPIRED_REPLAY_OR_CONTEXT");
});
test("faked or mismatched audit metadata cannot claim persisted intent",async()=>{
 for(const answer of [null,{stored:false},
  {stored:true,exclusiveCreateSynced:false,purpose:PHASE0_PURPOSE},
  {stored:true,exclusiveCreateSynced:true,purpose:"POLICY_B_DECISION",receiptId:randomUUID(),
   payloadSha256:"f".repeat(64)},
  {stored:true,exclusiveCreateSynced:true,purpose:PHASE0_PURPOSE,receiptId:randomUUID(),
   payloadSha256:"f".repeat(64)}]){
  const {p}=create({recordDurableIntent:async()=>answer});
  const c=await issue(p);bad(await confirm(p,c),"PHASE0_DURABLE_AUDIT_UNVERIFIED");
 }
});
test("no persistence, SQL execution, email or dispatcher is built into this core",async()=>{
 const {p}=create();const summary=p.status();
 bad(summary,"PHASE0_DEFAULT_OFF");
 assert.equal(typeof p.applyMigration,"undefined");
 assert.equal(typeof p.enableLogin,"undefined");
 assert.equal(typeof p.sendOtp,"undefined");
 assert.equal(typeof p.dispatchWorker,"undefined");
});
