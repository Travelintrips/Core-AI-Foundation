/**
 * Issue1947: true core -> PostgreSQL17 transactional OTP/replay/receipt E2E.
 * Disposable fixture only, with a fake mailbox and synthetic evidence.
 * Never connect to Supabase, VPS, Owner email, SMTP or a real user account.
 */
import assert from "node:assert/strict";
import { Pool } from "@workspace/db/pg";
import {
  createEngineeringOwnerOtp,
  CST_DEV_PROJECT,
  type ReviewEvidence,
  type OwnerIdentity,
  type SessionContext,
} from "../../../src/services/engineeringOwnerOtpCore.js";
import { createEngineeringOwnerOtpPgStore } from "../../../src/services/engineeringOwnerOtpPg.js";

const socket=process.env["OTP_PG17_SOCKET_DIR"]??"";
if(process.env["GITHUB_ACTIONS"]!=="true" ||
  process.env["OTP_PG17_SYNTHETIC_ONLY"]!=="true" ||
  !/^\/tmp\/cst-issue1947-otp-e2e-[A-Za-z0-9]{6,}$/.test(socket)){
  throw new Error("OTP_PG17_E2E_SYNTHETIC_RUNNER_ONLY");
}
const pepper=Buffer.alloc(32,0x3b).toString("base64url");
const otherPepper=Buffer.alloc(32,0x3c).toString("base64url");
const origin="https://dev-ai-task.cstlogistic.co.id";
const evidence:ReviewEvidence={
  reviewId:"issue1947-stage2-owner-review",
  project:CST_DEV_PROJECT,
  environment:"development",
  sourceSha:"a".repeat(40),
  manifestSha256:"b".repeat(64),
  reviewerReportSha256:"c".repeat(64),
  reviewerRunId:"synthetic-pg17-20261205",
  reviewerVerdict:"APPROVED",
};
const owner:OwnerIdentity={
  id:1,email:"owner@example.test",role:"owner",accountType:"internal",
  status:"active",mustChangePassword:false,
};
const pool=new Pool({
  host:socket,port:5432,user:"engineering_owner_otp_dev_login",database:"postgres",
  max:1,connectionTimeoutMillis:5000,
  application_name:"issue1947-disposable-otp-transaction-e2e",
});
let mailCode="",mailCalls=0;
const store=createEngineeringOwnerOtpPgStore(pool,pepper);
const core=createEngineeringOwnerOtp(evidence,origin,pepper,{
  store,
  sendOtp:async(email,code)=>{
    assert.equal(email,"owner@example.test");
    assert.match(code,/^[0-9]{8}$/);
    mailCode=code;mailCalls++;
    return {ok:true};
  },
});
const token="synthetic-test-session-"+("X".repeat(88));
function session(o:OwnerIdentity=owner,t:string=token):SessionContext{
  return {owner:o,origin,sessionToken:t,csrf:core.csrfForSession(t)};
}
function noAuthority(result:Record<string,unknown>) {
  assert.equal(result.implementationAuthorized,false);
  assert.equal(result.mergePermitted,false);
  assert.equal(result.deployPermitted,false);
  assert.equal(result.dispatchPermitted,false);
  assert.equal(result.releaseDecision,"NO_GO");
}
async function run() {
  // Ensure this is the literal fixture, not a live database or elevated role.
  const id=await pool.query(
    "SELECT current_database() AS db,current_user AS db_role,session_user AS login_role, "+
    "(SELECT COUNT(*)::integer FROM ai_platform.internal_users) AS visible_owners"
  );
  assert.equal(id.rows.length,1);
  assert.equal(id.rows[0].db,"postgres");
  assert.equal(id.rows[0].db_role,"engineering_owner_otp_dev_login");
  assert.equal(id.rows[0].login_role,"engineering_owner_otp_dev_login");
  assert.equal(id.rows[0].visible_owners,1);

  const issue=await core.issue(session(),"APPROVED_DESIGN_ONLY");
  assert.equal(issue.code,"OTP_SENT");
  assert.equal(mailCalls,1);
  assert.equal(typeof issue.challengeId,"string");
  assert.match(mailCode,/^[0-9]{8}$/);
  noAuthority(issue);
  const challenge=issue.challengeId!;

  const before=await core.readback(session(),challenge);
  assert.equal(before.code,"EXPIRED_OR_REPLAYED");
  noAuthority(before);

  const wrong=mailCode==="00000000"?"00000001":"00000000";
  const rejected=await core.confirm(session(),challenge,"APPROVED_DESIGN_ONLY",wrong);
  assert.equal(rejected.code,"OTP_INVALID");
  noAuthority(rejected);
  const counter=await pool.query(
    "SELECT attempts FROM ai_platform.engineering_owner_otp_challenges WHERE challenge_id=$1",
    [challenge]
  );
  assert.equal(counter.rows[0]?.attempts,1);

  const confirmed=await core.confirm(session(),challenge,"APPROVED_DESIGN_ONLY",mailCode);
  assert.equal(confirmed.code,"RECEIPT_RECORDED");
  assert.equal(confirmed.ownerApprovalRecorded,true);
  assert.match(confirmed.receiptSha256??"",/^[a-f0-9]{64}$/);
  noAuthority(confirmed);

  const replay=await core.confirm(session(),challenge,"APPROVED_DESIGN_ONLY",mailCode);
  assert.equal(replay.code,"EXPIRED_OR_REPLAYED");
  noAuthority(replay);

  const receipt=await core.readback(session(),challenge);
  assert.equal(receipt.code,"RECEIPT_FOUND");
  assert.equal(receipt.receiptId,confirmed.receiptId);
  assert.equal(receipt.receiptSha256,confirmed.receiptSha256);
  assert.equal(receipt.ownerApprovalRecorded,true);
  noAuthority(receipt);

  const replayProof=await pool.query(
    "SELECT c.status,c.attempts, "+
    "(SELECT COUNT(*)::integer FROM ai_platform.engineering_owner_otp_decisions "+
    " WHERE challenge_id=$1) AS receipt_count "+
    "FROM ai_platform.engineering_owner_otp_challenges c WHERE c.challenge_id=$1",
    [challenge]
  );
  assert.equal(replayProof.rows[0]?.status,"CONSUMED");
  assert.equal(replayProof.rows[0]?.attempts,2);
  assert.equal(replayProof.rows[0]?.receipt_count,1);

  const otherSession=await core.readback(session(owner,token+"different"),challenge);
  assert.equal(otherSession.code,"CONTEXT_MISMATCH");
  const otherOwner=await core.readback(session({...owner,id:2}),challenge);
  assert.equal(otherOwner.code,"EXPIRED_OR_REPLAYED");
  const otherEvidence=createEngineeringOwnerOtp(
    {...evidence,reviewerRunId:"synthetic-another-run-20261205"},
    origin,pepper,{store,sendOtp:async()=>({ok:false})}
  );
  assert.equal((await otherEvidence.readback(session(),challenge)).code,"CONTEXT_MISMATCH");

  // The app-only MAC key is not stored in PostgreSQL: a different reader key
  // must not accept an otherwise self-consistent receipt from the same DB.
  // Keep ALL request/session/Owner/context derivation unchanged; change
  // ONLY the receipt verifier's private MAC key. This isolates MAC failure
  // from ordinary authorization or evidence-binding failure.
  const badKeyCore=createEngineeringOwnerOtp(evidence,origin,pepper,{
    store:createEngineeringOwnerOtpPgStore(pool,otherPepper),
    sendOtp:async()=>({ok:false}),
  });
  const badKeyResult=await badKeyCore.readback(session(),challenge);
  assert.equal(badKeyResult.code,"STORE_UNAVAILABLE");
  noAuthority(badKeyResult);
  const legitimateAfterBadKey=await core.readback(session(),challenge);
  assert.equal(legitimateAfterBadKey.code,"RECEIPT_FOUND");
  assert.equal(legitimateAfterBadKey.receiptSha256,confirmed.receiptSha256);

  const issue2=await core.issue(session(),"REVISE");
  assert.equal(issue2.code,"OTP_SENT");
  const secondCode=mailCode;
  // Pool(max=1) and role CONNECTION LIMIT 1 intentionally serialize
  // these duplicate requests. This proves idempotent replay protection,
  // NOT parallel independent database transactions/race resistance.
  const concurrent=await Promise.all([
    core.confirm(session(),issue2.challengeId!,"REVISE",secondCode),
    core.confirm(session(),issue2.challengeId!,"REVISE",secondCode),
  ]);
  assert.deepEqual(concurrent.map(r=>r.code).sort(),
    ["EXPIRED_OR_REPLAYED","RECEIPT_RECORDED"].sort());
  for (const r of concurrent) noAuthority(r);
  const second=await core.readback(session(),issue2.challengeId!);
  assert.equal(second.code,"RECEIPT_FOUND");
  assert.equal(second.ownerApprovalRecorded,false);
  noAuthority(second);
  const n=await pool.query(
    "SELECT COUNT(*)::integer AS receipts FROM ai_platform.engineering_owner_otp_decisions"
  );
  assert.equal(n.rows[0]?.receipts,2);

  console.log("CST_DEV_OTP_SYNTHETIC_PG17_ISSUE_CONSUME_READBACK_PASS");
  console.log("CST_DEV_OTP_SYNTHETIC_PG17_SERIALIZED_DUPLICATE_DENIAL_PASS");
  console.log("CST_DEV_OTP_SYNTHETIC_PG17_RECEIPT_HMAC_BINDING_PASS");
  console.log("NO_LIVE_DB_NO_OWNER_EMAIL_NO_PROD_NO_AUTHORIZATION");
}
try {
  await run();
} finally {
  await pool.end();
}
