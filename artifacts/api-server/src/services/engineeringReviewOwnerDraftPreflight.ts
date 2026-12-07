/**
 * CST-DEV Issue #1947 — REVIEW-ONLY bootstrap preflight prototype.
 *
 * NOT imported by the application router and NOT an Owner-approval endpoint.
 * Deliberately performs no database writes, mutations, external dispatch,
 * reviewer attestation signing, or release actions.
 *
 * This adapter accepts server-trusted inputs and trusted verifier callbacks.
 * A future route must not accept "server"/"review" fields from a client body.
 * This is not a replacement for authenticated Owner approval or a durable
 * single-use approval challenge.
 */

export const ENGINEERING_REVIEW_DRAFT_SCOPE =
  "CST_DEV_ISSUE_1947_OWNER_GATE_DRAFT_ONLY" as const;

export type TechnicalRecommendation = "APPROVED" | "REVISE" | "REJECTED";

export type PreflightCode =
  | "DEV_PREFLIGHT_DISABLED"
  | "ORIGIN_NOT_TRUSTED"
  | "SCOPE_NOT_ALLOWED"
  | "SOURCE_OR_DESIGN_SHA_MISMATCH"
  | "PROTECTED_JOB_CONFLICT"
  | "TECHNICAL_REVIEW_NOT_APPROVED"
  | "REVIEWER_NOT_INDEPENDENT"
  | "SIGNED_SESSION_REQUIRED"
  | "OWNER_IDENTITY_NOT_VERIFIED"
  | "OWNER_SESSION_STALE"
  | "OWNER_ROLE_REQUIRED"
  | "REVIEW_EVIDENCE_NOT_VERIFIED"
  | "DRAFT_PREFLIGHT_ELIGIBLE";

