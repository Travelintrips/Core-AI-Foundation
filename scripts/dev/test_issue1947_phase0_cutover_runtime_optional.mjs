/**
 * Local-only tests for the opt-in Phase-0 cutover runtime composition.
 * No Google API, SMTP, GitHub network, database, or real HTTP listener.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {execFileSync} from "node:child_process";
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,writeFileSync,rmSync} from "node:fs";
import {createPhase0CutoverPrivateStore} from "./issue1947_phase0_cutover_private_store.mjs";
import {join,dirname,resolve} from "node:path";
import {tmpdir} from "node:os";
import {pathToFileURL,fileURLToPath} from "node:url";
const root=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const api=join(root,"artifacts","api-server");
const require=createRequire(join(api,"package.json"));
const ts=require("typescript");
const temp=mkdtempSync(join(tmpdir(),"issue1947-cutover-optional-"));
const rel="src/services/engineeringPhase0CutoverOptional.ts";
const source=join(api,rel);
let prepare;
try {
  const transpiled=ts.transpileModule(readFileSync(source,"utf8"),{
    fileName:source,reportDiagnostics:true,compilerOptions:{
      target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,esModuleInterop:true}
  });
  assert.equal(transpiled.diagnostics.some(x=>x.category===ts.DiagnosticCategory.Error),false);
  const dest=join(temp,"engineeringPhase0CutoverOptional.js");
  writeFileSync(join(temp,"package.json"),'{"type":"module"}');
  writeFileSync(dest,transpiled.outputText);
  writeFileSync(join(temp,"engineeringPhase0CutoverExistingPorts.js"),
    'export const createPhase0CutoverExistingPorts = x => {'+
    'globalThis.__cutoverPortInput=x;return {'+
    'verifyHubOwner:async()=>null,verifyCurrentGithubReview:async()=>true,'+
    'sendOtp:async()=>({ok:true})}};');
  writeFileSync(join(temp,"engineeringPhase0CutoverHttpCandidate.js"),
    'export const createPhase0CutoverHttpCandidate = x => {'+
    'globalThis.__cutoverRouteInput=x;return (req,res,next)=>next()};');
  // Relocated test-only route import; the source keeps its normal path.
  const text=readFileSync(dest,"utf8").replace(
    'from "../routes/engineeringPhase0CutoverHttpCandidate.js"',
    'from "./engineeringPhase0CutoverHttpCandidate.js"');
  writeFileSync(dest,text);
  prepare=(await import(pathToFileURL(dest).href)).
    preparePhase0CutoverRouterOnExistingOtpPool;
}catch(e){rmSync(temp,{recursive:true,force:true});throw e}
test.after(()=>rmSync(temp,{recursive:true,force:true}));
const secret=n=>Buffer.alloc(32,n).toString("base64url");
function sourceFixture(){
  const dir=mkdtempSync(join(temp,"repo-"));
  execFileSync("git",["init","-q"],{cwd:dir});
  writeFileSync(join(dir,"README.txt"),"isolated\n");
  execFileSync("git",["add","README.txt"],{cwd:dir});
  execFileSync("git",["-c","user.email=qa@example.test","-c","user.name=QA",
    "commit","-qm","fixture"],{cwd:dir});
  return {dir,sha:execFileSync("git",["rev-parse","HEAD"],{
    cwd:dir,encoding:"utf8"}).trim()};
}
const digest="a".repeat(64);
function valid(f,update={}){
  return {
    APP_ENV:"development",NODE_ENV:"test",
    ENGINEERING_OWNER_OTP_PROJECT:"xssrfshdrtdfupgqwfdw",
    ENGINEERING_OWNER_OTP_ENABLED:"true",
    ENGINEERING_OWNER_OTP_STANDALONE_ENABLED:"true",
    ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID:"27",
    CST_PHASE0_CUTOVER_ENABLED:"true",
    CST_PHASE0_ENABLED:"true",
    CST_PHASE0_SOURCE_HEAD_READY:"true",
    CST_PHASE0_PROJECT:"xssrfshdrtdfupgqwfdw",
    CST_PHASE0_OWNER_ID:"27",
    CST_PHASE0_CUTOVER_TARGET_SOURCE_SHA:
      "d1c294bc29984f4fdfb99ea45240514e5bd785e6",
    CST_PHASE0_INTENT_KEY:secret(2),
    CST_PHASE0_AUDIT_KEY:secret(3),
    CST_PHASE0_CUTOVER_INTENT_KEY:secret(4),
    ENGINEERING_OWNER_OTP_PEPPER:secret(5),
    CST_PHASE0_SOURCE_ROOT:f.dir,
    CST_PHASE0_REVIEWED_HEAD_SHA:f.sha,
    CST_PHASE0_BUILT_SOURCE_SHA:f.sha,
    CST_PHASE0_GITHUB_PR:"1972",
    CST_PHASE0_GITHUB_TOKEN_READONLY:"r".repeat(60),
    CST_PHASE0_CUTOVER_BUNDLE_DIR:join(f.dir,"bundle"),
    CST_PHASE0_CUTOVER_BUNDLE_DIGEST_SHA256:digest,
    CST_PHASE0_CUTOVER_RECEIPT_DIRECTORY:join(f.dir,"audits"),
    CST_PHASE0_CUTOVER_OWNER_EMAIL:"owner@example.test",
    ...update
  };
}
function sourceModules(f,flags={}){
  const calls=[];
  const expected={
    "issue1947_phase0_cutover_intent.mjs":{
      CUTOVER_PURPOSE:"CST_DEV_ISSUE1947_PHASE0_RUNTIME_CUTOVER_V1",
      CUTOVER_SOURCE_SHA:"d1c294bc29984f4fdfb99ea45240514e5bd785e6",
      createPhase0CutoverIntent:opts=>{calls.push("core");return {
        issue:async()=>({code:"CUTOVER_DEFAULT_OFF"}),
        confirm:async()=>({code:"CUTOVER_DEFAULT_OFF"})
      }}
    },
    "issue1947_phase0_cutover_private_store.mjs":{
      createPhase0CutoverPrivateStore:async args=>{
        calls.push("store");
        assert.equal(args.secretBase64url,secret(3));
        assert.equal(args.receiptSecretBase64url,secret(4));
        return flags.realStore?
          createPhase0CutoverPrivateStore(args):
          {issue(){},invalidate(){},receiptReadback(){}};
      }
    },
    "issue1947_phase0_cutover_bundle_attestation.mjs":{
      verifyPhase0CutoverBundle:arg=>{
        calls.push("manifest");
        assert.equal(arg.reviewedSourceSha,f.sha);
        if(flags.manifestDenied)return {verified:false};
        return {verified:true,sourceSha:f.sha,
          digestSha256:digest,fileCount:9,releaseAuthorized:false};
      }
    },
    "issue1947_policy_b_phase0_github_current_source.mjs":{
      createPhase0CurrentGithubReview:cfg=>{
        calls.push("review-config");
        assert.equal(cfg.reviewedHeadSha,f.sha);
        return {verifyCurrentGithubReview:async()=>{
          calls.push("review-checked");return flags.reviewDenied!==true
        }}
      }
    },
    "issue1947_policy_b_phase0_bootstrap_intent.mjs":{
      PHASE0_PROJECT:"xssrfshdrtdfupgqwfdw",
      PHASE0_SOURCE_SHA:"1e1a7f74afcb9702b4add51ecc8a48703d48d19a",
      PHASE0_MIGRATION_SHA256:
        "89492a1d75ebde54d278d721a429fbb9ab798c7eed69700edc386c057f18c5a5",
      PHASE0_PURPOSE:"CST_DEV_POLICY_B_BOOTSTRAP_SCHEMA_NOLOGIN_ONLY_V1"
    }
  };
  return {calls,loader:async name=>{
    calls.push("load:"+name);
    if(!Object.hasOwn(expected,name))throw Error("INVALID_MODULE");
    return expected[name];
  }};
}
const pool={options:{max:1},query:async()=>({rows:[]})};
const delivery=async()=>({ok:true});
const input=(f,env,m)=>({legacyOwnerPool:pool,expectedOwnerId:27,
  existingDelivery:delivery,env:env??valid(f),moduleLoader:m?.loader});
const denied=/CUTOVER_OPTIONAL_RUNTIME_NOT_AUTHORIZED/;
test("default OFF is inert with no trusted dependencies",async()=>{
  assert.equal(await prepare({env:{},legacyOwnerPool:null,expectedOwnerId:0}),null);
});
test("flag alone cannot enable candidate or load any module",async()=>{
  const f=sourceFixture(),m=sourceModules(f);
  await assert.rejects(prepare(input(f,{CST_PHASE0_CUTOVER_ENABLED:"true"},m)),denied);
  assert.equal(m.calls.length,0);
});
test("production runtime and shared writer pool are denied",async()=>{
  const f=sourceFixture(),m=sourceModules(f);
  await assert.rejects(prepare(input(f,valid(f,{NODE_ENV:"production"}),m)),denied);
  await assert.rejects(prepare({...input(f,valid(f),m),
    legacyOwnerPool:{options:{max:10},query:async()=>({})}}),denied);
  assert.equal(m.calls.length,0);
});
test("storage and intent HMAC keys must be complete and separated",async()=>{
  const f=sourceFixture(),m=sourceModules(f);
  for(const overrides of [
    {CST_PHASE0_AUDIT_KEY:""},
    {CST_PHASE0_AUDIT_KEY:secret(4)},
    {CST_PHASE0_AUDIT_KEY:secret(2)},
    {CST_PHASE0_AUDIT_KEY:secret(5)}
  ]){
    await assert.rejects(prepare(input(f,valid(f,overrides),m)),denied);
  }
  assert.equal(m.calls.length,0);
});
test("cutover key must be distinct from legacy and bootstrap keys",async()=>{
  const f=sourceFixture(),m=sourceModules(f);
  await assert.rejects(prepare(input(f,valid(f,{
    CST_PHASE0_CUTOVER_INTENT_KEY:secret(2)
  }),m)),denied);
  assert.equal(m.calls.length,0);
});
test("missing and dirty source Git SHA deny before all modules",async()=>{
  const f=sourceFixture(),m=sourceModules(f);
  await assert.rejects(prepare(input(f,valid(f,{
    CST_PHASE0_REVIEWED_HEAD_SHA:"0".repeat(40)
  }),m)),denied);
  writeFileSync(join(f.dir,"README.txt"),"dirty");
  await assert.rejects(prepare(input(f,valid(f),m)),denied);
  assert.equal(m.calls.length,0);
});
test("runtime cannot inject test module loader outside NODE_ENV=test",async()=>{
  const f=sourceFixture(),m=sourceModules(f);
  await assert.rejects(prepare(input(f,valid(f,{NODE_ENV:"development"}),m)),denied);
  assert.equal(m.calls.length,0);
});
test("review revoked blocks before reading any bundle or creating store",async()=>{
  const f=sourceFixture(),m=sourceModules(f,{reviewDenied:true});
  await assert.rejects(prepare(input(f,valid(f),m)),denied);
  assert.ok(m.calls.includes("review-checked"));
  assert.ok(!m.calls.includes("store"));
  assert.ok(!m.calls.includes("manifest"));
});
test("wrong bundle rejects before any private receipt creation",async()=>{
  const f=sourceFixture(),m=sourceModules(f,{manifestDenied:true});
  await assert.rejects(prepare(input(f,valid(f),m)),denied);
  assert.ok(m.calls.includes("manifest"));assert.ok(!m.calls.includes("store"));
});
test("source+GitHub+bundle review composes only existing shared pool",async()=>{
  const f=sourceFixture(),m=sourceModules(f);
  globalThis.__cutoverPortInput=null;globalThis.__cutoverRouteInput=null;
  const r=await prepare(input(f,valid(f),m));
  assert.equal(typeof r,"function");
  assert.equal(globalThis.__cutoverPortInput.restrictedLegacyOwnerPool,pool);
  assert.equal(globalThis.__cutoverPortInput.existingDelivery,delivery);
  assert.equal(globalThis.__cutoverPortInput.expectedOwnerId,27);
  assert.equal(globalThis.__cutoverPortInput.reviewedBuildDigestSha256,digest);
  assert.equal(globalThis.__cutoverRouteInput.enabled,true);
  assert.ok(m.calls.includes("core"));assert.ok(m.calls.includes("store"));
  assert.equal(m.calls.filter(x=>x==="review-checked").length,1);
});
test("real durable receipt store opens with distinct existing HMAC keys",async()=>{
  const f=sourceFixture(),m=sourceModules(f,{realStore:true});
  // The real store requires a private 0700 directory on POSIX;
  // a default mkdir mode (0755 under common Linux umask) must fail closed.
  mkdirSync(join(f.dir,"audits"),{mode:0o700});
  const r=await prepare(input(f,valid(f),m));
  assert.equal(typeof r,"function");
  assert.ok(m.calls.includes("store"));
  // Constructor is verified, but has no challenge, mail or receipt side effects.
  assert.deepEqual(readdirSync(join(f.dir,"audits")),[]);
});
test("source runtime only wires cutover when explicit flag is true",()=>{
  const runtime=readFileSync(join(api,"src",
    "engineering-owner-otp-phase0-candidate-runtime.ts"),"utf8");
  assert.match(runtime,/CST_PHASE0_CUTOVER_ENABLED/);
  assert.match(runtime,/existingDelivery:delivery/);
  assert.match(runtime,/combined.use\("\/cutover",cutover\)/);
  assert.match(runtime,/return bootstrap/);
  assert.ok(!runtime.includes("new PostgresPool"));
  assert.equal((runtime.match(/createEngineeringOwnerOtpHttpRouter\(/g)||[]).length,1);
  assert.equal((runtime.match(/createEngineeringOwnerOtpStandaloneDelivery\(/g)||[]).length,1);
});
