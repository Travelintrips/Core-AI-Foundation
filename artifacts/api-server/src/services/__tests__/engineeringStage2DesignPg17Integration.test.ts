/** Disposable PostgreSQL 17 only: NO LIVE CST-DEV credentials or DB access.
 * A caller must supply an isolated 127.0.0.1 test port and enable flag explicitly.
 */
import { describe, it, expect, afterAll } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "@workspace/db/pg";
import {
  createEngineeringStage2DesignOtp, engineeringStage2DesignContextDigest,
  type IssueRow,
} from "../engineeringStage2DesignOtpCore.js";
import { createEngineeringStage2DesignPgStore } from "../engineeringStage2DesignOtpPg.js";
import { loadScopedStage2DesignOwner } from "../engineeringStage2DesignScopedOwnerRead.js";
import type { ReviewEvidence } from "../engineeringStage2DesignOtpCore.js";

const allowed = process.env["CST_STAGE2_PG17_DISPOSABLE"] === "true";
const port = Number(process.env["CST_STAGE2_PG17_PORT"] ?? "");
const suite = allowed && Number.isInteger(port) && port >= 1024 && port <= 65535
  ? describe : describe.skip;
const secret=Buffer.alloc(32,73).toString("base64url");
const evidence:ReviewEvidence = {
  reviewId:"issue1947-p1-terminal-e2e-design-20261206",
  project:"xssrfshdrtdfupgqwfdw",environment:"development",
  sourceSha:"2e3ce873c919f01cd13db8ea1a1b813733926383",
  manifestSha256:"f8a50236abd8db83a69e45c8c8f264259ea37f27b835bd8b07c0464394ea8172",
  reviewerReportSha256:"b".repeat(64),
  reviewerRunId:"synthetic-reviewer-attestation-20261206",
  reviewerVerdict:"APPROVED",
};
suite("CST-DEV Stage2 P1 isolated PG17 OTP DESIGN_ONLY E2E",()=>{
  const pool=new Pool({
    host:"127.0.0.1",port,database:"postgres",user:"engineering_stage2_design_dev_login",
    max:1,connectionTimeoutMillis:3000,
  });
  afterAll(async()=>{await pool.end()});
  it("confirms once, verifies receipt MAC, rejects replay and keeps old OTP separate",async()=>{
    const store=createEngineeringStage2DesignPgStore(pool,secret);
    let otp="";
    const core=createEngineeringStage2DesignOtp(evidence,"https://dev-ai-task.cstlogistic.co.id",secret,{
      store,reviewerValid:()=>true,
      reviewerProofExpiresAtUtc:new Date(Date.now()+60*60_000).toISOString(),
      sendOtp:async(_email,code)=>{otp=code;return {ok:true}},
    });
    const token="synthetic-session-".repeat(8);
    const session={
      owner:{id:27,email:"owner@example.test",role:"owner",accountType:"internal",
        status:"active",mustChangePassword:false},
      sessionToken:token,origin:"https://dev-ai-task.cstlogistic.co.id",
      csrf:core.csrfForSession(token),
    };
    const issued=await core.issue(session,"APPROVED_DESIGN_ONLY");
    expect(issued.code).toBe("OTP_SENT");
    expect(otp).toMatch(/^[0-9]{8}$/);
    expect(issued.implementationAuthorized).toBe(false);
    const bad=await core.confirm(session,issued.challengeId!,"APPROVED_DESIGN_ONLY","99999999");
    expect(bad.code).toBe("OTP_INVALID");
    const confirmed=await core.confirm(session,issued.challengeId!,"APPROVED_DESIGN_ONLY",otp);
    expect(confirmed.code).toBe("RECEIPT_RECORDED");
    expect(confirmed.receiptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(confirmed.implementationAuthorized).toBe(false);
    expect(confirmed.mergePermitted).toBe(false);
    expect(confirmed.deployPermitted).toBe(false);
    expect(confirmed.dispatchPermitted).toBe(false);
    const readback=await core.readback(session,issued.challengeId!);
    expect(readback.code).toBe("RECEIPT_FOUND");
    expect(readback.receiptId).toBe(confirmed.receiptId);
    expect(readback.receiptSha256).toBe(confirmed.receiptSha256);
    expect((await core.confirm(session,issued.challengeId!,"APPROVED_DESIGN_ONLY",otp)).code)
      .toBe("EXPIRED_OR_REPLAYED");
    const rows=await pool.query(
      "SELECT count(*)::int AS n FROM ai_platform.engineering_stage2_design_decisions WHERE challenge_id=$1",
      [issued.challengeId]);
    expect(rows.rows[0].n).toBe(1);
    await expect(pool.query(
      "DELETE FROM ai_platform.engineering_stage2_design_decisions")).rejects.toThrow();
    await expect(pool.query(
      "SELECT count(*) FROM ai_platform.engineering_owner_otp_decisions")).rejects.toThrow();
  });
  it("authenticates Owner lookup with the actual dedicated Stage2 role and no old OTP privileges",async()=>{
    const byId=await loadScopedStage2DesignOwner(pool,{id:27});
    expect(byId).toEqual({id:27,email:"owner@example.test",role:"owner",
      accountType:"internal",status:"active",mustChangePassword:false});
    const byEmail=await loadScopedStage2DesignOwner(pool,{email:"OWNER@example.test"});
    expect(byEmail?.id).toBe(27);
    expect(await loadScopedStage2DesignOwner(pool,{id:28})).toBeNull();
    const legacy=await pool.query(
      "SELECT has_table_privilege(current_user,'ai_platform.engineering_owner_otp_challenges','SELECT') AS can_old_challenge,"+
      " has_table_privilege(current_user,'ai_platform.engineering_owner_otp_decisions','SELECT') AS can_old_receipt");
    expect(legacy.rows[0].can_old_challenge).toBe(false);
    expect(legacy.rows[0].can_old_receipt).toBe(false);
  });
  it("DB clock caps reviewer proof expiry and forbids consuming an expired OTP",async()=>{
    const store=createEngineeringStage2DesignPgStore(pool,secret);
    const challengeId=randomUUID();
    const expiry=new Date(Date.now()+3_000).toISOString();
    const sessionSha256="a".repeat(64);
    const emailHmac="b".repeat(64);
    const decision="APPROVED_DESIGN_ONLY" as const;
    const contextSha256=engineeringStage2DesignContextDigest(evidence,decision);
    const otpHmac="c".repeat(64);
    const row:IssueRow={
      challengeId,ownerId:27,decision,reviewId:evidence.reviewId,
      project:evidence.project,sourceSha:evidence.sourceSha,
      manifestSha256:evidence.manifestSha256,
      reviewerReportSha256:evidence.reviewerReportSha256,
      reviewerRunId:evidence.reviewerRunId,reviewerVerdict:evidence.reviewerVerdict,
      sessionSha256,emailHmac,contextSha256,otpHmac,
      nonceSha256:randomBytes(32).toString("hex"),
      reviewerProofExpiresAtUtc:expiry,
    };
    const issued=await store.issue(row);
    expect(issued).not.toBeNull();
    expect(new Date(issued!.expiresAt).getTime()).toBeLessThanOrEqual(Date.parse(expiry));
    expect(await store.markSent(challengeId)).toBe(true);
    const remaining=Date.parse(expiry)-Date.now()+125;
    if(remaining>0)await new Promise(resolve=>setTimeout(resolve,remaining));
    const consumed=await store.consumeOnce({
      challengeId,ownerId:27,decision,sessionSha256,emailHmac,contextSha256,otpHmac,
    });
    expect(consumed.code).toBe("EXPIRED_OR_REPLAYED");
    const result=await pool.query(
      "SELECT count(*)::int AS n FROM ai_platform.engineering_stage2_design_decisions WHERE challenge_id=$1",
      [challengeId],
    );
    expect(result.rows[0].n).toBe(0);
  });
  it("rejects expiry BETWEEN initial DB validation and atomic consumption update",async()=>{
    // Strict real-PostgreSQL interleaving: the adapter delays only the final
    // UPDATE statement, AFTER its preceding clock_timestamp() SELECT succeeds.
    // This tests the exact TOCTOU boundary, not a request already expired
    // before consumeOnce() starts. No change to production implementation.
    const expiry=new Date(Date.now()+4_000).toISOString();
    let intercepted=0;
    const delayedPool={
      connect:async()=>{
        const client=await pool.connect();
        return new Proxy(client,{
          get(target,property){
            if(property==="query"){
              return async (statement:string,params?:unknown[])=>{
                if(statement.startsWith(
                  "UPDATE ai_platform.engineering_stage2_design_challenges SET status='CONSUMED'"
                )){
                  ++intercepted;
                  await target.query(
                    "SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM("+
                    "$1::timestamptz-clock_timestamp())) + 0.25)::double precision)",
                    [expiry],
                  );
                }
                return target.query(statement,params);
              };
            }
            const value=Reflect.get(target,property,target);
            return typeof value==="function"?value.bind(target):value;
          },
        });
      },
    };
    const store=createEngineeringStage2DesignPgStore(delayedPool,secret);
    const challengeId=randomUUID();
    const decision="APPROVED_DESIGN_ONLY" as const;
    const sessionSha256="a".repeat(64),emailHmac="b".repeat(64);
    const contextSha256=engineeringStage2DesignContextDigest(evidence,decision);
    const otpHmac="c".repeat(64);
    const row:IssueRow={
      challengeId,ownerId:27,decision,reviewId:evidence.reviewId,
      project:evidence.project,sourceSha:evidence.sourceSha,
      manifestSha256:evidence.manifestSha256,
      reviewerReportSha256:evidence.reviewerReportSha256,
      reviewerRunId:evidence.reviewerRunId,reviewerVerdict:evidence.reviewerVerdict,
      sessionSha256,emailHmac,contextSha256,otpHmac,
      nonceSha256:randomBytes(32).toString("hex"),
      reviewerProofExpiresAtUtc:expiry,
    };
    expect(await store.issue(row)).not.toBeNull();
    expect(await store.markSent(challengeId)).toBe(true);
    // Explicitly prove we start consumption before reviewer expiry.
    const now=await pool.query("SELECT clock_timestamp() AS current_time");
    expect(new Date(now.rows[0].current_time).getTime()).toBeLessThan(Date.parse(expiry));
    const result=await store.consumeOnce({
      challengeId,ownerId:27,decision,sessionSha256,emailHmac,contextSha256,otpHmac,
    });
    expect(intercepted).toBe(1);
    expect(result.code).toBe("EXPIRED_OR_REPLAYED");
    const read=await pool.query(
      "SELECT status,attempts,expires_at AS expiry FROM "+
      "ai_platform.engineering_stage2_design_challenges WHERE challenge_id=$1",
      [challengeId],
    );
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0].status).toBe("PENDING");
    expect(read.rows[0].attempts).toBe(1);
    const count=await pool.query(
      "SELECT count(*)::int AS n FROM ai_platform.engineering_stage2_design_decisions "+
      "WHERE challenge_id=$1",[challengeId],
    );
    expect(count.rows[0].n).toBe(0);
  });
  it("does not allow a past Owner OTP purpose to become Stage2 P1 approval",()=>{
    expect(()=>createEngineeringStage2DesignOtp({
      ...evidence,reviewId:"issue1947-stage2-owner-review" as ReviewEvidence["reviewId"],
    },"https://dev-ai-task.cstlogistic.co.id",secret,{
      store:createEngineeringStage2DesignPgStore(pool,secret),
      reviewerValid:()=>true,
      reviewerProofExpiresAtUtc:new Date(Date.now()+60*60_000).toISOString(),
      sendOtp:async()=>({ok:true}),
    })).toThrow("CST_DEV_REVIEW_CONTEXT_NOT_PINNED");
  });
});
