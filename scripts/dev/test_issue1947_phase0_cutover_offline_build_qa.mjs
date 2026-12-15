import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {assertSourcePaths,assertExternalImports,createManifest} from
  "./issue1947_phase0_cutover_offline_build_qa.mjs";

const root=resolve(fileURLToPath(new URL("../..",import.meta.url)));
const source="scripts/dev/issue1947_phase0_cutover_intent.mjs";
const inputs=()=>Array(333).fill(source);
const target="a".repeat(40);
const output=(name,data="export const test=true;\n")=>({
 path:join(root,".issue1947-never-written",name),contents:Buffer.from(data)
});
const fails=/ISSUE1947_OFFLINE_BUNDLE_QA_NO_GO:/;

test("only checked-out file inputs are accepted; path escapes fail closed",()=>{
 assert.equal(assertSourcePaths(root,inputs()),333);
 assert.throws(()=>assertSourcePaths(root,[...inputs().slice(1),"../secrets.mjs"]),fails);
 assert.throws(()=>assertSourcePaths(root,[...inputs().slice(1),"/etc/passwd"]),fails);
 assert.throws(()=>assertSourcePaths(root,[...inputs().slice(1),"does-not-exist.js"]),/ENOENT/);
 assert.throws(()=>assertSourcePaths(root,inputs().slice(0,332)),fails);
 assert.throws(()=>assertSourcePaths(root,inputs().concat(inputs().slice(0,168))),fails);
});
test("only Node builtins and optional pg-native may remain external",()=>{
 assert.doesNotThrow(()=>assertExternalImports({
   test:{imports:[{external:true,path:"node:fs"},
     {external:true,path:"util/types"},{external:true,path:"pg-native"},
     {external:false,path:"./chunk-AAA.mjs"}]}
 }));
 for(const injected of ["https://example.invalid/malicious.mjs","../untrusted.mjs",
   "nodemailer","@evil/loader"]){
   assert.throws(()=>assertExternalImports({test:{imports:[
     {external:true,path:injected}]}}),fails);
 }
});
test("canonical manifest digest is deterministic and denies activation",()=>{
 const files=[output("z.mjs","export const z=2;\n"),
   output("a.mjs","export const a=1;\n")];
 const first=createManifest(target,333,files);
 const second=createManifest(target,333,[files[1],files[0]]);
 assert.equal(first.digest,second.digest);
 assert.equal(first.manifest.sourceGitClean,true);
 assert.equal(first.manifest.releaseAuthorized,false);
 assert.equal(first.manifest.candidateActivated,false);
 assert.equal(first.manifest.prodAuthorized,false);
 assert.equal(first.manifest.sourceInputs,333);
 assert.equal(first.manifest.bundleOutputs,2);
 const encoded=JSON.stringify([
   "CST_ISSUE1947_RUNTIME_SOURCE_ONLY_STAGED_V2",target,
   first.manifest.outputs.map(x=>[x.file,x.bytes,x.sha256])
     .sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)
 ]);
 assert.equal(first.digest,createHash("sha256").update(encoded).digest("hex"));
});
test("manifest rejects duplicate or unlisted output names and invalid source",()=>{
 const valid=output("one.mjs");
 for(const list of [
   [valid,valid],
   [output("../escape.mjs"),output("two.mjs")],
   [output("invalid.ts"),output("two.mjs")],
   [output("empty.mjs",""),output("two.mjs")],
 ]){
   assert.throws(()=>createManifest(target,333,list),fails);
 }
 assert.throws(()=>createManifest("invalid",333,[valid,output("two.mjs")]),fails);
 assert.throws(()=>createManifest(target,332,[valid,output("two.mjs")]),fails);
});
test("offline QA entrypoint itself has no deployment, network or SMTP APIs",()=>{
 const body=readFileSync(join(root,"scripts","dev",
   "issue1947_phase0_cutover_offline_build_qa.mjs"),"utf8");
 assert.doesNotMatch(body,/\b(?:docker|kubectl|ssh|smtp\.send|fetch\(|https\.request\()\b/i);
 assert.match(body,/write:false/);
 assert.match(body,/CST_DEV_PHASE0_CANDIDATE_DISABLED/);
});


test("offline bundle QA triggers for standalone, Policy B and workspace dependency changes",()=>{
 const workflow=readFileSync(join(root,".github","workflows",
   "verify-issue1947-phase0-cutover-source.yml"),"utf8");
 const trigger=workflow.split("permissions:")[0];
 // The standalone and route/service entries all match the API subtree,
 // and Policy B scripts match the Issue1947 script patterns.
 for(const pattern of ["artifacts/api-server/**","lib/**",
   "scripts/dev/issue1947_*.mjs","scripts/dev/test_issue1947_*.mjs",
   "pnpm-lock.yaml","pnpm-workspace.yaml","package.json"]){
   assert.ok(trigger.includes('      - "'+pattern+'"'),pattern);
 }
 assert.match(trigger,/pull_request:/);
});
