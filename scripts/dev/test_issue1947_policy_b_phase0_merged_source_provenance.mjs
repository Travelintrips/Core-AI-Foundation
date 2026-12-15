import test from "node:test";
import assert from "node:assert/strict";
import {
 createPhase0MergedDevelopSourceEvidence,PHASE0_REVIEW_REQUIRED_FILES
} from "./issue1947_policy_b_phase0_github_current_source.mjs";

const REPO="Travelintrips/Core-AI-Foundation";
const FINAL="ae8866bb57029c7990b0bba74ce490fc914ebbda";
const PREVIOUS="aa16cd5eebe461384128b2c8521ca48960e195a5";
const BASE="4531ed63b8daa865ad84cdd2c5b10c4226ae9117";
const FIRST="1e980b63bcd4e655b8db9dcaba55c179164a83f8";
const SECOND="c6475488f6efc00b13cad5db36054b9ef6f335c5";
const REVIEWER="bizportal",TOKEN="t".repeat(64);
const REQUIRED=[
 ".github/workflows/verify-issue1947-signed-source-evidence.yml",
 "scripts/vps/dev_source_only_release_gate.py",
 "scripts/vps/issue1947_dev_release_authorization.py",
 "scripts/vps/test_dev_source_only_release_gate.py",
 "scripts/vps/test_issue1947_dev_release_authorization.py",
 "scripts/vps/test_issue1947_release_gate_integration.py"
];
const pack=(paths,sha)=>JSON.stringify({
 reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
 sourceSha:sha,runId:"11111111-1111-4111-8111-111111111111",
 verdict:"PASS_ADVISORY_SOURCE_ONLY",reviewedPaths:paths
});
const body=(paths,sha)=>"Source only\n<!-- CST_OPENCLAW_REVIEW_V1\n"+
  pack(paths,sha)+"\n-->";
