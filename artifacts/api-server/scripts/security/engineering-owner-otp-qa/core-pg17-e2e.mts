/**
 * Issue1947: actual Owner OTP core + restricted PG store on temporary PG17.
 * ONLY the preexisting network-none GitHub Actions fixture is allowed.
 * No Supabase / GPT02 / SMTP / real Owner session / PROD code executed.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { qaSql } from "./pg17-qa-query.mjs";
import { Pool } from "@workspace/db/pg";
import {
  createEngineeringOwnerOtp, type ReviewEvidence, type SessionContext,
} from "../../../src/services/engineeringOwnerOtpCore.js";
import { createEngineeringOwnerOtpPgStore } from "../../../src/services/engineeringOwnerOtpPg.js";
import { loadScopedOtpOwner } from "../../../src/services/engineeringOwnerOtpScopedOwnerRead.js";

const ROLE = "engineering_owner_otp_dev_login";
const EXPECTED_PROJECT = "xssrfshdrtdfupgqwfdw";
const expectedSocket = join(process.env.RUNNER_TEMP ?? "", "cst-otp-pg17-socket");

const native=process.env.CST_OWNER_OTP_NATIVE_PG17_QA==="true";
if(native) {
  if(process.env.CST_OWNER_OTP_SYNTHETIC_QA!=="true") {
    console.error("CST_DEV_OWNER_OTP_LOCAL_CORE_QA_SCOPE_BLOCKED");
    process.exit(2);
  }
  qaSql("SELECT 1;"); // Verify ephemeral cluster marker and loopback before PG access.
} else if (process.env.GITHUB_ACTIONS !== "true" ||
    process.env.CST_OWNER_OTP_SYNTHETIC_QA !== "true" ||
    !process.env.RUNNER_TEMP ||
    process.env.CST_OWNER_OTP_PG17_SOCKET !== expectedSocket ||
    !existsSync(join(expectedSocket, ".s.PGSQL.5432"))) {
  console.error("CST_DEV_OWNER_OTP_PG17_CORE_E2E_SCOPE_BLOCKED");
  process.exit(2);
}

const pool = new Pool(native ? {
  host:"127.0.0.1", port:Number(process.env.CST_OWNER_OTP_NATIVE_PG_PORT),
  database:"postgres",user:ROLE,password:process.env.PGPASSWORD,ssl:false,
  max:1,connectionTimeoutMillis:5000,idleTimeoutMillis:1000,
  application_name:"issue1947-synthetic-core-native-local-only",
} : {
  host: expectedSocket, port: 5432, database: "postgres",
  user: ROLE, max: 1, connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 1000,
  application_name: "issue1947-synthetic-core-e2e-no-network",
});
const evidence: ReviewEvidence = {
  reviewId: "issue1947-stage2-owner-review",
  project: EXPECTED_PROJECT,
  environment: "development",
  sourceSha: "a".repeat(40),
  manifestSha256: "b".repeat(64),
  reviewerReportSha256: "c".repeat(64),
  reviewerRunId: "offline-pg17-reviewer-synthetic",
  reviewerVerdict: "APPROVED",
};
const origin = "https://dev-ai-task.cstlogistic.co.id";
let checkpoint = "BOOTSTRAP";
let deliveredOtp: string | null = null;
let deliveryCount = 0;

function checkNoReleasePermit(result: {
  releaseDecision: string; implementationAuthorized: boolean;
  mergePermitted: boolean; deployPermitted: boolean; dispatchPermitted: boolean;
}) {
  assert.equal(result.releaseDecision, "NO_GO");
  assert.equal(result.implementationAuthorized, false);
  assert.equal(result.mergePermitted, false);
  assert.equal(result.deployPermitted, false);
  assert.equal(result.dispatchPermitted, false);
}

async function main(): Promise<void> {
  checkpoint = "RESTRICTED_ROLE_SESSION";
  const role = await pool.query("SELECT current_user AS actor,session_user AS login, current_database() AS db");
  assert.equal(role.rows.length, 1);
  assert.deepEqual(role.rows[0], {actor: ROLE, login: ROLE, db: "postgres"});
  console.log("CST_DEV_SYNTHETIC_BACKEND_ROLE_BOUND_PASS");

  checkpoint = "V3_SCOPED_OWNER_READ";
  const owner = await loadScopedOtpOwner(pool, {id:1});
  assert.ok(owner);
  assert.equal(owner.email, "owner@example.test");
  assert.equal(owner.role, "owner");
  const byEmail = await loadScopedOtpOwner(pool, {email:"OWNER@example.test"});
  assert.equal(byEmail?.id, 1);
  assert.equal(await loadScopedOtpOwner(pool, {id:2}), null);
  console.log("CST_DEV_SYNTHETIC_V3_OWNER_LOOKUP_PASS");

  checkpoint = "ISSUE_AND_SMTP_STUB";
  const key = randomBytes(32).toString("base64url");
  const otp = createEngineeringOwnerOtp(evidence, origin, key, {
    store: createEngineeringOwnerOtpPgStore(pool, key),
    // Only a local in-memory capture. This is NOT real email/SMS.
    sendOtp: async (email, code) => {
      assert.equal(email,"owner@example.test");
      assert.match(code, /^[0-9]{8}$/);
      deliveryCount++;
      deliveredOtp=code;
      return {ok:true};
    },
  });
  const token = randomBytes(48).toString("base64url");
  const session: SessionContext = {
    owner, sessionToken: token, origin, csrf: otp.csrfForSession(token),
  };
  const summary=otp.summary();
  assert.equal(summary.implementationAuthorized,false);
  assert.equal(summary.mergePermitted,false);
  assert.equal(summary.deployPermitted,false);
  const issued = await otp.issue(session,"APPROVED_DESIGN_ONLY");
  assert.equal(issued.code,"OTP_SENT");
  assert.ok(issued.challengeId);
  assert.equal(deliveryCount,1);
  assert.ok(deliveredOtp);
  checkNoReleasePermit(issued);
  console.log("CST_DEV_SYNTHETIC_PG17_OTP_ISSUE_PASS");

  checkpoint = "WRONG_OTP_ATTEMPT";
  const wrongOtp = deliveredOtp === "00000000" ? "00000001" : "00000000";
  const invalid = await otp.confirm(session,issued.challengeId,"APPROVED_DESIGN_ONLY",wrongOtp);
  assert.equal(invalid.code,"OTP_INVALID");
  assert.equal(invalid.ownerApprovalRecorded,false);
  checkNoReleasePermit(invalid);
  const wrongCount = await pool.query(
    "SELECT attempts FROM ai_platform.engineering_owner_otp_challenges WHERE challenge_id=$1",
    [issued.challengeId],
  );
  assert.equal(wrongCount.rows[0]?.attempts,1);
  console.log("CST_DEV_SYNTHETIC_PG17_WRONG_OTP_MONOTONIC_PASS");

  checkpoint = "CONFIRM_AND_RECEIPT";
  // PostgreSQL treats UUID case-insensitively: exact same OTP must still work.
  const mixedCaseChallengeId = issued.challengeId.toUpperCase();
  const confirmed = await otp.confirm(
    session,mixedCaseChallengeId,"APPROVED_DESIGN_ONLY",deliveredOtp,
  );
  assert.equal(confirmed.code,"RECEIPT_RECORDED");
  assert.equal(confirmed.ownerApprovalRecorded,true);
  assert.ok(confirmed.receiptId);
  assert.match(confirmed.receiptSha256 ?? "",/^[0-9a-f]{64}$/);
  checkNoReleasePermit(confirmed);

  checkpoint = "RECEIPT_HMAC_READBACK";
  const readback = await otp.readback(session,mixedCaseChallengeId);
  assert.equal(readback.code,"RECEIPT_FOUND");
  console.log("CST_DEV_SYNTHETIC_PG17_MIXED_CASE_UUID_CANONICAL_PASS");
  assert.equal(readback.receiptId,confirmed.receiptId);
  assert.equal(readback.receiptSha256,confirmed.receiptSha256);
  checkNoReleasePermit(readback);
  console.log("CST_DEV_SYNTHETIC_PG17_HMAC_RECEIPT_READBACK_PASS");

  checkpoint = "HMAC_WRONG_KEY_DENIED";
  const unrelatedKey = randomBytes(32).toString("base64url");
  const alternate = createEngineeringOwnerOtp(evidence,origin,unrelatedKey,{
    store:createEngineeringOwnerOtpPgStore(pool,unrelatedKey),
    sendOtp:async () => {throw new Error("synthetic mail forbidden");},
  });
  const mismatch = await alternate.readback(session,issued.challengeId);
  assert.equal(mismatch.code,"STORE_UNAVAILABLE");
  assert.equal(mismatch.ownerApprovalRecorded,false);
  checkNoReleasePermit(mismatch);
  console.log("CST_DEV_SYNTHETIC_PG17_WRONG_HMAC_KEY_DENIED_PASS");

  checkpoint = "TAMPERED_HMAC_DENIED";
  // Only this disposable PG17 fixture has a superuser for deliberate
  // corruption. The actual OTP service pool NEVER acquires these rights.
  const admin = new Pool(native ? {
    host:"127.0.0.1",port:Number(process.env.CST_OWNER_OTP_NATIVE_PG_PORT),
    database:"postgres",user:"postgres",password:process.env.PGPASSWORD,ssl:false,
    max:1,connectionTimeoutMillis:5000,
  } : {
    host:expectedSocket,port:5432,database:"postgres",user:"postgres",
    max:1,connectionTimeoutMillis:5000,
  });
  let savedMac: string | null = null;
  try{
    const original = await admin.query(
      "SELECT receipt_mac FROM ai_platform.engineering_owner_otp_decisions " +
      "WHERE receipt_id=$1",
      [confirmed.receiptId],
    );
    assert.equal(original.rows.length,1);
    savedMac=original.rows[0].receipt_mac;
    assert.match(savedMac ?? "",/^[0-9a-f]{64}$/);
    const corrupt=savedMac === "f".repeat(64) ? "0".repeat(64) : "f".repeat(64);
    await admin.query(
      "UPDATE ai_platform.engineering_owner_otp_decisions SET receipt_mac=$1 " +
      "WHERE receipt_id=$2",[corrupt,confirmed.receiptId],
    );
    const tampered = await otp.readback(session,issued.challengeId);
    assert.equal(tampered.code,"STORE_UNAVAILABLE");
    assert.equal(tampered.ownerApprovalRecorded,false);
    checkNoReleasePermit(tampered);
  }finally{
    if(savedMac!==null){
      await admin.query(
        "UPDATE ai_platform.engineering_owner_otp_decisions SET receipt_mac=$1 " +
        "WHERE receipt_id=$2",[savedMac,confirmed.receiptId],
      );
    }
    await admin.end();
  }
  const restored=await otp.readback(session,issued.challengeId);
  assert.equal(restored.code,"RECEIPT_FOUND");
  assert.equal(restored.receiptSha256,confirmed.receiptSha256);
  checkNoReleasePermit(restored);
  console.log("CST_DEV_SYNTHETIC_PG17_TAMPERED_HMAC_DENIED_PASS");

  checkpoint = "REPLAY_DENIED";
  const replay = await otp.confirm(session,issued.challengeId,"APPROVED_DESIGN_ONLY",deliveredOtp);
  assert.equal(replay.code,"EXPIRED_OR_REPLAYED");
  assert.equal(replay.ownerApprovalRecorded,false);
  checkNoReleasePermit(replay);
  const counts = await pool.query(
    "SELECT (SELECT count(*)::integer FROM ai_platform.engineering_owner_otp_challenges) AS challenges," +
    "(SELECT count(*)::integer FROM ai_platform.engineering_owner_otp_decisions) AS receipts",
  );
  assert.deepEqual(counts.rows[0],{challenges:1,receipts:1});
  console.log("CST_DEV_SYNTHETIC_PG17_ONE_RECEIPT_REPLAY_DENIED_PASS");
  console.log("CST_DEV_OWNER_OTP_PG17_REAL_CORE_STORE_E2E_PASS");
  console.log("SYNTHETIC_ONLY__NO_LIVE_DB_NO_REAL_SMTP_NO_OWNER_APPROVAL_NO_DEPLOY");
}

main().catch(err => {
  // Do not log SQL parameters, synthetic OTP values or exception bodies.
  const kind = err instanceof Error ? err.name : "unknown";
  console.error("CST_DEV_OWNER_OTP_CORE_E2E_FAIL stage="+checkpoint+" errorType="+kind);
  process.exitCode=1;
}).finally(async()=>{await pool.end().catch(()=>undefined);});
