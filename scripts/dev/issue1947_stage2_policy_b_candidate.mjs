/**
 * Issue #1947: INERT design-review evidence preflight for proposed Stage2 policy B.
 * Do not import into runtime routes. No Owner auth, OTP, signature, DB or release.
 *
 * The caller-supplied GitHub/OpenClaw evidence can be forged. Even a format
 * PASS NEVER establishes authenticated Owner policy acceptance or agent origin.
 */
export const POLICY_B_ID = "CST_DEV_STAGE2_P1_SINGLE_OWNER_ADVISORY_B_DRAFT_V1";
export const POLICY_B_PROJECT = "xssrfshdrtdfupgqwfdw";
export const POLICY_B_BASELINE_SHA = "0f387e403d13fb46a31a036b86569d105da70a82";
export const POLICY_B_PURPOSE = "ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY";

const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const RUN_ID = /^[a-f0-9-]{8,128}$/i;
const HUMAN = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$/;
const REQUIRED_CHECKS = Object.freeze(["Finalize CI Verify", "OpenClaw Advisory Evidence"]);
const GITHUB_ACTIONS_ID = 15368;

const blocked = (reason) => Object.freeze({
  decision: "NO_GO",
  reason,
  reviewerProvenanceVerified: false,
  reviewerSignatureVerified: false,
  authenticatedOwnerDecisionRecorded: false,
  ownerOtpAuthorized: false,
  ownerOtpConsumed: false,
  implementationAuthorized: false,
  mergeAuthorized: false,
  releaseAuthorized: false,
  deployAuthorized: false,
  workerDispatchAuthorized: false,
  prodAuthorized: false,
});

const reviewable = () => Object.freeze({
  ...blocked("UNAUTHENTICATED_POLICY_AMENDMENT_RECORD_REQUIRED"),
  decision: "REVIEWABLE_FORMAT_ONLY",
});

/**
 * Pure testable review-packet FORMAT validation. In production, do NOT use a
 * payload supplied by the PR author as trusted GitHub API evidence. A separate
 * trusted caller must verify GitHub, the Owner session, email OTP and DB receipt.
 */
