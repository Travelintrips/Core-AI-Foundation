/**
 * CST-DEV Issue #1947 — isolated Policy B AMENDMENT consent core candidate.
 * NOT registered in app.ts, routes, workers, migrations or deployment.
 *
 * This changes neither the signed Stage2 V2 review requirement nor the
 * existing engineering-owner-otp purpose. It does not grant implementation,
 * merge, worker dispatch, DEV release or PROD authority. Evidence in a PR
 * body is not trusted: production would need independent verified ports.
 */
import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

export const POLICY_B_PURPOSE =
  "ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY" as const;
export const POLICY_B_ID =
  "CST_DEV_STAGE2_P1_SINGLE_OWNER_ADVISORY_B_DRAFT_V1" as const;
export const POLICY_B_PROJECT = "xssrfshdrtdfupgqwfdw" as const;
export const POLICY_B_BASELINE =
  "0f387e403d13fb46a31a036b86569d105da70a82" as const;
export const POLICY_B_PROPOSAL_SHA256 =
  "bc1e2fc457fec084897359e7faa4cbe8bf287b08748731b7b8ae7305b22970c4" as const;
export const POLICY_B_ORIGIN = "https://dev-ai-task.cstlogistic.co.id" as const;
export const POLICY_B_RISK_NOTICE =
  "I expressly accept that OpenClaw/GitHub advisory evidence lacks independent Ed25519 reviewer provenance; this consent is DESIGN POLICY ONLY, not implementation, merge, deployment, or worker authorization." as const;

const SHA40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN = /^[a-zA-Z0-9-]{8,128}$/;
const MAX_SESSION = 8192;
const FIVE_MINUTES = 5 * 60 * 1000;
const CSRF_DOMAIN = "CST_DEV_STAGE2_POLICY_B_CSRF_V1:";
const OTP_DOMAIN = "CST_DEV_STAGE2_POLICY_B_OTP_V1:";
const CONTEXT_DOMAIN = "CST_DEV_STAGE2_POLICY_B_AMENDMENT_CONTEXT_V1";
const RECEIPT_DOMAIN = "CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY";
const decisions = [
  "ACCEPT_REDUCED_REVIEWER_PROVENANCE",
  "REVISE",
  "REJECTED",
] as const;

export type PolicyBDecision = typeof decisions[number];
export type PolicyBOtpCode =
  "OTP_SENT" | "RECEIPT_RECORDED" | "RECEIPT_FOUND" |
  "DISABLED" | "NOT_AUTHORIZED" | "CSRF_INVALID" | "CONTEXT_INVALID" |
  "INPUT_INVALID" | "OTP_INVALID" | "EXPIRED_OR_REPLAYED" |
  "CONTEXT_MISMATCH" | "MAIL_UNAVAILABLE" | "STORE_UNAVAILABLE";

export interface PolicyBEvidence {
  policyId: typeof POLICY_B_ID;
  purpose: typeof POLICY_B_PURPOSE;
  environment: "development";
  project: typeof POLICY_B_PROJECT;
  baselineSha: typeof POLICY_B_BASELINE;
  proposalDigestSha256: string;
  prHeadSha: string;
  reviewerReportSha256: string;
  reviewerRunId: string;
  reviewerVerdict: "PASS_ADVISORY_SOURCE_ONLY" | "REVISE";
  reviewerProvenanceCryptographicallyVerified: false;
}
export interface VerifiedExistingOwner {
  id: number;
  email: string;
  role: string;
  accountType: string;
  status: string;
  mustChangePassword: boolean;
}
export interface PolicyBSessionInput {
  sessionToken: string;
  origin: string;
  csrf: string;
}
export interface PolicyBIssueRow {
  challengeId: string;
  ownerId: number;
  decision: PolicyBDecision;
  purpose: typeof POLICY_B_PURPOSE;
  project: typeof POLICY_B_PROJECT;
  proposalSha256: string;
  prHeadSha: string;
  contextSha256: string;
  sessionSha256: string;
  emailHmac: string;
  otpHmac: string;
  nonceSha256: string;
}
export type PolicyBConsumeInput = Pick<PolicyBIssueRow,
  "challengeId" | "ownerId" | "decision" | "contextSha256" |
  "sessionSha256" | "emailHmac" | "otpHmac">;
