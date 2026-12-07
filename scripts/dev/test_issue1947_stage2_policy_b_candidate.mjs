import test from "node:test";
import assert from "node:assert/strict";
import { assessStage2PolicyBCandidate, POLICY_B_ID, POLICY_B_PURPOSE,
         POLICY_B_PROJECT, POLICY_B_BASELINE_SHA } from "./issue1947_stage2_policy_b_candidate.mjs";

const SHA = "a".repeat(40);
const DIGEST = "b".repeat(64);
const DOC = "docs/dev/issue1947-stage2-policy-b-design-candidate-20261206.md";

function sample() {
  return {
    policyId: POLICY_B_ID,
    purpose: POLICY_B_PURPOSE,
    project: POLICY_B_PROJECT,
    environment: "development",
    baselineSha: POLICY_B_BASELINE_SHA,
    riskDisclosureAcknowledged: true,
    selectedChoice: "B",
    proposalDigestSha256: DIGEST,
    pr: {
      number: 2000, state: "open", draft: false,
      base: "develop", headSha: SHA, authorLogin: "github-actions[bot]",
      changedPaths: [DOC], baseProtected: true,
      ruleEnforced: true, bypassActors: [],
    },
    advisory: {
      reviewerAgent: "cst-engineering-reviewer",
      executorAgent: "gpt02-dev",
      reviewedSha: SHA,
      runId: "7adff3c3-c135-4643-ba74-cf26260f99d8",
      verdict: "PASS_ADVISORY_SOURCE_ONLY",
      provenanceCryptographicallyVerified: false,
    },
    checks: [
      { name: "Finalize CI Verify", headSha: SHA, status: "completed",
        conclusion: "success", integrationId: 15368 },
      { name: "OpenClaw Advisory Evidence", headSha: SHA, status: "completed",
        conclusion: "success", integrationId: 15368 },
    ],
    reviews: [
      { login: "chatgpt-codex-connector[bot]", userType: "Bot",
        association: "NONE", state: "COMMENTED", commitSha: SHA },
      { login: "Travelintrips", userType: "User",
        association: "OWNER", state: "APPROVED", commitSha: SHA },
    ],
  };
}

const FORBIDDEN_FLAGS = [
  "reviewerProvenanceVerified", "reviewerSignatureVerified",
  "authenticatedOwnerDecisionRecorded", "ownerOtpAuthorized",
  "ownerOtpConsumed", "implementationAuthorized", "mergeAuthorized",
  "releaseAuthorized", "deployAuthorized", "workerDispatchAuthorized",
  "prodAuthorized",
];

function evaluate(mutator) {
  const p=sample();
  mutator?.(p);
  return assessStage2PolicyBCandidate(p);
}
function assertNoAuthority(result) {
  for(const field of FORBIDDEN_FLAGS) assert.equal(result[field], false, field);
  assert.ok(Object.isFrozen(result), "readonly result");
}
function deny(name, fn, reason) {
  test(name, () => {
    const result=evaluate(fn);
    assert.equal(result.decision, "NO_GO");
    if(reason) assert.equal(result.reason, reason);
    assertNoAuthority(result);
  });
}

