// Offline/no-network contract: never require a real OTP credential in CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash, X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
const here=dirname(fileURLToPath(import.meta.url));
const script=join(here,"role-login-scram-tls-readonly.cjs");
// Requiring the script must not initiate a network connection or OTP action.
const {
  BACKEND_ROLE,POOLER_USERNAME,roleIdentityMatches,
  TRUSTED_SUPABASE_ROOT_2021_DER_SHA256,pinnedCaMatches,
} = createRequire(import.meta.url)(script);
const project="xssrfshdrtdfupgqwfdw";
const role="engineering_owner_otp_dev_login."+project;
const syntheticBackendRow={
  db:"postgres",actor:"engineering_owner_otp_dev_login",
  login:"engineering_owner_otp_dev_login",can_login:true,
  connection_limit:1,superuser:false,bypassrls:false,
  createrole:false,createdb:false,inherited:false,memberships:0,
};
test("Supavisor login suffix is NOT part of the PostgreSQL role identity",()=>{
  assert.equal(POOLER_USERNAME,role);
  assert.equal(BACKEND_ROLE,"engineering_owner_otp_dev_login");
  assert.notEqual(POOLER_USERNAME,BACKEND_ROLE);
  // Positive offline assertion only; this is NOT real credential auth.
  assert.equal(roleIdentityMatches([syntheticBackendRow]),true);
});
test("fail closed when pooler username is mistaken for either backend identity",()=>{
  assert.equal(roleIdentityMatches([{...syntheticBackendRow,actor:role}]),false);
  assert.equal(roleIdentityMatches([{...syntheticBackendRow,login:role}]),false);
  assert.equal(roleIdentityMatches([{...syntheticBackendRow,actor:role,login:role}]),false);
});
test("reject elevated login/session role, multiple rows or missing identity",()=>{
  const other="postgres";
  for(const row of [
    {...syntheticBackendRow,actor:other},
    {...syntheticBackendRow,login:other},
    {...syntheticBackendRow,actor:other,login:BACKEND_ROLE},
  ]) assert.equal(roleIdentityMatches([row]),false);
  assert.equal(roleIdentityMatches([]),false);
  assert.equal(roleIdentityMatches([syntheticBackendRow,syntheticBackendRow]),false);
  assert.equal(roleIdentityMatches(null),false);
});
test("reject malformed numeric metadata rather than coercing null/false/string",()=>{
  for(const key of ["connection_limit","memberships"]){
    for(const value of [null,false,"","0","1",undefined]){
      assert.equal(
        roleIdentityMatches([{...syntheticBackendRow,[key]:value}]),
        false,key+"="+String(value));
    }
  }
});
test("reject extra privileges and role membership in synthetic result",()=>{
  for (const [field,value] of [
    ["can_login",false],["connection_limit",0],["connection_limit",10],
    ["superuser",true],["bypassrls",true],["createrole",true],
    ["createdb",true],["inherited",true],["memberships",1],
    ["db","template1"],
  ]) {
    assert.equal(roleIdentityMatches([{...syntheticBackendRow,[field]:value}]),false,field);
  }
});
function check(env,expected){
  // Whitelist-only child env, never inherit credentials from CI secrets.
  const r=spawnSync(process.execPath,[script],{
    env:{PATH:process.env.PATH??"",APP_ENV:"development",NODE_ENV:"development",
      ENGINEERING_OWNER_OTP_PROJECT:project,...env},
    encoding:"utf8",timeout:5000,
  });
  assert.equal(r.status,2);
  assert.equal(r.stdout,"CST_DEV_OWNER_OTP_ROLE_CANARY="+expected+"\n");
  assert.equal(r.stderr,"");
  assert.doesNotMatch(r.stdout+r.stderr,/secret-password-for-ci-only|postgresql:\/\//);
}
test("no connection and no password reset when dedicated role is not provisioned",()=>{
  check({},"BLOCKED_CREDENTIAL_NOT_PROVISIONED");
});
test("production scope cannot run the canary",()=>{
  check({APP_ENV:"production"},"BLOCKED_DEV_SCOPE");
});
test("wrong project cannot run the canary",()=>{
  check({ENGINEERING_OWNER_OTP_PROJECT:"nzdweipzckfszczzqtuw"},"BLOCKED_DEV_SCOPE");
});
test("refuse wrong host before reading CA or attempting a connection",()=>{
  check({
    ENGINEERING_OWNER_OTP_DB_URL:
      "postgresql://"+role+":secret-password-for-ci-only@evil.example:5432/postgres",
    ENGINEERING_OWNER_OTP_CA_PATH:"/nonexistent/ca.pem",
    ENGINEERING_OWNER_OTP_CA_SHA256:"0".repeat(64),
  },"BLOCKED_DB_TARGET_OR_PIN_INVALID");
});
test("refuse missing CA fingerprint and missing CA file",()=>{
  const url="postgresql://"+role+
    ":secret-password-for-ci-only@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres";
  check({
    ENGINEERING_OWNER_OTP_DB_URL:url,
    ENGINEERING_OWNER_OTP_CA_PATH:"/nonexistent/ca.pem",
    ENGINEERING_OWNER_OTP_CA_SHA256:"invalid",
  },"BLOCKED_DB_TARGET_OR_PIN_INVALID");
  check({
    ENGINEERING_OWNER_OTP_DB_URL:url,
    ENGINEERING_OWNER_OTP_CA_PATH:"/nonexistent/ca.pem",
    ENGINEERING_OWNER_OTP_CA_SHA256:"0".repeat(64),
  },"BLOCKED_CA_UNAVAILABLE");
});

test("pin is the verified Supabase Root 2021 DER SHA and not the PEM SHA",()=>{
  assert.equal(TRUSTED_SUPABASE_ROOT_2021_DER_SHA256,
    "807025ad50d4ed219d2c9c7d299c004f824eb00cf7f65afef607d07b72e6cafa");
  assert.equal(pinnedCaMatches(Buffer.from("BEGIN CERTIFICATE not actually X509"),
    "0".repeat(64)),false);
  assert.equal(pinnedCaMatches(Buffer.from("invalid"),"invalid"),false);
});
test("arbitrary trusted CA is refused even when its PEM file hash matches",()=>{
  // Node's rootCertificates are public, not secret; no DNS, SMTP or DB I/O.
  const ca=Buffer.from(rootCertificates[0], "utf8");
  const x509=new X509Certificate(ca);
  const gotDer=createHash("sha256").update(x509.raw).digest("hex");
  assert.notEqual(gotDer,TRUSTED_SUPABASE_ROOT_2021_DER_SHA256);
  const gotPem=createHash("sha256").update(ca).digest("hex");
  assert.equal(pinnedCaMatches(ca,gotPem),false);
  const dir=mkdtempSync(join(tmpdir(),"cst-otp-untrusted-ca-"));
  try {
    const file=join(dir,"ca.pem");
    writeFileSync(file,ca,{mode:0o600});
    check({
      ENGINEERING_OWNER_OTP_DB_URL:
        "postgresql://"+role+
        ":secret-password-for-ci-only@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres",
      ENGINEERING_OWNER_OTP_CA_PATH:file,
      ENGINEERING_OWNER_OTP_CA_SHA256:gotPem,
    },"BLOCKED_CA_PIN_MISMATCH");
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test("public Supabase root fixture is the only accepted pinned CA",()=>{
  const root=readFileSync(join(here,"fixtures","supabase-root-2021-public.pem"));
  const pemSha=createHash("sha256").update(root).digest("hex");
  assert.equal(pemSha,"700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7");
  const rootDerSha=createHash("sha256").update(new X509Certificate(root).raw)
    .digest("hex");
  assert.equal(rootDerSha,TRUSTED_SUPABASE_ROOT_2021_DER_SHA256);
  assert.equal(pinnedCaMatches(root,pemSha),true);
  assert.equal(pinnedCaMatches(root,"0".repeat(64)),false);
});
test("reject genuine pinned Supabase CA followed by any additional root even with matching bundle hash",()=>{
  const root=readFileSync(join(here,"fixtures","supabase-root-2021-public.pem"));
  const extra=Buffer.from(rootCertificates[0],"utf8");
  const bundle=Buffer.concat([root,Buffer.from("\n"),extra]);
  // First certificate really IS pinned; this would pass X509Certificate
  // first-certificate-only parsing without a strict single-PEM guard.
  assert.equal(createHash("sha256").update(new X509Certificate(bundle).raw)
    .digest("hex"),TRUSTED_SUPABASE_ROOT_2021_DER_SHA256);
  const bundleSha=createHash("sha256").update(bundle).digest("hex");
  assert.equal(pinnedCaMatches(bundle,bundleSha),false);
  const dir=mkdtempSync(join(tmpdir(),"cst-otp-pinned-plus-extra-"));
  try{
    const file=join(dir,"bundle.pem");
    writeFileSync(file,bundle,{mode:0o600});
    check({
      ENGINEERING_OWNER_OTP_DB_URL:
        "postgresql://"+role+
        ":secret-password-for-ci-only@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres",
      ENGINEERING_OWNER_OTP_CA_PATH:file,
      ENGINEERING_OWNER_OTP_CA_SHA256:bundleSha,
    },"BLOCKED_CA_PIN_MISMATCH");
  }finally{rmSync(dir,{recursive:true,force:true});}
});
