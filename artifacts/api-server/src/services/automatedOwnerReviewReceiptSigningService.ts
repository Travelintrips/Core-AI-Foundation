import { createPrivateKey, randomBytes, sign } from "node:crypto";
import {
  AUTOMATED_OWNER_REVIEW_POLICY_VERSION,
  AUTOMATED_OWNER_REVIEWER_PRINCIPAL,
  isAutomatedOwnerReviewEnabled,
  validateAutomatedOwnerReviewReceipt,
  type AutomatedOwnerReviewBinding,
  type AutomatedOwnerReviewReceipt,
  type AutomatedOwnerReviewReceiptPayload,
} from "./automatedOwnerReviewReceipt.js";
import {
  validateSemanticReviewCandidate,
  type SemanticReviewDiffFile,
} from "./automatedOwnerSemanticReviewService.js";

function canonicalPayload(payload: AutomatedOwnerReviewReceiptPayload): string {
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

/**
 * Server-side attestor. The OpenClaw worker never receives the private key.
 * Only exact diff-bound, schema-valid semantic output can be signed. The
 * generated signature is immediately verified against the configured public
 * key before it is returned to the callback handler.
 */
export function signAutomatedOwnerReviewCandidate(input: {
  modelOutput: unknown;
  expected: AutomatedOwnerReviewBinding;
  diffFiles: SemanticReviewDiffFile[];
  env?: Record<string, string | undefined>;
  now?: number;
}): { review: ReturnType<typeof validateSemanticReviewCandidate> extends { accepted: true; review: infer R } ? R : never; receipt: AutomatedOwnerReviewReceipt } {
  const env = input.env ?? process.env;
  if (!isAutomatedOwnerReviewEnabled(env)) {
    throw new Error("AUTOMATED_OWNER_REVIEW_DISABLED");
  }
  const privateKeyPem = env["CST_OWNER_REVIEWER_PRIVATE_KEY"];
  const publicKeyPem = env["CST_OWNER_REVIEWER_PUBLIC_KEY"];
  if (!privateKeyPem || !publicKeyPem) {
    throw new Error("AUTOMATED_OWNER_REVIEW_SIGNING_KEY_MISSING");
  }

  const validation = validateSemanticReviewCandidate({
    modelOutput: input.modelOutput,
    expectedChangedFiles: input.diffFiles.map((file) => file.path),
    diffFiles: input.diffFiles,
  });
  if (!validation.accepted) {
    throw new Error("AUTOMATED_OWNER_REVIEW_CANDIDATE_REJECTED:" + validation.reason);
  }

  const payload: AutomatedOwnerReviewReceiptPayload = {
    policyVersion: AUTOMATED_OWNER_REVIEW_POLICY_VERSION,
    reviewerPrincipal: AUTOMATED_OWNER_REVIEWER_PRINCIPAL,
    ...input.expected,
    verdict: validation.review.verdict,
    findingsDigest: validation.evidenceDigest,
    issuedAt: new Date(input.now ?? Date.now()).toISOString(),
    nonce: randomBytes(24).toString("base64url"),
  };

  let signature: string;
  try {
    signature = sign(
      null,
      Buffer.from(canonicalPayload(payload), "utf8"),
      createPrivateKey(privateKeyPem),
    ).toString("base64url");
  } catch {
    throw new Error("AUTOMATED_OWNER_REVIEW_SIGNING_FAILED");
  }

  const receipt: AutomatedOwnerReviewReceipt = { ...payload, signature };
  const verified = validateAutomatedOwnerReviewReceipt({
    receipt,
    expected: input.expected,
    publicKeyPem,
    now: input.now,
  });
  if (!verified.valid) {
    throw new Error("AUTOMATED_OWNER_REVIEW_SIGNER_KEY_MISMATCH:" + verified.reason);
  }
  return { review: validation.review, receipt };
}
