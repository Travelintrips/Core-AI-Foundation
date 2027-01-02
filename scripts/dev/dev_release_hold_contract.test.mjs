import test from "node:test";
import assert from "node:assert/strict";
import { assessProposedDevHold } from "./dev_release_hold_contract.mjs";

const candidate = Object.freeze({
  environment: "DEV", baseRef: "develop", headSha: "a".repeat(40), baseSha: "b".repeat(40)
});
const proposal = Object.freeze({
  ...candidate, intent: "DENY_DEPLOYMENT", notBeforeMs: 100, expiresAtMs: 200
});
function expectResult(c, p, now, status) {
  const result = assessProposedDevHold(c, p, now);
  assert.equal(result.status, status);
  assert.equal(result.deploymentAuthorized, false);
  assert.equal(result.holdEnforced, false);
  assert.equal(result.noDeployVerified, false);
  assert.equal(result.requiresAuthorizedReleaseControl, true);
  assert.ok(Object.isFrozen(result));
}

test("matching synthetic metadata remains unverified", () => {
  expectResult(candidate, proposal, 150, "SCOPE_MATCHED_UNVERIFIED");
});
test("self-asserted authorization never establishes a hold", () => {
  expectResult(candidate, {...proposal, authorized:true, holdEnforced:true}, 150, "SCOPE_MATCHED_UNVERIFIED");
});
test("missing or malformed input", () => {
  for (const x of [null, undefined, [], false]) expectResult(candidate, x, 150, "INVALID_INPUT");
});
test("invalid time", () => {
  for (const t of [NaN, Infinity, -1, "150"]) expectResult(candidate, proposal, t, "INVALID_INPUT");
});
test("PROD candidate denied", () => {
  expectResult({...candidate, environment:"PROD"}, proposal, 150, "OUT_OF_SCOPE");
});
test("PROD proposal denied", () => {
  expectResult(candidate, {...proposal, environment:"PROD"}, 150, "OUT_OF_SCOPE");
});
test("wrong base branch denied", () => {
  expectResult(candidate, {...proposal, baseRef:"main"}, 150, "OUT_OF_SCOPE");
});
test("never accepts deployment-grant intent", () => {
  expectResult(candidate, {...proposal, intent:"ALLOW_DEPLOYMENT"}, 150, "OUT_OF_SCOPE");
});
test("head mismatch", () => {
  expectResult(candidate, {...proposal, headSha:"c".repeat(40)}, 150, "CANDIDATE_MISMATCH");
});
test("base mismatch", () => {
  expectResult(candidate, {...proposal, baseSha:"c".repeat(40)}, 150, "CANDIDATE_MISMATCH");
});
test("invalid SHA", () => {
  expectResult(candidate, {...proposal, headSha:"head"}, 150, "INVALID_INPUT");
});
test("invalid window", () => {
  expectResult(candidate, {...proposal, expiresAtMs:100}, 150, "INVALID_INPUT");
});
test("not yet valid", () => {
  expectResult(candidate, proposal, 99, "OUTSIDE_VALIDITY_WINDOW");
});
test("expiry boundary", () => {
  expectResult(candidate, proposal, 200, "OUTSIDE_VALIDITY_WINDOW");
});
test("validity start boundary still not verified", () => {
  expectResult(candidate, proposal, 100, "SCOPE_MATCHED_UNVERIFIED");
});