test("format-complete synthetic B policy packet is REVIEWABLE_ONLY, never an Owner approval",()=>{
  const result=evaluate();
  assert.equal(result.decision, "REVIEWABLE_FORMAT_ONLY");
  assert.equal(result.reason, "UNAUTHENTICATED_POLICY_AMENDMENT_RECORD_REQUIRED");
  assertNoAuthority(result);
});
test("a fake self-declared policy receipt cannot change any authority flag",()=>{
  const p=sample();
  p.ownerOtpAccepted=true;
  const result=assessStage2PolicyBCandidate(p);
  assert.equal(result.reason, "POLICY_PACKET_SCHEMA_INVALID");
  assertNoAuthority(result);
});
test("null evidence fails closed",()=>{
  const result=assessStage2PolicyBCandidate(null);
  assert.equal(result.reason,"POLICY_PACKET_SCHEMA_INVALID");
  assertNoAuthority(result);
});
deny("wrong policy id",p=>p.policyId="legacy-v2");
deny("wrong purpose",p=>p.purpose="PROD_RELEASE");
deny("wrong environment",p=>p.environment="production");
deny("wrong project",p=>p.project="another-project");
deny("wrong pinned baseline",p=>p.baselineSha="c".repeat(40));
deny("risk disclosure cannot be omitted",p=>p.riskDisclosureAcknowledged=false);
deny("choice A is not B",p=>p.selectedChoice="A");
deny("missing proposal digest",p=>p.proposalDigestSha256="");
deny("PR must be open",p=>p.pr.state="closed");
deny("draft remains denied",p=>p.pr.draft=true);
deny("main target rejected",p=>p.pr.base="main");
deny("PR head invalid",p=>p.pr.headSha="not-sha");
deny("human authored PR cannot self-approve",p=>p.pr.authorLogin="Travelintrips");
deny("spoofed bot author rejected",p=>p.pr.authorLogin="attacker[bot]");
deny("unprotected branch rejected",p=>p.pr.baseProtected=false);
deny("unenforced ruleset rejected",p=>p.pr.ruleEnforced=false);
deny("bypass actor present rejected",p=>p.pr.bypassActors=["Travelintrips"]);
deny("changed paths missing",p=>p.pr.changedPaths=[]);
deny("policy proposal must be in diff",p=>p.pr.changedPaths=["docs/dev/other.md"]);
deny("path traversal rejected",p=>p.pr.changedPaths.push("../secrets"));
deny("duplicate changed path rejected",p=>p.pr.changedPaths.push(DOC));
deny("advisory reviewer self-executor rejected",p=>p.advisory.executorAgent="cst-engineering-reviewer");
deny("stale advisory SHA rejected",p=>p.advisory.reviewedSha="c".repeat(40));
deny("forged PASS as signature rejected",p=>p.advisory.provenanceCryptographicallyVerified=true);
deny("wrong agent rejected",p=>p.advisory.reviewerAgent="untrusted");
deny("advisory REVISE cannot pass",p=>p.advisory.verdict="REVISE");
deny("advisory run id missing",p=>p.advisory.runId="");
deny("CI missing",p=>p.checks.pop());
deny("CI failure",p=>p.checks[0].conclusion="failure");
deny("OpenClaw check skipped is not PASS",p=>p.checks[1].conclusion="skipped");
deny("stale required status SHA",p=>p.checks[1].headSha="c".repeat(40));
deny("wrong GitHub Actions integration",p=>p.checks[0].integrationId=0);
deny("duplicate check context rejected",p=>p.checks.push(p.checks[0]));
deny("bot-only comment never human approval",p=>p.reviews.pop(),"DISTINCT_OWNER_GITHUB_CODE_REVIEW_MISSING");
deny("self-reviewed PR rejected",p=>p.reviews[1].login="github-actions[bot]");
deny("review on old SHA rejected",p=>p.reviews[1].commitSha="c".repeat(40));
deny("review association not OWNER",p=>p.reviews[1].association="NONE");
deny("review type Bot not User",p=>p.reviews[1].userType="Bot");
deny("review COMMENTED not APPROVED",p=>p.reviews[1].state="COMMENTED");
deny("fresh changes requested blocks approval",p=>p.reviews.push({
  login:"other-human",userType:"User",association:"COLLABORATOR",
  state:"CHANGES_REQUESTED",commitSha:SHA,
}),"GITHUB_CHANGES_REQUESTED");
deny("invalid bot metadata user type spoof rejected",p=>p.reviews[0].userType="User",
     "GITHUB_REVIEW_RECORD_INVALID");
deny("unexpected OTP property on GitHub reviewer rejected",p=>p.reviews[1].otp="12345678",
     "GITHUB_REVIEW_SCHEMA_INVALID");
deny("unexpected server session property rejected",p=>p.sessionToken="do-not-accept");
