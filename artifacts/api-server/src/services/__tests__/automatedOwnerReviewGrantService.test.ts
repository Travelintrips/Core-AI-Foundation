import { describe, expect, it } from "vitest";
import {
  AUTOMATED_OWNER_REVIEW_GRANT_TTL_MS,
  validateAutomatedOwnerReviewGrantBinding,
  isAutomatedOwnerReviewerDispatchEligible,
  isAutomatedOwnerReviewGitHubEventEligible,
} from "../automatedOwnerReviewGrantService.js";

const valid = {
  repository: "Travelintrips/Core-AI-Foundation",
  pullRequestNumber: 2078,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  diffSha256: "c".repeat(64),
};

describe("Automated Owner review grant binding", () => {
  it("accepts an exact Travelintrips PR revision and diff binding", () => {
    expect(validateAutomatedOwnerReviewGrantBinding(valid)).toBe(true);
  });

  it("rejects repositories outside Travelintrips and invalid PR numbers", () => {
    expect(validateAutomatedOwnerReviewGrantBinding({ ...valid, repository: "OtherOrg/repo" })).toBe(false);
    expect(validateAutomatedOwnerReviewGrantBinding({ ...valid, pullRequestNumber: 0 })).toBe(false);
    expect(validateAutomatedOwnerReviewGrantBinding({ ...valid, pullRequestNumber: 1.5 })).toBe(false);
  });

  it("rejects malformed or uppercase SHA values", () => {
    expect(validateAutomatedOwnerReviewGrantBinding({ ...valid, headSha: "A".repeat(40) })).toBe(false);
    expect(validateAutomatedOwnerReviewGrantBinding({ ...valid, baseSha: "bad" })).toBe(false);
    expect(validateAutomatedOwnerReviewGrantBinding({ ...valid, diffSha256: "f".repeat(63) })).toBe(false);
  });

  it("uses a short ten-minute grant lifetime", () => {
    expect(AUTOMATED_OWNER_REVIEW_GRANT_TTL_MS).toBe(600_000);
  });
});

describe("Automated Owner reviewer readiness gate", () => {
  it("permits dispatch only for an active healthy registered reviewer", () => {
    expect(isAutomatedOwnerReviewerDispatchEligible([{
      clientId: "cst-owner-reviewer",
      presenceState: "ACTIVE",
      reportedHealth: "healthy",
      eligible: true,
    }])).toBe(true);
  });

  it("fails closed when reviewer is absent, stale, degraded, or ineligible", () => {
    for (const snapshot of [
      [],
      [{ clientId: "cst-owner-reviewer", presenceState: "UNAVAILABLE", reportedHealth: "healthy", eligible: false }],
      [{ clientId: "cst-owner-reviewer", presenceState: "ACTIVE", reportedHealth: "degraded", eligible: false }],
      [{ clientId: "openclaw-vps-main", presenceState: "ACTIVE", reportedHealth: "healthy", eligible: true }],
    ]) {
      expect(isAutomatedOwnerReviewerDispatchEligible(snapshot)).toBe(false);
    }
  });
});

describe("automatic Owner review PR event policy", () => {
  const event = {
    action: "opened",
    repository: "Travelintrips/Core-AI-Foundation",
    baseBranch: "main",
    draft: false,
    headRepository: "Travelintrips/Core-AI-Foundation",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    pullRequestNumber: 2078,
  };
  const allowlist = ["Travelintrips/Core-AI-Foundation"];

  it("permits eligible same-repository non-draft PRs after policy activation", () => {
    expect(isAutomatedOwnerReviewGitHubEventEligible(event, allowlist)).toBe(true);
    for (const action of ["reopened", "synchronize", "ready_for_review"]) {
      expect(isAutomatedOwnerReviewGitHubEventEligible({ ...event, action }, allowlist)).toBe(true);
    }
  });

  it("rejects untrusted forks, drafts, other repositories, and unsafe PR events", () => {
    const rejected = [
      { ...event, repository: "OtherOrg/repo" },
      { ...event, headRepository: "attacker/fork" },
      { ...event, draft: true },
      { ...event, baseBranch: "release" },
      { ...event, action: "closed" },
      { ...event, headSha: "bad" },
      { ...event, pullRequestNumber: 0 },
    ];
    for (const candidate of rejected) {
      expect(isAutomatedOwnerReviewGitHubEventEligible(candidate, allowlist)).toBe(false);
    }
  });
});