export type PolicyBReadbackInput = Pick<PolicyBIssueRow,
  "challengeId" | "ownerId" | "purpose" | "project" |
  "proposalSha256" | "prHeadSha" | "contextSha256" |
  "sessionSha256" | "emailHmac">;
export interface PolicyBStoreReceipt {
  code: "RECORDED" | "OTP_INVALID" | "EXPIRED_OR_REPLAYED" |
    "CONTEXT_MISMATCH" | "STORE_UNAVAILABLE";
  receiptId?: string;
  receiptSha256?: string;
  receiptMacSha256?: string;
  decision?: PolicyBDecision;
  purpose?: typeof RECEIPT_DOMAIN;
}
export interface PolicyBOwnerStore {
  issue(row:PolicyBIssueRow):Promise<{expiresAt:string}|null>;
  markSent(challengeId:string):Promise<boolean>;
  invalidate(challengeId:string):Promise<void>;
  consumeOnce(input:PolicyBConsumeInput):Promise<PolicyBStoreReceipt>;
  receiptReadback(expected:PolicyBReadbackInput):Promise<PolicyBStoreReceipt>;
}
export interface PolicyBPorts {
  /** A server-implemented real session verifier, never claims from HTTP JSON. */
  authenticate(sessionToken:string):Promise<VerifiedExistingOwner|null>;
  /** A server-implemented live GitHub + reviewer evidence verifier. */
  verifyCurrentSourceReview(evidence:PolicyBEvidence):Promise<boolean>;
  /** Injected purpose-specific persistent store; no legacy OTP table reuse. */
  store:PolicyBOwnerStore;
  sendOtp(email:string,otp:string,details:{
    purpose:typeof POLICY_B_PURPOSE;
    decision:PolicyBDecision;
    proposalSha256:string;
    riskNotice:typeof POLICY_B_RISK_NOTICE;
  }):Promise<{ok:boolean}>;
  expectedOwnerId:number;
  /** Only default-off diagnostic wiring may set true in isolated tests. */
  enabled:boolean;
  onFailure?(stage:string):void;
}
export interface PolicyBResult {
  code:PolicyBOtpCode;
  challengeId?:string;
  expiresAt?:string;
  receiptId?:string;
  receiptSha256?:string;
  decision?:PolicyBDecision;
  ownerPolicyApprovalRecorded:boolean;
  reviewerProvenanceVerified:false;
  independentReviewerSignatureVerified:false;
  implementationAuthorized:false;
  mergePermitted:false;
  deployPermitted:false;
  dispatchPermitted:false;
  prodAuthorized:false;
  releaseDecision:"NO_GO";
}

const sha = (value:string) =>
  createHash("sha256").update(value,"utf8").digest("hex");
const mac = (key:Buffer,value:string) =>
  createHmac("sha256",key).update(value,"utf8").digest("hex");
const decisionValid=(value:unknown):value is PolicyBDecision =>
  typeof value==="string" && (decisions as readonly string[]).includes(value);
const receiptValid=(x:PolicyBStoreReceipt):boolean=>
  x?.code==="RECORDED" &&
  typeof x.receiptId==="string" && UUID.test(x.receiptId) &&
  typeof x.receiptSha256==="string" && HEX64.test(x.receiptSha256) &&
  typeof x.receiptMacSha256==="string" && HEX64.test(x.receiptMacSha256) &&
  x.purpose===RECEIPT_DOMAIN && decisionValid(x.decision);
const failure=(code:PolicyBOtpCode,extra:Partial<PolicyBResult>={}):PolicyBResult=>{
  const approved=(code==="RECEIPT_RECORDED" || code==="RECEIPT_FOUND") &&
    extra.decision==="ACCEPT_REDUCED_REVIEWER_PROVENANCE" &&
    typeof extra.receiptId==="string" && UUID.test(extra.receiptId) &&
    typeof extra.receiptSha256==="string" && HEX64.test(extra.receiptSha256);
  return {code,...extra,ownerPolicyApprovalRecorded:approved,
    reviewerProvenanceVerified:false,independentReviewerSignatureVerified:false,
    implementationAuthorized:false,mergePermitted:false,
    deployPermitted:false,dispatchPermitted:false,prodAuthorized:false,
    releaseDecision:"NO_GO"};
};
const validOwner=(owner:VerifiedExistingOwner|null,id:number):owner is VerifiedExistingOwner=>
  !!owner && owner.role==="owner" && owner.accountType==="internal" &&
  owner.status==="active" && owner.mustChangePassword===false &&
  Number.isSafeInteger(owner.id) && owner.id===id &&
  typeof owner.email==="string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner.email);
