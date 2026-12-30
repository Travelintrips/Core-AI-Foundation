import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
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
  type AutomatedOwnerSemanticReview,
  type SemanticReviewDiffFile,
} from "./automatedOwnerSemanticReviewService.js";

import {validateOwnerReviewMultipartCandidate, buildOwnerReviewMultipartPlan, type ChunkOutput} from "./automatedOwnerReviewMultipartService.js";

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
  multipartOutputs?: readonly ChunkOutput[];
  env?: Record<string, string | undefined>;
  now?: number;
}): { review: AutomatedOwnerSemanticReview; receipt: AutomatedOwnerReviewReceipt } {
  const env = input.env ?? process.env;
  if (!isAutomatedOwnerReviewEnabled(env)) {
    throw new Error("AUTOMATED_OWNER_REVIEW_DISABLED");
  }
  // This is a dedicated non-human reviewer-service key, never the Owner private signing key.
  // Provision it only through the Owner-authorized reviewer secret workflow.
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

  let findingsDigest=validation.evidenceDigest;
  if(input.multipartOutputs!==undefined){
    if(env["CST_AUTOMATED_OWNER_REVIEW_MULTIPART_ENABLED"]!=="true")throw new Error("OWNER_REVIEW_MULTIPART_DISABLED");
    const multipart=validateOwnerReviewMultipartCandidate({binding:input.expected,files:input.diffFiles,outputs:input.multipartOutputs,synthesis:input.modelOutput});
    const plan=buildOwnerReviewMultipartPlan(input.expected,input.diffFiles);
    findingsDigest=createHash("sha256").update(JSON.stringify(["CST_OWNER_REVIEW_MULTIPART_EVIDENCE_V1",plan.commitment,multipart.chunkResponseDigests,multipart.evidenceDigest])).digest("hex");
  }
  const payload: AutomatedOwnerReviewReceiptPayload = {
    policyVersion: AUTOMATED_OWNER_REVIEW_POLICY_VERSION,
    reviewerPrincipal: AUTOMATED_OWNER_REVIEWER_PRINCIPAL,
    ...input.expected,
    verdict: validation.review.verdict,
    findingsDigest,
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
