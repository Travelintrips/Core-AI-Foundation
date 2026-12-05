// Offline/no-network contract: never require a real OTP credential in CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here=dirname(fileURLToPath(import.meta.url));
const script=join(here,"role-login-scram-tls-readonly.cjs");
const project="xssrfshdrtdfupgqwfdw";
const role="engineering_owner_otp_dev_login."+project;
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