const evidenceValid=(e:PolicyBEvidence):boolean=>
  !!e && e.policyId===POLICY_B_ID && e.purpose===POLICY_B_PURPOSE &&
  e.environment==="development" && e.project===POLICY_B_PROJECT &&
  e.baselineSha===POLICY_B_BASELINE &&
  e.proposalDigestSha256===POLICY_B_PROPOSAL_SHA256 &&
  typeof e.prHeadSha==="string" && SHA40.test(e.prHeadSha) &&
  typeof e.reviewerReportSha256==="string" && HEX64.test(e.reviewerReportSha256) &&
  typeof e.reviewerRunId==="string" && RUN.test(e.reviewerRunId) &&
  (e.reviewerVerdict==="PASS_ADVISORY_SOURCE_ONLY" || e.reviewerVerdict==="REVISE") &&
  e.reviewerProvenanceCryptographicallyVerified===false;
const canonicalContext=(e:PolicyBEvidence,decision:PolicyBDecision):string=>
  sha(JSON.stringify([CONTEXT_DOMAIN,e.policyId,e.purpose,e.project,e.environment,
    e.baselineSha,e.proposalDigestSha256,e.prHeadSha,
    e.reviewerReportSha256,e.reviewerRunId,e.reviewerVerdict,
    POLICY_B_RISK_NOTICE,decision]));

/**
 * All ports are supplied by a separate, purpose-specific, default-OFF server
 * adapter. This core NEVER opens an HTTP listener, sends an email by itself,
 * connects to PostgreSQL, changes credentials or registers a runtime route.
 */
