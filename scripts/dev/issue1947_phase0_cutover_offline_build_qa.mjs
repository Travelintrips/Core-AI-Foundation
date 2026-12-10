/**
 * Reproducible SOURCE-ONLY QA for an isolated Phase-0 bundle.
 * Never writes a persistent deployment artifact, serves HTTP, sends OTP,
 * opens a database, or changes any release permission. Requires pnpm's
 * frozen-lockfile install in the SAME clean Git worktree as the candidate.
 */
import {execFileSync,spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtempSync,chmodSync,readFileSync,writeFileSync,rmSync,unlinkSync,
  realpathSync} from "node:fs";
import {createRequire,isBuiltin} from "node:module";
import {tmpdir} from "node:os";
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const API=join(ROOT,"artifacts","api-server");
const SCRIPTS=join(ROOT,"scripts","dev");
const OUTPUT_DIR=join(ROOT,".issue1947-never-written");
const EXPECTED_COMPILER="0.27.3";
const SHA40=/^[a-f0-9]{40}$/;
const SHA64=/^[a-f0-9]{64}$/;
const NAME=/^[A-Za-z0-9_.-]+\.mjs$/;
const KIND="CST_ISSUE1947_RUNTIME_SOURCE_ONLY_STAGED_V2";
const ENTRY=Object.freeze({
 "engineering-owner-otp-phase0-candidate-standalone":
   join(API,"src","engineering-owner-otp-phase0-candidate-standalone.ts"),
 "engineeringPhase0CutoverOptional":
   join(API,"src","services","engineeringPhase0CutoverOptional.ts"),
 "issue1947_phase0_cutover_intent":join(SCRIPTS,"issue1947_phase0_cutover_intent.mjs"),
 "issue1947_phase0_cutover_private_store":join(SCRIPTS,"issue1947_phase0_cutover_private_store.mjs"),
 "issue1947_phase0_cutover_bundle_attestation":join(SCRIPTS,"issue1947_phase0_cutover_bundle_attestation.mjs"),
 "issue1947_policy_b_phase0_github_current_source":join(SCRIPTS,"issue1947_policy_b_phase0_github_current_source.mjs"),
 "issue1947_policy_b_phase0_bootstrap_intent":join(SCRIPTS,"issue1947_policy_b_phase0_bootstrap_intent.mjs"),
 "issue1947_policy_b_phase0_private_file_audit":join(SCRIPTS,"issue1947_policy_b_phase0_private_file_audit.mjs"),
 "issue1947_policy_b_phase0_shared_legacy_pool":join(SCRIPTS,"issue1947_policy_b_phase0_shared_legacy_pool.mjs"),
 "issue1947_policy_b_owner_channel_audit":join(SCRIPTS,"issue1947_policy_b_owner_channel_audit.mjs"),
});
const EXTERNAL=["*.node","sharp","bcrypt","pg-native","better-sqlite3",
  "fsevents","pdfkit","pdf-lib"];
