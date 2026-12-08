import test from "node:test";
import assert from "node:assert/strict";
import {
 createPhase0CurrentGithubReview,PHASE0_REVIEW_REQUIRED_FILES
} from "./issue1947_policy_b_phase0_github_current_source.mjs";
import {
 PHASE0_PROJECT,PHASE0_PURPOSE,PHASE0_SOURCE_SHA,
 PHASE0_MIGRATION_SHA256,PHASE0_EXPLICIT_ACTION,PHASE0_HOST,
 createPolicyBPhase0BootstrapIntent
} from "./issue1947_policy_b_phase0_bootstrap_intent.mjs";

const SHA="b".repeat(40),OTHER="c".repeat(40);
const TOKEN="t".repeat(64),PR=2073;
const OWNER="Travelintrips";
const INPUT={
 project:PHASE0_PROJECT,purpose:PHASE0_PURPOSE,
 sourceSha:PHASE0_SOURCE_SHA,migrationSha256:PHASE0_MIGRATION_SHA256
};
const pack=(paths=PHASE0_REVIEW_REQUIRED_FILES)=>JSON.stringify({
 reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
 sourceSha:SHA,runId:"11111111-1111-4111-8111-111111111111",
 verdict:"PASS_ADVISORY_SOURCE_ONLY",reviewedPaths:paths
});
const wrap=(s)=>"Source only\n\n<!-- CST_OPENCLAW_REVIEW_V1\n"+s+"\n-->";
function fixture(mutate){
 const files=PHASE0_REVIEW_REQUIRED_FILES.map(filename=>({
  filename,status:"added"
 }));
 const responses={
  pr:{state:"open",draft:false,merged:false,
    head:{sha:SHA,repo:{full_name:"Travelintrips/Core-AI-Foundation"}},
    base:{ref:"develop"},user:{login:"github-actions[bot]",type:"Bot"},
    body:wrap(pack(files.map(f=>f.filename)))},
  ruleset:{enforcement:"active",bypass_actors:[],
    conditions:{ref_name:{include:["refs/heads/develop"],exclude:[]}},
    rules:[{type:"pull_request",parameters:{}},{
      type:"required_status_checks",parameters:{
        required_status_checks:[
          {context:"Finalize CI Verify",integration_id:15368},
          {context:"OpenClaw Advisory Evidence",integration_id:15368}
        ]}}]},
  reviews:[{
    user:{login:OWNER,type:"User"},state:"APPROVED",
    commit_id:SHA,author_association:"OWNER"
  }],
  checks:{check_runs:[
    {name:"Finalize CI Verify",status:"completed",conclusion:"success",
      head_sha:SHA,app:{id:15368}},
    {name:"OpenClaw Advisory Evidence",status:"completed",conclusion:"success",
      head_sha:SHA,app:{id:15368}}
  ]},
  files
 };
 const transport=[];
 const settings={};
 mutate?.(responses,settings);
 const fetcher=async(url,args)=>{
  transport.push({url,args});
  let data=url.includes("/rulesets/")?responses.ruleset:
   url.includes("/reviews?")?responses.reviews:
   url.includes("/check-runs?")?responses.checks:
   url.includes("/files?")?responses.files:responses.pr;
  if(settings.blocked)return new Response("unauthorized",{status:403});
  const str=JSON.stringify(data);
  return new Response(str,{status:200,
   headers:{
    "Content-Type":settings.contentType??"application/json",
    ...(settings.paginated?{"Link":'<https://api.github.com/next>; rel="next"'}:{})
   }});
 };
 const create=()=>createPhase0CurrentGithubReview({
  enabled:true,reviewedHeadSha:SHA,builtSourceSha:SHA,
  prNumber:PR,readonlyToken:TOKEN,fetcher
 });
 return {create,transport,responses,settings};
}
test("positive complete independent current-source review and read-only GitHub API",async()=>{
 const f=fixture(),p=f.create();
 assert.equal(await p.verifyCurrentGithubReview(INPUT),true);
 assert.equal(f.transport.length,5);
 assert.ok(f.transport.every(x=>x.url.startsWith(
   "https://api.github.com/repos/Travelintrips/Core-AI-Foundation/")));
 assert.ok(f.transport.every(x=>x.args.method==="GET"));
 assert.ok(f.transport.every(x=>x.args.redirect==="error"));
 assert.ok(f.transport.every(x=>x.args.cache==="no-store"));
 assert.ok(f.transport.every(x=>x.args.headers.Authorization==="Bearer "+TOKEN));
 assert.deepEqual(Object.keys(p),["verifyCurrentGithubReview"]);
});
test("default off or old PR #1964 SHA cannot authorize new Phase-0 sources",()=>{
 assert.throws(()=>createPhase0CurrentGithubReview(),
  /PHASE0_CURRENT_SOURCE_VERIFIER_DEFAULT_OFF/);
 for(const config of [
  {enabled:true,reviewedHeadSha:PHASE0_SOURCE_SHA,
   builtSourceSha:PHASE0_SOURCE_SHA,prNumber:PR,readonlyToken:TOKEN},
  {enabled:true,reviewedHeadSha:SHA,
   builtSourceSha:OTHER,prNumber:PR,readonlyToken:TOKEN},
  {enabled:true,reviewedHeadSha:SHA,
   builtSourceSha:SHA,prNumber:0,readonlyToken:TOKEN},
  {enabled:true,reviewedHeadSha:SHA,
   builtSourceSha:SHA,prNumber:PR,readonlyToken:""}
 ]){
  assert.throws(()=>createPhase0CurrentGithubReview(config),
    /PHASE0_CURRENT_SOURCE_VERIFIER_DEFAULT_OFF/);
 }
});
test("unreviewed or wrong Phase0 caller context denied BEFORE network",async()=>{
 const f=fixture(),p=f.create();
 for(const input of [
  {...INPUT,sourceSha:SHA},{...INPUT,project:"PROD"},
  {...INPUT,purpose:"LEGACY_DESIGN_OTP"},
  {...INPUT,migrationSha256:"f".repeat(64)},null,{},[]
 ]){
  assert.equal(await p.verifyCurrentGithubReview(input),false);
 }
 assert.equal(f.transport.length,0);
});
const cases=[
 ["PR head changed after approval",(r)=>{r.pr.head.sha=OTHER}],
 ["draft PR",(r)=>{r.pr.draft=true}],
 ["merged PR",(r)=>{r.pr.merged=true}],
 ["PR not open",(r)=>{r.pr.state="closed"}],
 ["base not develop",(r)=>{r.pr.base.ref="main"}],
 ["author not bot",(r)=>{r.pr.user.login=OWNER}],
 ["wrong head repository",(r)=>{r.pr.head.repo.full_name="Evil/Other"}],
 ["ruleset not active",(r)=>{r.ruleset.enforcement="disabled"}],
 ["ruleset bypass actors present",(r)=>{r.ruleset.bypass_actors=[{actor_id:1}]}],
 ["ruleset does not target protected develop",(r)=>{
   r.ruleset.conditions.ref_name.include=["refs/heads/main"]}],
 ["ruleset excludes develop",(r)=>{
   r.ruleset.conditions.ref_name.exclude=["refs/heads/develop"]}],
 ["protected CI missing",(r)=>{r.ruleset.rules[1].parameters.required_status_checks.pop()}],
 ["protected CI integration changed",(r)=>{r.ruleset.rules[1].parameters.required_status_checks[0].integration_id=0}],
 ["no human review",(r)=>{r.reviews=[]}],
 ["bot impersonates human review",(r)=>{r.reviews[0].user.type="Bot"}],
 ["review association not OWNER",(r)=>{r.reviews[0].author_association="CONTRIBUTOR"}],
 ["human approved old SHA",(r)=>{r.reviews[0].commit_id=OTHER}],
 ["human review dismissed",(r)=>{r.reviews[0].state="DISMISSED"}],
 ["changes requested",(r)=>{r.reviews.push({...r.reviews[0],state:"CHANGES_REQUESTED"})}],
 ["required CI still in progress",(r)=>{r.checks.check_runs[0].status="in_progress"}],
 ["OpenClaw CI skipped",(r)=>{r.checks.check_runs[1].conclusion="skipped"}],
 ["OpenClaw CI from wrong SHA",(r)=>{r.checks.check_runs[1].head_sha=OTHER}],
 ["check integration spoofed",(r)=>{r.checks.check_runs[1].app.id=999}],
 ["prior same-head failure still recorded",(r)=>{r.checks.check_runs.push({
   ...r.checks.check_runs[1],conclusion:"failure"})}],
 ["files missing Phase0 bootstrap",(r)=>{r.files.splice(0,1);
   r.pr.body=wrap(pack(r.files.map(f=>f.filename)))}],
 ["required source filename is deleted, not present at head",(r)=>{
   r.files[0].status="removed";
 }],
 ["filenames duplicated",(r)=>{r.files.push({...r.files[0]})}],
 ["packet absent",(r)=>{r.pr.body="no evidence"}],
 ["packet old source SHA",(r)=>{r.pr.body=wrap(pack().replaceAll(SHA,OTHER))}],
 ["packet source missing one path",(r)=>{r.pr.body=wrap(pack(
   PHASE0_REVIEW_REQUIRED_FILES.slice(1)))}]
];
for(const [name,fn] of cases){
 test(name+" => no authority",async()=>{
  const f=fixture(fn),p=f.create();
  assert.equal(await p.verifyCurrentGithubReview(INPUT),false,name);
 });
}
test("paged GitHub results fail closed",async()=>{
 const f=fixture((_r,s)=>{s.paginated=true});
 assert.equal(await f.create().verifyCurrentGithubReview(INPUT),false);
});
test("bad content-type denied",async()=>{
 const f=fixture((_r,s)=>{s.contentType="text/html"});
 assert.equal(await f.create().verifyCurrentGithubReview(INPUT),false);
});
test("403 GitHub API unavailable denied",async()=>{
 const f=fixture((_r,s)=>{s.blocked=true});
 assert.equal(await f.create().verifyCurrentGithubReview(INPUT),false);
});
test("future independent review required for EACH new source path",()=>{
 assert.ok(PHASE0_REVIEW_REQUIRED_FILES.includes(
  "scripts/dev/issue1947_policy_b_phase0_github_current_source.mjs"));
 assert.ok(PHASE0_REVIEW_REQUIRED_FILES.includes(
  "artifacts/api-server/src/routes/engineeringStage2PolicyBPhase0Http.ts"));
 assert.ok(PHASE0_REVIEW_REQUIRED_FILES.includes(
  "scripts/dev/issue1947_policy_b_phase0_private_file_audit.mjs"));
 assert.ok(PHASE0_REVIEW_REQUIRED_FILES.includes(
  "scripts/dev/issue1947_policy_b_phase0_shared_legacy_pool.mjs"));
 assert.ok(PHASE0_REVIEW_REQUIRED_FILES.includes(
  "scripts/dev/test_issue1947_policy_b_phase0_shared_legacy_pool.mjs"));
 for(const path of [
  "artifacts/api-server/src/services/engineeringOwnerOtpPhase0Optional.ts",
  "scripts/dev/test_issue1947_policy_b_phase0_legacy_runtime_mount.mjs"
 ]){
  assert.ok(PHASE0_REVIEW_REQUIRED_FILES.includes(path),path);
 }
 assert.equal(new Set(PHASE0_REVIEW_REQUIRED_FILES).size,
  PHASE0_REVIEW_REQUIRED_FILES.length);
});