const commit=(sha,tree,parents,date)=>({
 sha,parents:parents.map(sha=>({sha})),
 committer:{date},tree:{sha:tree}
});
function fixture(change){
 const p1=PHASE0_REVIEW_REQUIRED_FILES.map(filename=>({filename,status:"added"}))
   .concat(Array.from({length:70-PHASE0_REVIEW_REQUIRED_FILES.length},
     (_,i)=>({filename:"docs/dev/issue1947-source-"+i+".md",status:"added"})));
 const p2=REQUIRED.map(filename=>({filename,status:"added"}));
 const steps=[
  {number:1972,head:FIRST,merge:PREVIOUS,parent:BASE,
   author:"github-actions[bot]",authorType:"Bot",tree:"a".repeat(40),
   commitDate:"2026-12-08T19:31:24Z",
   approvedAt:"2026-12-08T19:36:26Z",
   mergedAt:"2026-12-08T19:42:47Z",files:p1},
  {number:1975,head:SECOND,merge:FINAL,parent:PREVIOUS,
   author:"Travelintrips",authorType:"User",tree:"b".repeat(40),
   commitDate:"2026-12-08T19:44:05Z",
   approvedAt:"2026-12-08T19:50:01Z",
   mergedAt:"2026-12-08T19:52:28Z",files:p2}
 ].map(x=>({
  ...x,
  pr:{number:x.number,state:"closed",draft:false,merged:true,
    merged_at:x.mergedAt,merge_commit_sha:x.merge,changed_files:x.files.length,
    head:{sha:x.head,repo:{full_name:REPO}},
    base:{ref:"develop",sha:x.parent},
    user:{login:x.author,type:x.authorType},
    body:body(x.files.map(f=>f.filename),x.head)},
  headCommit:commit(x.head,x.tree,[x.parent],x.commitDate),
  mergeCommit:commit(x.merge,x.tree,[x.parent,x.head],x.mergedAt),
  reviews:[{user:{login:REVIEWER,type:"User"},
    author_association:"COLLABORATOR",state:"APPROVED",commit_id:x.head,
    submitted_at:x.approvedAt}],
  checks:{check_runs:[
    {name:"Finalize CI Verify",head_sha:x.head,app:{id:15368},
      id:147000000001,started_at:x.commitDate,completed_at:x.approvedAt,
      status:"completed",conclusion:"success"},
    {name:"OpenClaw Advisory Evidence",head_sha:x.head,app:{id:15368},
      id:147000000002,started_at:x.commitDate,completed_at:x.approvedAt,
      status:"completed",conclusion:"success"}
  ]}
 }));
 const state={sha:FINAL,refsRead:0,steps,
  ruleset:{enforcement:"active",bypass_actors:[],
   conditions:{ref_name:{include:["refs/heads/develop"],exclude:[]}},
   rules:[{type:"pull_request"},{type:"required_status_checks",
    parameters:{required_status_checks:[
      {context:"Finalize CI Verify",integration_id:15368},
      {context:"OpenClaw Advisory Evidence",integration_id:15368}
    ]}}]}
 };
 change?.(state);
 const calls=[];
 const fetcher=async(url,args)=>{
  calls.push({url,args});
  const suffix=url.slice(("https://api.github.com/repos/"+REPO).length);
  let result,next=false;
  if(suffix==="/git/ref/heads/develop"){
    state.refsRead++;
    result={ref:"refs/heads/develop",object:{type:"commit",
      sha:state.refSecond&&state.refsRead===2?state.refSecond:state.sha}};
  }else if(suffix==="/rulesets/28858616")result=state.ruleset;
  else {
    const m=/^\/pulls\/(1972|1975)(?:\/(reviews\?per_page=100|files\?per_page=10&page=(\d+)))?$/.exec(suffix);
    const c=/^\/(?:git\/commits\/([0-9a-f]{40})|commits\/([0-9a-f]{40})\/check-runs\?check_name=(Finalize%20CI%20Verify|OpenClaw%20Advisory%20Evidence)(?:&filter=(all))?&per_page=10)$/.exec(suffix);
    if(m){
      const step=steps.find(x=>x.number===Number(m[1]));
      if(m[2]?.startsWith("reviews?"))result=step.reviews;
      else if(m[2]?.startsWith("files?")){
        const page=Number(m[3]),start=(page-1)*10;
        result=step.files.slice(start,start+10);
        next=start+10<step.files.length;
      }else {
        step.prReads=(step.prReads??0)+1;
        result=step.mutatedOnReadback&&step.prReads===2?
          {...step.pr,body:"UPDATED_AFTER_INITIAL_FETCH"}:step.pr;
      }
    }else if(c){
      const id=c[1]??c[2];
      const step=steps.find(x=>x.head===id||x.merge===id);
      if(!step)throw Error("UNEXPECTED_COMMIT_ID");
      if(c[2]){
        const name=decodeURIComponent(c[3]);
        const matched=step.checks.check_runs.filter(x=>x.name===name);
        // GitHub defaults to filter=latest, which can HIDE earlier runs
        // of the same check. Positive provenance must request filter=all.
        const selected=c[4]==="all"?matched:matched.slice(0,1);
        result={total_count:step.omitCheckCount?selected.length+1:selected.length,
          check_runs:step.extraWrongCheck?[...selected,{...selected[0],name:"UNRELATED"}]:selected};
      }
      else result=step.head===id?step.headCommit:step.mergeCommit;
    }else throw Error("UNEXPECTED_HTTP_PATH:"+suffix);
  }
  const response=new Response(JSON.stringify(result),{
    status:200,headers:{"content-type":"application/json",
     ...(next?{Link:'<https://api.github.com/next>; rel="next"'}:{})}
  });
  return response;
 };
 const create=()=>createPhase0MergedDevelopSourceEvidence({
   enabled:true,reviewedSourceSha:FINAL,builtSourceSha:FINAL,
   readonlyToken:TOKEN,fetcher
 });
 return {create,state,calls};
}
test("verified immutable merge chain is source proof only; zero release rights",async()=>{
 const f=fixture();
 const r=await f.create().verifyMergedSource();
 assert.equal(r?.sourceProvenanceVerified,true);
 assert.equal(r.sourceSha,FINAL);
 for(const key of ["releaseAuthorized","ownerConsentAuthorized",
   "databaseAuthorized","workerAuthorized","prodAuthorized"]){
   assert.equal(r[key],false,key);
 }
 assert.equal(f.state.refsRead,2);
 assert.ok(f.calls.filter(x=>x.url.includes("/check-runs?"))
   .every(x=>x.url.includes("&filter=all&per_page=10")));
 assert.equal(f.calls.filter(x=>x.url.includes("/pulls/1972/files?")).length,7);
 assert.equal(f.calls.filter(x=>x.url.includes("/pulls/1975/files?")).length,1);
 assert.ok(f.calls.every(x=>x.args.method==="GET"&&
   x.args.cache==="no-store"&&x.args.redirect==="error"&&
   x.args.headers.Authorization==="Bearer "+TOKEN));
});
test("disabled or non-current source never starts a GitHub lookup",()=>{
 for(const options of [
 {},{enabled:true,reviewedSourceSha:PREVIOUS,builtSourceSha:PREVIOUS,
   readonlyToken:TOKEN},
 {enabled:true,reviewedSourceSha:FINAL,builtSourceSha:PREVIOUS,
   readonlyToken:TOKEN},
 {enabled:true,reviewedSourceSha:FINAL,builtSourceSha:FINAL,
   readonlyToken:""}
 ])assert.throws(()=>createPhase0MergedDevelopSourceEvidence(options),
   /PHASE0_MERGED_SOURCE_EVIDENCE_DEFAULT_OFF/);
});
const denials=[
 ["protected branch moved",s=>{s.sha="c".repeat(40)}],
 ["protected branch changes during paged checks",s=>{s.refSecond="c".repeat(40)}],
 ["branch ruleset disabled",s=>{s.ruleset.enforcement="disabled"}],
 ["ruleset bypass actor",s=>{s.ruleset.bypass_actors=[{actor_id:1}]}],
 ["ruleset excludes develop",s=>{s.ruleset.conditions.ref_name.exclude=["refs/heads/develop"]}],
 ["PR1972 not merged",s=>{s.steps[0].pr.merged=false}],
 ["PR1975 not merged",s=>{s.steps[1].pr.state="open"}],
 ["PR chain base rewritten",s=>{s.steps[1].pr.base.sha=BASE}],
 ["wrong original bot author",s=>{s.steps[0].pr.user.login="Travelintrips"}],
 ["wrong merge commit",s=>{s.steps[0].mergeCommit.parents.reverse()}],
 ["wrong merged output tree",s=>{s.steps[1].mergeCommit.tree.sha="c".repeat(40)}],
 ["head commit not in expected SHA",s=>{s.steps[1].headCommit.sha="d".repeat(40)}],
 ["pre-creation reviewed SHA spoof",s=>{s.steps[1].reviews[0].submitted_at="2026-12-08T18:54:08Z"}],
 ["review after merge",s=>{s.steps[1].reviews[0].submitted_at="2026-12-08T19:58:00Z"}],
 ["review author is bot",s=>{s.steps[0].reviews[0].user.type="Bot"}],
 ["review changes requested",s=>{s.steps[1].reviews[0].state="CHANGES_REQUESTED"}],
 ["wrong human review association",s=>{s.steps[0].reviews[0].author_association="CONTRIBUTOR"}],
 ["stale human review SHA",s=>{s.steps[0].reviews[0].commit_id=BASE}],
 ["missing checked required context",s=>{s.steps[1].checks.check_runs.pop()}],
 ["check spoofed integration id",s=>{s.steps[0].checks.check_runs[0].app.id=999}],
 ["check-name filtered count incomplete",s=>{s.steps[0].omitCheckCount=true}],
 ["filtered check response includes another job",s=>{s.steps[1].extraWrongCheck=true}],
 ["missing mandatory Phase0 original source",s=>{s.steps[0].files[0].filename="missing-required.mjs"}],
 ["supposed signed-QA file removed",s=>{s.steps[1].files.pop();s.steps[1].pr.changed_files--}],
 ["tampered source packet",s=>{s.steps[1].pr.body="not an advisory"}],
 ["mutable PR history between pages",s=>{s.steps[0].mutatedOnReadback=true}],
 ["unreported extra source file",s=>{s.steps[1].files.push({...s.steps[1].files[0]})}]
];
for(const [title,mutate] of denials){
 test(title+" => source-only NO_GO",async()=>{
  const f=fixture(mutate);
  assert.equal(await f.create().verifyMergedSource(),false,title);
 });
}

