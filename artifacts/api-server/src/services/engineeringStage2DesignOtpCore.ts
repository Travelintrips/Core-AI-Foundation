/** CST-DEV Issue1947 Priority1 dedicated human Stage-2 design decision. No worker or release authority. No runtime side effects. */
import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";

export const CST_DEV_PROJECT = "xssrfshdrtdfupgqwfdw" as const;
export type ReviewDecision = "APPROVED_DESIGN_ONLY" | "REVISE" | "REJECTED";
const decisions = new Set<string>(["APPROVED_DESIGN_ONLY", "REVISE", "REJECTED"]);
const hex64 = /^[a-f0-9]{64}$/, sha40 = /^[a-f0-9]{40}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReviewEvidence {
  reviewId: "issue1947-p1-terminal-e2e-design-20261206";
  project: typeof CST_DEV_PROJECT;
  environment: "development";
  sourceSha: string;
  manifestSha256: string;
  reviewerReportSha256: string;
  reviewerRunId: string;
  reviewerVerdict: "APPROVED" | "REVISE" | "REJECTED";
}
export interface OwnerIdentity {
  id: number; email: string; role: string; accountType: string;
  status: string; mustChangePassword: boolean;
}
export interface SessionContext {
  owner: OwnerIdentity; sessionToken: string; origin: string; csrf: string;
}
export interface IssueRow {
  challengeId: string; ownerId: number; decision: ReviewDecision;
  reviewId: string; project: string; sourceSha: string; manifestSha256: string;
  reviewerReportSha256: string; reviewerRunId: string; reviewerVerdict: string;
  sessionSha256: string; emailHmac: string; contextSha256: string;
  otpHmac: string; nonceSha256: string;
  /** Exact reviewer proof expiry verified by the trusted server boundary. */
  reviewerProofExpiresAtUtc: string;
}
export interface ConsumeCheck {
  challengeId: string; ownerId: number; sessionSha256: string;
  emailHmac: string; contextSha256: string; otpHmac: string;
  decision: ReviewDecision;
}
export type ReadbackCheck = Pick<IssueRow,
  "challengeId" | "ownerId" | "reviewId" | "project" | "sourceSha" |
  "manifestSha256" | "reviewerReportSha256" | "reviewerRunId" |
  "reviewerVerdict" | "sessionSha256" | "emailHmac">;
export type StoreCode =
  "RECORDED" | "OTP_INVALID" | "EXPIRED_OR_REPLAYED" | "CONTEXT_MISMATCH" | "STORE_UNAVAILABLE";
export interface ConsumeResult {
  code: StoreCode; receiptId?: string; receiptSha256?: string; decision?: ReviewDecision;
}
export interface OwnerOtpStore {
  issue(row: IssueRow): Promise<{expiresAt: string} | null>;
  markSent(challengeId: string): Promise<boolean>;
  invalidate(challengeId: string): Promise<void>;
  consumeOnce(row: ConsumeCheck): Promise<ConsumeResult>;
  receiptReadback(expected: ReadbackCheck): Promise<ConsumeResult>;
}
/** Fixed, low-cardinality failure stages only. Never pass secrets, OTP, IDs or exception text. */
export type OwnerOtpFailureStage =
  "CHALLENGE_STORE_ISSUE" | "CHALLENGE_STORE_EMPTY" |
  "MAIL_SEND_EXCEPTION" | "MAIL_SEND_REJECTED" |
  "CHALLENGE_INVALIDATE" | "MAIL_MARK_SENT_UNCONFIRMED" |
  "MAIL_MARK_SENT_STORE" | "OTP_CONSUME_STORE" |
  "RECEIPT_READBACK_STORE";
export interface OwnerOtpPorts {
  store: OwnerOtpStore;
  sendOtp(email: string, code: string): Promise<{ok: boolean}>;
  /** Required purpose-specific source-anchored signature/freshness gate. */
  reviewerValid: () => boolean;
  reviewerProofExpiresAtUtc: string;
  /** Optional diagnostic hook; a reporter failure must not affect authorization. */
  reportOperationalFailure?(stage: OwnerOtpFailureStage): void;
}
export type OtpCode =
  "OTP_SENT" | "RECEIPT_RECORDED" | "RECEIPT_FOUND" |
  "NOT_AUTHORIZED" | "CSRF_INVALID" | "REVIEW_CONTEXT_INVALID" |
  "INPUT_INVALID" | "OTP_INVALID" | "EXPIRED_OR_REPLAYED" |
  "CONTEXT_MISMATCH" | "MAIL_UNAVAILABLE" | "STORE_UNAVAILABLE";