export interface SignedSessionEvidence {
  /** Identity and timestamps must come from verification of an existing signed session. */
  subject: number;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface FreshInternalUser {
  id: number;
  role: string;
  status: string;
  accountType: string;
}

export interface TechnicalReviewEvidence {
  reviewerAgent: string;
  executorAgent: string;
  recommendation: TechnicalRecommendation;
  sourceSha: string;
  designSha256: string;
  evidenceDigest: string;
}

export interface PreflightInput {
  /** All values in server and review are server-authored, not request-body fields. */
  server: {
    nodeEnv: string | undefined;
    appEnv: string | undefined;
    featureEnabled: string | undefined;
    allowedOrigin: string;
    expectedOwnerId: number;
    expectedSourceSha: string;
    expectedDesignSha256: string;
    protectedJobConflict: boolean;
  };
  request: {
    method: string;
    origin: string | undefined;
    sessionCookie: string | undefined;
    scope: string;
  };
  review: TechnicalReviewEvidence;
}

export interface PreflightVerifierPorts {
  verifySignedSession(token: string): Promise<SignedSessionEvidence | null>;
  loadCurrentInternalUser(subject: number): Promise<FreshInternalUser | null>;
  verifyIndependentTechnicalReview(evidence: TechnicalReviewEvidence): Promise<boolean>;
}

export interface PreflightResult {
  state: "BLOCKED" | "DRAFT_PREFLIGHT_ELIGIBLE";
  code: PreflightCode;
  ownerApprovalRecorded: false;
  implementationAuthorized: false;
  mergePermitted: false;
  dispatchPermitted: false;
  releaseDecision: "NO_GO";
}

const MAX_SESSION_AGE_MS = 20 * 60 * 1000;
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;

function result(code: PreflightCode): PreflightResult {
  return {
    state: code === "DRAFT_PREFLIGHT_ELIGIBLE"
      ? "DRAFT_PREFLIGHT_ELIGIBLE"
      : "BLOCKED",
    code,
    ownerApprovalRecorded: false,
    implementationAuthorized: false,
    mergePermitted: false,
    dispatchPermitted: false,
    releaseDecision: "NO_GO",
  };
}

function isTrustedHttpsOrigin(origin: string | undefined, expected: string): boolean {
  if (!origin || !expected || origin !== expected) return false;
  try {
    const value = new URL(origin);
    return value.protocol === "https:" &&
      value.origin === origin &&
      value.username === "" &&
      value.password === "" &&
      value.pathname === "/" &&
      value.search === "" &&
      value.hash === "";
  } catch {
    return false;
  }
}

/**
 * Only performs a read-only preflight. Even when this returns ELIGIBLE, it
 * deliberately cannot create, authorize, or record any Owner approval.
 */
export async function evaluateEngineeringOwnerDraftPreflight(
  input: PreflightInput,
  ports: PreflightVerifierPorts,
  nowMs = Date.now(),
): Promise<PreflightResult> {
  const { server, request, review } = input;

  if (server.nodeEnv !== "development" ||
      server.appEnv !== "development" ||
      server.featureEnabled !== "true") {
    return result("DEV_PREFLIGHT_DISABLED");
  }

  if (request.method !== "POST" ||
      !isTrustedHttpsOrigin(request.origin, server.allowedOrigin)) {
    return result("ORIGIN_NOT_TRUSTED");
  }

  if (request.scope !== ENGINEERING_REVIEW_DRAFT_SCOPE) {
    return result("SCOPE_NOT_ALLOWED");
  }

  if (!SHA40.test(server.expectedSourceSha) ||
      !SHA64.test(server.expectedDesignSha256) ||
      review.sourceSha !== server.expectedSourceSha ||
      review.designSha256 !== server.expectedDesignSha256 ||
      !SHA64.test(review.evidenceDigest)) {
    return result("SOURCE_OR_DESIGN_SHA_MISMATCH");
  }

  if (server.protectedJobConflict) {
    return result("PROTECTED_JOB_CONFLICT");
  }

  if (review.recommendation !== "APPROVED") {
    return result("TECHNICAL_REVIEW_NOT_APPROVED");
  }

  // Check self-review BEFORE literal-identity narrowing. Otherwise TS knows
  // the two required agent literals cannot be equal and rejects the comparison.
  if (review.reviewerAgent === review.executorAgent) {
    return result("REVIEWER_NOT_INDEPENDENT");
  }
  if (review.reviewerAgent !== "cst-engineering-reviewer" ||
      review.executorAgent !== "gpt02-dev") {
    return result("REVIEWER_NOT_INDEPENDENT");
  }

  if (!request.sessionCookie) {
    return result("SIGNED_SESSION_REQUIRED");
  }

  let session: SignedSessionEvidence | null;
  try {
    session = await ports.verifySignedSession(request.sessionCookie);
  } catch {
    return result("SIGNED_SESSION_REQUIRED");
  }

  if (!session ||
      !Number.isSafeInteger(session.subject) ||
      !Number.isSafeInteger(server.expectedOwnerId) ||
      server.expectedOwnerId <= 0 ||
      session.subject !== server.expectedOwnerId) {
    return result("OWNER_IDENTITY_NOT_VERIFIED");
  }

  if (!Number.isFinite(nowMs) ||
      !Number.isFinite(session.issuedAtMs) ||
      !Number.isFinite(session.expiresAtMs) ||
      session.issuedAtMs > nowMs ||
      nowMs - session.issuedAtMs > MAX_SESSION_AGE_MS ||
      session.expiresAtMs <= nowMs) {
    return result("OWNER_SESSION_STALE");
  }

  let user: FreshInternalUser | null;
  try {
    user = await ports.loadCurrentInternalUser(session.subject);
  } catch {
    return result("OWNER_IDENTITY_NOT_VERIFIED");
  }

  if (!user || user.id !== session.subject ||
      user.status !== "active" ||
      user.accountType !== "internal" ||
      user.role !== "owner") {
    return result("OWNER_ROLE_REQUIRED");
  }

  let evidenceVerified = false;
  try {
    evidenceVerified = await ports.verifyIndependentTechnicalReview(review);
  } catch {
    return result("REVIEW_EVIDENCE_NOT_VERIFIED");
  }

  if (evidenceVerified !== true) {
    return result("REVIEW_EVIDENCE_NOT_VERIFIED");
  }

  return result("DRAFT_PREFLIGHT_ELIGIBLE");
}