export function assessStage2PolicyBCandidate(packet) {
  const isObject = (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const exactKeys = (obj, keys) =>
    isObject(obj) && Object.keys(obj).length === keys.length &&
    keys.every((key) => Object.hasOwn(obj, key));
  const validStringSha = (value) =>
    typeof value === "string" && SHA.test(value);

  if (!exactKeys(packet, [
    "policyId", "purpose", "project", "environment", "baselineSha",
    "riskDisclosureAcknowledged", "selectedChoice", "proposalDigestSha256",
    "pr", "advisory", "checks", "reviews",
  ])) return blocked("POLICY_PACKET_SCHEMA_INVALID");
  if (packet.policyId !== POLICY_B_ID ||
      packet.purpose !== POLICY_B_PURPOSE ||
      packet.project !== POLICY_B_PROJECT ||
      packet.environment !== "development" ||
      packet.baselineSha !== POLICY_B_BASELINE_SHA ||
      packet.selectedChoice !== "B") {
    return blocked("POLICY_SCOPE_OR_BASELINE_MISMATCH");
  }
  if (packet.riskDisclosureAcknowledged !== true ||
      !DIGEST.test(packet.proposalDigestSha256)) {
    return blocked("POLICY_RISK_DISCLOSURE_OR_DIGEST_MISSING");
  }

  const pr = packet.pr;
  if (!exactKeys(pr, [
    "number", "state", "draft", "base", "headSha", "authorLogin",
    "changedPaths", "baseProtected", "ruleEnforced", "bypassActors",
  ])) return blocked("GITHUB_PR_SCHEMA_INVALID");
  if (!Number.isSafeInteger(pr.number) || pr.number < 1 ||
      pr.state !== "open" || pr.draft !== false ||
      pr.base !== "develop" || !validStringSha(pr.headSha) ||
      pr.authorLogin !== "github-actions[bot]" ||
      pr.baseProtected !== true || pr.ruleEnforced !== true ||
      !Array.isArray(pr.bypassActors) || pr.bypassActors.length !== 0) {
    return blocked("GITHUB_PR_STATE_OR_BRANCH_PROTECTION_INVALID");
  }
  if (!Array.isArray(pr.changedPaths) || pr.changedPaths.length < 1 ||
      pr.changedPaths.length > 40 ||
      !pr.changedPaths.every(p => typeof p === "string" &&
        p.length > 1 && p.length < 256 && !p.includes("\\") &&
        !p.startsWith("/") && !p.split("/").some(t => t === "" || t === "." || t === "..")) ||
      new Set(pr.changedPaths).size !== pr.changedPaths.length) {
    return blocked("GITHUB_CHANGED_PATHS_INVALID");
  }
  // Do not consider code-review packet valid unless it actually changes
  // the purpose-specific policy proposal, not unrelated harmless files.
  if (!pr.changedPaths.some(p =>
    p === "docs/dev/issue1947-stage2-policy-b-design-candidate-20261206.md")) {
    return blocked("STAGE2_POLICY_PROPOSAL_NOT_IN_DIFF");
  }

  const advisory = packet.advisory;
  if (!exactKeys(advisory, [
    "reviewerAgent", "executorAgent", "reviewedSha", "runId",
    "verdict", "provenanceCryptographicallyVerified",
  ]) || advisory.reviewerAgent !== "cst-engineering-reviewer" ||
      advisory.executorAgent !== "gpt02-dev" ||
      advisory.reviewerAgent === advisory.executorAgent ||
      advisory.reviewedSha !== pr.headSha ||
      typeof advisory.runId !== "string" || !RUN_ID.test(advisory.runId) ||
      advisory.verdict !== "PASS_ADVISORY_SOURCE_ONLY" ||
      advisory.provenanceCryptographicallyVerified !== false) {
    return blocked("OPENCLAW_ADVISORY_CONTEXT_UNTRUSTED");
  }

  if (!Array.isArray(packet.checks) ||
      packet.checks.length !== REQUIRED_CHECKS.length ||
      !REQUIRED_CHECKS.every(name => packet.checks.filter(check =>
        exactKeys(check, ["name", "headSha", "status", "conclusion", "integrationId"]) &&
        check.name === name && check.headSha === pr.headSha &&
        check.status === "completed" && check.conclusion === "success" &&
        check.integrationId === GITHUB_ACTIONS_ID
      ).length === 1)) {
    return blocked("REQUIRED_GITHUB_CHECKS_NOT_VERIFIED");
  }

  if (!Array.isArray(packet.reviews) ||
      packet.reviews.length < 1 || packet.reviews.length > 100) {
    return blocked("HUMAN_GITHUB_REVIEW_MISSING");
  }
  let validOwnerReview = false;
  for (const review of packet.reviews) {
    if (!exactKeys(review, [
      "login", "userType", "association", "state", "commitSha",
    ])) return blocked("GITHUB_REVIEW_SCHEMA_INVALID");
    if (typeof review.login !== "string" ||
        !(HUMAN.test(review.login) ||
          (review.userType === "Bot" && /^[a-zA-Z0-9-]{1,80}\[bot\]$/.test(review.login))) ||
        !["User", "Bot"].includes(review.userType) ||
        !["OWNER", "MEMBER", "COLLABORATOR", "NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR"].includes(review.association) ||
        !["APPROVED", "COMMENTED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state) ||
        !validStringSha(review.commitSha)) {
      return blocked("GITHUB_REVIEW_RECORD_INVALID");
    }
    if (review.state === "CHANGES_REQUESTED" &&
        review.userType === "User" && review.commitSha === pr.headSha) {
      return blocked("GITHUB_CHANGES_REQUESTED");
    }
    if (review.login === "Travelintrips" && review.userType === "User" &&
        review.association === "OWNER" && review.state === "APPROVED" &&
        review.commitSha === pr.headSha && review.login !== pr.authorLogin) {
      validOwnerReview = true;
    }
  }
  if (!validOwnerReview) return blocked("DISTINCT_OWNER_GITHUB_CODE_REVIEW_MISSING");
  // Formats may be complete, but no test fixture or advisory packet is an
  // authenticated policy-amendment receipt or a release permission.
  return reviewable();
}
