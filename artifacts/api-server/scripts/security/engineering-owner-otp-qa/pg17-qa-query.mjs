// QA-only PostgreSQL query transport: unchanged Docker CI, opt-in native Windows local.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const container="cst-dev-owner-otp-pg17-qa";
const bin="C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe";
const mode=process.env.CST_OWNER_OTP_NATIVE_PG17_QA==="true";
let checked=false;

function localArgs(user) {
  const port=Number(process.env.CST_OWNER_OTP_NATIVE_PG_PORT);
  const token=process.env.CST_OWNER_OTP_NATIVE_PG_TOKEN;
  if(process.platform!=="win32" || process.env.GITHUB_ACTIONS==="true" ||
     process.env.APP_ENV!=="development" ||
     process.env.ENGINEERING_OWNER_OTP_PROJECT!=="xssrfshdrtdfupgqwfdw" ||
     !Number.isInteger(port) || port<20000 || port>65535 || port===5432 ||
     !/^cst-owner-otp-local-[a-f0-9]{32}$/.test(token??"") ||
     !existsSync(bin) || !process.env.PGPASSWORD) {
    throw new Error("LOCAL_NATIVE_PG17_QA_SCOPE_BLOCKED");
  }
  return ["-X","-v","ON_ERROR_STOP=1","-h","127.0.0.1","-p",String(port),
    "-U",user,"-d","postgres","-t","-A"];
}

function runRaw(sql,user) {
  const args=mode ? localArgs(user) :
    ["exec","-i",container,"psql","-X","-v","ON_ERROR_STOP=1",
      "-U",user,"-d","postgres","-t","-A"];
  const env=mode ? {PATH:process.env.PATH,PGPASSWORD:process.env.PGPASSWORD,
    PGSSLMODE:"disable",PGCONNECT_TIMEOUT:"3"} : process.env;
  return spawnSync(mode?bin:"docker",args,{
    input:sql+"\n",encoding:"utf8",timeout:15000,env,
  });
}

export function qaSql(sql,user="postgres") {
  if(mode && !checked) {
    const token=process.env.CST_OWNER_OTP_NATIVE_PG_TOKEN;
    const probe=runRaw("SELECT current_setting('cluster_name') || '|' || " +
      "coalesce(host(inet_server_addr()),'') || '|' || inet_server_port();","postgres");
    const port=Number(process.env.CST_OWNER_OTP_NATIVE_PG_PORT);
    assert.equal(probe.status,0,"LOCAL_NATIVE_PG17_VERIFY_FAILED");
    assert.equal(probe.stdout.trim(),token+"|127.0.0.1|"+port,
      "LOCAL_NATIVE_PG17_CLUSTER_TOKEN_MISMATCH");
    checked=true;
  }
  const r=runRaw(sql,user);
  assert.equal(r.status,0,"DISPOSABLE_PG17_SQL_FAILED: "+
    (r.stderr||"").slice(-350));
  return r.stdout.trim();
}