test("post-merge stale PR-context retry cannot rewrite successful merge admission",async()=>{
 const f=fixture(s=>{
  s.steps[1].checks.check_runs.unshift({
    name:"OpenClaw Advisory Evidence",id:147999999991,
    status:"completed",conclusion:"failure",head_sha:SECOND,
    app:{id:15368},started_at:"2026-12-08T19:54:13Z",
    completed_at:"2026-12-08T19:54:20Z"
  });
 });
 const r=await f.create().verifyMergedSource();
 assert.equal(r?.sourceProvenanceVerified,true);
 assert.equal(r.releaseAuthorized,false);
});
test("failure before merge supersedes pre-merge CI success => NO_GO",async()=>{
 const f=fixture(s=>{
  s.steps[1].checks.check_runs.push({
    name:"OpenClaw Advisory Evidence",id:147999999992,
    status:"completed",conclusion:"failure",head_sha:SECOND,
    app:{id:15368},started_at:"2026-12-08T19:51:12Z",
    completed_at:"2026-12-08T19:51:20Z"
  });
 });
 assert.equal(await f.create().verifyMergedSource(),false);
});
test("check running through merge boundary => NO_GO",async()=>{
 const f=fixture(s=>{
  s.steps[1].checks.check_runs.push({
    name:"OpenClaw Advisory Evidence",id:147999999993,
    status:"completed",conclusion:"success",head_sha:SECOND,
    app:{id:15368},started_at:"2026-12-08T19:52:20Z",
    completed_at:"2026-12-08T19:52:35Z"
  });
 });
 assert.equal(await f.create().verifyMergedSource(),false);
});

