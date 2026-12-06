/**
 * Offline QA of Issue1947 GitHub Actions bot PR publisher. ALL external API
 * calls are mocked; no GitHub, Owner, OTP, DB, worker or deployment access.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {createRequire} from "node:module";
import {readdirSync} from "node:fs";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const root=resolve(fileURLToPath(new URL("../..",import.meta.url)));
const workflowPath=join(root,".github/workflows/issue1947-policy-b-bot-pr-launch.yml");
const source="e08be5d72a1f563156a7783239fbbf6a699b82ad";
const baseline="0f387e403d13fb46a31a036b86569d105da70a82";
const stageSha="f".repeat(40);
const name="stage/issue1947-policy-b-bot-publisher-20261206";
const target="bot/issue1947-policy-b-source-only-20261206";
const names=execFileSync("git",["diff","--name-only",baseline,source],{
  cwd:root,encoding:"utf8"
}).trim().split(/\r?\n/);
const workflow=readFileSync(workflowPath,"utf8");
const lines=workflow.split(/\r?\n/);
const begin=lines.findIndex(x=>x.trim()==="script: |");
assert.ok(begin>0,"publisher must contain an explicit embedded script");
const body=[];
for(let i=begin+1;i<lines.length;i++){
  const line=lines[i];
  if(line==="" || line.trim()===""){body.push("");continue;}
  if(!line.startsWith("            "))break;
  body.push(line.slice(12));
}
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const program=new AsyncFunction("github","context","core",body.join("\n"));
const files=[
  ".github/workflows/issue1947-policy-b-bot-pr-launch.yml",
  "scripts/dev/test_issue1947_policy_b_bot_publisher.mjs"
];
function fixture(overrides={}){
  const calls=[];
  const context={
    repo:{owner:"Travelintrips",repo:"Core-AI-Foundation"},
    ref:"refs/heads/"+name,actor:"Travelintrips",sha:stageSha,
    ...overrides.context
  };
  const stageChanges=(overrides.stageFiles??files)
      .map(filename=>({filename,status:"added"}));
  const sourceChanges=(overrides.sourceFiles??names)
      .map(filename=>({filename,status:"added"}));
  const previous=overrides.existingPr??null;
  const gh={
    rest:{
      git:{
        getCommit:async()=>({data:{parents:
          [{sha:overrides.parent??source}]}}),
        getRef:async()=>{if(overrides.refExisting)
          return {data:{object:{sha:overrides.refSha??source}}};
          throw Object.assign(Error("not found"),{status:404});
        },
        createRef:async value=>{
          calls.push({action:"CREATE_BOT_REF",value});
          return {data:value};
        }
      },
      repos:{
        compareCommits:async({base})=>({data:base===source?{
          ahead_by:1,behind_by:0,files:stageChanges
        }:{
          ahead_by:7,behind_by:0,files:sourceChanges
        }}),
        getBranch:async()=>({data:{commit:{
          sha:overrides.developSha??baseline
        }}})
      },
      pulls:{
        list:()=>undefined,
        create:async p=>{
          calls.push({action:"CREATE_BOT_DRAFT_PR",value:p});
          return {data:{number:3177,user:{login:
            overrides.prActor??"github-actions[bot]"},
            head:{sha:source},base:{ref:"develop"},draft:true}};
        }
      }
    },
    paginate:async()=>previous?[previous]:[]
  };
  const notices=[];
  return {context,calls,notices,
    run:()=>program(gh,context,{notice:v=>notices.push(v)})};
}
test("pinned tested source has exactly 32 non-workflow paths",()=>{
 assert.equal(names.length,32);
 assert.ok(names.every(f=>!f.startsWith(".github/") &&
   !f.startsWith("deploy/")));
 assert.match(workflow,/on:\s*\n\s*push:/);
 assert.match(workflow,/pull-requests: write/);
 assert.doesNotMatch(workflow,/(?:pulls\.merge|merge_pull_request|auto.merge|createWorkflowDispatch)\s*\(/);
});
test("exact isolated staging ref produces DRAFT PR from source, not workflow commit",async()=>{
 const f=fixture();await f.run();
 assert.deepEqual(f.calls.map(x=>x.action),
   ["CREATE_BOT_REF","CREATE_BOT_DRAFT_PR"]);
 assert.equal(f.calls[0].value.sha,source);
 assert.equal(f.calls[0].value.ref,"refs/heads/"+target);
 assert.equal(f.calls[1].value.draft,true);
 assert.equal(f.calls[1].value.base,"develop");
 assert.equal(f.calls[1].value.head,target);
 assert.match(f.calls[1].value.body,/NO_GO/);
 assert.ok(f.notices.some(x=>x.includes("BOT_DRAFT_CREATED")));
});
test("source identity must be an exact parent; no API writes",async()=>{
 const f=fixture({parent:"a".repeat(40)});
 await assert.rejects(f.run(),/STAGE_PARENT/);
 assert.equal(f.calls.length,0);
});
test("moved protected develop blocks creation",async()=>{
 const f=fixture({developSha:"a".repeat(40)});
 await assert.rejects(f.run(),/DEVELOP_BASELINE_MOVED/);
 assert.equal(f.calls.length,0);
});
test("unexpected workflow change in the source commit is denied",async()=>{
 const f=fixture({sourceFiles:[...names.slice(1),
    ".github/workflows/unreviewed.yml"]});
 await assert.rejects(f.run(),/SOURCE_NOT_PINNED_TO_REVIEWED_SCOPE/);
 assert.equal(f.calls.length,0);
});
test("publisher staging must change only two pinned files",async()=>{
 const f=fixture({stageFiles:[...files,"scripts/dev/extra.mjs"]});
 await assert.rejects(f.run(),/UNEXPECTED_PUBLISHER_SCOPE/);
 assert.equal(f.calls.length,0);
});
test("wrong actor cannot publish or impersonate bot",async()=>{
 const f=fixture({context:{actor:"not-owner"}});
 await assert.rejects(f.run(),/EVENT_SCOPE/);
 assert.equal(f.calls.length,0);
});
test("existing human-authored PR is never misidentified as bot PR",async()=>{
 const f=fixture({refExisting:true,existingPr:{
   user:{login:"Travelintrips"},head:{sha:source},
   base:{ref:"develop"},draft:true
 }});
 await assert.rejects(f.run(),/EXISTING_PR_NOT_BOT_DRAFT/);
 assert.equal(f.calls.length,0);
});
test("idempotent safe retry does not create another branch or PR",async()=>{
 const f=fixture({refExisting:true,existingPr:{
   number:1948,user:{login:"github-actions[bot]"},
   head:{sha:source},base:{ref:"develop"},draft:true
 }});
 await f.run();assert.equal(f.calls.length,0);
});

test("workflow YAML parser validates event, permissions and sole job",()=>{
 const store=join(root,"node_modules",".pnpm");
 const parserDir=readdirSync(store).find(s=>/^yaml@2[.]/.test(s));
 assert.ok(parserDir,"offline pinned YAML parser must be installed");
 const require=createRequire(import.meta.url);
 const yaml=require(join(store,parserDir,"node_modules","yaml"));
 const doc=yaml.parseDocument(workflow,{uniqueKeys:true});
 assert.equal(doc.errors.length,0,JSON.stringify(doc.errors));
 const value=doc.toJS();
 assert.ok(value.on.push.branches.includes(name));
 assert.ok(Object.hasOwn(value.on,"workflow_dispatch"));
 assert.equal(value.permissions.contents,"write");
 assert.equal(value.permissions["pull-requests"],"write");
 assert.deepEqual(Object.keys(value.jobs),["publish-source-only-draft"]);
 assert.equal(value.jobs["publish-source-only-draft"].steps.length,1);
});
