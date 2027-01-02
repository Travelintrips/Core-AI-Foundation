// Source-only, side-effect-free contract for CST-DEV pre-dispatch SOP checks.
// expected MUST come from authenticated, authoritative policy/job/lease readback,
// never from the submitted job or agent-provided receipt.
const sha = v => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const nonempty = v => typeof v === "string" && v.trim().length > 0;
const exactList = (a, b) =>
  Array.isArray(a) && Array.isArray(b) &&
  a.every(nonempty) && b.every(nonempty) &&
  new Set(a).size === a.length && new Set(b).size === b.length &&
  a.length === b.length && a.every(v => b.includes(v));
const deny = reason => ({ matched: false, reason });

export function validateSopRead(receipt, expected) {
  if (!expected || expected.environment !== "CST-DEV" ||
      !["jobId", "repository", "branch", "policyVersion", "projectGuidancePath",
        "checkpointRef", "executorId", "leaseId"].every(k => nonempty(expected[k])) ||
      !["policyCommit", "projectGuidanceBlob", "baseSha"].every(k => sha(expected[k])) ||
      !Array.isArray(expected.approvedActions) || expected.approvedActions.length === 0 ||
      !Number.isSafeInteger(expected.leaseFence) || expected.leaseFence < 1 ||
      !Number.isSafeInteger(expected.nowMs) ||
      !Number.isSafeInteger(expected.leaseExpiresAtMs) ||
      expected.leaseExpiresAtMs <= expected.nowMs ||
      expected.activeExecutorCount !== 1)
    return deny("authoritative_context_missing_or_unsafe");
  if (!receipt || receipt.kind !== "SOP_READ") return deny("sop_read_missing");
  if (receipt.environment !== "CST-DEV" ||
      ["jobId", "repository", "branch", "baseSha", "checkpointRef"].some(k => receipt[k] !== expected[k]) ||
      !exactList(receipt.approvedActions, expected.approvedActions))
    return deny("scope_mismatch");
  if (["policyVersion", "policyCommit", "projectGuidancePath", "projectGuidanceBlob"].some(k => receipt[k] !== expected[k]))
    return deny("policy_reference_mismatch");
  if (["executorId", "leaseId", "leaseFence"].some(k => receipt[k] !== expected[k]))
    return deny("executor_or_lease_mismatch");
  if (typeof receipt.readAt !== "string" || !Number.isFinite(Date.parse(receipt.readAt)) ||
      Date.parse(receipt.readAt) > expected.nowMs)
    return deny("invalid_read_timestamp");
  // This proves matching declarations, not actual reading or authorization.
  return { matched: true, reason: "reference_and_scope_match" };
}