test("authentic unfinished retry begun strictly after merge does not change historical source proof",async()=>{
 const f=fixture(s=>{
  s.steps[1].checks.check_runs.unshift({
    name:"OpenClaw Advisory Evidence",id:147999999994,
    status:"in_progress",conclusion:null,head_sha:SECOND,
    app:{id:15368},started_at:"2026-12-08T19:54:13Z",completed_at:null
  });
 });
 const r=await f.create().verifyMergedSource();
 assert.equal(r?.sourceProvenanceVerified,true);
 for(const key of ["releaseAuthorized","ownerConsentAuthorized","databaseAuthorized",
   "workerAuthorized","prodAuthorized"])assert.equal(r[key],false,key);
});
for(const [title,override] of [
 ["unfinished retry before merge",{started_at:"2026-12-08T19:52:20Z"}],
 ["unfinished retry exactly at merge",{started_at:"2026-12-08T19:52:28Z"}],
 ["unfinished retry unknown start",{started_at:null}],
 ["unfinished retry wrong integration",{app:{id:999}}],
 ["unfinished retry wrong commit",{head_sha:BASE}],
 ["unfinished retry inconsistent conclusion",{conclusion:"success"}],
 ["unfinished retry inconsistent status",{status:"completed"}],
 ["unfinished retry invalid timestamp",{started_at:"2027-02-30T19:54:13Z"}]
]){
 test(title+" stays source-only NO_GO",async()=>{
  const f=fixture(s=>{
   s.steps[1].checks.check_runs.unshift({
     name:"OpenClaw Advisory Evidence",id:147999999995,
     status:"in_progress",conclusion:null,head_sha:SECOND,
     app:{id:15368},started_at:"2026-12-08T19:54:13Z",completed_at:null,
     ...override
   });
  });
  assert.equal(await f.create().verifyMergedSource(),false);
 });
}

for(const [title,add] of [
 ["unfinished retry reuses completed admission check ID", (runs,row)=>runs.unshift(row)],
 ["duplicate admission ID regardless of response order", (runs,row)=>runs.push(row)],
 ["unfinished retry reuses another required context ID", (runs,row)=>runs.unshift({...row,id:runs[0].id})]
]){
 test(title+" stays source-only NO_GO",async()=>{
  const f=fixture(s=>{
   const runs=s.steps[1].checks.check_runs;
   add(runs,{...runs[1],status:"in_progress",conclusion:null,
     started_at:"2026-12-08T19:54:13Z",completed_at:null});
  });
  assert.equal(await f.create().verifyMergedSource(),false);
 });
}
