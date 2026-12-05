// Issue1947 CST-DEV PG17 disposable only; NO live credentials/database.
// Uses actual source guard SQL with a direct synthetic LOGIN (not SET ROLE).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const source=readFileSync(
  "artifacts/api-server/src/services/engineeringOwnerOtpScopedOwnerRead.ts","utf8",
);
const start="const g=await pool.query("+String.fromCharCode(96);
const index=source.indexOf(start);
assert.ok(index>=0,"V3 guard query not found");
const tail=source.slice(index+start.length);
const end=tail.indexOf(String.fromCharCode(96)+");");
assert.ok(end>0,"V3 guard query not terminated");
const guardSql=tail.slice(0,end).trim();
assert.match(guardSql,/^SELECT\b/i);
assert.ok(!guardSql.includes(";")&&!guardSql.includes("$"+"{"),"Guard must be static single SELECT");

const container="cst-dev-owner-otp-pg17-qa";
const role="engineering_owner_otp_dev_login";
function query(sql,user="postgres"){
  const r=spawnSync("docker",["exec","-i",container,"psql",
    "-X","-v","ON_ERROR_STOP=1","-U",user,"-d","postgres","-t","-A"],{
    input:sql+"\n",encoding:"utf8",timeout:15000,
  });
  assert.equal(r.status,0,"PG17 SQL error: "+(r.stderr??"").slice(-300));
  return r.stdout.trim();
}
function probe(){
  const out=query("SELECT row_to_json(q) FROM ("+guardSql+") q;",role);
  const line=out.split(/\r?\n/).find(x=>x.startsWith("{"));
  assert.ok(line,"No guard JSON");
  return JSON.parse(line);
}
const expectedQual="((role = 'owner'::text) AND (account_type = 'internal'::text)"+
  " AND (status = 'active'::text) AND (must_change_password IS FALSE))";
function isBaseline(r){
  return r.db_role===role && r.login_role===role &&
    r.broad_owner_select===false && r.owner_update===false &&
    r.owner_delete===false && r.owner_truncate===false &&
    r.owner_column_write===false &&
    r.required_owner_columns===true && r.extra_owner_columns===false &&
    r.owner_rls_enabled===true && r.role_restricted===true &&
    r.applicable_owner_policies===1 && r.exact_owner_policies===1 &&
    typeof r.owner_policy_qual==="string" &&
    r.owner_policy_qual===expectedQual;
}
function drift(modify,undo,reason){
  query(modify);
  const r=probe();
  assert.equal(isBaseline(r),false,reason+" drift not detected");
  query(undo);
  assert.ok(isBaseline(probe()),reason+" failed to restore baseline");
  console.log("V3_GUARD_DENIED_"+reason);
}
const before=probe();
assert.ok(isBaseline(before),"V3 role guard must PASS with exact synthetic LOGIN, deparse="+
  JSON.stringify(before.owner_policy_qual));
console.log("V3_GUARD_BASELINE_PASS");

drift(
  "ALTER POLICY engineering_owner_otp_owner_select_v3 ON ai_platform.internal_users USING (true);",
  "ALTER POLICY engineering_owner_otp_owner_select_v3 ON ai_platform.internal_users USING (role='owner' AND account_type='internal' AND status='active' AND must_change_password IS FALSE);",
  "POLICY_TRUE",
);
drift(
  "ALTER POLICY engineering_owner_otp_owner_select_v3 ON ai_platform.internal_users USING (role='ow(ner)' AND account_type='internal' AND status='active' AND must_change_password IS FALSE);",
  "ALTER POLICY engineering_owner_otp_owner_select_v3 ON ai_platform.internal_users USING (role='owner' AND account_type='internal' AND status='active' AND must_change_password IS FALSE);",
  "QUOTED_LITERAL_COLLISION",
);
drift(
  "CREATE POLICY synthetic_otp_broad_select ON ai_platform.internal_users FOR SELECT TO engineering_owner_otp_dev_login USING (true);",
  "DROP POLICY synthetic_otp_broad_select ON ai_platform.internal_users;",
  "EXTRA_SELECT_POLICY",
);
drift(
  "GRANT SELECT(password_hash) ON ai_platform.internal_users TO engineering_owner_otp_dev_login;",
  "REVOKE SELECT(password_hash) ON ai_platform.internal_users FROM engineering_owner_otp_dev_login;",
  "EXTRA_SECRET_COLUMN",
);
drift(
  "GRANT UPDATE(status) ON ai_platform.internal_users TO engineering_owner_otp_dev_login;",
  "REVOKE UPDATE(status) ON ai_platform.internal_users FROM engineering_owner_otp_dev_login;",
  "COLUMN_UPDATE",
);
drift(
  "GRANT TRUNCATE ON ai_platform.internal_users TO engineering_owner_otp_dev_login;",
  "REVOKE TRUNCATE ON ai_platform.internal_users FROM engineering_owner_otp_dev_login;",
  "TRUNCATE",
);
drift(
  "ALTER TABLE ai_platform.internal_users DISABLE ROW LEVEL SECURITY;",
  "ALTER TABLE ai_platform.internal_users ENABLE ROW LEVEL SECURITY;",
  "RLS_DISABLED",
);
query("CREATE ROLE cst_v3_synthetic_parent NOLOGIN;");
drift(
  "GRANT cst_v3_synthetic_parent TO engineering_owner_otp_dev_login;",
  "REVOKE cst_v3_synthetic_parent FROM engineering_owner_otp_dev_login;",
  "ROLE_MEMBERSHIP",
);
query("DROP ROLE cst_v3_synthetic_parent;");
console.log("CST_DEV_OWNER_OTP_V3_EFFECTIVE_SCOPE_NEGATIVE_QA_PASS");
