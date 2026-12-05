// CST-DEV Issue #1947. Runs only inside GitHub Actions disposable PG17,
// after the inert schema and its synthetic checks are installed.
// Does not read credentials or connect to live DEV/PROD.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const container = "cst-dev-owner-otp-pg17-qa";
const source = readFileSync(
  "artifacts/api-server/src/services/engineeringOwnerOtpPg.ts", "utf8");
const delim = String.fromCharCode(96);
const startLabel = "const r=await client.query(" + delim;
const begin = source.indexOf(startLabel);
assert.ok(begin >= 0, "Runtime role guard query must exist");
const after = source.slice(begin + startLabel.length);
const end = after.indexOf(delim + ");");
assert.ok(end > 0, "Role guard end delimiter required");
const guardSql = after.slice(0, end).trim();
assert.match(guardSql, /^SELECT\b/i);
assert.ok(!guardSql.includes(";"), "Role guard must be a single SELECT");
assert.ok(!guardSql.includes("$" + "{"), "No interpolated SQL permitted");

function run(sql) {
  const args = ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1",
    "-U", "postgres", "-d", "postgres", "-t", "-A"];
  const result = spawnSync("docker", args, {
    input: sql + "\n", encoding: "utf8", timeout: 15000,
  });
  assert.equal(result.status, 0, "Disposable PG SQL failed: " +
    (result.stderr || "").slice(-300));
  return result.stdout.trim();
}
function probe() {
  const output = run("BEGIN;\nSET LOCAL ROLE engineering_owner_otp_dev_login;\n" +
    "SELECT row_to_json(t) FROM (" + guardSql + ") AS t;\nROLLBACK;");
  const json = output.split(/\r?\n/).find(line => line.trim().startsWith("{"));
  assert.ok(json, "Role guard did not return JSON");
  return JSON.parse(json);
}
const expected = {
  name: "engineering_owner_otp_dev_login",
  canLogin: true, canInherit: false, connectionLimit: 1,
  notExpired: true, bypassRls: false, createRole: false,
  createDb: false, superuser: false, parentMemberships: 0,
  ownedSchemas: 0, ownedDatabases: 0,
  canCreateInSchema: false, canCreateInDatabase: false,
  canSelectChallenge: true, canInsertChallenge: true,
  canUpdateChallenge: false, canUpdateAnyChallengeColumn: true,
  canUpdateStatus: true, canUpdateAttempts: true,
  canUpdateOtpSent: true, canUpdateConsumed: true,
  canUpdateImmutableChallengeColumn: false, canDeleteChallenge: false,
  canTruncateChallenge: false, canReferenceChallenge: false,
  canTriggerChallenge: false, canMaintainChallenge: false,
  canSelectReceipt: true, canInsertReceipt: true,
  canUpdateReceipt: false, canUpdateAnyReceiptColumn: false,
  canDeleteReceipt: false, canTruncateReceipt: false,
  canReferenceReceipt: false, canTriggerReceipt: false,
  canMaintainReceipt: false, forceRlsTables: 2,
  allPolicies: 5, exactPolicies: 5,
  receiptMacColumn: 1, v2EnforcementTriggers: 1,
};
const allowed = row => Object.keys(row).sort().join(",") ===
  Object.keys(expected).sort().join(",") &&
  Object.entries(expected).every(([k, v]) => row[k] === v);

// Alter only synthetic role. The container has --network none and is deleted
// by the parent workflow unconditionally.
run("ALTER ROLE engineering_owner_otp_dev_login LOGIN CONNECTION LIMIT 1 " +
  "VALID UNTIL '2027-01-31 00:00:00+00';");
assert.ok(allowed(probe()), "Baseline guard must PASS after synthetic LOGIN");
console.log("QA_ROLE_BASELINE_PASS");

run("GRANT UPDATE(decision) ON ai_platform.engineering_owner_otp_decisions " +
  "TO engineering_owner_otp_dev_login;");
const column = probe();
assert.equal(column.canUpdateAnyReceiptColumn, true);
assert.equal(allowed(column), false);
run("REVOKE UPDATE(decision) ON ai_platform.engineering_owner_otp_decisions " +
  "FROM engineering_owner_otp_dev_login;");
console.log("QA_COLUMN_UPDATE_DRIFT_DENIED");

