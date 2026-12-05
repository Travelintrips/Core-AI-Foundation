import { describe, expect, it } from "vitest";
import {
  createEngineeringStage2DesignOtp, CST_DEV_PROJECT,
  type IssueRow, type OwnerOtpPorts, type OwnerOtpFailureStage,
  type SessionContext, type ReviewEvidence,
} from "../engineeringStage2DesignOtpCore.js";

const ORIGIN = "https://dev-ai-task.cstlogistic.co.id";
const pepper = Buffer.alloc(32, 74).toString("base64url");
const review:ReviewEvidence = {
  reviewId: "issue1947-p1-terminal-e2e-design-20261206",
  environment: "development",
  project: CST_DEV_PROJECT,
  sourceSha: "a".repeat(40),
  manifestSha256: "b".repeat(64),
  reviewerReportSha256: "c".repeat(64),
  reviewerRunId: "review-run-20261205",
  reviewerVerdict: "APPROVED",
};

function fixture() {
  const events:OwnerOtpFailureStage[] = [];
  let sentCode = "";
  const store:OwnerOtpPorts["store"] = {
    issue: async (_row:IssueRow) => ({expiresAt:new Date(Date.now()+300_000).toISOString()}),
    markSent: async () => true,
    invalidate: async () => undefined,
    consumeOnce: async () => ({code:"EXPIRED_OR_REPLAYED"}),
    receiptReadback: async () => ({code:"EXPIRED_OR_REPLAYED"}),
  };
  const ports:OwnerOtpPorts = {
    store,reviewerValid:()=>true,
    reviewerProofExpiresAtUtc:new Date(Date.now()+60*60_000).toISOString(),
    sendOtp:async (_email,code) => {sentCode=code;return {ok:true}},
    reportOperationalFailure:(stage) => {events.push(stage)},
  };
  const core = createEngineeringStage2DesignOtp(review, ORIGIN, pepper, ports);
  const token = "x".repeat(128);
  const session:SessionContext = {
    owner:{id:27,email:"owner@example.test",role:"owner",accountType:"internal",
      status:"active",mustChangePassword:false},
    sessionToken:token,origin:ORIGIN,csrf:core.csrfForSession(token),
  };
  return {core,store,ports,events,session,getCode:()=>sentCode};
}

describe("CST-DEV Owner OTP fixed-stage, no-secret operational diagnostics",()=>{
  it("classifies DB issue exceptions without leaking exception text",async()=>{
    const f=fixture();
    f.store.issue=async()=>{throw new Error("password=DO_NOT_LOG_ME")};
    const r=await f.core.issue(f.session,"APPROVED_DESIGN_ONLY");
    expect(r.code).toBe("STORE_UNAVAILABLE");
    expect(r.ownerApprovalRecorded).toBe(false);
    expect(f.events).toEqual(["CHALLENGE_STORE_ISSUE"]);
    expect(JSON.stringify(f.events)).not.toContain("password");
  });
  it("classifies an unconfirmed challenge issue as a storage failure",async()=>{
    const f=fixture();
    f.store.issue=async()=>null;
    const r=await f.core.issue(f.session,"APPROVED_DESIGN_ONLY");
    expect(r.code).toBe("STORE_UNAVAILABLE");
    expect(f.events).toEqual(["CHALLENGE_STORE_EMPTY"]);
  });
  it("reports SMTP rejection and invalidation failure separately, still fails closed",async()=>{
    const f=fixture();
    f.ports.sendOtp=async()=>({ok:false});
    f.store.invalidate=async()=>{throw new Error("secret=DO_NOT_LOG_ME")};
    const r=await f.core.issue(f.session,"APPROVED_DESIGN_ONLY");
    expect(r.code).toBe("MAIL_UNAVAILABLE");
    expect(r.ownerApprovalRecorded).toBe(false);
    expect(f.events).toEqual(["MAIL_SEND_REJECTED","CHALLENGE_INVALIDATE"]);
    expect(JSON.stringify(f.events)).not.toContain("secret");
  });
  it("reports SMTP exception as a fixed category, never as exception text",async()=>{
    const f=fixture();
    let invalidated=false;
    f.ports.sendOtp=async()=>{throw new Error("otp=DO_NOT_LOG_ME")};
    f.store.invalidate=async()=>{invalidated=true};
    const r=await f.core.issue(f.session,"APPROVED_DESIGN_ONLY");
    expect(r.code).toBe("MAIL_UNAVAILABLE");
    expect(invalidated).toBe(true);
    expect(f.events).toEqual(["MAIL_SEND_EXCEPTION"]);
    expect(JSON.stringify(f.events)).not.toContain("otp");
  });
  it("reports an unconfirmed sent checkpoint without approval",async()=>{
    const f=fixture();
    f.store.markSent=async()=>false;
    const r=await f.core.issue(f.session,"APPROVED_DESIGN_ONLY");
    expect(r.code).toBe("STORE_UNAVAILABLE");
    expect(r.ownerApprovalRecorded).toBe(false);
    expect(f.events).toEqual(["MAIL_MARK_SENT_UNCONFIRMED"]);
  });
  it("reports a failed sent checkpoint as a separate store category",async()=>{
    const f=fixture();
    f.store.markSent=async()=>{throw new Error("db=DO_NOT_LOG_ME")};
    const r=await f.core.issue(f.session,"APPROVED_DESIGN_ONLY");
    expect(r.code).toBe("STORE_UNAVAILABLE");
    expect(f.events).toEqual(["MAIL_MARK_SENT_STORE"]);
  });
  it("classifies consume exceptions and never returns Owner approval",async()=>{
    const f=fixture();
    const issued=await f.core.issue(f.session,"APPROVED_DESIGN_ONLY");
    expect(issued.code).toBe("OTP_SENT");
    f.store.consumeOnce=async()=>{throw new Error("session=DO_NOT_LOG_ME")};
    const r=await f.core.confirm(f.session,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.getCode());
    expect(r.code).toBe("STORE_UNAVAILABLE");
    expect(r.ownerApprovalRecorded).toBe(false);
    expect(f.events).toEqual(["OTP_CONSUME_STORE"]);
  });
  it("classifies receipt-readback exceptions without exposing receipt contents",async()=>{
    const f=fixture();
    f.store.receiptReadback=async()=>{throw new Error("receipt=DO_NOT_LOG_ME")};
    const r=await f.core.readback(f.session,"11111111-1111-4111-8111-111111111111");
    expect(r.code).toBe("STORE_UNAVAILABLE");
    expect(r.ownerApprovalRecorded).toBe(false);
    expect(f.events).toEqual(["RECEIPT_READBACK_STORE"]);
  });
  it("never lets a broken diagnostics sink change the fail-closed response",async()=>{
    const f=fixture();
    f.ports.reportOperationalFailure=()=>{throw new Error("observer unavailable")};
    f.store.issue=async()=>{throw new Error("store unavailable")};
    const r=await f.core.issue(f.session,"APPROVED_DESIGN_ONLY");
    expect(r.code).toBe("STORE_UNAVAILABLE");
    expect(r.ownerApprovalRecorded).toBe(false);
    expect(r.mergePermitted).toBe(false);
    expect(r.deployPermitted).toBe(false);
  });
});
