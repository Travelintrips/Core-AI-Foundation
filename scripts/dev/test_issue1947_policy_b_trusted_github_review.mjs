import test from "node:test";
import assert from "node:assert/strict";
import {writeFileSync,rmSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {
  createStage2PolicyBGithubReviewVerifier
} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBGithubEvidenceVerifier.ts";

const SHA="a".repeat(40),REPORT="b".repeat(64);
const DOC="docs/dev/issue1947-stage2-policy-b-design-candidate-20261206.md";
const SENSITIVE="artifacts/api-server/src/services/engineeringStage2PolicyBGithubEvidenceVerifier.ts";
const TOKEN="synthetic_gitHub_read_only_token_for_qa";
const URI="https://api.github.com/repos/Travelintrips/Core-AI-Foundation";
const timestamp="2026-12-06T11:05:00Z";
const evidence=()=>({
  policyId:"CST_DEV_STAGE2_P1_SINGLE_OWNER_ADVISORY_B_DRAFT_V1",
  purpose:"ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY",
  project:"xssrfshdrtdfupgqwfdw",
  environment:"development",
  baselineSha:"0f387e403d13fb46a31a036b86569d105da70a82",
  proposalDigestSha256:"bc1e2fc457fec084897359e7faa4cbe8bf287b08748731b7b8ae7305b22970c4",
  prHeadSha:SHA,reviewerReportSha256:REPORT,
  reviewerRunId:"11111111-1111-4111-8111-111111111111",
  reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY",
  reviewerProvenanceCryptographicallyVerified:false
});
const packet=e=>({
  reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
  sourceSha:e.prHeadSha,runId:e.reviewerRunId,
  verdict:e.reviewerVerdict,
  reviewedPaths:[DOC,SENSITIVE]
});
const wrapPacket=p=>"<!-- CST_OPENCLAW_REVIEW_V1\n"+JSON.stringify(p)+"\n-->";
function template(e=evidence()){
 return {
  pr:{
    number:2100,state:"open",draft:false,merged:false,changed_files:2,body:wrapPacket(packet(e)),
    head:{sha:SHA},base:{ref:"develop"},
    user:{login:"github-actions[bot]"}
  },
  rules:{
    enforcement:"active",conditions:{ref_name:{include:["refs/heads/develop"],exclude:[]}},
    bypass_actors:[],
    rules:[{type:"pull_request",parameters:{}},{
      type:"required_status_checks",
      parameters:{required_status_checks:[
        {context:"Finalize CI Verify",integration_id:15368},
        {context:"OpenClaw Advisory Evidence",integration_id:15368}
      ]}
    }]
  },
  reviews:[{
    user:{login:"Travelintrips",type:"User"},state:"APPROVED",
    author_association:"OWNER",commit_id:SHA,submitted_at:timestamp
  }],
  check_runs:{total_count:2,check_runs:[
    {name:"Finalize CI Verify",head_sha:SHA,status:"completed",
      conclusion:"success",completed_at:timestamp,app:{id:15368}},
    {name:"OpenClaw Advisory Evidence",head_sha:SHA,status:"completed",
      conclusion:"success",completed_at:timestamp,app:{id:15368}}
  ]},
  files:[{filename:DOC,status:"added"},{filename:SENSITIVE,status:"modified"}]
 };
}
function setup(patch,opts={}){
 const e=evidence(),responses=template(e),calls=[];
 patch?.(responses,e);
 const fetcher=async(url,arg)=>{
    calls.push({url,arg});
    if(opts.throwNetwork)throw Error("synthetic GitHub network unavailable");
    const p=url.slice(URI.length);
    const isFilePage=p.includes("/files?");
    const page=isFilePage?Number(new URL(url).searchParams.get("page")):0;
    const filePage=isFilePage?responses.files.slice((page-1)*10,page*10):null;
    if(isFilePage&&opts.shortFilePage===page)filePage.pop();
    const target=p==="/pulls/2100"?
      (opts.stalePrSecondRead && calls.filter(x=>x.url.endsWith("/pulls/2100")).length>1?
        {...responses.pr,head:{...responses.pr.head,sha:"c".repeat(40)}}:responses.pr):
      p==="/rulesets/28858616"?responses.rules:
      p==="/pulls/2100/reviews?per_page=100"?responses.reviews:
      p==="/commits/"+SHA+"/check-runs?per_page=100"?responses.check_runs:
      isFilePage?filePage:null;
    if(target===null)return new Response("not-found",{status:404});
    const value=opts.largePage===page?"x".repeat(150001):JSON.stringify(target);
    const headers={"content-type":opts.badContentType?"text/html":"application/json",
      "content-length":String(Buffer.byteLength(value))};
    const next=isFilePage&&page*10<responses.files.length;
    if((opts.paginated && p.endsWith("/reviews?per_page=100"))||
       (next&&!opts.omitNextLink)||
       (isFilePage&&opts.extraLastLink&&page*10>=responses.files.length)){
      headers.link='<https://api.github.com/repos/Travelintrips/Core-AI-Foundation/pulls/2100/files?per_page=10&page=99>; rel="next"';
    }
    return new Response(value,{status:opts.httpStatus??200,headers});
  };
 const create=()=>createStage2PolicyBGithubReviewVerifier({
   enabled:true,prNumber:2100,bearer:TOKEN,fetcher,
   requiredSourceFiles:opts.requiredSourceFiles
 });
 return {e,create,calls,raw:responses};
}
test("trusted read-only GitHub API current PR SHA, Owner approval, checks and advisory packet verify",async()=>{
 const q=setup(),v=q.create();
 assert.equal(await v.verifyCurrentSourceReview(q.e),true);
 assert.equal(q.calls.length,6);
 assert.ok(q.calls.every(call=>call.url.startsWith(URI)));
 assert.ok(q.calls.every(call=>call.arg.method==="GET"));
 assert.ok(q.calls.every(call=>call.arg.redirect==="error"));
 assert.ok(q.calls.every(call=>call.arg.cache==="no-store"));
 assert.ok(q.calls.every(call=>call.arg.headers.Authorization==="Bearer "+TOKEN));
 assert.deepEqual(Object.keys(v),["verifyCurrentSourceReview"]);
});
test("without read-scoped GitHub bearer never start",()=>{
 const q=setup();
 assert.throws(()=>createStage2PolicyBGithubReviewVerifier({
  enabled:true,prNumber:2100,bearer:"",fetcher:async()=>new Response()
 }),/TRUST_CONFIG_REQUIRED/);
});
test("default-off never verify or fetch",()=>{
 const q=setup();
 assert.throws(()=>createStage2PolicyBGithubReviewVerifier({
  enabled:false,prNumber:2100,bearer:TOKEN,fetcher:async()=>{throw Error("should not fetch")}
 }),/TRUST_CONFIG_REQUIRED/);
});
function reject(name,mutate,opts){
 test(name,async()=>{
  const q=setup(mutate,opts);
  const v=q.create();
  assert.equal(await v.verifyCurrentSourceReview(q.e),false,name);
 });
}
reject("stale PR head from GitHub",r=>{r.pr.head.sha="c".repeat(40)});
reject("PR is draft",r=>{r.pr.draft=true});
reject("PR is merged, not an open review",r=>{r.pr.merged=true});
reject("PR targets main instead of develop",r=>{r.pr.base.ref="main"});
reject("human-authored PR can't claim independent self approval",r=>{r.pr.user.login="Travelintrips"});
reject("other Bot author refused",r=>{r.pr.user.login="attacker[bot]"});
reject("missing advisory marker",r=>{r.pr.body="hello!"});
reject("duplicate author-supplied advisory marker",r=>{r.pr.body+=r.pr.body});
reject("reviewer and executor same",r=>{const p=packet(evidence());p.executorAgent=p.reviewerAgent;r.pr.body=wrapPacket(p)});
reject("advisory source SHA changed",r=>{const p=packet(evidence());p.sourceSha="c".repeat(40);r.pr.body=wrapPacket(p)});
reject("OpenClaw run ID changed",r=>{const p=packet(evidence());p.runId="22222222-2222-4222-8222-222222222222";r.pr.body=wrapPacket(p)});
reject("untrusted seventh report hash in CI canonical packet refused",r=>{const p=packet(evidence());p.reviewerReportSha256="e".repeat(64);r.pr.body=wrapPacket(p)});
reject("OpenClaw REVISE not accepted as PASS",r=>{const p=packet(evidence());p.verdict="REVISE";r.pr.body=wrapPacket(p)});
reject("OpenClaw document not in reviewed paths",r=>{const p=packet(evidence());p.reviewedPaths=["README.md"];r.pr.body=wrapPacket(p)});
reject("OpenClaw additional unknown metadata refused",r=>{const p=packet(evidence());p.ownerApproved=true;r.pr.body=wrapPacket(p)});
reject("active ruleset removed",r=>{r.rules.enforcement="disabled"});
reject("develop branch target removed",r=>{r.rules.conditions.ref_name.include=["refs/heads/main"]});
reject("develop excluded by ruleset",r=>{r.rules.conditions.ref_name.exclude=["refs/heads/develop"]});
reject("ruleset excludes unrelated branch also refused by strict protection contract",r=>{r.rules.conditions.ref_name.exclude=["refs/heads/main"]});
reject("ruleset omits exclusion list",r=>{delete r.rules.conditions.ref_name.exclude});
reject("bypass actor registered",r=>{r.rules.bypass_actors=[{actor_id:199649970}]});
reject("no PR requirement on protected develop",r=>{r.rules.rules=r.rules.rules.filter(x=>x.type!=="pull_request")});
reject("OpenClaw check missing from ruleset",r=>{r.rules.rules[1].parameters.required_status_checks.pop()});
reject("wrong GitHub Actions check integration",r=>{r.rules.rules[1].parameters.required_status_checks[0].integration_id=1});
reject("no human GitHub review",r=>{r.reviews=[]});
reject("bot comment not human approval",r=>{r.reviews=[{user:{login:"comment-bot[bot]",type:"Bot"},state:"COMMENTED",commit_id:SHA,author_association:"NONE"}]});
reject("GitHub owner review on outdated SHA",r=>{r.reviews[0].commit_id="c".repeat(40)});
reject("GitHub owner association not OWNER",r=>{r.reviews[0].author_association="NONE"});
reject("GitHub owner type is Bot",r=>{r.reviews[0].user.type="Bot"});
reject("GitHub review dismissed after approval",r=>{r.reviews.push({...r.reviews[0],state:"DISMISSED"})});
reject("changes requested by real human after same SHA",r=>{r.reviews.push({user:{login:"other",type:"User"},state:"CHANGES_REQUESTED",commit_id:SHA,author_association:"COLLABORATOR"})});
reject("Github CI required check failure",r=>{r.check_runs.check_runs[0].conclusion="failure"});
reject("OpenClaw required check skipped",r=>{r.check_runs.check_runs[1].conclusion="skipped"});
reject("OpenClaw required check on older commit",r=>{r.check_runs.check_runs[1].head_sha="c".repeat(40)});
reject("GitHub check not produced by GitHub Actions",r=>{r.check_runs.check_runs[0].app.id=1});
reject("policy document absent from actual PR file diff",r=>{r.files=[{filename:"README.md",status:"modified"}]});
reject("GitHub API results require all pages; pagination refused",undefined,{paginated:true});
reject("unavailable GitHub API fails closed",undefined,{throwNetwork:true});
reject("untrusted content-type fails closed",undefined,{badContentType:true});
reject("GitHub returns HTTP 403 fail-closed",undefined,{httpStatus:403});
test("wrong policy evidence before API access refused",async()=>{
 const q=setup(),v=q.create();
 q.e.purpose="PROD_RELEASE";
 assert.equal(await v.verifyCurrentSourceReview(q.e),false);
 assert.equal(q.calls.length,0);
});
test("client claims cryptographic OpenClaw provenance ignored and refused",async()=>{
 const q=setup(),v=q.create();
 q.e.reviewerProvenanceCryptographicallyVerified=true;
 assert.equal(await v.verifyCurrentSourceReview(q.e),false);
 assert.equal(q.calls.length,0);
});
test("no owner OTP, merge, deploy, or signature authority on verifier object",()=>{
 const q=setup(),v=q.create();
 for(const name of ["issueOtp","authenticateOwner","approve","merge","deploy","dispatch"])
  assert.equal(v[name],undefined);
});

reject("OpenClaw advisory cannot omit one changed sensitive source file",r=>{
 const p=packet(evidence());p.reviewedPaths=[DOC];r.pr.body=wrapPacket(p);
});
reject("duplicate advisory JSON keys fail closed",r=>{
 const p=packet(evidence());
 r.pr.body=wrapPacket(p).replace('"verdict":','"verdict":"REVISE","verdict":');
});
reject("seventh report digest key contradicts protected CI packet",r=>{
 const p=packet(evidence());p.reviewerReportSha256="b".repeat(64);
 r.pr.body=wrapPacket(p);
});
reject("untrusted report digest cannot be omitted from trusted server config",(r,e)=>{
 e.reviewerReportSha256="invalid";
});

function checkExistingProtectedCi(snapshot){
 const f=join(tmpdir(),"cst-policy-b-review-contract-"+randomUUID()+".json");
 try{
  writeFileSync(f,JSON.stringify(snapshot),{mode:0o600});
  const script=fileURLToPath(new URL("./openclaw_pr_advisory_gate.py",import.meta.url));
  const result=spawnSync("python",["-B",script,"--input",f],{
   encoding:"utf8",timeout:10000
  });
  assert.equal(result.error,undefined);
  return {exit:result.status,data:JSON.parse(result.stdout)};
 }finally{rmSync(f,{force:true})}
}
function legacySensitiveSnapshot(payload=packet(evidence())){
 return {
  headSha:SHA,baseRef:"develop",authorLogin:"github-actions[bot]",
  draft:false,body:wrapPacket(payload),files:[DOC,SENSITIVE],
  reviews:[{
   login:"Travelintrips",userType:"User",authorAssociation:"OWNER",
   state:"APPROVED",commitId:SHA,submittedAt:timestamp
  }]
 };
}
test("actual protected Python CI contract accepts the SAME six-field packet",()=>{
 const q=checkExistingProtectedCi(legacySensitiveSnapshot());
 assert.equal(q.exit,0,JSON.stringify(q.data));
 assert.equal(q.data.decision,"PASS_ADVISORY_PACKET_FORMAT_ONLY");
 assert.equal(q.data.reviewerProvenanceVerified,false);
 assert.equal(q.data.ownerDesignApprovalRecorded,false);
 assert.equal(q.data.releaseAuthorized,false);
});
test("actual protected Python CI rejects old incompatible seventh report-hash field",()=>{
 const p=packet(evidence());p.reviewerReportSha256=REPORT;
 const q=checkExistingProtectedCi(legacySensitiveSnapshot(p));
 assert.equal(q.exit,2);
 assert.equal(q.data.reason,"OPENCLAW_RECEIPT_SCHEMA_INVALID");
});

const BOOTSTRAP_FILES=[
  "artifacts/api-server/src/engineering-stage2-policy-b-bootstrap-config.ts",
  "artifacts/api-server/src/engineering-stage2-policy-b-server.ts",
  "artifacts/api-server/src/engineering-stage2-policy-b-standalone.ts"
];
test("required source-scope rejects previously approved PR missing bootstrap",async()=>{
 const q=setup(undefined,{requiredSourceFiles:BOOTSTRAP_FILES});
 assert.equal(await q.create().verifyCurrentSourceReview(q.e),false);
});
test("real GitHub changed file list can prove reviewed bootstrap source scope",async()=>{
 const q=setup((r,e)=>{
   r.files.push(...BOOTSTRAP_FILES.map(filename=>({
     filename,status:"added"
   })));
   const p=packet(e);
   p.reviewedPaths=[DOC,SENSITIVE,...BOOTSTRAP_FILES];
   r.pr.body=wrapPacket(p);
   r.pr.changed_files=r.files.length;
 },{requiredSourceFiles:BOOTSTRAP_FILES});
 const verifier=q.create();
 assert.equal(await verifier.verifyCurrentSourceReview(q.e),true);
 assert.equal(q.calls.length,6);
});
test("duplicate or traversing required source paths rejected before network",()=>{
 for(const list of [[BOOTSTRAP_FILES[0],BOOTSTRAP_FILES[0]],
   ["../unreviewed.ts"],["/tmp/unreviewed.ts"],["./unreviewed.ts"]]){
   const q=setup(undefined,{requiredSourceFiles:list});
   assert.throws(q.create,/POLICY_B_GITHUB_REQUIRED_SOURCE_SCOPE_INVALID/);
   assert.equal(q.calls.length,0);
 }
});

test("pretty-printed six-field current PR packet from GitHub is accepted",async()=>{
  const q=setup(r=>{r.pr.body="<!-- CST_OPENCLAW_REVIEW_V1\n"+
    JSON.stringify(packet(evidence()),null,2)+"\n-->";});
  assert.equal(await q.create().verifyCurrentSourceReview(q.e),true);
});
reject("pretty-printed packet containing duplicate JSON fields denied",r=>{
  const raw=JSON.stringify(packet(evidence()),null,2);
  r.pr.body="<!-- CST_OPENCLAW_REVIEW_V1\n"+
    raw.replace('"verdict":','"verdict":"REVISE",\n  "verdict":')+"\n-->";
});
reject("PR changed_files absent denies all file GETs",r=>{
  delete r.pr.changed_files;
});
reject("PR file count underreports actual files",r=>{
  r.pr.changed_files=1;
});
test("57-file Policy B review uses bounded six pages, never uncontrolled links",async()=>{
 const q=setup((r,e)=>{
  for(let i=r.files.length;i<57;i++)r.files.push({
    filename:"docs/dev/issue1947-synthetic-page-"+i+".md",status:"added"});
  r.pr.changed_files=r.files.length;
  const pp=packet(e);
  pp.reviewedPaths=r.files.map(f=>f.filename);
  r.pr.body="<!-- CST_OPENCLAW_REVIEW_V1\n"+JSON.stringify(pp,null,2)+"\n-->";
 });
 assert.equal(await q.create().verifyCurrentSourceReview(q.e),true);
 assert.equal(q.calls.length,11);
 const files=q.calls.filter(x=>x.url.includes("/files?"));
 assert.equal(files.length,6);
 for(let i=1;i<=6;i++){
  assert.ok(files[i-1].url.endsWith("/files?per_page=10&page="+i));
 }
 assert.equal(q.calls.filter(x=>x.url.endsWith("/pulls/2100")).length,2);
});
for(const [label,mutator,opt] of [
 ["bad 57 file count",r=>{r.pr.changed_files=101}],
 ["missing last file metadata",r=>{r.pr.changed_files=56}],
 ["duplicate file",r=>{r.files[11]={...r.files[0]};}],
 ["changed source during pagination",()=>{}, {stalePrSecondRead:true}],
 ["short first file page",()=>{}, {shortFilePage:1}],
 ["missing required Link next",()=>{}, {omitNextLink:true}],
 ["extra Link last page",()=>{}, {extraLastLink:true}],
 ["a page exceeds original 150KB bound",()=>{}, {largePage:2}],
 ["aggregate pages exceed 1MB",r=>{
   for(const f of r.files)f.patch="P".repeat(20000);
 }]
]){
 test("57-file fail-closed: "+label,async()=>{
  const q=setup((r,e)=>{
    for(let i=r.files.length;i<57;i++)r.files.push({
     filename:"docs/dev/issue1947-synthetic-page-"+i+".md",status:"added"});
    r.pr.changed_files=r.files.length;
    const pp=packet(e);pp.reviewedPaths=r.files.map(f=>f.filename);
    r.pr.body=wrapPacket(pp);
    mutator(r,e);
  },opt);
  assert.equal(await q.create().verifyCurrentSourceReview(q.e),false);
 });
}