// Verify runtime guard detects missing/disabled V2 transition enforcement.
run("ALTER TABLE ai_platform.engineering_owner_otp_challenges " +
  "DISABLE TRIGGER engineering_owner_otp_transition_guard_v2;");
const disabled = probe();
assert.equal(disabled.v2EnforcementTriggers, 0);
assert.equal(allowed(disabled), false);
run("ALTER TABLE ai_platform.engineering_owner_otp_challenges " +
  "ENABLE TRIGGER engineering_owner_otp_transition_guard_v2;");
assert.ok(allowed(probe()), "V2 trigger restoration must reinstate baseline");
console.log("QA_V2_TRIGGER_DISABLED_DENIED");

run("GRANT UPDATE(decision) ON ai_platform.engineering_owner_otp_challenges " +
  "TO engineering_owner_otp_dev_login;");
const challengeColumn=probe();
assert.equal(challengeColumn.canUpdateImmutableChallengeColumn,true);
assert.equal(allowed(challengeColumn),false);
run("REVOKE UPDATE(decision) ON ai_platform.engineering_owner_otp_challenges " +
  "FROM engineering_owner_otp_dev_login;");
console.log("QA_CHALLENGE_IMMUTABLE_COLUMN_UPDATE_DENIED");

run("ALTER POLICY engineering_owner_otp_challenge_update " +
  "ON ai_platform.engineering_owner_otp_challenges USING (true) WITH CHECK (true);");
const policy = probe();
assert.equal(policy.exactPolicies, 4);
assert.equal(allowed(policy), false);
run("ALTER POLICY engineering_owner_otp_challenge_update " +
  "ON ai_platform.engineering_owner_otp_challenges " +
  "USING (project = 'xssrfshdrtdfupgqwfdw') " +
  "WITH CHECK (project = 'xssrfshdrtdfupgqwfdw');");
console.log("QA_POLICY_BODY_DRIFT_DENIED");

run("CREATE POLICY engineering_owner_otp_synthetic_extra ON " +
  "ai_platform.engineering_owner_otp_decisions FOR DELETE " +
  "TO engineering_owner_otp_dev_login USING (true);");
const extra = probe();
assert.equal(extra.allPolicies, 6);
assert.equal(allowed(extra), false);
run("DROP POLICY engineering_owner_otp_synthetic_extra ON " +
  "ai_platform.engineering_owner_otp_decisions;");
console.log("QA_EXTRA_POLICY_DENIED");

run("GRANT DELETE ON ai_platform.engineering_owner_otp_challenges " +
  "TO engineering_owner_otp_dev_login;");
const deleteResult = probe();
assert.equal(deleteResult.canDeleteChallenge, true);
assert.equal(allowed(deleteResult), false);
run("REVOKE DELETE ON ai_platform.engineering_owner_otp_challenges " +
  "FROM engineering_owner_otp_dev_login;");
console.log("QA_CHALLENGE_DELETE_DENIED");

run("ALTER SCHEMA ai_platform OWNER TO engineering_owner_otp_dev_login;");
const schema = probe();
assert.equal(schema.ownedSchemas, 1);
assert.equal(allowed(schema), false);
run("ALTER SCHEMA ai_platform OWNER TO postgres;");
// PostgreSQL ownership changes may drop privileges granted to the former
// schema owner; restore the original explicit USAGE grant in this isolated
// disposable database before testing the next privilege-drift class.
run("GRANT USAGE ON SCHEMA ai_platform TO engineering_owner_otp_dev_login;");
assert.ok(allowed(probe()), "Schema ownership restore must reinstate baseline");
console.log("QA_SCHEMA_OWNER_ESCALATION_DENIED");

run("CREATE ROLE cst_otp_qa_parent_role NOLOGIN;");
run("GRANT cst_otp_qa_parent_role TO engineering_owner_otp_dev_login;");
const membership = probe();
assert.equal(membership.parentMemberships, 1);
assert.equal(allowed(membership), false);
run("REVOKE cst_otp_qa_parent_role FROM engineering_owner_otp_dev_login;");
run("DROP ROLE cst_otp_qa_parent_role;");
console.log("QA_PARENT_ROLE_MEMBERSHIP_DENIED");

assert.ok(allowed(probe()), "Restored synthetic baseline must PASS");
console.log("CST_DEV_OWNER_OTP_PG17_REAL_GUARD_NEGATIVE_QA_9_9_PASS");