export interface OtpResult {
  code: OtpCode; challengeId?: string; expiresAt?: string;
  receiptId?: string; receiptSha256?: string; decision?: ReviewDecision;
  ownerDecisionRecorded: boolean; ownerApprovalRecorded: boolean;
  implementationAuthorized: false;
  mergePermitted: false; deployPermitted: false; dispatchPermitted: false;
  releaseDecision: "NO_GO";
}
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const mac = (key: Buffer,s: string) => createHmac("sha256", key).update(s,"utf8").digest("hex");
function out(code: OtpCode, extra: Partial<OtpResult>={}): OtpResult {
  const recorded=(code==="RECEIPT_RECORDED"||code==="RECEIPT_FOUND") &&
    typeof extra.receiptId==="string" && hex64.test(extra.receiptSha256??"") &&
    decisions.has(extra.decision??"");
  return {...extra,code,ownerDecisionRecorded:recorded,
    ownerApprovalRecorded:recorded && extra.decision==="APPROVED_DESIGN_ONLY",
    implementationAuthorized:false,mergePermitted:false,
    deployPermitted:false,dispatchPermitted:false,releaseDecision:"NO_GO"};
}
function evidenceValid(e: ReviewEvidence): boolean {
  return e.reviewId==="issue1947-p1-terminal-e2e-design-20261206" &&
    e.project===CST_DEV_PROJECT && e.environment==="development" &&
    sha40.test(e.sourceSha) && hex64.test(e.manifestSha256) &&
    hex64.test(e.reviewerReportSha256) &&
    /^[a-zA-Z0-9-]{8,128}$/.test(e.reviewerRunId) &&
    ["APPROVED","REVISE","REJECTED"].includes(e.reviewerVerdict);
}
function ownerValid(s: SessionContext, origin:string): boolean {
  return s.owner.role==="owner" && s.owner.accountType==="internal" &&
    s.owner.status==="active" && s.owner.mustChangePassword===false &&
    Number.isSafeInteger(s.owner.id) && s.owner.id>0 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.owner.email) &&
    s.sessionToken.length>=48 && s.sessionToken.length<=8192 && s.origin===origin;
}
export function engineeringStage2DesignContextDigest(e:ReviewEvidence,decision:ReviewDecision):string {
  return sha(JSON.stringify(["CST_DEV_STAGE2_P1_CONTEXT_V1",e.reviewId,e.project,e.environment,
    e.sourceSha,e.manifestSha256,e.reviewerReportSha256,e.reviewerRunId,e.reviewerVerdict,decision]));
}
/** All review identity/hashes are trusted server config, never browser body. */
export function createEngineeringStage2DesignOtp(
  evidence: ReviewEvidence,origin:string,secretBase64url:string,ports:OwnerOtpPorts,
) {
  if(!evidenceValid(evidence)||origin!=="https://dev-ai-task.cstlogistic.co.id")
    throw new Error("CST_DEV_REVIEW_CONTEXT_NOT_PINNED");
  const key=Buffer.from(secretBase64url,"base64url");
  if(key.length!==32||key.toString("base64url")!==secretBase64url)
    throw new Error("CST_DEV_OTP_SECRET_INVALID");
  if(!ports?.store||typeof ports.sendOtp!=="function" ||
     typeof ports.reviewerValid!=="function" ||
     typeof ports.reviewerProofExpiresAtUtc!=="string" ||
     !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(
       ports.reviewerProofExpiresAtUtc) ||
     !Number.isSafeInteger(Date.parse(ports.reviewerProofExpiresAtUtc)) ||
     new Date(Date.parse(ports.reviewerProofExpiresAtUtc)).toISOString() !==
       ports.reviewerProofExpiresAtUtc)
    throw new Error("CST_DEV_STAGE2_REVIEWER_GUARD_REQUIRED");
  const reviewerCurrent=():boolean=>{
    try {
      return Date.now()<Date.parse(ports.reviewerProofExpiresAtUtc) &&
        ports.reviewerValid()===true;
    } catch {return false}
  };
  // Observability is optional and cannot turn a failed operation into approval.
  const report=(stage:OwnerOtpFailureStage):void=>{
    try{ports.reportOperationalFailure?.(stage)}catch{}
  };
  const csrfForSession=(token:string)=>sha("CST_DEV_STAGE2_P1_CSRF_V1:"+token);
  const auth=(s:SessionContext):OtpCode|null=>
    !ownerValid(s,origin)?"NOT_AUTHORIZED":
      s.csrf!==csrfForSession(s.sessionToken)?"CSRF_INVALID":null;
  const hashes=(s:SessionContext,decision:ReviewDecision)=>({
    sessionSha256:sha(s.sessionToken),
    emailHmac:mac(key,s.owner.email.trim().toLowerCase()),
    contextSha256:engineeringStage2DesignContextDigest(evidence,decision),
  });
  async function issue(s:SessionContext,decision:string):Promise<OtpResult> {
    const denied=auth(s);if(denied)return out(denied);
    if(!reviewerCurrent())return out("REVIEW_CONTEXT_INVALID");
    if(!decisions.has(decision))return out("INPUT_INVALID");
    if(evidence.reviewerVerdict!=="APPROVED"&&decision==="APPROVED_DESIGN_ONLY")
      return out("REVIEW_CONTEXT_INVALID");
    const selected=decision as ReviewDecision,challengeId=randomUUID();
    const otp=randomInt(0,100000000).toString().padStart(8,"0");
    const row:IssueRow={challengeId,ownerId:s.owner.id,decision:selected,
      reviewId:evidence.reviewId,project:evidence.project,sourceSha:evidence.sourceSha,
      manifestSha256:evidence.manifestSha256,reviewerReportSha256:evidence.reviewerReportSha256,
      reviewerRunId:evidence.reviewerRunId,reviewerVerdict:evidence.reviewerVerdict,
      ...hashes(s,selected),otpHmac:mac(key,"CST_DEV_STAGE2_P1_OTP_V1:"+challengeId+":"+otp),
      nonceSha256:sha(randomUUID()),
      reviewerProofExpiresAtUtc:ports.reviewerProofExpiresAtUtc};
    let stored:{expiresAt:string}|null;
    try{stored=await ports.store.issue(row)}
    catch{report("CHALLENGE_STORE_ISSUE");return out("STORE_UNAVAILABLE")}
    if(!stored){report("CHALLENGE_STORE_EMPTY");return out(
      reviewerCurrent()?"STORE_UNAVAILABLE":"REVIEW_CONTEXT_INVALID")}
    // Reviewer may expire while PostgreSQL serializes the initial challenge.
    // Never send a new OTP after its independent review expires.
    if(!reviewerCurrent()){
      try{await ports.store.invalidate(challengeId)}
      catch{report("CHALLENGE_INVALIDATE")}
      return out("REVIEW_CONTEXT_INVALID");
    }
    let sent=false,sendException=false;
    try{sent=(await ports.sendOtp(s.owner.email,otp)).ok===true}
    catch{sendException=true;report("MAIL_SEND_EXCEPTION")}
    if(!sent){
      if(!sendException)report("MAIL_SEND_REJECTED");
      try{await ports.store.invalidate(challengeId)}
      catch{report("CHALLENGE_INVALIDATE")}
      return out("MAIL_UNAVAILABLE");
    }
    if(!reviewerCurrent()){
      try{await ports.store.invalidate(challengeId)}
      catch{report("CHALLENGE_INVALIDATE")}
      return out("REVIEW_CONTEXT_INVALID");
    }
    try{
      if(!await ports.store.markSent(challengeId)){
        report("MAIL_MARK_SENT_UNCONFIRMED");return out("STORE_UNAVAILABLE");
      }
    }catch{report("MAIL_MARK_SENT_STORE");return out("STORE_UNAVAILABLE")}
    // The database token expiry is capped at reviewer expiry; a returned
    // challenge cannot become a post-expiry receipt.
    if(!reviewerCurrent())return out("REVIEW_CONTEXT_INVALID");
    return out("OTP_SENT",{challengeId,expiresAt:stored.expiresAt});
  }
  async function confirm(s:SessionContext,challengeId:string,decision:string,otp:string):Promise<OtpResult>{
    const denied=auth(s);if(denied)return out(denied);
    if(!reviewerCurrent())return out("REVIEW_CONTEXT_INVALID");
    if(!uuid.test(challengeId)||!decisions.has(decision)||!/^[0-9]{8}$/.test(otp))
      return out("INPUT_INVALID");
    if(evidence.reviewerVerdict!=="APPROVED"&&decision==="APPROVED_DESIGN_ONLY")
      return out("REVIEW_CONTEXT_INVALID");
    // PostgreSQL UUID equality is case-insensitive, but the HMAC input is not.
    const canonicalChallengeId=challengeId.toLowerCase();
    const input:ConsumeCheck={challengeId:canonicalChallengeId,ownerId:s.owner.id,
      decision:decision as ReviewDecision,
      ...hashes(s,decision as ReviewDecision),
      otpHmac:mac(key,"CST_DEV_STAGE2_P1_OTP_V1:"+canonicalChallengeId+":"+otp)};
    let result:ConsumeResult;
    try{result=await ports.store.consumeOnce(input)}
    catch{report("OTP_CONSUME_STORE");return out("STORE_UNAVAILABLE")}
    if(result.code==="RECORDED" && result.decision!==decision)
      return out("CONTEXT_MISMATCH");
    if(result.code==="RECORDED"&&result.receiptId&&result.receiptSha256&&
      result.decision&&decisions.has(result.decision))
      return out("RECEIPT_RECORDED",{receiptId:result.receiptId,
        receiptSha256:result.receiptSha256,decision:result.decision});
    return out(result.code==="OTP_INVALID"?"OTP_INVALID":
      result.code==="CONTEXT_MISMATCH"?"CONTEXT_MISMATCH":
      result.code==="STORE_UNAVAILABLE"?"STORE_UNAVAILABLE":"EXPIRED_OR_REPLAYED");
  }
  async function readback(s:SessionContext,challengeId:string):Promise<OtpResult>{
    const denied=auth(s);if(denied)return out(denied);
    if(!reviewerCurrent())return out("REVIEW_CONTEXT_INVALID");
    if(!uuid.test(challengeId))return out("INPUT_INVALID");
    const expected:ReadbackCheck={
      challengeId:challengeId.toLowerCase(),ownerId:s.owner.id,reviewId:evidence.reviewId,
      project:evidence.project,sourceSha:evidence.sourceSha,
      manifestSha256:evidence.manifestSha256,
      reviewerReportSha256:evidence.reviewerReportSha256,
      reviewerRunId:evidence.reviewerRunId,reviewerVerdict:evidence.reviewerVerdict,
      sessionSha256:sha(s.sessionToken),
      emailHmac:mac(key,s.owner.email.trim().toLowerCase()),
    };
    let result:ConsumeResult;
    try{result=await ports.store.receiptReadback(expected)}
    catch{report("RECEIPT_READBACK_STORE");return out("STORE_UNAVAILABLE")}
    if(result.code==="RECORDED"&&result.receiptId&&result.receiptSha256&&
      result.decision&&decisions.has(result.decision))
      return out("RECEIPT_FOUND",{receiptId:result.receiptId,
        receiptSha256:result.receiptSha256,decision:result.decision});
    return out(result.code==="CONTEXT_MISMATCH"?"CONTEXT_MISMATCH":
      result.code==="STORE_UNAVAILABLE"||result.code==="RECORDED"
        ?"STORE_UNAVAILABLE":"EXPIRED_OR_REPLAYED");
  }
  return {csrfForSession,issue,confirm,readback,summary:()=>({
    ...evidence,otpLifetimeSeconds:300,ownerDecisionRecorded:false,ownerApprovalRecorded:false,
    implementationAuthorized:false,mergePermitted:false,deployPermitted:false,
  })};
}
