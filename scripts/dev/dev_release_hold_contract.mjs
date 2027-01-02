/**
 * Source-only contract model for DEV hold review (PR #2049).
 * This module is intentionally NOT a release control, attestor, or deploy guard.
 * The supplied fields are untrusted descriptions, not evidence of authority.
 * No result authorizes a deploy, establishes an enforced hold, or proves no-deploy.
 */
const SHA = /^[a-f0-9]{40}$/;
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validSha = (v) => typeof v === "string" && SHA.test(v);
const validTime = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function outcome(status) {
  return Object.freeze({
    status,
    deploymentAuthorized: false,
    holdEnforced: false,
    noDeployVerified: false,
    requiresAuthorizedReleaseControl: true,
  });
}

/** Check proposed hold metadata without trusting its provenance or taking action. */
export function assessProposedDevHold(candidate, proposal, nowMs) {
  if (!object(candidate) || !object(proposal) || !validTime(nowMs)) {
    return outcome("INVALID_INPUT");
  }
  if (candidate.environment !== "DEV" || proposal.environment !== "DEV" ||
      candidate.baseRef !== "develop" || proposal.baseRef !== "develop") {
    return outcome("OUT_OF_SCOPE");
  }
  if (proposal.intent !== "DENY_DEPLOYMENT") {
    return outcome("OUT_OF_SCOPE");
  }
  if (!validSha(candidate.headSha) || !validSha(proposal.headSha) ||
      !validSha(candidate.baseSha) || !validSha(proposal.baseSha)) {
    return outcome("INVALID_INPUT");
  }
  if (candidate.headSha !== proposal.headSha || candidate.baseSha !== proposal.baseSha) {
    return outcome("CANDIDATE_MISMATCH");
  }
  if (!validTime(proposal.notBeforeMs) || !validTime(proposal.expiresAtMs) ||
      proposal.notBeforeMs >= proposal.expiresAtMs) {
    return outcome("INVALID_INPUT");
  }
  if (nowMs < proposal.notBeforeMs || nowMs >= proposal.expiresAtMs) {
    return outcome("OUTSIDE_VALIDITY_WINDOW");
  }
  // Matching fields establish shape and scope only. A separate, trusted release
  // control must establish provenance, authority and actual enforcement.
  return outcome("SCOPE_MATCHED_UNVERIFIED");
}
