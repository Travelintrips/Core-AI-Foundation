/** Issue1947 bot PR finalizer: mocked APIs only, no external mutation. */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {dirname,resolve,join} from "node:path";
import {fileURLToPath} from "node:url";
const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const WF=".github/workflows/issue1947-phase0-bot-pr-once-20261208.yml";
const QA="scripts/dev/test_issue1947_phase0_bot_finalizer_20261208.mjs";
const SOURCE="846e483a815e67dd926e2fa623fb197e111838ba";
const DEVELOP="4531ed63b8daa865ad84cdd2c5b10c4226ae9117";
const BASELINE="0f387e403d13fb46a31a036b86569d105da70a82";
const PRIOR="ff55e2b9a5303a1773f2124871a809234ffdf377";
const PREV_STAGE="70ba97497bfeb3b961b4d29a78585ca03388bcc5";
const BOT="da250633390b9915140e2dffd1b2a237b707e373";
const SOURCE_TREE="7b1ac3649e315f6dee55b0894575aff5ec825cdd";
const MERGE_TREE="42e77917cbd9ba123073e9a77db9754826d071b7";
const stageHead="a".repeat(40);
const git=(...a)=>execFileSync("git",["-C",ROOT,...a],{encoding:"utf8"}).trim();
const diff=(base,head)=>git("diff","--name-status",base+".."+head)
  .split("\n").filter(Boolean).map(s=>{const [code,filename]=s.split("\t");return {filename,status:code==="A"?"added":code==="M"?"modified":"other"}});
