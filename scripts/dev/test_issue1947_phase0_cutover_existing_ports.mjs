/**
 * Local-only integration of the existing Hub Owner port + the existing SMTP
 * delivery callback into the Phase-0 cutover intent. No actual network/OTP.
 * Synthetic stubs stand in for the real ports; real Hub port has its own tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {randomBytes} from "node:crypto";
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from "node:fs";
import {mkdtemp,rm} from "node:fs/promises";
import {resolve,dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath,pathToFileURL} from "node:url";
import {createPhase0CutoverIntent,CUTOVER_ACTION,CUTOVER_ORIGIN} from
  "./issue1947_phase0_cutover_intent.mjs";
import {createPhase0CutoverPrivateStore} from
  "./issue1947_phase0_cutover_private_store.mjs";
const repo=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const api=join(repo,"artifacts","api-server");
const req=createRequire(join(api,"package.json"));
const ts=req("typescript");
const file=join(api,"src","services","engineeringPhase0CutoverExistingPorts.ts");
const tmp=mkdtempSync(join(tmpdir(),"issue1947-cutover-ports-"));
const expectedOwnerId=27;
const jwt="a".repeat(45)+"."+"b".repeat(45)+"."+"c".repeat(45);
const digest="a".repeat(64);
let boundPool=null,boundId=0,ownerEmail="owner@example.test";
let sent=[],hubCalled=0,ownerRead=0;
try{
  const transpiled=ts.transpileModule(readFileSync(file,"utf8"),{
    fileName:file,reportDiagnostics:true,
    compilerOptions:{target:ts.ScriptTarget.ES2022,
      module:ts.ModuleKind.ESNext,esModuleInterop:true}
  });
  if(transpiled.diagnostics.some(d=>d.category===ts.DiagnosticCategory.Error))
    throw Error("CUTOVER_EXISTING_PORT_TS_TRANSPILATION_FAILED");
  writeFileSync(join(tmp,"package.json"),'{"type":"module"}');
  writeFileSync(join(tmp,"engineeringPhase0CutoverExistingPorts.js"),transpiled.outputText);
  writeFileSync(join(tmp,"engineeringStage2PolicyBPhase0TrustedOwner.js"),
    `export function createPhase0LiveExistingOwnerVerifier({restrictedLegacyOwnerPool,expectedOwnerId}){
      globalThis.__cutoverBindings=(globalThis.__cutoverBindings??[]);
      globalThis.__cutoverBindings.push({restrictedLegacyOwnerPool,expectedOwnerId});
      return {verifyHubOwner:async bearer=>{
        globalThis.__cutoverHubCalled=(globalThis.__cutoverHubCalled??0)+1;
        if(!bearer.includes("."))return null;
        return {identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
          ownerLinked:true,ownerId:expectedOwnerId,role:"owner",
          accountType:"internal",status:"active",
          mustChangePassword:false,verifiedAtMs:Date.now()};
      }};
    }`);
  writeFileSync(join(tmp,"engineeringOwnerOtpScopedOwnerRead.js"),
    `export async function loadScopedOtpOwner(pool,{id}){
      globalThis.__cutoverReadBindings=(globalThis.__cutoverReadBindings??[]);
      globalThis.__cutoverReadBindings.push({pool,id});
      return globalThis.__cutoverOwnerRow??{
        id,email:"owner@example.test",role:"owner",accountType:"internal",
        status:"active",mustChangePassword:false};
    }`);
}catch(e){rmSync(tmp,{recursive:true,force:true});throw e}
test.after(()=>{rmSync(tmp,{recursive:true,force:true});});
const {createPhase0CutoverExistingPorts}=await import(
  pathToFileURL(join(tmp,"engineeringPhase0CutoverExistingPorts.js")).href);
const env=()=>({
  APP_ENV:"development",NODE_ENV:"test",
  CST_PHASE0_CUTOVER_ENABLED:"true",
  CST_PHASE0_PROJECT:"xssrfshdrtdfupgqwfdw",
  CST_PHASE0_CUTOVER_TARGET_SOURCE_SHA:"d1c294bc29984f4fdfb99ea45240514e5bd785e6"
});
const scope=()=>({
  purpose:"CST_DEV_ISSUE1947_PHASE0_RUNTIME_CUTOVER_V1",
  action:CUTOVER_ACTION,project:"xssrfshdrtdfupgqwfdw",
  sourceSha:"d1c294bc29984f4fdfb99ea45240514e5bd785e6",
  buildDigestSha256:digest
});
const pool={options:{max:1},query:async()=>({rows:[]})};
function fixture(o={}){
  const result=createPhase0CutoverExistingPorts({
    enabled:true,expectedOwnerId,pinnedOwnerEmail:"owner@example.test",
    reviewedBuildDigestSha256:digest,restrictedLegacyOwnerPool:pool,
    existingDelivery:async message=>{sent.push(message);return {ok:true}},
    verifyCurrentGithubReview:async()=>true,env:env(),...o
  });
  return result;
}
test("OFF returns null, no Owner session or SMTP effect",()=>{
  sent=[];const r=createPhase0CutoverExistingPorts({enabled:false});
  assert.equal(r,null);assert.equal(sent.length,0);
});
test("production and missing per-purpose flag deny construction",()=>{
  assert.throws(()=>fixture({env:{...env(),NODE_ENV:"production"}}),/CUTOVER_TRUST_BOUNDARY_DENIED/);
  assert.throws(()=>fixture({env:{...env(),CST_PHASE0_CUTOVER_ENABLED:"false"}}),/CUTOVER_TRUST_BOUNDARY_DENIED/);
});
test("stale source pin denies configuration",()=>{
  assert.throws(()=>fixture({env:{...env(),CST_PHASE0_CUTOVER_TARGET_SOURCE_SHA:"0".repeat(40)}}),/CUTOVER_TRUST_BOUNDARY_DENIED/);
});
test("a second Owner pool or broad writer pool is refused",()=>{
  assert.throws(()=>fixture({restrictedLegacyOwnerPool:{options:{max:2},query:async()=>null}}),/CUTOVER_TRUST_BOUNDARY_DENIED/);
  assert.throws(()=>fixture({restrictedLegacyOwnerPool:{options:{max:1}}}),/CUTOVER_TRUST_BOUNDARY_DENIED/);
});
test("same restricted Pool is passed to existing trusted Google verifier",()=>{
  globalThis.__cutoverBindings=[];fixture();
  assert.deepEqual(globalThis.__cutoverBindings,[{restrictedLegacyOwnerPool:pool,expectedOwnerId}]);
});
test("Hub bearer verification then re-reads Owner on SAME pool",async()=>{
  globalThis.__cutoverOwnerRow=null;globalThis.__cutoverReadBindings=[];
  const r=fixture();const owner=await r.verifyHubOwner(jwt);
  assert.equal(owner?.ownerId,27);assert.equal(owner?.email,"owner@example.test");
  assert.equal(globalThis.__cutoverReadBindings[0].pool,pool);
  assert.equal(globalThis.__cutoverReadBindings[0].id,27);
});
test("Owner status mismatch blocks all cutover issue operations",async()=>{
  globalThis.__cutoverOwnerRow={id:27,email:"owner@example.test",
    role:"owner",accountType:"internal",status:"suspended",mustChangePassword:false};
  try{assert.equal(await fixture().verifyHubOwner(jwt),null)}
  finally{globalThis.__cutoverOwnerRow=null}
});
test("Owner email switch is denied after server read",async()=>{
  globalThis.__cutoverOwnerRow={id:27,email:"switched@example.test",
    role:"owner",accountType:"internal",status:"active",mustChangePassword:false};
  try{assert.equal(await fixture().verifyHubOwner(jwt),null)}
  finally{globalThis.__cutoverOwnerRow=null}
});
test("email delivery refuses wrong purpose/recipient/digest/code without SMTP call",async()=>{
  sent=[];const r=fixture();
  assert.equal((await r.sendOtp("other@example.test","12345678",scope())).ok,false);
  assert.equal((await r.sendOtp("owner@example.test","12345678",{...scope(),purpose:"LEGACY_OTP"})).ok,false);
  assert.equal((await r.sendOtp("owner@example.test","12345678",{...scope(),buildDigestSha256:"0".repeat(64)})).ok,false);
  assert.equal((await r.sendOtp("owner@example.test","1234",scope())).ok,false);
  assert.equal(sent.length,0);
});
test("purpose-bound OTP uses existing sender with no new SMTP account",async()=>{
  sent=[];const r=fixture();
  const result=await r.sendOtp("owner@example.test","01234567",scope());
  assert.equal(result.ok,true);assert.equal(sent.length,1);
  assert.match(sent[0].subject,/Phase-0/);
  assert.match(sent[0].text,/CST_DEV_ISSUE1947_PHASE0_RUNTIME_CUTOVER_V1/);
  assert.doesNotMatch(sent[0].text,/ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY/);
});
test("mail errors fail closed",async()=>{
  const r=fixture({existingDelivery:async()=>{throw Error("SMTP_SECRET_LEAK")}})
  assert.deepEqual(await r.sendOtp("owner@example.test","12345678",scope()),{ok:false});
});
test("re-review must match exact source + bundle digest",async()=>{
  const r=fixture();
  assert.equal(await r.verifyCurrentGithubReview(scope()),true);
  assert.equal(await r.verifyCurrentGithubReview({...scope(),sourceSha:"0".repeat(40)}),false);
  assert.equal(await r.verifyCurrentGithubReview({...scope(),project:"prod"}),false);
});
test("actual cutover core accepts existing ports and creates ONLY local receipt",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"issue1947-port-e2e-"));
  try{
    const auditSecret=randomBytes(32).toString("base64url");
    const secret=randomBytes(32).toString("base64url");
    const disk=await createPhase0CutoverPrivateStore({
      directory:dir,secretBase64url:auditSecret,
      receiptSecretBase64url:secret});
    let code="";
    const trusted=fixture({existingDelivery:async msg=>{
      code=msg.text.match(/: ([0-9]{8})/)?.[1]??"";return {ok:true}
    }});
    const core=createPhase0CutoverIntent({
      enabled:true,secretBase64url:secret,expectedOwnerId:27,
      buildDigestSha256:digest,verifyHubOwner:trusted.verifyHubOwner,
      verifyCurrentGithubReview:trusted.verifyCurrentGithubReview,
      sendOtp:trusted.sendOtp,store:disk
    });
    const args={token:jwt,origin:CUTOVER_ORIGIN,
      csrf:(await import("node:crypto")).createHash("sha256")
        .update("CST_DEV_PHASE0_CUTOVER_CSRF_V1:"+jwt).digest("hex"),
      explicitAction:CUTOVER_ACTION};
    const issue=await core.issue(args);
    assert.equal(issue.code,"CUTOVER_OTP_SENT");
    assert.match(code,/^[0-9]{8}$/);
    const confirmed=await core.confirm({...args,challengeId:issue.challengeId,otp:code});
    assert.equal(confirmed.code,"CUTOVER_INTENT_RECORDED");
    assert.equal(confirmed.cutoverIntentRecorded,true);
    assert.equal(confirmed.releaseAuthorized,false);
    assert.equal(confirmed.devRuntimeActivated,false);
  }finally{await rm(dir,{recursive:true,force:true})}
});
