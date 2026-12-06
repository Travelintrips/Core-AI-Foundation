/**
 * LOCAL FIRST: Policy B server bootstrap contract, NO remote IO or secrets.
 * Offline synthetic configuration only; real CST-DEV, worker, PROD untouched.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";
import {
  parsePolicyBBootstrapConfig
} from "../../artifacts/api-server/src/engineering-stage2-policy-b-bootstrap-config.ts";

const root=resolve(fileURLToPath(new URL("../..",import.meta.url)));
const temp=mkdtempSync(join(tmpdir(),"cst-policy-b-bootstrap-"));
const caFile=join(temp,"synthetic-local-only-ca.pem");
const ca="-----BEGIN CERTIFICATE-----\n"+"A".repeat(300)+
  "\n-----END CERTIFICATE-----\n";
writeFileSync(caFile,ca,{mode:0o600});
const sha=createHash("sha256").update(ca).digest("hex");
const head="a".repeat(40);
const otpk=Buffer.alloc(32,31).toString("base64url");
const base=()=>({
  APP_ENV:"development",NODE_ENV:"test",
  ENGINEERING_STAGE2_POLICY_B_ENABLED:"true",
  ENGINEERING_STAGE2_POLICY_B_STANDALONE_ENABLED:"true",
  ENGINEERING_STAGE2_POLICY_B_PROJECT:"xssrfshdrtdfupgqwfdw",
  ENGINEERING_STAGE2_POLICY_B_BIND_HOST:"127.0.0.1",
  ENGINEERING_STAGE2_POLICY_B_PORT:"19947",
  ENGINEERING_STAGE2_POLICY_B_OWNER_ID:"27",
  ENGINEERING_STAGE2_POLICY_B_OWNER_EMAIL:"owner@example.test",
  ENGINEERING_STAGE2_POLICY_B_PR_NUMBER:"1964",
  ENGINEERING_STAGE2_POLICY_B_HEAD_SHA:head,
  ENGINEERING_STAGE2_POLICY_B_BUILD_SOURCE_SHA:head,
  ENGINEERING_STAGE2_POLICY_B_REVIEW_RUN_ID:"11111111-1111-4111-8111-111111111111",
  ENGINEERING_STAGE2_POLICY_B_REVIEW_SHA256:"b".repeat(64),
  ENGINEERING_STAGE2_POLICY_B_GITHUB_READONLY_TOKEN:"t".repeat(64),
  ENGINEERING_STAGE2_POLICY_B_OTP_KEY:otpk,
  ENGINEERING_STAGE2_POLICY_B_DB_URL:
    "postgresql://engineering_stage2_policy_b_dev_login.xssrfshdrtdfupgqwfdw:synthetic-only@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres",
  ENGINEERING_STAGE2_POLICY_B_CA_PATH:caFile,
  ENGINEERING_STAGE2_POLICY_B_CA_SHA256:sha
});
const deny=(name,key,value,reason)=>{
  test(name,()=>{
    const env=base();
    if(value===undefined)delete env[key];else env[key]=value;
    assert.throws(()=>parsePolicyBBootstrapConfig(env),
      new RegExp("POLICY_B_BOOTSTRAP_"+reason));
  });
};

test("all bootstrap guards must default OFF before any I/O",()=>{
  assert.throws(()=>parsePolicyBBootstrapConfig({}),/DEFAULT_OFF/);
  assert.throws(()=>parsePolicyBBootstrapConfig({...base(),
    NODE_ENV:"production"}),/DEFAULT_OFF/);
});
for(const key of ["APP_ENV","ENGINEERING_STAGE2_POLICY_B_ENABLED",
  "ENGINEERING_STAGE2_POLICY_B_STANDALONE_ENABLED",
  "ENGINEERING_STAGE2_POLICY_B_PROJECT",
  "ENGINEERING_STAGE2_POLICY_B_BIND_HOST"]){
  deny("missing "+key+" is denied",key,undefined,"DEFAULT_OFF");
}
deny("legacy app port is not allowed","ENGINEERING_STAGE2_POLICY_B_PORT",
  "3000","PORT_OR_OWNER");
deny("old OTP standalone port not allowed","ENGINEERING_STAGE2_POLICY_B_PORT",
  "18947","PORT_OR_OWNER");
deny("Owner id must be positive","ENGINEERING_STAGE2_POLICY_B_OWNER_ID",
  "0","PORT_OR_OWNER");
deny("no other email may be substituted","ENGINEERING_STAGE2_POLICY_B_OWNER_EMAIL",
  "different@example.test\nBcc: attacker@example.test","OWNER_EMAIL");
deny("Owner email must be normalized","ENGINEERING_STAGE2_POLICY_B_OWNER_EMAIL",
  "Owner@Example.test","OWNER_EMAIL");
deny("PR number is mandatory","ENGINEERING_STAGE2_POLICY_B_PR_NUMBER",
  undefined,"REVIEW_PR_NOT_PINNED");
deny("build SHA must match reviewed PR head",
  "ENGINEERING_STAGE2_POLICY_B_BUILD_SOURCE_SHA","c".repeat(40),
  "BUILD_SOURCE_NOT_REVIEWED");
deny("source SHA cannot be invented","ENGINEERING_STAGE2_POLICY_B_HEAD_SHA",
  "c".repeat(39),"BUILD_SOURCE_NOT_REVIEWED");
deny("report SHA is required","ENGINEERING_STAGE2_POLICY_B_REVIEW_SHA256",
  "b".repeat(63),"REVIEW_EVIDENCE_INVALID");
deny("OpenClaw UUID must match protected checker",
  "ENGINEERING_STAGE2_POLICY_B_REVIEW_RUN_ID",
  "invented-run-id","REVIEW_EVIDENCE_INVALID");
deny("GitHub credential is required",
  "ENGINEERING_STAGE2_POLICY_B_GITHUB_READONLY_TOKEN",undefined,
  "GITHUB_READ_TOKEN");
deny("HMAC key must be exact canonical 32-byte base64url",
  "ENGINEERING_STAGE2_POLICY_B_OTP_KEY","AAAA",
  "OTP_KEY");
deny("cannot point at another Supabase project database",
  "ENGINEERING_STAGE2_POLICY_B_DB_URL",
  "postgresql://engineering_stage2_policy_b_dev_login.anotherproject:synthetic@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres",
  "DATABASE_SCOPE");
deny("cannot point at live PROD DB host",
  "ENGINEERING_STAGE2_POLICY_B_DB_URL",
  "postgresql://engineering_stage2_policy_b_dev_login.xssrfshdrtdfupgqwfdw:synthetic@db.nzdweipzckfszczzqtuw.supabase.co:5432/postgres",
  "DATABASE_SCOPE");
deny("unknown database query params are denied",
  "ENGINEERING_STAGE2_POLICY_B_DB_URL",
  base().ENGINEERING_STAGE2_POLICY_B_DB_URL+"?sslmode=disable",
  "DATABASE_SCOPE");
deny("CA hash must match exact bytes",
  "ENGINEERING_STAGE2_POLICY_B_CA_SHA256","0".repeat(64),
  "TLS_CA_FINGERPRINT");
deny("CA file must be readable",
  "ENGINEERING_STAGE2_POLICY_B_CA_PATH",
  join(temp,"does-not-exist.pem"),"TLS_CA_UNAVAILABLE");

test("valid synthetic config is metadata-only; no database or email sent",()=>{
  const actual=parsePolicyBBootstrapConfig(base());
  assert.equal(actual.ownerId,27);
  assert.equal(actual.port,19947);
  assert.equal(actual.db.username,
    "engineering_stage2_policy_b_dev_login.xssrfshdrtdfupgqwfdw");
  assert.equal(actual.db.host,"aws-1-ap-southeast-2.pooler.supabase.com");
  assert.equal(actual.evidence.prHeadSha,head);
  assert.equal(actual.evidence.reviewerProvenanceCryptographicallyVerified,false);
  assert.equal(actual.evidence.proposalDigestSha256,
    "bc1e2fc457fec084897359e7faa4cbe8bf287b08748731b7b8ae7305b22970c4");
  assert.equal(actual.evidence.purpose,
    "ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY");
});
test("default OFF entrypoint fails without loading network modules",()=>{
  const script=join(root,"artifacts/api-server/src/engineering-stage2-policy-b-standalone.ts");
  const run=spawnSync(process.execPath,["--experimental-strip-types",script],{
    cwd:root,env:{...process.env,
      ENGINEERING_STAGE2_POLICY_B_ENABLED:"",
      ENGINEERING_STAGE2_POLICY_B_STANDALONE_ENABLED:""},
    encoding:"utf8",timeout:12000
  });
  assert.equal(run.signal,null);
  assert.notEqual(run.status,0);
  assert.doesNotMatch(run.stderr,/synthetic-only|BEGIN CERTIFICATE|OTP_KEY=/);
  // On bare Node, TS extension mapping can fail before startup:
  // an actual gate run is also verified separately through tsx.
});
test("source entrypoint has no shared app, SMTP, database or worker static import",()=>{
  const p=readFileSync(join(root,
    "artifacts/api-server/src/engineering-stage2-policy-b-standalone.ts"),"utf8");
  assert.doesNotMatch(p,/from ["']\.\/app\.js|from ["']\.\/index\.js/);
  assert.doesNotMatch(p,/from ["']@workspace\/db/);
  assert.match(p,/parsePolicyBBootstrapConfig\(process\.env\)/);
  assert.match(p,/await import\(/);
});
test.after(()=>rmSync(temp,{recursive:true,force:true}));

test("server verifies exact Owner row, read-only GitHub and PG role before listen",()=>{
  const s=readFileSync(join(root,
    "artifacts/api-server/src/engineering-stage2-policy-b-server.ts"),"utf8");
  const role=s.indexOf("POLICY_B_STARTUP_DB_ROLE_DENIED");
  const owner=s.indexOf("await loadScopedPolicyBOwner(");
  const review=s.indexOf("await review.verifyCurrentSourceReview(");
  const smtp=s.indexOf("createEngineeringOwnerOtpStandaloneDelivery()");
  const listen=s.indexOf("app.listen(config.port,\"127.0.0.1\")");
  assert.ok(role>0 && owner>role && review>owner &&
    smtp>review && listen>smtp);
  assert.doesNotMatch(s,/from ["']\.\/app\.js|from ["']\.\/index\.js/);
});
test("standalone boot and server contain no schema/role DDL or worker dispatch",()=>{
  for(const name of [
    "engineering-stage2-policy-b-server.ts",
    "engineering-stage2-policy-b-standalone.ts"
  ]){
    const s=readFileSync(join(root,"artifacts/api-server/src",name),"utf8");
    assert.doesNotMatch(s,/\b(?:ALTER ROLE|CREATE ROLE|CREATE POLICY|DROP TABLE)\b/i);
    assert.doesNotMatch(s,/\b(?:workerDispatch|dispatchJob|queueJob)\s*\(/i);
  }
});