test("Phase-0 actual intent core consumes fresh source verification twice",async()=>{
 const fixtureObj=fixture();
 const current=fixtureObj.create();
 const TOKEN2=[
  Buffer.from('{"alg":"HS256"}').toString("base64url"),
  Buffer.from('{"sub":"synthetic-owner"}').toString("base64url"),
  "a".repeat(45)
 ].join(".");
 const NOW=Date.now(),calls=[];
 const core=createPolicyBPhase0BootstrapIntent({
  secretBase64url:Buffer.alloc(32,82).toString("base64url"),
  verifyHubOwner:async()=>({
   identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
   ownerLinked:true,ownerId:27,role:"owner",accountType:"internal",
   status:"active",mustChangePassword:false,verifiedAtMs:NOW
  }),
  verifyCurrentGithubReview:current.verifyCurrentGithubReview,
  recordDurableIntent:async(data,digest)=>{
   calls.push({data,digest});
   return {stored:true,exclusiveCreateSynced:true,purpose:PHASE0_PURPOSE,
    receiptId:"11111111-1111-4111-8111-111111111111",
    payloadSha256:digest};
  },
  clock:()=>NOW
 });
 const challenge=await core.issue({bearerToken:TOKEN2,origin:PHASE0_HOST});
 assert.equal(challenge.code,"PHASE0_CHALLENGE_ISSUED");
 assert.equal(fixtureObj.transport.length,5);
 const confirmed=await core.confirm({
  bearerToken:TOKEN2,origin:PHASE0_HOST,
  nonce:challenge.nonce,csrf:challenge.csrf,
  contextSha256:challenge.contextSha256,
  explicitAction:PHASE0_EXPLICIT_ACTION
 });
 assert.equal(confirmed.code,"PHASE0_AUTHENTICATED_INTENT_RECORDED");
 assert.equal(confirmed.canApplySchema,false);
 assert.equal(confirmed.policyBOtpRecorded,false);
 assert.equal(confirmed.releaseAuthorized,false);
 assert.equal(fixtureObj.transport.length,10);
 assert.equal(calls.length,1);
});
test("Phase-0 actual core denies GitHub approval revoked between issue and confirm",async()=>{
 const f=fixture(),verifier=f.create();
 const TOKEN2=[
  Buffer.from('{"alg":"HS256"}').toString("base64url"),
  Buffer.from('{"sub":"synthetic-owner"}').toString("base64url"),
  "b".repeat(45)
 ].join(".");
 const NOW=Date.now();
 let receipts=0;
 const core=createPolicyBPhase0BootstrapIntent({
  secretBase64url:Buffer.alloc(32,83).toString("base64url"),
  verifyHubOwner:async()=>({
   identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
   ownerLinked:true,ownerId:27,role:"owner",accountType:"internal",
   status:"active",mustChangePassword:false,verifiedAtMs:NOW
  }),
  verifyCurrentGithubReview:verifier.verifyCurrentGithubReview,
  recordDurableIntent:async()=>{receipts++;return null},
  clock:()=>NOW
 });
 const challenge=await core.issue({bearerToken:TOKEN2,origin:PHASE0_HOST});
 assert.equal(challenge.code,"PHASE0_CHALLENGE_ISSUED");
 f.responses.reviews[0].state="DISMISSED";
 const denied=await core.confirm({
  bearerToken:TOKEN2,origin:PHASE0_HOST,
  nonce:challenge.nonce,csrf:challenge.csrf,
  contextSha256:challenge.contextSha256,
  explicitAction:PHASE0_EXPLICIT_ACTION
 });
 assert.equal(denied.code,"PHASE0_REVIEW_REVOKED");
 assert.equal(denied.bootstrapIntentRecorded,false);
 assert.equal(denied.canApplySchema,false);
 assert.equal(receipts,0);
});

