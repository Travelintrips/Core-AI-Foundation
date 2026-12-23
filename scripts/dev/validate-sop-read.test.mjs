import test from "node:test";
import assert from "node:assert/strict";
import { validateSopRead } from "./validate-sop-read.mjs";

const nowMs = Date.parse("2026-12-22T10:00:00Z");
const expected = {
  environment: "CST-DEV", jobId: "SOP-QA-001", repository: "Travelintrips/AI-Task-Hub",
  branch: "develop", policyVersion: "1.2.0",
  policyCommit: "19eba0f8fcfa042a14c1106becb1fcc557b1151a",
  projectGuidancePath: "AGENTS.md", projectGuidanceBlob: "a".repeat(40),
  baseSha: "b".repeat(40), checkpointRef: "fixture:checkpoint-1",
  executorId: "fixture-executor", leaseId: "fixture-lease", leaseFence: 2,
  approvedActions: ["read", "synthetic-test"], activeExecutorCount: 1,
  nowMs, leaseExpiresAtMs: nowMs + 60000,
};
const { activeExecutorCount, nowMs: unusedNow, leaseExpiresAtMs, ...fields } = expected;
const receipt = { ...fields, kind: "SOP_READ", readAt: "2026-12-22T09:59:00Z" };
test("matching reference and scope pass, not a grant", () => {
  assert.deepEqual(validateSopRead(receipt, expected), { matched: true, reason: "reference_and_scope_match" });
});
for (const [label, patch, reason] of [
  ["missing receipt", {kind: undefined}, "sop_read_missing"],
  ["old SOP", {policyVersion: "1.1.0"}, "policy_reference_mismatch"],
  ["unapproved SOP SHA", {policyCommit: "c".repeat(40)}, "policy_reference_mismatch"],
  ["other project guidance", {projectGuidanceBlob: "c".repeat(40)}, "policy_reference_mismatch"],
  ["wrong job", {jobId: "other"}, "scope_mismatch"],
  ["wrong base", {baseSha: "c".repeat(40)}, "scope_mismatch"],
  ["PROD", {environment: "PROD"}, "scope_mismatch"],
  ["extra action", {approvedActions: ["read", "synthetic-test", "deploy"]}, "scope_mismatch"],
  ["missing action", {approvedActions: ["read"]}, "scope_mismatch"],
  ["duplicate action", {approvedActions: ["read", "read"]}, "scope_mismatch"],
  ["old executor", {executorId: "old"}, "executor_or_lease_mismatch"],
  ["fenced lease", {leaseFence: 1}, "executor_or_lease_mismatch"],
  ["future timestamp", {readAt: "2026-12-23T00:00:00Z"}, "invalid_read_timestamp"],
]) test(label, () => assert.equal(validateSopRead({...receipt, ...patch}, expected).reason, reason));
for (const [label, patch] of [
  ["duplicate executors", {activeExecutorCount: 2}],
  ["expired lease", {leaseExpiresAtMs: nowMs}],
  ["no authoritative scope", {approvedActions: []}],
  ["invalid canonical SHA", {policyCommit: "develop"}],
  ["no authoritative checkpoint", {checkpointRef: ""}],
  ["wrong authoritative target", {environment: "PROD"}],
]) test(label, () => assert.equal(validateSopRead(receipt, {...expected, ...patch}).matched, false));
test("missing authoritative context", () => assert.equal(validateSopRead(receipt, null).matched, false));
