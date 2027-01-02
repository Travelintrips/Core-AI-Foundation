import { describe, expect, it } from "vitest";
import {
  AUTOMATED_OWNER_REVIEW_GRANT_TTL_MS,
  validateAutomatedOwnerReviewGrantBinding,
  isAutomatedOwnerReviewerDispatchEligible,
  isAutomatedOwnerReviewGitHubEventEligible,
  isAutomatedOwnerReviewDevelopEnabled,
  isAutomatedOwnerReviewTriggerEligible,
  verifyAutomatedOwnerReviewDeterministicGate,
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
    eventName: "pull_request",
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

  it("permits develop only under an explicit DEV policy without expanding other eligibility", () => {
    const develop = { ...event, baseBranch: "develop" };
    expect(isAutomatedOwnerReviewGitHubEventEligible(develop, allowlist)).toBe(false);
    expect(isAutomatedOwnerReviewGitHubEventEligible(develop, allowlist, true)).toBe(true);
    for (const rejected of [
      { ...develop, draft: true },
      { ...develop, headRepository: "attacker/fork" },
      { ...develop, repository: "OtherOrg/repo" },
      { ...develop, baseBranch: "release" },
      { ...develop, headSha: "bad" },
    ]) expect(isAutomatedOwnerReviewGitHubEventEligible(rejected, allowlist, true)).toBe(false);
    expect(isAutomatedOwnerReviewGitHubEventEligible(develop, [], true)).toBe(false);
  });

  it("requires DEV, the parent review policy, and explicit develop opt-in", () => {
    const env = {
      APP_ENV: "development",
      CST_AUTOMATED_OWNER_REVIEW_ENABLED: "true",
      CST_AUTOMATED_OWNER_REVIEW_DEVELOP_ENABLED: "true",
      CST_OWNER_REVIEWER_PUBLIC_KEY: "-----BEGIN PUBLIC KEY-----test-only",
    };
    expect(isAutomatedOwnerReviewDevelopEnabled(env)).toBe(true);
    expect(isAutomatedOwnerReviewDevelopEnabled({ ...env, APP_ENV: "production" })).toBe(false);
    expect(isAutomatedOwnerReviewDevelopEnabled({ ...env, CST_AUTOMATED_OWNER_REVIEW_ENABLED: "false" })).toBe(false);
    expect(isAutomatedOwnerReviewDevelopEnabled({ ...env, CST_AUTOMATED_OWNER_REVIEW_DEVELOP_ENABLED: undefined })).toBe(false);
    expect(isAutomatedOwnerReviewDevelopEnabled({ ...env, CST_OWNER_REVIEWER_PUBLIC_KEY: undefined })).toBe(false);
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

describe("automatic Owner review trigger ordering", () => {
  it("accepts PR lifecycle events only as review candidates", () => {
    for (const action of ["opened", "reopened", "synchronize", "ready_for_review"]) {
      expect(isAutomatedOwnerReviewTriggerEligible({
        eventName: "pull_request", action,
      })).toBe(true);
    }
    expect(isAutomatedOwnerReviewTriggerEligible({
      eventName: "pull_request", action: "closed",
    })).toBe(false);
  });

  it("retries semantic review only on completed successful workflow/check events", () => {
    for (const eventName of ["workflow_run", "check_run"]) {
      expect(isAutomatedOwnerReviewTriggerEligible({
        eventName, action: "completed", status: "completed", conclusion: "success",
      })).toBe(true);
      expect(isAutomatedOwnerReviewTriggerEligible({
        eventName, action: "completed", status: "in_progress", conclusion: null,
      })).toBe(false);
      expect(isAutomatedOwnerReviewTriggerEligible({
        eventName, action: "completed", status: "completed", conclusion: "failure",
      })).toBe(false);
    }
  });
});

describe("deterministic CI gate before semantic review", () => {
  const gateInput = {
    repository: "Travelintrips/Core-AI-Foundation",
    pullRequestNumber: 2078,
    baseBranch: "main",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    changedFiles: ["src/a.ts"],
  };

  function gateClient(
    check: { status: string; conclusion: string | null },
    headSha = gateInput.headSha,
    calls: string[] = [],
    baseBranch = gateInput.baseBranch,
  ) {
    return {
      async request(method: string, path: string) {
        calls.push(method + " " + path);
        if (path.endsWith("/branches/" + baseBranch)) return { commit: { sha: gateInput.baseSha } };
        if (path.endsWith("/pulls/2078")) {
          return {
            state: "open",
            merged: false,
            draft: false,
            base: { ref: baseBranch, sha: gateInput.baseSha },
            head: { sha: headSha },
            mergeable: true,
            mergeable_state: "clean",
            html_url: "https://github.com/Travelintrips/Core-AI-Foundation/pull/2078",
          };
        }
        if (path.endsWith("/pulls/2078/files?per_page=100")) {
          return [{ filename: "src/a.ts", status: "modified" }];
        }
        if (path.includes("/check-runs?")) {
          return { total_count: 1, check_runs: [{ name: "CI Verify", ...check }] };
        }
        if (path.endsWith("/status")) return { statuses: [] };
        throw new Error("unexpected GitHub API path " + path);
      },
    } as never;
  }

  it("permits semantic review only after exact-head CI has completed green", async () => {
    const result = await verifyAutomatedOwnerReviewDeterministicGate(
      gateInput,
      gateClient({ status: "completed", conclusion: "success" }),
    );
    expect(result.status).toBe("PASSED");
  });

  it("requires exact-head CI and current develop base for opted-in develop reviews", async () => {
    const develop = { ...gateInput, baseBranch: "develop" };
    const calls: string[] = [];
    const passed = await verifyAutomatedOwnerReviewDeterministicGate(
      develop, gateClient({ status: "completed", conclusion: "success" }, gateInput.headSha, calls, "develop"),
    );
    expect(passed.status).toBe("PASSED");
    expect(calls.some(call => call.endsWith("/branches/develop"))).toBe(true);
    const failed = await verifyAutomatedOwnerReviewDeterministicGate(
      develop, gateClient({ status: "completed", conclusion: "failure" }, gateInput.headSha, [], "develop"),
    );
    expect(failed.status).toBe("FAILED");
  });

  it("keeps semantic review blocked while CI is pending or failed", async () => {
    const pending = await verifyAutomatedOwnerReviewDeterministicGate(
      gateInput,
      gateClient({ status: "in_progress", conclusion: null }),
    );
    expect(pending.status).toBe("PENDING");
    const failed = await verifyAutomatedOwnerReviewDeterministicGate(
      gateInput,
      gateClient({ status: "completed", conclusion: "failure" }),
    );
    expect(failed.status).toBe("FAILED");
  });

  it("uses read-only GitHub GETs and never publishes a review or merges", async () => {
    const calls: string[] = [];
    const result = await verifyAutomatedOwnerReviewDeterministicGate(
      gateInput,
      gateClient({ status: "completed", conclusion: "success" }, gateInput.headSha, calls),
    );
    expect(result.status).toBe("PASSED");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.startsWith("GET "))).toBe(true);
    expect(calls.some((call) => call.includes("/reviews") || call.includes("/merge"))).toBe(false);
  });

  it("rejects a stale PR head before semantic review", async () => {
    const stale = await verifyAutomatedOwnerReviewDeterministicGate(
      gateInput,
      gateClient({ status: "completed", conclusion: "success" }, "c".repeat(40)),
    );
    expect(stale.status).toBe("STALE");
  });
});
