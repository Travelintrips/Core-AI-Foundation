/**
 * LOCAL FIRST: actual Phase0 optional TypeScript runtime composition isolated
 * from active legacy Owner OTP process. No live Google, DB, email, GitHub.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {execFileSync} from "node:child_process";
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {join,dirname,resolve} from "node:path";
import {pathToFileURL,fileURLToPath} from "node:url";
import {
 createPhase0CurrentGithubReview,PHASE0_REVIEW_REQUIRED_FILES
} from "./issue1947_policy_b_phase0_github_current_source.mjs";

const root=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const api=join(root,"artifacts","api-server");
const require=createRequire(join(api,"package.json"));
const ts=require("typescript");
const express=require("express");
const supertest=require("supertest");
const temp=mkdtempSync(join(api,".issue1947-phase0-legacy-optin-"));
const files=[
 "src/services/engineeringOwnerSession.ts",
 "src/services/cstHubGpt02OwnerIdentityVerifier.ts",
 "src/services/engineeringOwnerOtpScopedOwnerRead.ts",
 "src/services/engineeringStage2PolicyBPhase0TrustedOwner.ts",
 "src/routes/engineeringStage2PolicyBPhase0Http.ts",
 "src/services/engineeringOwnerOtpPhase0Optional.ts"
];
let ready;
try {
 for(const rel of files){
  const source=join(api,rel);
  const out=ts.transpileModule(readFileSync(source,"utf8"),{
   fileName:source,reportDiagnostics:true,
   compilerOptions:{target:ts.ScriptTarget.ES2022,
     module:ts.ModuleKind.ESNext,esModuleInterop:true}
  });
  if(out.diagnostics?.some(d=>d.category===ts.DiagnosticCategory.Error))
   throw Error("PHASE0_OPTIONAL_TS_EMIT_FAILED_"+rel);
  const emitted=join(temp,rel.replace(/\.ts$/,".js"));
  mkdirSync(dirname(emitted),{recursive:true});
  writeFileSync(emitted,out.outputText);
 }
 ready=(await import(pathToFileURL(join(temp,
  "src/services/engineeringOwnerOtpPhase0Optional.js")).href))
  .preparePhase0RouterOnExistingOwnerOtpPool;
}catch(err){rmSync(temp,{recursive:true,force:true});throw err;}
test.after(()=>rmSync(temp,{recursive:true,force:true}));

function repoFixture(){
 const dir=mkdtempSync(join(temp,"fixture-git-"));
 execFileSync("git",["init","-q"],{cwd:dir});
 writeFileSync(join(dir,"README.txt"),"offline gated sandbox\n");
 execFileSync("git",["add","README.txt"],{cwd:dir});
 execFileSync("git",["-c","user.email=qa@example.test",
  "-c","user.name=QA","commit","-qm","fixture"],{cwd:dir});
 const sha=execFileSync("git",["rev-parse","HEAD"],{
   cwd:dir,encoding:"utf8"}).trim();
 assert.match(sha,/^[a-f0-9]{40}$/);
 return {dir,sha};
}
const secret=n=>Buffer.alloc(32,n).toString("base64url");
function conf(sha,dir){
 return {
  CST_PHASE0_ENABLED:"true",APP_ENV:"development",NODE_ENV:"test",
  CST_PHASE0_PROJECT:"xssrfshdrtdfupgqwfdw",
  ENGINEERING_OWNER_OTP_PROJECT:"xssrfshdrtdfupgqwfdw",
  ENGINEERING_OWNER_OTP_ENABLED:"true",
  ENGINEERING_OWNER_OTP_STANDALONE_ENABLED:"true",
  ENGINEERING_OWNER_OTP_BIND_HOST:"127.0.0.1",
  CST_PHASE0_SOURCE_HEAD_READY:"true",
  CST_PHASE0_OWNER_ID:"27",
  ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID:"27",
  CST_PHASE0_INTENT_KEY:secret(71),CST_PHASE0_AUDIT_KEY:secret(72),
  ENGINEERING_OWNER_OTP_PEPPER:secret(73),
  CST_PHASE0_SOURCE_ROOT:dir,
  CST_PHASE0_REVIEWED_HEAD_SHA:sha,
  CST_PHASE0_BUILT_SOURCE_SHA:sha,
  CST_PHASE0_GITHUB_PR:"1964",
  CST_PHASE0_GITHUB_TOKEN_READONLY:"r".repeat(60),
  CST_PHASE0_AUDIT_DIRECTORY:join(dir,"missing-audit-used-only-by-fixture"),
 };
}
function fixtures({reviewApproved=true}={}){
 const f=repoFixture(),calls=[],pool={
  options:{max:1},query:async()=>({rows:[]})
 };
 const loader=async name=>{
  calls.push("module:"+name);
  if(name==="issue1947_policy_b_phase0_bootstrap_intent.mjs")
    return {
      PHASE0_PROJECT:"xssrfshdrtdfupgqwfdw",
      PHASE0_SOURCE_SHA:"1e1a7f74afcb9702b4add51ecc8a48703d48d19a",
      PHASE0_MIGRATION_SHA256:"89492a1d75ebde54d278d721a429fbb9ab798c7eed69700edc386c057f18c5a5",
      PHASE0_PURPOSE:"CST_DEV_POLICY_B_BOOTSTRAP_SCHEMA_NOLOGIN_ONLY_V1"
    };
  if(name==="issue1947_policy_b_phase0_private_file_audit.mjs")
    return {createPhase0PrivateAudit:async cfg=>{
      calls.push("audit");
      assert.equal(cfg.secretBase64url,secret(72));
      return {recordDurableIntent:async()=>({})};
    }};
  if(name==="issue1947_policy_b_phase0_github_current_source.mjs")
    return {createPhase0CurrentGithubReview:cfg=>{
      calls.push("github");
      assert.equal(cfg.reviewedHeadSha,f.sha);
      assert.equal(cfg.builtSourceSha,f.sha);
      return {verifyCurrentGithubReview:async()=>{
       calls.push("review-check");
       return reviewApproved;
      }};
    }};
  if(name==="issue1947_policy_b_phase0_shared_legacy_pool.mjs")
    return {composePhase0WithLegacyOwnerPool:async cfg=>{
      calls.push("shared-pool");
      assert.equal(cfg.existingOtpPool,pool);
      assert.equal(cfg.environment,"development");
      assert.equal(cfg.secretBase64url,secret(71));
      return {
       issue:async()=>({code:"PHASE0_VERIFIED_OWNER_REQUIRED",
        canApplySchema:false,releaseAuthorized:false}),
       confirm:async()=>({code:"PHASE0_EXPIRED_REPLAY_OR_CONTEXT",
        canApplySchema:false,releaseAuthorized:false})
      };
    }};
  throw Error("UNEXPECTED_SOURCE_MODULE_"+name);
 };
 return {f,env:conf(f.sha,f.dir),calls,pool,loader};
}
const assertDenied=async input=>
 await assert.rejects(ready(input),/PHASE0_OPTIONAL_RUNTIME_NOT_AUTHORIZED/);

test("OFF with no trusted ports does not import or touch the legacy pool",async()=>{
 assert.equal(await ready({env:{},legacyOwnerPool:null,expectedOwnerId:0}),null);
 assert.equal(await ready({env:{CST_PHASE0_ENABLED:"false"},
  legacyOwnerPool:{query:()=>{throw Error("should not query")}},
  expectedOwnerId:27,moduleLoader:async()=>{throw Error("no import")}}),null);
});
test("enabled flag alone with no scoped DEV configuration fails before module load",async()=>{
 let imported=0;
 await assertDenied({
  env:{CST_PHASE0_ENABLED:"true"},
  legacyOwnerPool:{options:{max:1},query:async()=>({rows:[]})},
  expectedOwnerId:27,moduleLoader:async()=>{imported++;return {}}
 });
 assert.equal(imported,0);
});
test("wrong environment and extra privilege pool size rejected before GitHub",async()=>{
 const x=fixtures();
 for(const change of [
  {APP_ENV:"production"},{NODE_ENV:"production"},
  {CST_PHASE0_PROJECT:"PROD"},{CST_PHASE0_OWNER_ID:"28"},
  {ENGINEERING_OWNER_OTP_BIND_HOST:"0.0.0.0"},
  {ENGINEERING_OWNER_OTP_STANDALONE_ENABLED:"false"}
 ]){
  await assertDenied({...x,env:{...x.env,...change},legacyOwnerPool:x.pool,
    expectedOwnerId:27,moduleLoader:x.loader});
 }
 await assertDenied({...x,legacyOwnerPool:{options:{max:2},query:x.pool.query},
  expectedOwnerId:27,moduleLoader:x.loader});
 assert.equal(x.calls.length,0);
});
test("same or missing audit secrets never load any source module",async()=>{
 const x=fixtures();
 for(const mod of [
  {CST_PHASE0_AUDIT_KEY:x.env.CST_PHASE0_INTENT_KEY},
  {CST_PHASE0_AUDIT_KEY:x.env.ENGINEERING_OWNER_OTP_PEPPER},
  {CST_PHASE0_INTENT_KEY:""},
 ]){
  await assertDenied({env:{...x.env,...mod},legacyOwnerPool:x.pool,
    expectedOwnerId:27,moduleLoader:x.loader});
 }
 assert.deepEqual(x.calls,[]);
});
test("source checkout must match verified current head and be CLEAN",async()=>{
 const x=fixtures();
 await assertDenied({env:{...x.env,CST_PHASE0_BUILT_SOURCE_SHA:"b".repeat(40)},
  legacyOwnerPool:x.pool,expectedOwnerId:27,moduleLoader:x.loader});
 writeFileSync(join(x.f.dir,"untracked.txt"),"not reviewed");
 await assertDenied({env:x.env,legacyOwnerPool:x.pool,
  expectedOwnerId:27,moduleLoader:x.loader});
 assert.deepEqual(x.calls,[]);
});
test("source review denied at startup: NO router can be mounted",async()=>{
 const x=fixtures({reviewApproved:false});
 await assertDenied({env:x.env,legacyOwnerPool:x.pool,
  expectedOwnerId:27,moduleLoader:x.loader});
 assert.ok(x.calls.includes("review-check"));
 assert.equal(x.calls.includes("shared-pool"),false);
});

// Exercise real admission at the mount boundary. Keep the review packet and
// pagination consistent even when the PR omits a mandatory source file.
for(const {scenario,merged=false,missing=false,allowed=false} of [
 {scenario:"complete open PR",allowed:true},
 {scenario:"already merged PR",merged:true},
 {scenario:"open PR missing the bootstrap source",missing:true}
]){
 test("current-source verifier at optional mount: "+scenario,async()=>{
  const x=fixtures(),sha=x.f.sha;
  const paths=PHASE0_REVIEW_REQUIRED_FILES.filter(name=>
   !missing||name!=="scripts/dev/issue1947_policy_b_phase0_bootstrap_intent.mjs");
  const packet=JSON.stringify({
   reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
   sourceSha:sha,runId:"11111111-1111-4111-8111-111111111111",
   verdict:"PASS_ADVISORY_SOURCE_ONLY",reviewedPaths:paths
  });
  const repo="Travelintrips/Core-AI-Foundation";
  const pull="/pulls/"+x.env.CST_PHASE0_GITHUB_PR;
  const checks=["Finalize CI Verify","OpenClaw Advisory Evidence"];
  const responses=new Map([
   [pull,{state:merged?"closed":"open",merged,draft:false,changed_files:paths.length,
    head:{sha,repo:{full_name:repo}},base:{ref:"develop"},
    user:{login:"github-actions[bot]",type:"Bot"},
    body:"<!-- CST_OPENCLAW_REVIEW_V1\n"+packet+"\n-->"}],
   ["/rulesets/28858616",{enforcement:"active",bypass_actors:[],
    conditions:{ref_name:{include:["refs/heads/develop"],exclude:[]}},
    rules:[{type:"pull_request"},{type:"required_status_checks",parameters:{
     required_status_checks:checks.map(context=>({context,integration_id:15368}))
    }}]}],
   [pull+"/reviews?per_page=100",[{user:{login:"Travelintrips",type:"User"},
    state:"APPROVED",commit_id:sha,author_association:"OWNER"}]],
   ["/commits/"+sha+"/check-runs?per_page=100",{check_runs:checks.map(name=>({
    name,status:"completed",conclusion:"success",head_sha:sha,app:{id:15368}
   }))}]
  ]);
  const pages=Math.ceil(paths.length/10);
  for(let page=1;page<=pages;page++){
   const files=paths.slice((page-1)*10,page*10);
   responses.set(pull+"/files?per_page=10&page="+page,
    files.map(filename=>({filename,status:"added"})));
  }
  const requests=[];
  const fetcher=async(url,options)=>{
   const path=url.replace("https://api.github.com/repos/"+repo,"");
   requests.push([options.method,path]);
   if(!responses.has(path))throw Error("UNEXPECTED_OFFLINE_REQUEST");
   const page=Number(new URL(url).searchParams.get("page"));
   return Response.json(responses.get(path),{headers:page>0&&page<pages?
    {Link:'<https://example.test/next>; rel="next"'}:{}});
  };
  const moduleLoader=async name=>
   name==="issue1947_policy_b_phase0_github_current_source.mjs"?
    {createPhase0CurrentGithubReview:cfg=>createPhase0CurrentGithubReview({...cfg,fetcher})}:
    x.loader(name);
  const input={env:x.env,legacyOwnerPool:x.pool,expectedOwnerId:27,moduleLoader};
  if(allowed)assert.equal(typeof await ready(input),"function");
  else await assertDenied(input);
  assert.deepEqual(requests,[...responses.keys(),pull].map(path=>["GET",path]));
  assert.equal(x.calls.filter(call=>call==="shared-pool").length,allowed?1:0);
 });
}

test("review APPROVED at startup composes only the SAME Pool + restricted route",async()=>{
 const x=fixtures();
 const router=await ready({env:x.env,legacyOwnerPool:x.pool,
  expectedOwnerId:27,moduleLoader:x.loader});
 assert.equal(typeof router,"function");
 assert.equal(x.calls.filter(x=>x==="shared-pool").length,1);
 assert.equal(x.calls.filter(x=>x==="review-check").length,1);
 const app=express();app.set("trust proxy","loopback");
 app.use(express.json({limit:"2kb"}));
 app.use("/api/phase0",router);
 const plain=await supertest(app).post("/api/phase0/issue").send({explicitAction:
   "REQUEST_DEV_ONLY_NOLOGIN_SCHEMA_BOOTSTRAP"});
 assert.equal(plain.status,404);
 const token=["a".repeat(26),"b".repeat(36),"c".repeat(36)].join(".");
 const request=await supertest(app).post("/api/phase0/issue")
   .set("Host","dev-ai-task.cstlogistic.co.id")
   .set("Origin","https://dev-ai-task.cstlogistic.co.id")
   .set("X-Forwarded-Proto","https")
   .set("Authorization","Bearer "+token)
   .send({explicitAction:"REQUEST_DEV_ONLY_NOLOGIN_SCHEMA_BOOTSTRAP"});
 assert.equal(request.status,403);
 assert.equal(request.body.canApplySchema,false);
 assert.equal(request.body.releaseAuthorized,false);
});
test("existing pinned Owner OTP runtime remains UNMODIFIED and Phase0 unmounted",()=>{
 const s=readFileSync(join(api,"src/engineering-owner-otp-runtime.ts"),"utf8");
 const old=readFileSync(join(api,"src/routes/engineering-owner-otp-http.ts"),"utf8");
 const standalone=readFileSync(join(api,"src/engineering-owner-otp-standalone.ts"),"utf8");
 assert.ok(s.includes('app.use("/api/engineering-owner-review",router)'));
 assert.ok(s.includes('app.listen(port,"127.0.0.1")'));
 assert.ok(old.includes("max:1"));
 assert.ok(standalone.includes("serveEngineeringOwnerOtp(port);"));
 assert.ok(!s.includes("engineeringOwnerOtpPhase0Optional"));
 assert.ok(!s.includes('"/api/engineering-stage2-policy-b/phase0"'));
 assert.ok(!old.includes("captureRestrictedPool"));
 assert.ok(!s.includes("new PostgresPool("));
 assert.ok(!s.includes("ALTER ROLE"));
 // Phase0 adapter is a source-only opt-in candidate. Before modifying any
 // pinned legacy file it must obtain a separate future source review and
 // authenticated DEV release authorization.
 assert.equal(typeof ready,"function");
});
