/**
 * CST-DEV Issue #1947 — SOURCE-ONLY diagnostic for Policy B Owner consent.
 * This module never authenticates a user, issues an OTP, records a decision,
 * reads credentials or grants implementation, merge, dispatch or release.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_SHA = "0f387e403d13fb46a31a036b86569d105da70a82";
const POLICY_B_PURPOSE = "ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY";
const OLD_OTP_PURPOSE = "issue1947-stage2-owner-review";
const SHA = /^[a-f0-9]{40}$/;

export const PINNED_LEGACY_SOURCE = Object.freeze({
  "artifacts/api-server/src/routes/engineering-owner-otp-http.ts":
    "7f4d1bd65e9ef2dfeeeab13afee719e3c615c23b",
  "artifacts/api-server/src/services/engineeringOwnerOtpCore.ts":
    "e3831449b21511f885e6842f3c6c328e35ae98e5",
  "artifacts/api-server/src/services/engineeringOwnerOtpPg.ts":
    "08235aeafd0390da32ee747e7647020c2c0a3f8a",
  "artifacts/api-server/src/services/engineeringOwnerSession.ts":
    "c170675fbc30d85dbde22830f568d0d1b2ad4261",
  "artifacts/api-server/src/services/engineeringStage2ReviewAttestation.ts":
    "831eb23818d85fa6601eaacea3e33068d2646211",
});

const toGitBlob = (bytes) => {
  const normalized = Buffer.from(bytes.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
  return createHash("sha1").update(Buffer.from("blob " + normalized.length + "\0"))
    .update(normalized).digest("hex");
};
const NO_AUTHORITY = Object.freeze({
  authenticatedPolicyBApproval: false,
  ownerOtpSent: false,
  ownerOtpConsumed: false,
  cryptographicReviewerProvenanceVerified: false,
  implementationAuthorized: false,
  mergeAuthorized: false,
  releaseAuthorized: false,
  devDeployAuthorized: false,
  workerDispatchAuthorized: false,
  prodAuthorized: false,
});
const result = (status, reason, verifiedFiles=0) => Object.freeze({
  kind: "ISSUE1947_POLICY_B_SOURCE_ONLY_OWNER_CHANNEL_AUDIT_V1",
  baselineSha: SOURCE_SHA,
  legacyPurpose: OLD_OTP_PURPOSE,
  newPolicyPurpose: POLICY_B_PURPOSE,
  verifiedFiles,
  sourceStatus: status,
  decision: "NO_GO",
  reason,
  legacyOtpDirectReuseAllowed: false,
  ...NO_AUTHORITY,
});

/** The parameter accepts only a local trusted test root, never user HTTP input. */
export function auditPolicyBOwnerChannel(repositoryRoot) {
  if (typeof repositoryRoot !== "string" || !repositoryRoot.trim()) {
    return result("UNVERIFIED", "REPOSITORY_ROOT_INVALID");
  }
  const contents = {};
  let n = 0;
  try {
    for (const [relative, expected] of Object.entries(PINNED_LEGACY_SOURCE)) {
      if (!SHA.test(expected)) return result("UNVERIFIED", "SOURCE_PIN_INVALID", n);
      const source = readFileSync(resolve(repositoryRoot,relative));
      if (toGitBlob(source) !== expected) {
        return result("DRIFT", "PINNED_SOURCE_BLOB_CHANGED", n);
      }
      contents[relative] = source.toString("utf8");
      n++;
    }
    const route = contents["artifacts/api-server/src/routes/engineering-owner-otp-http.ts"];
    const core = contents["artifacts/api-server/src/services/engineeringOwnerOtpCore.ts"];
    const pg = contents["artifacts/api-server/src/services/engineeringOwnerOtpPg.ts"];
    const identity = contents["artifacts/api-server/src/services/engineeringOwnerSession.ts"];
    const v2 = contents["artifacts/api-server/src/services/engineeringStage2ReviewAttestation.ts"];
    const proposal = readFileSync(resolve(repositoryRoot,
      "docs/dev/issue1947-stage2-policy-b-design-candidate-20261206.md"), "utf8");
    const candidate = readFileSync(resolve(repositoryRoot,
      "scripts/dev/issue1947_stage2_policy_b_candidate.mjs"), "utf8");
    if (!route.includes('reviewId:"'+OLD_OTP_PURPOSE+'"') ||
        !core.includes('reviewId: "'+OLD_OTP_PURPOSE+'"') ||
        core.includes(POLICY_B_PURPOSE) || route.includes(POLICY_B_PURPOSE) ||
        !route.includes('ENGINEERING_OWNER_OTP_ENABLED') ||
        !route.includes('process.env["APP_ENV"]!=="development"') ||
        !route.includes('const ORIGIN = "https://dev-ai-task.cstlogistic.co.id"') ||
        !core.includes('s.owner.role==="owner"') ||
        !core.includes('s.owner.accountType==="internal"') ||
        !identity.includes('actor.role !== "super_admin"') ||
        !pg.includes('async consumeOnce(input:ConsumeCheck)') ||
        !pg.includes('async receiptReadback(expected:ReadbackCheck)') ||
        !v2.includes('STAGE2_P1_TRUSTED_REVIEWER_SPKI_SHA256: string = ""') ||
        !v2.includes('STAGE2_P1_REVIEWER_SIGNER_REVOKED: boolean = true') ||
        !proposal.includes(POLICY_B_PURPOSE) ||
        !candidate.includes('POLICY_B_PURPOSE = "'+POLICY_B_PURPOSE+'"')) {
      return result("DRIFT", "OWNER_POLICY_PURPOSE_CONTRACT_MISMATCH", n);
    }
    return result("VERIFIED_SOURCE_ONLY",
      "DEDICATED_POLICY_B_OWNER_OTP_AUTHENTICATION_AND_RECEIPT_NOT_IMPLEMENTED", n);
  } catch {
    // Never echo filesystem paths, env values, database credentials or exceptions.
    return result("UNAVAILABLE", "SOURCE_READ_UNAVAILABLE", n);
  }
}

const isMain = process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  console.log(JSON.stringify(auditPolicyBOwnerChannel(root)));
}