// Issue1947 recovery: a later genuine GitHub Actions SUCCESS can supersede
// earlier failures, but only with unambiguous, complete, nonoverlapping time
// evidence. The original negative test for an unproven prior failure remains.
function realCheck(id,conclusion,from,to,overrides={}){
 return {
  name:"OpenClaw Advisory Evidence",id,
  status:"completed",conclusion,head_sha:SHA,
  app:{id:15368},started_at:from,completed_at:to,
  ...overrides
 };
}
const OLD=realCheck(147260917242,"failure",
 "2026-12-08T06:28:45Z","2026-12-08T06:28:54Z");
const NEW=realCheck(147262364966,"success",
 "2026-12-08T06:31:57Z","2026-12-08T06:32:05Z");
const LATEST=realCheck(147262568263,"success",
 "2026-12-08T06:32:25Z","2026-12-08T06:32:33Z");
const recovered=(fn)=>fixture(r=>{
 r.checks.check_runs.splice(1,1,OLD,NEW,LATEST);
 fn?.(r);
});
test("real GH exact-SHA failed then successful retries admit only newest",async()=>{
 const f=recovered();
 assert.equal(await f.create().verifyCurrentGithubReview(INPUT),true);
 assert.equal(f.transport.length,5);
});
for(const [label,mutate] of [
 ["latest failure",r=>{r.checks.check_runs[3].conclusion="failure"}],
 ["latest in progress",r=>{r.checks.check_runs[3].status="in_progress"}],
 ["latest wrong app",r=>{r.checks.check_runs[3].app={id:999}}],
 ["prior wrong app",r=>{r.checks.check_runs[1].app={id:999}}],
 ["prior wrong SHA",r=>{r.checks.check_runs[1].head_sha=OTHER}],
 ["duplicate check ID",r=>{r.checks.check_runs[3].id=NEW.id}],
 ["same start time tie",r=>{
   r.checks.check_runs[2].started_at=LATEST.started_at
 }],
 ["overlapping previous failure",r=>{
   r.checks.check_runs[1].completed_at="2026-12-08T06:34:00Z"
 }],
 ["invalid latest timestamp",r=>{
   r.checks.check_runs[3].completed_at="not-a-date"
 }],
 ["latest skipped",r=>{r.checks.check_runs[3].conclusion="skipped"}],
 ["older still in progress",r=>{r.checks.check_runs[1].status="in_progress"}],
 ["revoked current owner review",r=>{r.reviews[0].state="DISMISSED"}],
]){
 test("recovered checks "+label+" => NO_GO",async()=>{
  const f=recovered(mutate);
  assert.equal(await f.create().verifyCurrentGithubReview(INPUT),false,label);
 });
}
