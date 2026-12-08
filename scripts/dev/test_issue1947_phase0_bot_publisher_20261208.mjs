/**
 * Issue1947 one-time trusted GitHub Actions bot publisher, source-only QA.
 * Executes the inline actions/github-script body with MOCK APIs only.
 * No live GitHub mutations, no network, secrets, OTP, DB or deployment.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {dirname,resolve,join} from "node:path";

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const WF=".github/workflows/issue1947-phase0-bot-pr-once-20261208.yml";
const QA="scripts/dev/test_issue1947_phase0_bot_publisher_20261208.mjs";
const SOURCE="846e483a815e67dd926e2fa623fb197e111838ba";
const BASE="4531ed63b8daa865ad84cdd2c5b10c4226ae9117";
const BASELINE="0f387e403d13fb46a31a036b86569d105da70a82";
const PRIOR="ff55e2b9a5303a1773f2124871a809234ffdf377";
const SRC_TREE="7b1ac3649e315f6dee55b0894575aff5ec825cdd";
const MERGED_TREE="42e77917cbd9ba123073e9a77db9754826d071b7";
const STAGE="stage/issue1947-phase0-bot-publisher-20261208";
const stageSha="a".repeat(40);
const botSha="b".repeat(40);
const git=(...args)=>execFileSync("git",["-C",ROOT,...args],{encoding:"utf8"}).trim();
const files=(base,head)=>git("diff","--name-status",base+".."+head).split("\n")
  .filter(Boolean).map(x=>{const [status,filename]=x.split("\t");return {filename,status:status==="A"?"added":status==="M"?"modified":"other"}});
const sourceFiles=files(BASELINE,SOURCE);
const devFiles=files(BASELINE,BASE);
const treeEntries=git("ls-tree","-r",SOURCE).split("\n")
  .map(s=>/^(\d+)\s+(blob|tree)\s+([a-f0-9]{40})\t(.+)$/.exec(s))
  .filter(Boolean).map(m=>({path:m[4],mode:m[1],type:m[2],sha:m[3]}));
const treeMap=new Map(treeEntries.map(x=>[x.path,x]));
const text=readFileSync(join(ROOT,WF),"utf8");
const lines=text.split(/\r?\n/);
const offset=lines.findIndex(line=>line.trim()==="script: |");
assert.ok(offset>=0);
const code=lines.slice(offset+1)
 .filter(line=>!line.trim()||line.startsWith("            "))
 .map(line=>line.startsWith("            ")?line.slice(12):"").join("\n");
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const run=new AsyncFunction("github","context","core",code);

function fixture(){
 const db={
  stage:{parents:[{sha:SOURCE}]},
  stageDelta:{ahead_by:1,behind_by:0,files:[
    {filename:WF,status:"added"},{filename:QA,status:"added"}]},
  protectedDev:{commit:{sha:BASE},protected:true},
  current:{state:"open",draft:false,merged:false,user:{login:"Travelintrips"},
    head:{sha:SOURCE,repo:{full_name:"Travelintrips/Core-AI-Foundation"}},
    base:{ref:"develop"}},
  prior:{user:{login:"github-actions[bot]"},head:{sha:PRIOR},base:{ref:"develop"}},
  reviews:[{user:{login:"bizportal",type:"User"},
    author_association:"COLLABORATOR",state:"APPROVED",commit_id:SOURCE}],
  checks:[
    {name:"Finalize CI Verify",status:"completed",conclusion:"success",
      head_sha:SOURCE,app:{id:15368},started_at:"2026-12-08T07:05:15Z"},
    {name:"OpenClaw Advisory Evidence",status:"completed",conclusion:"success",
      head_sha:SOURCE,app:{id:15368},started_at:"2026-12-08T07:38:28Z"}
  ],
  sourceCommit:{tree:{sha:SRC_TREE}},
  baseCommit:{tree:{sha:git("rev-parse",BASE+"^{tree}")}},
  srcDiff:{files:sourceFiles.map(f=>({...f,sha:treeMap.get(f.filename)?.sha})),
    behind_by:0,ahead_by:49},
  baseDiff:{files:devFiles,behind_by:0,ahead_by:5},
  recursiveTree:{truncated:false,tree:treeEntries},
  mergedTree:{sha:MERGED_TREE},
  botCommit:{sha:botSha,tree:{sha:MERGED_TREE},parents:[{sha:BASE}],
    author:{name:"github-actions[bot]"},committer:{name:"github-actions[bot]"}},
  botBranchExists:false,
  existingBotPRs:[],
  createdPr:{number:2999,user:{login:"github-actions[bot]"},
    head:{sha:botSha},base:{ref:"develop"},draft:true}
 };
 const writes=[];
 const get=data=>Promise.resolve({data});
 const github={rest:{
  git:{
    getCommit:({commit_sha})=>get(commit_sha===stageSha?db.stage:commit_sha===SOURCE?
      db.sourceCommit:commit_sha===BASE?db.baseCommit:null),
    getTree:()=>get(db.recursiveTree),
    getRef:()=>db.botBranchExists?get({object:{sha:"c".repeat(40)}}):
      Promise.reject(Object.assign(new Error("Not found"),{status:404})),
    createTree:({tree})=>{writes.push(["createTree",tree]);return get(db.mergedTree)},
    createCommit:({author,committer,parents,tree})=>{
      writes.push(["createCommit",{author,committer,parents,tree}]);
      return get(db.botCommit);
    },
    createRef:({sha})=>{writes.push(["createRef",sha]);return get({ref:"refs/heads/bot"})}
  },
  repos:{
    compareCommits:({base,head})=>get(base===SOURCE&&head===stageSha?db.stageDelta:
     base===BASELINE&&head===SOURCE?db.srcDiff:
     base===BASELINE&&head===BASE?db.baseDiff:null),
    getBranch:()=>get(db.protectedDev)
  },
  pulls:{
    get:({pull_number})=>get(pull_number===1971?db.current:db.prior),
    listReviews:()=>get(db.reviews),
    list:()=>get(db.existingBotPRs),
    create:({draft,base,head})=>{
      writes.push(["pulls.create",{draft,base,head}]);return get(db.createdPr)
    }
  },
  checks:{listForRef:()=>get({check_runs:db.checks})}
 }};
 const context={repo:{owner:"Travelintrips",repo:"Core-AI-Foundation"},
  actor:"Travelintrips",eventName:"push",ref:"refs/heads/"+STAGE,sha:stageSha};
 const core={notice:()=>{}};
 return {db,writes,github,context,core};
}
test("source-only publisher pins exact cleanly mergeable Git tree",()=>{
 assert.equal(git("rev-parse",SOURCE+"^{tree}"),SRC_TREE);
 assert.equal(git("merge-base",BASE,SOURCE),BASELINE);
 assert.equal(git("merge-tree","--write-tree",BASE,SOURCE),MERGED_TREE);
 assert.equal(sourceFiles.length,57);
 assert.equal(devFiles.length,23);
 assert.ok(sourceFiles.every(f=>f.status==="added"));
 assert.equal(sourceFiles.filter(f=>devFiles.some(d=>d.filename===f.filename)).length,0);
 assert.equal(new Set(sourceFiles.map(f=>f.filename)).size,57);
 assert.ok(sourceFiles.every(f=>treeMap.get(f.filename)?.mode==="100644"));
});
test("workflow has narrow one-shot push event, source pinned, no deployment",()=>{
 assert.ok(text.includes("stage/issue1947-phase0-bot-publisher-20261208"));
 for(const sha of [SOURCE,BASE,BASELINE,PRIOR,SRC_TREE,MERGED_TREE])
   assert.ok(text.includes(sha),sha);
 assert.match(text,/github\.actor == 'Travelintrips'/);
 assert.match(text,/context\.eventName!=='push'/);
 assert.ok(!text.includes("pulls.merge"));
 assert.ok(!text.includes("workflow_dispatch:"));
 assert.ok(!text.includes("deployments.create"));
 assert.ok(!text.includes("dispatches.create"));
 assert.ok(text.includes("draft:true"));
});
test("positive mock publishes only bot source DRAFT after verifying blob identity",async()=>{
 const f=fixture();
 await run(f.github,f.context,f.core);
 assert.deepEqual(f.writes.map(x=>x[0]),
   ["createTree","createCommit","createRef","pulls.create"]);
 assert.equal(f.writes[0][1].length,57);
 assert.equal(f.writes[1][1].tree,MERGED_TREE);
 assert.equal(f.writes[1][1].parents[0],BASE);
 assert.equal(f.writes[1][1].author.name,"github-actions[bot]");
 assert.equal(f.writes[3][1].draft,true);
 assert.equal(f.writes[3][1].base,"develop");
});
for(const [name,patch] of [
 ["wrong actor",f=>{f.context.actor="evil"}],
 ["wrong staging parent",f=>{f.db.stage.parents[0].sha="e".repeat(40)}],
 ["unexpected staging file",f=>{f.db.stageDelta.files[0].filename="app.ts"}],
 ["stale develop",f=>{f.db.protectedDev.commit.sha="f".repeat(40)}],
 ["unprotected develop",f=>{f.db.protectedDev.protected=false}],
 ["stale source PR",f=>{f.db.current.head.sha="f".repeat(40)}],
 ["no distinct review",f=>{f.db.reviews=[]}],
 ["wrong reviewer commit",f=>{f.db.reviews[0].commit_id="e".repeat(40)}],
 ["latest CI failed",f=>{f.db.checks[0].conclusion="failure"}],
 ["latest advisory failed",f=>{f.db.checks[1].conclusion="failure"}],
 ["source tree changed",f=>{f.db.sourceCommit.tree.sha="a".repeat(40)}],
 ["removed source file",f=>{f.db.srcDiff.files[0].status="removed"}],
 ["source path overlaps develop",f=>{f.db.baseDiff.files.push(f.db.srcDiff.files[0]);f.db.baseDiff.files.shift()}],
 ["source blob mismatch",f=>{f.db.recursiveTree.tree[0].sha="e".repeat(40)}],
 ["missing input",f=>{f.db.srcDiff.files.pop()}],
 ["existing bot branch",f=>{f.db.botBranchExists=true}],
 ["existing bot PR",f=>{f.db.existingBotPRs=[{number:2222}]}],
 ["merged tree mismatch",f=>{f.db.mergedTree.sha="c".repeat(40)}],
 ["bot author mismatch",f=>{f.db.botCommit.author.name="Travelintrips"}],
 ["develop moves before ref",f=>{
   let count=0;
   f.github.rest.repos.getBranch=()=>{
     count++;
     return Promise.resolve({data:count===1?f.db.protectedDev:
       {commit:{sha:"e".repeat(40)},protected:true}});
   };
 }]
]){
 test(name+" => no ref/PR creation",async()=>{
  const f=fixture();
  patch(f);
  await assert.rejects(()=>run(f.github,f.context,f.core),
    /ISSUE1947_BOT_SOURCE_NO_GO_/);
  assert.equal(f.writes.some(x=>x[0]==="createRef"),false,name);
  assert.equal(f.writes.some(x=>x[0]==="pulls.create"),false,name);
 });
}