import { createPublicKey, verify as verifySignature } from "node:crypto";

export const AUTOMATED_OWNER_REVIEW_POLICY_VERSION = "1";
export const AUTOMATED_OWNER_REVIEWER_PRINCIPAL = "cst-owner-reviewer";
export const AUTOMATED_OWNER_REVIEW_MAX_AGE_MS = 10 * 60 * 1000;
export const AUTOMATED_OWNER_REVIEW_MAX_FUTURE_SKEW_MS = 30 * 1000;

export type AutomatedOwnerReviewVerdict = "APPROVED" | "REVISE" | "REJECTED";

export interface AutomatedOwnerReviewBinding {
  repository: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  diffSha256: string;
}

export interface AutomatedOwnerReviewReceiptPayload extends AutomatedOwnerReviewBinding {
  policyVersion: string;
  reviewerPrincipal: string;
  verdict: AutomatedOwnerReviewVerdict;
  findingsDigest: string;
  issuedAt: string;
  nonce: string;
}

export interface AutomatedOwnerReviewReceipt extends AutomatedOwnerReviewReceiptPayload {
  signature: string;
}

export type AutomatedOwnerReviewReceiptValidation =
  | { valid: true; payload: AutomatedOwnerReviewReceiptPayload }
  | { valid: false; reason: string };

const SHA1 = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{16,128}$/;
const SIGNATURE = /^[A-Za-z0-9_-]+$/;

function canonicalPayload(payload: AutomatedOwnerReviewReceiptPayload): string {
  // Fixed field order is the signing contract. Never sign arbitrary request JSON.
  return JSON.stringify({
    policyVersion: payload.policyVersion,
    reviewerPrincipal: payload.reviewerPrincipal,
    repository: payload.repository,
    pullRequestNumber: payload.pullRequestNumber,
    baseSha: payload.baseSha,
    headSha: payload.headSha,
    diffSha256: payload.diffSha256,
    verdict: payload.verdict,
    findingsDigest: payload.findingsDigest,
    issuedAt: payload.issuedAt,
    nonce: payload.nonce,
  });
}

export function isAutomatedOwnerReviewEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env["APP_ENV"] === "development" &&
    env["CST_AUTOMATED_OWNER_REVIEW_ENABLED"] === "true" &&
    typeof env["CST_OWNER_REVIEWER_PUBLIC_KEY"] === "string" &&
    env["CST_OWNER_REVIEWER_PUBLIC_KEY"]!.includes("BEGIN PUBLIC KEY");
}

export function validateAutomatedOwnerReviewReceipt(input: {
  receipt: unknown;
  expected: AutomatedOwnerReviewBinding;
  publicKeyPem: string;
  now?: number;
}): AutomatedOwnerReviewReceiptValidation {
  const { receipt, expected, publicKeyPem } = input;
  const now = input.now ?? Date.now();
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { valid: false, reason: "RECEIPT_NOT_OBJECT" };
  }

  const candidate = receipt as Record<string, unknown>;
  const requiredKeys = [
    "policyVersion", "reviewerPrincipal", "repository", "pullRequestNumber",
    "baseSha", "headSha", "diffSha256", "verdict", "findingsDigest",
    "issuedAt", "nonce", "signature",
  ];
  if (Object.keys(candidate).length !== requiredKeys.length ||
      requiredKeys.some((key) => !Object.prototype.hasOwnProperty.call(candidate, key))) {
    return { valid: false, reason: "RECEIPT_SCHEMA_INVALID" };
  }

  const payload = candidate as unknown as AutomatedOwnerReviewReceiptPayload;
  if (payload.policyVersion !== AUTOMATED_OWNER_REVIEW_POLICY_VERSION ||
      payload.reviewerPrincipal !== AUTOMATED_OWNER_REVIEWER_PRINCIPAL) {
    return { valid: false, reason: "REVIEWER_PROVENANCE_MISMATCH" };
  }
  if (typeof payload.repository !== "string" || !payload.repository.trim() ||
      !Number.isSafeInteger(payload.pullRequestNumber) || payload.pullRequestNumber <= 0 ||
      !SHA1.test(payload.baseSha) || !SHA1.test(payload.headSha) ||
      !SHA256.test(payload.diffSha256) || !SHA256.test(payload.findingsDigest) ||
      !["APPROVED", "REVISE", "REJECTED"].includes(payload.verdict) ||
      typeof payload.issuedAt !== "string" || !NONCE.test(payload.nonce)) {
    return { valid: false, reason: "RECEIPT_FIELDS_INVALID" };
  }
  if (payload.repository !== expected.repository ||
      payload.pullRequestNumber !== expected.pullRequestNumber ||
      payload.baseSha !== expected.baseSha.toLowerCase() ||
      payload.headSha !== expected.headSha.toLowerCase() ||
      payload.diffSha256 !== expected.diffSha256.toLowerCase()) {
    return { valid: false, reason: "REVIEW_TARGET_MISMATCH" };
  }

  const issuedAt = Date.parse(payload.issuedAt);
  if (!Number.isFinite(issuedAt) ||
      issuedAt > now + AUTOMATED_OWNER_REVIEW_MAX_FUTURE_SKEW_MS ||
      now - issuedAt > AUTOMATED_OWNER_REVIEW_MAX_AGE_MS) {
    return { valid: false, reason: "RECEIPT_EXPIRED_OR_FUTURE_DATED" };
  }
  if (typeof candidate.signature !== "string" || !SIGNATURE.test(candidate.signature)) {
    return { valid: false, reason: "SIGNATURE_MISSING_OR_MALFORMED" };
  }

  try {
    const key = createPublicKey(publicKeyPem);
    const signature = Buffer.from(candidate.signature, "base64url");
    if (signature.length !== 64 ||
        !verifySignature(null, Buffer.from(canonicalPayload(payload), "utf8"), key, signature)) {
      return { valid: false, reason: "SIGNATURE_INVALID" };
    }
  } catch {
    return { valid: false, reason: "SIGNATURE_INVALID" };
  }

  return { valid: true, payload };
}
