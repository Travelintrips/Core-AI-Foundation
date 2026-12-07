import { describe, expect, it } from "vitest";
import { createHash, createHmac } from "node:crypto";
import { createEngineeringStage2DesignPgStore } from "../engineeringStage2DesignOtpPg.js";
import type { ReadbackCheck } from "../engineeringStage2DesignOtpCore.js";

// A strict fake PG connection: no network, migration, real OTP or Owner action.
const secret=Buffer.alloc(32,29).toString("base64url");
const sha=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const challengeId="11111111-1111-4111-8111-111111111111";
const receiptId="22222222-2222-4222-8222-222222222222";
const recordedAt=new Date("2026-12-05T10:00:00.000Z");
const expected:ReadbackCheck={
  challengeId,ownerId:27,reviewId:"issue1947-p1-terminal-e2e-design-20261206",
  project:"xssrfshdrtdfupgqwfdw",sourceSha:"a".repeat(40),
  manifestSha256:"b".repeat(64),reviewerReportSha256:"c".repeat(64),
  reviewerRunId:"review-run-20261205",reviewerVerdict:"APPROVED",
  sessionSha256:"d".repeat(64),emailHmac:"e".repeat(64),
};
function scenario(
  receiptMac:"valid"|"missing"|"fabricated"|"cross-challenge",
  triggerEnabled=true,
  sqlTrace:string[]=[],
  failReceiptSelect=false,
){
  const decision="APPROVED_DESIGN_ONLY";
  const payload=JSON.stringify({
    protocol:"CST_DEV_STAGE2_P1_DESIGN_OTP_V1",
    purpose:"P1_TERMINAL_E2E_DESIGN_ONLY",environment:"development",verifierVersion:1,
    receiptId,challengeId,ownerId:expected.ownerId,decision,
    ...Object.fromEntries(Object.entries(expected).filter(([key])=>
      key!=="challengeId" && key!=="ownerId"
    )),
    nonceSha256:"f".repeat(64),verifiedAt:recordedAt.toISOString(),
  });
  const validMac=createHmac("sha256",Buffer.from(secret,"base64url"))
    .update("CST_DEV_STAGE2_DESIGN_RECEIPT_AUTH_V1:"+challengeId+":27:"+payload,"utf8")
    .digest("hex");
  const row={
    receipt_id:receiptId,challenge_id:challengeId,owner_id:27,decision,
    payload_text:payload,payload_sha256:sha(payload),
    receipt_mac:receiptMac==="valid"?validMac:
      receiptMac==="missing"?null:
      receiptMac==="fabricated"?sha(payload):
      createHmac("sha256",Buffer.from(secret,"base64url"))
        .update("CST_DEV_STAGE2_DESIGN_RECEIPT_AUTH_V1:other:27:"+payload,"utf8")
        .digest("hex"),
    recorded_at:recordedAt,challenge_decision:decision,
    challenge_status:"CONSUMED",challenge_consumed_at:recordedAt,
    challenge_nonce_sha256:"f".repeat(64),
    review_id:expected.reviewId,project:expected.project,
    source_sha:expected.sourceSha,manifest_sha256:expected.manifestSha256,
    reviewer_report_sha256:expected.reviewerReportSha256,
    reviewer_run_id:expected.reviewerRunId,reviewer_verdict:expected.reviewerVerdict,
    session_sha256:expected.sessionSha256,email_hmac:expected.emailHmac,
  };
  const guard={
    name:"engineering_stage2_design_dev_login",canLogin:true,canInherit:false,
    connectionLimit:1,notExpired:true,bypassRls:false,createRole:false,
    createDb:false,superuser:false,parentMemberships:0,ownedSchemas:0,
    ownedDatabases:0,canCreateInSchema:false,canCreateInDatabase:false,
    canSelectChallenge:true,canInsertChallenge:true,canUpdateChallenge:false,
    canUpdateAnyChallengeColumn:true,canUpdateStatus:true,canUpdateAttempts:true,
    canUpdateOtpSent:true,canUpdateConsumed:true,
    canUpdateImmutableChallengeColumn:false,canDeleteChallenge:false,
    canTruncateChallenge:false,canReferenceChallenge:false,
    canTriggerChallenge:false,canMaintainChallenge:false,
    canSelectReceipt:true,canInsertReceipt:true,canUpdateReceipt:false,
    canUpdateAnyReceiptColumn:false,canDeleteReceipt:false,
    canTruncateReceipt:false,canReferenceReceipt:false,canTriggerReceipt:false,
    canMaintainReceipt:false,forceRlsTables:2,allPolicies:5,exactPolicies:5,
    receiptMacColumn:1,v2EnforcementTriggers:triggerEnabled?1:0,
  };
  const client={
    async query(sql:string){
      sqlTrace.push(sql);
      if(sql==="BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY" ||
         sql==="COMMIT" || sql==="ROLLBACK")return {rows:[]};
      if(sql.includes("FROM pg_roles r WHERE r.rolname=current_user"))
        return {rows:[guard]};
      if(sql.includes("engineering_stage2_design_decisions d JOIN")){
        if(failReceiptSelect)throw new Error("SYNTHETIC_PG_READBACK_FAILED");
        return {rows:[row]};
      }
      throw new Error("UNEXPECTED_SQL");
    },
    release(){sqlTrace.push("RELEASE")},

  };
  return createEngineeringStage2DesignPgStore({connect:async()=>client} as
    Parameters<typeof createEngineeringStage2DesignPgStore>[0],secret);
}
describe("CST-DEV Owner receipt application-key authentication",()=>{
  it("keeps role guard and receipt SELECT in one read-only repeatable-read snapshot",async()=>{
    const queries:string[]=[];
    const result=await scenario("valid",true,queries).receiptReadback(expected);
    expect(result.code).toBe("RECORDED");
    expect(queries[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    expect(queries[1]).toContain("FROM pg_roles r WHERE r.rolname=current_user");
    expect(queries[2]).toContain("engineering_stage2_design_decisions d JOIN");
    expect(queries[3]).toBe("COMMIT");
    expect(queries[4]).toBe("RELEASE");
    expect(queries).toHaveLength(5);
    expect(queries).not.toContain("BEGIN");
  });
  it("rolls back before pool release when a role/RLS guard fails",async()=>{
    const queries:string[]=[];
    await expect(scenario("valid",false,queries).receiptReadback(expected)).rejects.toThrow(
      "CST_DEV_STAGE2_DESIGN_DB_ROLE_OR_RLS_DRIFT"
    );
    expect(queries[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    expect(queries[1]).toContain("FROM pg_roles r WHERE r.rolname=current_user");
    expect(queries).not.toContainEqual(expect.stringContaining("engineering_stage2_design_decisions d JOIN"));
    expect(queries[2]).toBe("ROLLBACK");
    expect(queries[3]).toBe("RELEASE");
    expect(queries).toHaveLength(4);
  });
  it("rolls back a failed receipt SELECT before returning the connection",async()=>{
    const queries:string[]=[];
    await expect(scenario("valid",true,queries,true).receiptReadback(expected)).rejects.toThrow(
      "SYNTHETIC_PG_READBACK_FAILED"
    );
    expect(queries[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    expect(queries[1]).toContain("FROM pg_roles r WHERE r.rolname=current_user");
    expect(queries[2]).toContain("engineering_stage2_design_decisions d JOIN");
    expect(queries[3]).toBe("ROLLBACK");
    expect(queries[4]).toBe("RELEASE");
    expect(queries).not.toContain("COMMIT");
  });
  it("accepts a correctly signed immutable receipt only",async()=>{
    expect((await scenario("valid").receiptReadback(expected)).code).toBe("RECORDED");
  });
  it.each(["missing","fabricated","cross-challenge"] as const)(
    "refuses %s receipt MAC even with self-consistent SHA256 and DB columns",async kind=>{
      const result=await scenario(kind).receiptReadback(expected);
      expect(result.code).toBe("STORE_UNAVAILABLE");
      expect(result.receiptId).toBeUndefined();
    },
  );
  it("fails closed on missing or disabled V2 trigger",async()=>{
    await expect(scenario("valid",false).receiptReadback(expected)).rejects.toThrow(
      "CST_DEV_STAGE2_DESIGN_DB_ROLE_OR_RLS_DRIFT"
    );
  });
  it("fails closed on invalid signer key before connecting",()=>{
    expect(()=>createEngineeringStage2DesignPgStore({connect:async()=>{throw Error("unused")}},
      "not-a-valid-key")).toThrow("CST_DEV_OTP_RECEIPT_KEY_INVALID");
  });
});