const sourceFiles=diff(BASELINE,SOURCE),developFiles=diff(BASELINE,DEVELOP);
const raw=readFileSync(join(ROOT,WF),"utf8");
const idx=raw.split(/\r?\n/).findIndex(x=>x.trim()==="script: |");
assert.ok(idx>=0);
const script=raw.split(/\r?\n/).slice(idx+1)
 .map(s=>s.startsWith("            ")?s.slice(12):"").join("\n");
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const execute=new AsyncFunction("github","context","core",script);
const response=data=>Promise.resolve({data});
function fixture(){
 const data={
  stage:{parents:[{sha:PREV_STAGE}]},
  priorStage:{parents:[{sha:SOURCE}]},
  stageDiff:{ahead_by:1,behind_by:0,files:[
   {filename:WF,status:"modified"},{filename:QA,status:"added"}]},
  develop:{protected:true,commit:{sha:DEVELOP}},
  sourcePr:{state:"open",draft:false,user:{login:"Travelintrips"},
    head:{sha:SOURCE,repo:{full_name:"Travelintrips/Core-AI-Foundation"}},
    base:{ref:"develop"}},
  priorPr:{user:{login:"github-actions[bot]"},head:{sha:PRIOR},base:{ref:"develop"}},
  reviews:[{user:{login:"bizportal",type:"User"},
    author_association:"COLLABORATOR",state:"APPROVED",commit_id:SOURCE}],
  checks:[
   {name:"Finalize CI Verify",head_sha:SOURCE,app:{id:15368},
    status:"completed",conclusion:"success",started_at:"2026-12-08T07:05:15Z"},
   {name:"OpenClaw Advisory Evidence",head_sha:SOURCE,app:{id:15368},
    status:"completed",conclusion:"success",started_at:"2026-12-08T07:38:28Z"}],
  sourceTree:{tree:{sha:SOURCE_TREE}},
  diff:{files:sourceFiles,behind_by:0},
  devDiff:{files:developFiles},
  bot:{sha:BOT,parents:[{sha:DEVELOP}],tree:{sha:MERGE_TREE},
   author:{name:"github-actions[bot]"},committer:{name:"github-actions[bot]"}},
  ref:{ref:"refs/heads/bot/issue1947-phase0-source-reviewed-20261208",
   object:{sha:BOT}},
  existing:[],
  created:{number:3000,draft:true,
   user:{login:"github-actions[bot]"},head:{sha:BOT},base:{ref:"develop"}}
 };
 const writes=[];
 let branchChecks=0;
 const github={rest:{
  git:{
   getCommit:({commit_sha})=>response(commit_sha===stageHead?data.stage:
     commit_sha===PREV_STAGE?data.priorStage:
     commit_sha===SOURCE?data.sourceTree:
     commit_sha===BOT?data.bot:null),
   getRef:()=>response(data.ref)
  },
  repos:{
   getBranch:()=>{branchChecks++;return response(data.develop)},
   compareCommits:({base,head})=>response(base===PREV_STAGE&&head===stageHead?data.stageDiff:
     base===BASELINE&&head===SOURCE?data.diff:
     base===BASELINE&&head===DEVELOP?data.devDiff:null)
  },
  pulls:{
   get:({pull_number})=>response(pull_number===1971?data.sourcePr:data.priorPr),
   listReviews:()=>response(data.reviews),
   list:()=>response(data.existing),
   create:({head,base,draft})=>{writes.push({head,base,draft});return response(data.created)}
  },
  checks:{listForRef:()=>response({check_runs:data.checks})}
 }};
 const context={repo:{owner:"Travelintrips",repo:"Core-AI-Foundation"},actor:"Travelintrips",
   eventName:"push",ref:"refs/heads/stage/issue1947-phase0-bot-publisher-20261208",sha:stageHead};
 const core={notice:()=>{}};
 return {data,writes,github,context,core,getBranchCalls:()=>branchChecks};
}
test("new bot commit tree equals safe local merge of developed code",()=>{
 assert.equal(git("rev-parse",SOURCE+"^{tree}"),SOURCE_TREE);
 assert.equal(git("merge-base",DEVELOP,SOURCE),BASELINE);
 assert.equal(git("merge-tree","--write-tree",DEVELOP,SOURCE),MERGE_TREE);
 assert.equal(sourceFiles.length,57);
 assert.equal(developFiles.length,23);
 assert.equal(sourceFiles.filter(x=>developFiles.some(y=>y.filename===x.filename)).length,0);
 assert.ok(sourceFiles.every(f=>f.status==="added"));
});
test("finalizer workflow is push-only source-only and cannot write Git refs",()=>{
 assert.match(raw,/github\.actor == 'Travelintrips'/);
 assert.match(raw,/context\.eventName!=='push'/);
 assert.match(raw,/contents: read/);
 assert.match(raw,/pull-requests: write/);
 assert.ok(!raw.includes("workflow_dispatch:"));
 assert.ok(!raw.includes("github.rest.git.createRef"));
 assert.ok(!raw.includes("github.rest.git.createCommit"));
 assert.ok(!raw.includes("github.rest.git.createTree"));
 assert.ok(!raw.includes("github.rest.pulls.merge"));
 assert.ok(raw.includes("draft:true"));
 for(const sha of [SOURCE,DEVELOP,BASELINE,PRIOR,PREV_STAGE,BOT,SOURCE_TREE,MERGE_TREE])
   assert.ok(raw.includes(sha),sha);
});
test("success only creates one draft PR as authenticated GitHub Actions bot",async()=>{
 const f=fixture();
 await execute(f.github,f.context,f.core);
 assert.deepEqual(f.writes,[{head:"bot/issue1947-phase0-source-reviewed-20261208",
  base:"develop",draft:true}]);
 assert.equal(f.getBranchCalls(),2);
});
const negative=[
 ["wrong actor",f=>{f.context.actor="Untrusted"}],
 ["wrong stage parent",f=>{f.data.stage.parents[0].sha="c".repeat(40)}],
 ["wrong original stage",f=>{f.data.priorStage.parents[0].sha="c".repeat(40)}],
 ["stage file scope invalid",f=>{f.data.stageDiff.files[0].filename="src/app.ts"}],
 ["dev advanced",f=>{f.data.develop.commit.sha="c".repeat(40)}],
 ["develop not protected",f=>{f.data.develop.protected=false}],
 ["source head changed",f=>{f.data.sourcePr.head.sha="c".repeat(40)}],
 ["source author not owner",f=>{f.data.sourcePr.user.login="other"}],
 ["distinct reviewer missing",f=>{f.data.reviews=[]}],
 ["reviewer SHA stale",f=>{f.data.reviews[0].commit_id="c".repeat(40)}],
 ["latest CI failed",f=>{f.data.checks[0].conclusion="failure"}],
 ["latest advisory failed",f=>{f.data.checks[1].conclusion="failure"}],
 ["source tree mismatch",f=>{f.data.sourceTree.tree.sha="c".repeat(40)}],
 ["diff removed file",f=>{f.data.diff.files[0].status="removed"}],
 ["source diff incomplete",f=>{f.data.diff.files.pop()}],
 ["overlap with developed file",f=>{f.data.devDiff.files[0].filename=f.data.diff.files[0].filename}],
 ["wrong bot parent",f=>{f.data.bot.parents[0].sha="c".repeat(40)}],
 ["wrong bot tree",f=>{f.data.bot.tree.sha="c".repeat(40)}],
 ["wrong bot author",f=>{f.data.bot.author.name="Travelintrips"}],
 ["owner branch wrong SHA",f=>{f.data.ref.object.sha="c".repeat(40)}],
 ["duplicate bot PR exists",f=>{f.data.existing=[{number:2121}]}],
 ["source review revoked",f=>{f.data.reviews[0].state="DISMISSED"}],
 ["bot publisher author spoofed",f=>{f.data.created.user.login="Travelintrips"}],
 ["develop race",f=>{
  let n=0;f.github.rest.repos.getBranch=()=>{
   n++;return response(n===1?f.data.develop:
    {protected:true,commit:{sha:"d".repeat(40)}});
  };
 }]
];
for(const [name,modify] of negative){
 test(name+" is NO_GO without PR publication",async()=>{
  const f=fixture();modify(f);
  await assert.rejects(()=>execute(f.github,f.context,f.core),/ISSUE1947_FINALIZE_NO_GO_/);
  if(name!=="bot publisher author spoofed")assert.equal(f.writes.length,0,name);
 });
}