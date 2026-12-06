/**
 * Issue1947 Policy B -- local Express HTTP test without esbuild/rollup.
 * Transpiles exact local TS source with the pinned TypeScript compiler,
 * executes node:test from a temporary directory INSIDE the API package to
 * resolve existing dependencies, then always deletes the temporary output.
 * Does not create live route, send mail, connect DEV, or change GitHub.
 */
import {createRequire} from "node:module";
import {spawnSync} from "node:child_process";
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync} from "node:fs";
import {join,relative,resolve,dirname,basename,sep} from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";

const project=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const api=join(project,"artifacts","api-server");
const require=createRequire(join(api,"package.json"));
const ts=require("typescript");
const current=process.env.CST_POLICY_B_SOURCE_TEST_ENABLED==="1";
const realPg=process.env.CST_POLICY_B_REAL_PG_TEST_ENABLED==="1";
const standalone=process.env.CST_POLICY_B_QA_STANDALONE_TEST==="1";
if(!current|| (realPg&&standalone))
 throw Error("POLICY_B_OFFLINE_SOURCE_TEST_OPTIN_REQUIRED");
const files=[
 "src/services/engineeringStage2PolicyBOwnerConsentCore.ts",
 "src/services/engineeringOwnerSession.ts",
 "src/services/engineeringStage2PolicyBOwnerIdentityPort.ts",
 "src/routes/engineering-stage2-policy-b-http.ts",
 "src/services/__tests__/engineeringStage2PolicyBHttpIsolation.node-test.ts",
 ...(realPg?[
   "src/services/engineeringStage2PolicyBPgStore.ts",
   "src/services/engineeringStage2PolicyBOwnerRead.ts",
   "src/services/__tests__/engineeringStage2PolicyBRealPg.node-test.ts",
 ]:[]),
 ...(standalone?[
   "src/services/engineeringStage2PolicyBPgStore.ts",
   "src/services/engineeringStage2PolicyBOwnerRead.ts",
   "src/services/engineeringStage2PolicyBGithubEvidenceVerifier.ts",
   "src/services/engineeringStage2PolicyBOtpMailPort.ts",
   "src/services/cstHubGpt02OwnerIdentityVerifier.ts",
   "src/engineering-stage2-policy-b-standalone-runtime.ts",
   "src/services/__tests__/engineeringStage2PolicyBStandaloneIsolation.node-test.ts"
 ]:[]),
];
const temp=mkdtempSync(join(api,".issue1947-ts-node-qa-"));
if(dirname(temp)!==api || !/^\.issue1947-ts-node-qa-[A-Za-z0-9]+$/.test(basename(temp)))
 throw Error("POLICY_B_LOCAL_QA_TEMP_GUARD_FAILED");
let completed=false;
try {
 for(const file of files){
  const src=join(api,file);
  const relativePath=relative(api,src);
  if(!files.includes(relativePath.replaceAll("\\","/")))
   throw Error("QA_SOURCE_PATH_DRIFT");
  const source=readFileSync(src,"utf8");
  const compiled=ts.transpileModule(source,{
    fileName:src,
    reportDiagnostics:true,
    compilerOptions:{
      target:ts.ScriptTarget.ES2022,
      module:ts.ModuleKind.ESNext,
      moduleResolution:ts.ModuleResolutionKind.Bundler,
      esModuleInterop:true,
      sourceMap:false,
      inlineSourceMap:false,
    }
  });
  if(compiled.diagnostics?.some(x=>x.category===ts.DiagnosticCategory.Error))
   throw Error("QA_TYPESCRIPT_TRANSPILATION_FAILED");
  const dest=join(temp,relativePath.replace(/\.ts$/,".js"));
  mkdirSync(dirname(dest),{recursive:true});
  writeFileSync(dest,compiled.outputText,"utf8");
 }
 // The package-level nearest package.json type:"module" makes emitted .js
 // ESM. Never install or load application worker, migrations or service.
 const run=join(temp,standalone?
   "src/services/__tests__/engineeringStage2PolicyBStandaloneIsolation.node-test.js":
   realPg?"src/services/__tests__/engineeringStage2PolicyBRealPg.node-test.js":
   "src/services/__tests__/engineeringStage2PolicyBHttpIsolation.node-test.js");
 const result=spawnSync(process.execPath,["--test",run],{
  cwd:api,encoding:"utf8",timeout:20000,maxBuffer:1_000_000,
  env:{...process.env,NODE_ENV:"test"}
 });
 if(result.stdout)process.stdout.write(result.stdout);
 if(result.stderr)process.stderr.write(result.stderr);
 if(result.error || result.status!==0)throw Error("POLICY_B_EXPRESS_TEST_FAILURE");
 completed=true;
 console.log("POLICY_B_ISOLATED_EXPRESS_HTTP_QA=PASS");
}finally{
  const dir=resolve(temp);
  if(dirname(dir)!==api || !basename(dir).startsWith(".issue1947-ts-node-qa-"))
   throw Error("DANGEROUS_QA_CLEANUP_ROOT");
  rmSync(dir,{recursive:true,force:true});
  if(existsSync(dir))throw Error("QA_TEMP_NOT_CLEANED");
  console.log("POLICY_B_LOCAL_TYPESCRIPT_TEST_ARTIFACT_CLEANUP=PASS");
}