export function createStage2PolicyBOwnerConsent(
  evidence:PolicyBEvidence,
  keyBase64url:string,
  ports:PolicyBPorts,
) {
  if (!evidenceValid(evidence)) throw new Error("POLICY_B_EVIDENCE_NOT_PINNED");
  const key=Buffer.from(keyBase64url,"base64url");
  if (key.length!==32 || key.toString("base64url")!==keyBase64url) {
    throw new Error("POLICY_B_SECRET_FORMAT_INVALID");
  }
  if (!ports?.store || typeof ports.authenticate!=="function" ||
      typeof ports.verifyCurrentSourceReview!=="function" ||
      typeof ports.sendOtp!=="function" ||
      !Number.isSafeInteger(ports.expectedOwnerId) || ports.expectedOwnerId<=0 ||
      typeof ports.enabled!=="boolean") {
    throw new Error("POLICY_B_TRUSTED_PORTS_REQUIRED");
  }
  const report=(stage:string)=>{try{ports.onFailure?.(stage)}catch{}};
  const csrfForSession=(token:string)=>sha(CSRF_DOMAIN+token);
  const receiptAuthentic=(receipt:PolicyBStoreReceipt,checked:{
    challengeId:string;ownerId:number;decision:PolicyBDecision;
    contextSha256:string;sessionSha256:string;emailHmac:string;
  }):boolean=>{
    if(!receiptValid(receipt) || receipt.decision!==checked.decision)return false;
    const expected=mac(key,JSON.stringify([RECEIPT_DOMAIN,checked.challengeId,
      checked.ownerId,checked.decision,checked.contextSha256,
      checked.sessionSha256,checked.emailHmac,
      receipt.receiptId,receipt.receiptSha256]));
    return timingSafeEqual(Buffer.from(expected,"hex"),
      Buffer.from(receipt.receiptMacSha256!,"hex"));
  };
  const authenticate=async(input:PolicyBSessionInput):Promise<VerifiedExistingOwner|null>=>{
    if(!ports.enabled || typeof input?.sessionToken!=="string" ||
       input.sessionToken.length<48 || input.sessionToken.length>MAX_SESSION ||
       input.origin!==POLICY_B_ORIGIN || input.csrf!==csrfForSession(input.sessionToken)) {
      return null;
    }
    try{
      const user=await ports.authenticate(input.sessionToken);
      return validOwner(user,ports.expectedOwnerId)?user:null;
    }catch{report("AUTH_EXCEPTION");return null}
  };
  const reviewValid=async(decision:PolicyBDecision):Promise<boolean>=>{
    if(decision==="ACCEPT_REDUCED_REVIEWER_PROVENANCE" &&
       evidence.reviewerVerdict!=="PASS_ADVISORY_SOURCE_ONLY")return false;
    try{return await ports.verifyCurrentSourceReview(evidence)===true}
    catch{report("REVIEW_VERIFICATION_FAILED");return false}
  };
  const hashes=(session:PolicyBSessionInput,owner:VerifiedExistingOwner,decision:PolicyBDecision)=>({
    sessionSha256:sha(session.sessionToken),
    emailHmac:mac(key,owner.email.toLowerCase().trim()),
    contextSha256:canonicalContext(evidence,decision),
  });
  const denyCode=(input:PolicyBSessionInput):PolicyBOtpCode=>
    !ports.enabled?"DISABLED":
    input?.origin!==POLICY_B_ORIGIN?"NOT_AUTHORIZED":
    input?.csrf!==csrfForSession(input?.sessionToken??"")?"CSRF_INVALID":
    "NOT_AUTHORIZED";

  async function issue(input:PolicyBSessionInput,decision:unknown,
    riskNoticeAcknowledged:unknown):Promise<PolicyBResult> {
    const owner=await authenticate(input);
    if(!owner)return failure(denyCode(input));
    if(!decisionValid(decision) || riskNoticeAcknowledged!==true)return failure("INPUT_INVALID");
    if(!await reviewValid(decision))return failure("CONTEXT_INVALID");
    const challengeId=randomUUID(),otp=randomInt(0,100_000_000).toString().padStart(8,"0");
    const row:PolicyBIssueRow={challengeId,ownerId:owner.id,decision,
      purpose:POLICY_B_PURPOSE,project:POLICY_B_PROJECT,
      proposalSha256:evidence.proposalDigestSha256,prHeadSha:evidence.prHeadSha,
      ...hashes(input,owner,decision),
      otpHmac:mac(key,OTP_DOMAIN+challengeId+":"+otp),
      nonceSha256:sha(randomUUID())};
    let response:{expiresAt:string}|null;
    try{response=await ports.store.issue(row)}
    catch{report("STORE_ISSUE_FAILED");return failure("STORE_UNAVAILABLE")}
    if(!response)return failure("STORE_UNAVAILABLE");
    const expiry=Date.parse(response.expiresAt);
    if(!Number.isFinite(expiry) || expiry<=Date.now() ||
       expiry>Date.now()+FIVE_MINUTES+1_000) {
      try{await ports.store.invalidate(challengeId)}catch{report("INVALIDATE_FAILED")}
      return failure("STORE_UNAVAILABLE");
    }
    if(!await reviewValid(decision)){
      try{await ports.store.invalidate(challengeId)}catch{report("INVALIDATE_FAILED")}
      return failure("CONTEXT_INVALID");
    }
    let delivered=false;
    try{
      const sent=await ports.sendOtp(owner.email,otp,{
        purpose:POLICY_B_PURPOSE,decision,proposalSha256:evidence.proposalDigestSha256,
        riskNotice:POLICY_B_RISK_NOTICE});
      delivered=sent?.ok===true;
    }catch{report("MAIL_SEND_FAILED")}
    if(!delivered){
      try{await ports.store.invalidate(challengeId)}catch{report("INVALIDATE_FAILED")}
      return failure("MAIL_UNAVAILABLE");
    }
    if(!await reviewValid(decision)){
      try{await ports.store.invalidate(challengeId)}catch{report("INVALIDATE_FAILED")}
      return failure("CONTEXT_INVALID");
    }
    try{
      if(!await ports.store.markSent(challengeId))return failure("STORE_UNAVAILABLE");
    }catch{report("MARK_SENT_FAILED");return failure("STORE_UNAVAILABLE")}
    if(!await reviewValid(decision))return failure("CONTEXT_INVALID");
    return failure("OTP_SENT",{challengeId,expiresAt:response.expiresAt});
  }
  async function confirm(input:PolicyBSessionInput,challengeId:unknown,
    decision:unknown,otp:unknown):Promise<PolicyBResult> {
    const owner=await authenticate(input);
    if(!owner)return failure(denyCode(input));
    if(typeof challengeId!=="string" || !UUID.test(challengeId) ||
       !decisionValid(decision) || typeof otp!=="string" ||
       !/^[0-9]{8}$/.test(otp))return failure("INPUT_INVALID");
    if(!await reviewValid(decision))return failure("CONTEXT_INVALID");
    const id=challengeId.toLowerCase();
    const row:PolicyBConsumeInput={challengeId:id,ownerId:owner.id,decision,
      ...hashes(input,owner,decision),otpHmac:mac(key,OTP_DOMAIN+id+":"+otp)};
    let received:PolicyBStoreReceipt;
    try{received=await ports.store.consumeOnce(row)}
    catch{report("OTP_CONSUME_FAILED");return failure("STORE_UNAVAILABLE")}
    if(received.code==="RECORDED"){
      if(!receiptAuthentic(received,row))
        return failure("CONTEXT_MISMATCH");
      // Review status can be revoked during the DB transaction. Do not
      // report an accepted policy decision after a newly failed check.
      // The store must also bind exact source/expiry atomically in PG.
      if(!await reviewValid(decision))return failure("CONTEXT_INVALID");
      return failure("RECEIPT_RECORDED",{receiptId:received.receiptId,
        receiptSha256:received.receiptSha256,decision:received.decision});
    }
    return failure(received.code==="OTP_INVALID"?"OTP_INVALID":
      received.code==="CONTEXT_MISMATCH"?"CONTEXT_MISMATCH":
      received.code==="STORE_UNAVAILABLE"?"STORE_UNAVAILABLE":"EXPIRED_OR_REPLAYED");
  }
  async function readback(input:PolicyBSessionInput,challengeId:unknown):Promise<PolicyBResult>{
    const owner=await authenticate(input);
    if(!owner)return failure(denyCode(input));
    if(typeof challengeId!=="string" || !UUID.test(challengeId))
      return failure("INPUT_INVALID");
    // Read back each exact, bound decision; never infer approval from challenge ID.
    // Store must match the original context before a signed receipt is accepted.
    for(const decision of decisions){
      if(!await reviewValid(decision))return failure("CONTEXT_INVALID");
      const expected:PolicyBReadbackInput={challengeId:challengeId.toLowerCase(),
        ownerId:owner.id,purpose:POLICY_B_PURPOSE,project:POLICY_B_PROJECT,
        proposalSha256:evidence.proposalDigestSha256,prHeadSha:evidence.prHeadSha,
        sessionSha256:sha(input.sessionToken),
        emailHmac:mac(key,owner.email.toLowerCase().trim()),
        contextSha256:canonicalContext(evidence,decision)};
      let proof:PolicyBStoreReceipt;
      try{proof=await ports.store.receiptReadback(expected)}
      catch{report("RECEIPT_READBACK_FAILED");return failure("STORE_UNAVAILABLE")}
      if(proof.code==="CONTEXT_MISMATCH")continue;
      if(proof.code!=="RECORDED")
        return failure(proof.code==="EXPIRED_OR_REPLAYED"?"EXPIRED_OR_REPLAYED":"STORE_UNAVAILABLE");
      if(!receiptAuthentic(proof,{
        challengeId:expected.challengeId,ownerId:expected.ownerId,decision,
        contextSha256:expected.contextSha256,
        sessionSha256:expected.sessionSha256,emailHmac:expected.emailHmac,
      }))return failure("STORE_UNAVAILABLE");
      if(!await reviewValid(decision))return failure("CONTEXT_INVALID");
      return failure("RECEIPT_FOUND",{receiptId:proof.receiptId,
        receiptSha256:proof.receiptSha256,decision:proof.decision});
    }
    return failure("CONTEXT_MISMATCH");
  }
  return Object.freeze({issue,confirm,readback,csrfForSession,
    summary:()=>failure(ports.enabled?"CONTEXT_INVALID":"DISABLED")});
}