const hash=b=>createHash("sha256").update(b).digest("hex");
const deny=x=>{throw Error("ISSUE1947_OFFLINE_BUNDLE_QA_NO_GO:"+x)};
const isWithin=(root,file)=>{
 const rel=relative(root,file);
 return rel!==""&&rel!==".."&&!rel.startsWith(".."+sep)&&!isAbsolute(rel);
};
export function assertSourcePaths(root,inputs){
 if(!Array.isArray(inputs)||inputs.length<333||inputs.length>500)
   deny("SOURCE_INPUT_COUNT");
 for(const name of inputs){
   if(typeof name!=="string"||name.length>2048)deny("SOURCE_INPUT_NAME");
   const file=resolve(root,name);
   if(!isWithin(root,file)||!isWithin(root,realpathSync(file)))
     deny("SOURCE_INPUT_OUTSIDE_EXACT_CHECKOUT");
 }
 return inputs.length;
}
export function assertExternalImports(outputs){
 for(const metadata of Object.values(outputs)){
   for(const imp of metadata.imports??[]){
     if(imp.external!==true)continue;
     if(!isBuiltin(imp.path)&&imp.path!=="pg-native")
       deny("UNVERIFIED_UNBUNDLED_IMPORT");
   }
 }
}
export function createManifest(sourceSha,sourceInputs,outputFiles){
 if(!SHA40.test(sourceSha)||!Number.isInteger(sourceInputs)||
   sourceInputs<333||sourceInputs>500||
   !Array.isArray(outputFiles)||outputFiles.length<2||outputFiles.length>25)
   deny("BUNDLE_BOUNDS");
 const seen=new Set();
 const outputs=outputFiles.map(f=>{
   const name=basename(f.path);
   if(resolve(dirname(f.path))!==OUTPUT_DIR||!NAME.test(name)||seen.has(name)||
     !(f.contents instanceof Uint8Array)||
     f.contents.length<1||f.contents.length>4*1024*1024)deny("BUNDLE_OUTPUT_INVALID");
   seen.add(name);
   return {file:name,bytes:f.contents.length,sha256:hash(f.contents)};
 });
 const manifest={kind:KIND,sourceSha,sourceGitClean:true,
   compiler:"esbuild "+EXPECTED_COMPILER,sourceInputs,bundleOutputs:outputs.length,
   candidateActivated:false,releaseAuthorized:false,prodAuthorized:false,outputs};
 const records=outputs.map(x=>[x.file,x.bytes,x.sha256])
   .sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
 const digest=hash(Buffer.from(JSON.stringify([KIND,sourceSha,records]),"utf8"));
 return {manifest,digest};
}
function git(...args){
 return execFileSync("git",args,{cwd:ROOT,encoding:"utf8",timeout:10000,maxBuffer:16384}).trim();
}
function assertCleanExactSource(){
 const sourceSha=git("rev-parse","HEAD");
 if(!SHA40.test(sourceSha)||git("status","--porcelain=v1")!=="")
   deny("SOURCE_NOT_CLEAN");
 const expected=process.env.ISSUE1947_EXPECTED_SOURCE_SHA;
 if(expected!==undefined&&(!SHA40.test(expected)||expected!==sourceSha))
   deny("EXPECTED_PR_SHA_MISMATCH");
 const db=JSON.parse(readFileSync(join(ROOT,"lib","db","package.json"),"utf8"));
 const pkg=JSON.parse(readFileSync(join(API,"package.json"),"utf8"));
 if(db.exports?.["./pg"]!=="./src/pg.ts"||
   (pkg.devDependencies?.esbuild??pkg.dependencies?.esbuild)!==EXPECTED_COMPILER)
   deny("UNPINNED_WORKSPACE_OR_COMPILER");
 const lockDigest=hash(readFileSync(join(ROOT,"pnpm-lock.yaml")));
 if(!SHA64.test(lockDigest))deny("INVALID_LOCKFILE");
 return {sourceSha,lockDigest};
}
export async function main(){
 if(process.env.APP_ENV==="production"||process.env.NODE_ENV==="production")
   deny("QA_IN_PRODUCTION");
 const {sourceSha,lockDigest}=assertCleanExactSource();
 const req=createRequire(join(API,"package.json"));
 const esbuild=req("esbuild");
 if(esbuild.version!==EXPECTED_COMPILER)deny("COMPILER_VERSION_MISMATCH");
 const result=await esbuild.build({
   entryPoints:ENTRY,platform:"node",target:"node22",format:"esm",
   bundle:true,splitting:true,metafile:true,write:false,logLevel:"silent",
   absWorkingDir:ROOT,outdir:OUTPUT_DIR,
   outExtension:{".js":".mjs"},
   alias:{"@workspace/db/pg":join(ROOT,"lib","db","src","pg.ts")},
   external:EXTERNAL
 });
 const sourceInputs=assertSourcePaths(ROOT,Object.keys(result.metafile.inputs));
 assertExternalImports(result.metafile.outputs);
 const outputs=result.outputFiles;
 const {manifest,digest}=createManifest(sourceSha,sourceInputs,outputs);
 const privateDir=mkdtempSync(join(tmpdir(),"cst-issue1947-offline-build-"));
 chmodSync(privateDir,0o700);
 try{
   for(const f of outputs)writeFileSync(join(privateDir,basename(f.path)),f.contents,
     {mode:0o600,flag:"wx"});
   writeFileSync(join(privateDir,"bundle-manifest.json"),
     JSON.stringify(manifest),{mode:0o600,flag:"wx"});
   const {verifyPhase0CutoverBundle}=await import(
     pathToFileURL(join(SCRIPTS,"issue1947_phase0_cutover_bundle_attestation.mjs")).href);
   const evidence={bundleDirectory:privateDir,reviewedSourceSha:sourceSha,
     expectedDigestSha256:digest};
   const verified=verifyPhase0CutoverBundle(evidence);
   if(verified.verified!==true||verified.releaseAuthorized!==false||
     verified.fileCount!==outputs.length)deny("REAL_BUNDLE_ATTESTATION_FAILED");
   for(const override of [{expectedDigestSha256:"0".repeat(64)},
     {reviewedSourceSha:"0".repeat(40)}]){
     let refused=false;
     try{verifyPhase0CutoverBundle({...evidence,...override})}
     catch(e){refused=e?.message==="CUTOVER_BUNDLE_ATTESTATION_DENIED"}
     if(!refused)deny("INVALID_GRANT_WAS_ACCEPTED");
   }
   const target=join(privateDir,"issue1947_phase0_cutover_private_store.mjs");
   const original=readFileSync(target);
   writeFileSync(target,Buffer.concat([original,Buffer.from("\n// MUTATED")]));
   let refusedTamper=false;
   try{verifyPhase0CutoverBundle(evidence)}
   catch(e){refusedTamper=e?.message==="CUTOVER_BUNDLE_ATTESTATION_DENIED"}
   writeFileSync(target,original);
   if(!refusedTamper||!verifyPhase0CutoverBundle(evidence).verified)
     deny("TAMPER_NOT_DETECTED");
   const rogue=join(privateDir,"unlisted-executable.mjs");
   writeFileSync(rogue,"export const unlisted=true;\n",{mode:0o600,flag:"wx"});
   let refusedRogue=false;
   try{verifyPhase0CutoverBundle(evidence)}
   catch(e){refusedRogue=e?.message==="CUTOVER_BUNDLE_ATTESTATION_DENIED"}
   unlinkSync(rogue);
   if(!refusedRogue||!verifyPhase0CutoverBundle(evidence).verified)
     deny("UNLISTED_EXECUTABLE_NOT_DETECTED");
   const entry=join(privateDir,"engineering-owner-otp-phase0-candidate-standalone.mjs");
   const startup=spawnSync(process.execPath,[entry],{
     encoding:"utf8",timeout:8000,maxBuffer:8192,
     env:{PATH:process.env.PATH??"",APP_ENV:"development",NODE_ENV:"development"}
   });
   if(startup.status!==1||
     !startup.stderr.includes("CST_DEV_PHASE0_CANDIDATE_DISABLED"))
     deny("COMPILED_RUNTIME_NOT_DEFAULT_OFF");
   return Object.freeze({sourceSha,lockfileSha256:lockDigest,
     esbuildVersion:esbuild.version,sourceInputs,
     verifiedBundleFiles:verified.fileCount,bundleDigestSha256:digest,
     wrongShaDigestDenied:true,tamperDenied:true,unlistedModuleDenied:true,
     standaloneDefaultOff:true,releaseAuthorized:false,
     workerAuthorized:false,prodAuthorized:false});
 }finally{rmSync(privateDir,{recursive:true,force:true})}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 main().then(x=>console.log("CST_ISSUE1947_OFFLINE_BUNDLE_QA_PASS "+JSON.stringify(x)))
   .catch(e=>{console.error(String(e?.message??"OFFLINE_QA_FAILED"));process.exitCode=2});
}
