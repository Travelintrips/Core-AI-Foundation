import { describe, it, expect } from "vitest";
import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import {
  createEngineeringStage2DesignOtp, CST_DEV_PROJECT,
  type IssueRow, type ConsumeCheck, type ConsumeResult, type OwnerOtpStore, type ReadbackCheck,
  type OwnerIdentity, type ReviewEvidence, type SessionContext, type ReviewDecision,
} from "../engineeringStage2DesignOtpCore.js";

const ORIGIN="https://dev-ai-task.cstlogistic.co.id";
const secret=Buffer.alloc(32,42).toString("base64url");
const evidence:ReviewEvidence={
  reviewId:"issue1947-p1-terminal-e2e-design-20261206",
  project:CST_DEV_PROJECT, environment:"development",
  sourceSha:"a".repeat(40),manifestSha256:"b".repeat(64),
  reviewerReportSha256:"c".repeat(64),reviewerRunId:"review-run-20261205",
  reviewerVerdict:"APPROVED",
};
const owner:OwnerIdentity={
  id:27,email:"owner@example.test",role:"owner",accountType:"internal",
  status:"active",mustChangePassword:false,
};
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
type Staged = {row:IssueRow,status:string,sent:boolean,attempts:number,
  expires:number};
class FakeStore implements OwnerOtpStore {
  staged=new Map<string,Staged>();
  receipts=new Map<string,{receiptId:string,sha256:string,decision:ReviewDecision,ownerId:number,row:IssueRow}>();
  failReadback=false;
  forceReturnedDecision:ReviewDecision|null=null;
  failIssue=false;
  async issue(row:IssueRow){
    if(this.failIssue)throw new Error("DB_UNAVAILABLE");
    for(const old of this.staged.values())
      if(old.row.ownerId===row.ownerId&&old.row.reviewId===row.reviewId&&old.status==="PENDING")
        old.status="REPLACED";
    this.staged.set(row.challengeId,{
      row,status:"PENDING",sent:false,attempts:0,expires:Date.now()+300000,
    });
    return {expiresAt:new Date(Date.now()+300000).toISOString()};
  }
  async markSent(id:string){
    const r=this.staged.get(id);
    if(!r||r.status!=="PENDING")return false;
    r.sent=true;return true;
  }
  async invalidate(id:string){
    const r=this.staged.get(id);if(r&&r.status==="PENDING")r.status="INVALIDATED";
  }
  async consumeOnce(x:ConsumeCheck):Promise<ConsumeResult>{
    const r=this.staged.get(x.challengeId);
    if(!r||r.status!=="PENDING"||!r.sent||r.attempts>=5||Date.now()>=r.expires)
      return {code:"EXPIRED_OR_REPLAYED"};
    if(r.row.ownerId!==x.ownerId||r.row.decision!==x.decision||
      r.row.contextSha256!==x.contextSha256||
      r.row.sessionSha256!==x.sessionSha256||r.row.emailHmac!==x.emailHmac)
      return {code:"CONTEXT_MISMATCH"};
    r.attempts++;
    if(!timingSafeEqual(Buffer.from(r.row.otpHmac,"hex"),Buffer.from(x.otpHmac,"hex")))
      return {code:"OTP_INVALID"};
    const receiptId=randomUUID();
    const value=sha(JSON.stringify([r.row.challengeId,r.row.ownerId,r.row.decision,r.row.contextSha256]));
    r.status="CONSUMED";
    this.receipts.set(x.challengeId,{
      receiptId,sha256:value,decision:r.row.decision,ownerId:r.row.ownerId,row:{...r.row},
    });
    return {code:"RECORDED",receiptId,receiptSha256:value,
      decision:this.forceReturnedDecision??r.row.decision};
  }
  async receiptReadback(x:ReadbackCheck):Promise<ConsumeResult>{
    if(this.failReadback)return {code:"STORE_UNAVAILABLE"};
    const r=this.receipts.get(x.challengeId);
    if(!r||r.ownerId!==x.ownerId)return {code:"EXPIRED_OR_REPLAYED"};
    const challenge=this.staged.get(x.challengeId);
    if(!challenge || challenge.status!=="CONSUMED" ||
      challenge.row.decision!==r.decision ||
      challenge.row.nonceSha256!==r.row.nonceSha256)
      return {code:"STORE_UNAVAILABLE"};
    const fields:(keyof ReadbackCheck)[]=[
      "challengeId","ownerId","reviewId","project","sourceSha",
      "manifestSha256","reviewerReportSha256","reviewerRunId",
      "reviewerVerdict","sessionSha256","emailHmac",
    ];
    if(fields.some(key=>r.row[key]!==x[key]))return {code:"CONTEXT_MISMATCH"};
    return {code:"RECORDED",receiptId:r.receiptId,receiptSha256:r.sha256,decision:r.decision};
  }
}
function fixture(overrides?:Partial<ReviewEvidence>){
  const store=new FakeStore();
  let otp="",mailOk=true,mailCalls=0,reviewerCurrent=true;
  const reviewerProofExpiresAtUtc=new Date(Date.now()+60*60_000).toISOString();
  const current=()=>reviewerCurrent;
  const core=createEngineeringStage2DesignOtp({...evidence,...overrides},ORIGIN,secret,{
    store,reviewerValid:current,reviewerProofExpiresAtUtc,sendOtp:async(_email,code)=>{
      otp=code;mailCalls++;return {ok:mailOk};
    },
  });
  const ctx=(o:OwnerIdentity=owner,token="x".repeat(120)):SessionContext=>({
    owner:o,sessionToken:token,origin:ORIGIN,csrf:core.csrfForSession(token),
  });
  return {core,store,ctx,otp:()=>otp,sendCount:()=>mailCalls,
    failMail:()=>{mailOk=false},denyReviewer:()=>{reviewerCurrent=false}};
}
describe("CST-DEV engineering Owner email OTP, design only",()=>{
  it("refuses an OTP if reviewer expires while the initial store transaction is in flight",async()=>{
    const f=fixture(),s=f.ctx();
    const actualIssue=f.store.issue.bind(f.store);
    f.store.issue=async row=>{
      const saved=await actualIssue(row);
      f.denyReviewer();
      return saved;
    };
    const result=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect(result.code).toBe("REVIEW_CONTEXT_INVALID");
    expect(f.sendCount()).toBe(0);
    expect([...f.store.staged.values()][0]?.status).toBe("INVALIDATED");
  });
  it("denies confirming a previous issued OTP after reviewer revocation",async()=>{
    const f=fixture(),s=f.ctx();
    const issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect(issued.code).toBe("OTP_SENT");
    f.denyReviewer();
    const result=await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp());
    expect(result.code).toBe("REVIEW_CONTEXT_INVALID");
    expect(f.store.receipts.size).toBe(0);
  });
  it("records one design-only decision after registered email OTP",async()=>{
    const f=fixture(),s=f.ctx();
    const issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect(issued.code).toBe("OTP_SENT");
    expect(f.otp()).toMatch(/^[0-9]{8}$/);
    expect(issued.ownerApprovalRecorded).toBe(false);
    const done=await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp());
    expect(done.code).toBe("RECEIPT_RECORDED");
    expect(done.ownerDecisionRecorded).toBe(true);
    expect(done.ownerApprovalRecorded).toBe(true);
    expect(done.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(done.implementationAuthorized).toBe(false);
    expect(done.mergePermitted).toBe(false);
    expect(done.deployPermitted).toBe(false);
    expect(done.releaseDecision).toBe("NO_GO");
  });
  it("normalizes mixed-case challenge UUID for OTP HMAC and receipt readback",async()=>{
    const f=fixture(),s=f.ctx();
    const issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect(issued.code).toBe("OTP_SENT");
    const mixed=issued.challengeId!.replace(/[a-f]/g,c=>c.toUpperCase());
    const done=await f.core.confirm(s,mixed,"APPROVED_DESIGN_ONLY",f.otp());
    expect(done.code).toBe("RECEIPT_RECORDED");
    expect(done.implementationAuthorized).toBe(false);
    expect(f.store.staged.get(issued.challengeId!)?.attempts).toBe(1);
    const receipt=await f.core.readback(s,mixed);
    expect(receipt.code).toBe("RECEIPT_FOUND");
    expect(receipt.receiptId).toBe(done.receiptId);
    expect(f.store.receipts.size).toBe(1);
  });
  it("never lets reviewer verdict grant authority without Owner OTP",async()=>{
    const f=fixture(),s=f.ctx();
    const issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect((await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY","00000000")).code)
      .toBe("OTP_INVALID");
    expect(f.store.receipts.size).toBe(0);
  });
  it("denies replay after first successful OTP",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect((await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp())).code)
      .toBe("RECEIPT_RECORDED");
    expect((await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp())).code)
      .toBe("EXPIRED_OR_REPLAYED");
    expect(f.store.receipts.size).toBe(1);
  });
  it("denies changed session even with correct mailbox OTP",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect((await f.core.confirm(f.ctx(owner,"y".repeat(120)),issued.challengeId!,
      "APPROVED_DESIGN_ONLY",f.otp())).code).toBe("CONTEXT_MISMATCH");
  });
  it("denies changed email even with correct OTP",async()=>{
    const f=fixture(),issued=await f.core.issue(f.ctx(),"APPROVED_DESIGN_ONLY");
    const changed={...owner,email:"new@example.test"};
    expect((await f.core.confirm(f.ctx(changed),issued.challengeId!,"APPROVED_DESIGN_ONLY",
      f.otp())).code).toBe("CONTEXT_MISMATCH");
  });
  it.each(["manager","admin","internal_staff"])("denies non-Owner role %s",async role=>{
    const f=fixture(),s=f.ctx({...owner,role});
    expect((await f.core.issue(s,"APPROVED_DESIGN_ONLY")).code).toBe("NOT_AUTHORIZED");
    expect(f.sendCount()).toBe(0);
  });
  it("denies suspended, external, must-change-password and invalid Owner",async()=>{
    const f=fixture();
    for(const o of [
      {...owner,status:"suspended"},{...owner,accountType:"customer"},
      {...owner,mustChangePassword:true},{...owner,id:0},
    ]){
      expect((await f.core.issue(f.ctx(o),"APPROVED_DESIGN_ONLY")).code).toBe("NOT_AUTHORIZED");
    }
    expect(f.sendCount()).toBe(0);
  });
  it("denies incorrect CSRF",async()=>{
    const f=fixture(),s={...f.ctx(),csrf:"0".repeat(64)};
    expect((await f.core.issue(s,"APPROVED_DESIGN_ONLY")).code).toBe("CSRF_INVALID");
  });
  it("denies incorrect origin",async()=>{
    const f=fixture(),s={...f.ctx(),origin:"https://evil.invalid"};
    expect((await f.core.issue(s,"APPROVED_DESIGN_ONLY")).code).toBe("NOT_AUTHORIZED");
  });
  it("denies revoked/invalid reviewer verdict approval",async()=>{
    const f=fixture({reviewerVerdict:"REVISE"});
    expect((await f.core.issue(f.ctx(),"APPROVED_DESIGN_ONLY")).code).toBe("REVIEW_CONTEXT_INVALID");
    expect((await f.core.issue(f.ctx(),"REVISE")).code).toBe("OTP_SENT");
  });
  it("invalidates OTP on email transport failure",async()=>{
    const f=fixture();f.failMail();
    expect((await f.core.issue(f.ctx(),"APPROVED_DESIGN_ONLY")).code).toBe("MAIL_UNAVAILABLE");
    expect([...f.store.staged.values()][0]?.status).toBe("INVALIDATED");
  });
  it("fails closed if DB issue fails",async()=>{
    const f=fixture();f.store.failIssue=true;
    expect((await f.core.issue(f.ctx(),"APPROVED_DESIGN_ONLY")).code).toBe("STORE_UNAVAILABLE");
    expect(f.sendCount()).toBe(0);
  });
  it("replaces earlier outstanding OTP for same owner/review",async()=>{
    const f=fixture(),s=f.ctx();
    const first=await f.core.issue(s,"APPROVED_DESIGN_ONLY"),firstOtp=f.otp();
    const second=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect((await f.core.confirm(s,first.challengeId!,"APPROVED_DESIGN_ONLY",firstOtp)).code)
      .toBe("EXPIRED_OR_REPLAYED");
    expect((await f.core.confirm(s,second.challengeId!,"APPROVED_DESIGN_ONLY",f.otp())).code)
      .toBe("RECEIPT_RECORDED");
  });
  it("denies expired OTP",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    f.store.staged.get(issued.challengeId!)!.expires=Date.now()-1000;
    expect((await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp())).code)
      .toBe("EXPIRED_OR_REPLAYED");
  });
  it("limits OTP guessing to five attempts",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    for(let i=0;i<5;i++){
      const wrong=(i+10).toString().padStart(8,"0");
      expect((await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",wrong)).code)
        .toBe("OTP_INVALID");
    }
    expect((await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp())).code)
      .toBe("EXPIRED_OR_REPLAYED");
  });
  it("binds decision to exact pending evidence",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    expect((await f.core.confirm(s,issued.challengeId!,"REVISE",f.otp())).code)
      .toBe("CONTEXT_MISMATCH");
  });
  it("supports readback after successful decision but not another Owner",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp());
    expect((await f.core.readback(s,issued.challengeId!)).code).toBe("RECEIPT_FOUND");
    expect((await f.core.readback(f.ctx({...owner,id:28}),issued.challengeId!)).code)
      .toBe("EXPIRED_OR_REPLAYED");
  });
  it.each(["REVISE","REJECTED"] as const)(
    "%s is a recorded decision, never an approval",async decision=>{
      const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,decision);
      const result=await f.core.confirm(s,issued.challengeId!,decision,f.otp());
      expect(result.code).toBe("RECEIPT_RECORDED");
      expect(result.decision).toBe(decision);
      expect(result.ownerDecisionRecorded).toBe(true);
      expect(result.ownerApprovalRecorded).toBe(false);
      const readback=await f.core.readback(s,issued.challengeId!);
      expect(readback.code).toBe("RECEIPT_FOUND");
      expect(readback.ownerDecisionRecorded).toBe(true);
      expect(readback.ownerApprovalRecorded).toBe(false);
    },
  );
  it("denies readback when exact source, manifest or reviewer evidence changes",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp());
    for(const changed of [
      {sourceSha:"d".repeat(40)},
      {manifestSha256:"d".repeat(64)},
      {reviewerReportSha256:"d".repeat(64)},
      {reviewerRunId:"review-run-changed-20261205"},
    ]){
      const another=createEngineeringStage2DesignOtp({...evidence,...changed},ORIGIN,secret,{
        store:f.store,reviewerValid:()=>true,
        reviewerProofExpiresAtUtc:new Date(Date.now()+60*60_000).toISOString(),
        sendOtp:async()=>({ok:true}),
      });
      const result=await another.readback(s,issued.challengeId!);
      expect(result.code).toBe("CONTEXT_MISMATCH");
      expect(result.ownerDecisionRecorded).toBe(false);
      expect(result.ownerApprovalRecorded).toBe(false);
    }
  });
  it("rejects readback in a different Owner session",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp());
    expect((await f.core.readback(f.ctx(owner,"z".repeat(120)),issued.challengeId!)).code)
      .toBe("CONTEXT_MISMATCH");
  });
  it("does not hide a receipt-integrity failure as ordinary expiry",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp());
    f.store.failReadback=true;
    const result=await f.core.readback(s,issued.challengeId!);
    expect(result.code).toBe("STORE_UNAVAILABLE");
    expect(result.ownerApprovalRecorded).toBe(false);
  });
  it("rejects a forged approval decision returned for an Owner REVISE OTP",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"REVISE");
    f.store.forceReturnedDecision="APPROVED_DESIGN_ONLY";
    const result=await f.core.confirm(s,issued.challengeId!,"REVISE",f.otp());
    expect(result.code).toBe("CONTEXT_MISMATCH");
    expect(result.ownerApprovalRecorded).toBe(false);
  });
  it("rejects a receipt when original challenge status, decision or nonce is altered",async()=>{
    const f=fixture(),s=f.ctx(),issued=await f.core.issue(s,"APPROVED_DESIGN_ONLY");
    await f.core.confirm(s,issued.challengeId!,"APPROVED_DESIGN_ONLY",f.otp());
    const challenge=f.store.staged.get(issued.challengeId!)!;
    challenge.status="PENDING";
    expect((await f.core.readback(s,issued.challengeId!)).code).toBe("STORE_UNAVAILABLE");
    challenge.status="CONSUMED";
    challenge.row.decision="REVISE";
    expect((await f.core.readback(s,issued.challengeId!)).code).toBe("STORE_UNAVAILABLE");
    challenge.row.decision="APPROVED_DESIGN_ONLY";
    challenge.row.nonceSha256="0".repeat(64);
    expect((await f.core.readback(s,issued.challengeId!)).code).toBe("STORE_UNAVAILABLE");
  });
  it("rejects unsafe environment, evidence and pepper at bootstrap",()=>{
    const f=fixture();
    expect(()=>createEngineeringStage2DesignOtp({...evidence,project:"wrong" as typeof CST_DEV_PROJECT},
      ORIGIN,secret,{store:f.store,reviewerValid:()=>true,
        reviewerProofExpiresAtUtc:new Date(Date.now()+60*60_000).toISOString(),
        sendOtp:async()=>({ok:true})})).toThrow();
    expect(()=>createEngineeringStage2DesignOtp(evidence,ORIGIN,"bad",{
      store:f.store,reviewerValid:()=>true,
      reviewerProofExpiresAtUtc:new Date(Date.now()+60*60_000).toISOString(),
      sendOtp:async()=>({ok:true})})).toThrow();
  });
});
