/**
 * Issue #1947 local-only Phase-0 candidate standalone preflight/entrypoint.
 * Uses a synthetic stub ONLY, never existing live OTP/DB/SMTP or a port.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {spawnSync} from "node:child_process";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {join,resolve,dirname} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";

const root=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const api=join(root,"artifacts","api-server");
const original=requireFrom(join(api,"package.json"));
function requireFrom(pkg){return createRequire(pkg)}
const ts=original("typescript");
const entrySrc=readFileSync(join(api,"src",
  "engineering-owner-otp-phase0-candidate-standalone.ts"),"utf8");
const legacyStandalone=readFileSync(join(api,"src",
  "engineering-owner-otp-standalone.ts"),"utf8");
const legacyRuntime=readFileSync(join(api,"src",
  "engineering-owner-otp-runtime.ts"),"utf8");
const folder=mkdtempSync(join(tmpdir(),"issue1947-candidate-entry-"));
const js=join(folder,"engineering-owner-otp-phase0-candidate-standalone.js");
try {
 const transformed=ts.transpileModule(entrySrc,{fileName:"candidate-standalone.ts",
   reportDiagnostics:true,compilerOptions:{
    target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext
   }});
 assert.ok(!transformed.diagnostics?.some(d=>
   d.category===ts.DiagnosticCategory.Error));
 writeFileSync(join(folder,"package.json"),'{"type":"module"}');
 writeFileSync(js,transformed.outputText);
 // Stub proves which startup path was reached, WITHOUT creating a listener.
 writeFileSync(join(folder,"engineering-owner-otp-phase0-candidate-runtime.js"),
   'export function serveEngineeringOwnerOtpPhase0Candidate(port) { '+
   'console.log("CANDIDATE_SYNTHETIC_STUB_PORT="+port) }\n');
} catch(error) {
 rmSync(folder,{recursive:true,force:true});
 throw error;
}
test.after(()=>rmSync(folder,{recursive:true,force:true}));
const base={
 APP_ENV:"development",NODE_ENV:"test",
 ENGINEERING_OWNER_OTP_ENABLED:"true",
 ENGINEERING_OWNER_OTP_STANDALONE_ENABLED:"true",
 ENGINEERING_OWNER_OTP_PROJECT:"xssrfshdrtdfupgqwfdw",
 ENGINEERING_OWNER_OTP_BIND_HOST:"127.0.0.1",
 ENGINEERING_OWNER_OTP_STANDALONE_PORT:"34567",
 ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID:"27",
 CST_PHASE0_ENABLED:"true",
 CST_PHASE0_PROJECT:"xssrfshdrtdfupgqwfdw",
 CST_PHASE0_SOURCE_HEAD_READY:"true",
 CST_PHASE0_OWNER_ID:"27",
};
function run(fields={}) {
 return spawnSync(process.execPath,[js],{
  cwd:folder,timeout:8000,encoding:"utf8",
  env:{...process.env,NODE_OPTIONS:"",...base,...fields},
 });
}
test("fully gated DEV-only standalone reaches only synthetic stub",()=>{
 const x=run();
 assert.equal(x.error,undefined);
 assert.equal(x.status,0,x.stderr);
 assert.match(x.stdout,/CANDIDATE_SYNTHETIC_STUB_PORT=34567/);
 assert.equal(x.stderr,"");
});
for(const [name,fields,code] of [
 ["phase0 default OFF",{CST_PHASE0_ENABLED:"false"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["no phase0 enabled",{CST_PHASE0_ENABLED:""},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["no legacy enabled",{ENGINEERING_OWNER_OTP_ENABLED:"false"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["no standalone enabled",{ENGINEERING_OWNER_OTP_STANDALONE_ENABLED:"false"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["wrong project",{CST_PHASE0_PROJECT:"PROD"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["wrong legacy project",{ENGINEERING_OWNER_OTP_PROJECT:"PROD"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["not development",{APP_ENV:"production"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["production NODE_ENV",{NODE_ENV:"production"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["not loopback",{ENGINEERING_OWNER_OTP_BIND_HOST:"0.0.0.0"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["source gate missing",{CST_PHASE0_SOURCE_HEAD_READY:"false"},"CST_DEV_PHASE0_CANDIDATE_DISABLED"],
 ["wrong port",{ENGINEERING_OWNER_OTP_STANDALONE_PORT:"3000"},"CST_DEV_PHASE0_CANDIDATE_PORT_DENIED"],
 ["privileged port",{ENGINEERING_OWNER_OTP_STANDALONE_PORT:"800"},"CST_DEV_PHASE0_CANDIDATE_PORT_DENIED"],
 ["bad port",{ENGINEERING_OWNER_OTP_STANDALONE_PORT:"66000"},"CST_DEV_PHASE0_CANDIDATE_PORT_DENIED"],
 ["owner not pinned",{ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID:""},"CST_DEV_PHASE0_CANDIDATE_OWNER_NOT_PINNED"],
 ["owner ID mismatch",{CST_PHASE0_OWNER_ID:"99"},"CST_DEV_PHASE0_CANDIDATE_OWNER_NOT_PINNED"],
]){
 test(name+" fails BEFORE any runtime import",()=>{
  const x=run(fields);
  assert.equal(x.error,undefined,name);
  assert.equal(x.status,1,name+" "+x.stderr);
  assert.ok(x.stderr.includes(code),name);
  assert.ok(!x.stdout.includes("CANDIDATE_SYNTHETIC_STUB"),name);
  assert.ok(!x.stderr.includes("postgresql:"),name);
 });
}
test("candidate entrypoint and old standalone are completely separate",()=>{
 assert.ok(entrySrc.includes("CST_PHASE0_ENABLED"));
 assert.ok(entrySrc.includes("engineering-owner-otp-phase0-candidate-runtime.js"));
 assert.ok(!entrySrc.includes("from \u0022./app"));
 assert.ok(!entrySrc.includes("localCoding"));
 assert.ok(!legacyStandalone.includes("Phase0"));
 assert.ok(!legacyRuntime.includes("Phase0"));
 assert.ok(!legacyRuntime.includes("engineeringOwnerOtpPhase0PoolHandoff"));
});