import { describe, expect, it, vi } from "vitest";
import {
  createEngineeringOwnerDraftChallengeStore,
  DRAFT_REVIEW_INTENT,
  type DraftOwnerChallengeInput,
  type DraftOwnerChallengePorts,
} from "../engineeringReviewOwnerChallengeDraft.js";
import {
  ENGINEERING_REVIEW_DRAFT_SCOPE,
} from "../engineeringReviewOwnerDraftPreflight.js";

const NOW = Date.UTC(2026, 11, 4, 13, 0, 0);
const SOURCE = "6581745a9149ef5d6998b9f8ece11c697f5dba9c";
const DESIGN = "aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741";

function fixture(): DraftOwnerChallengeInput {
  return {
    preflight: {
      server: {
        nodeEnv: "development", appEnv: "development", featureEnabled: "true",
        allowedOrigin: "https://dev.cstlogistic.co.id",
        expectedOwnerId: 1001, expectedSourceSha: SOURCE,
        expectedDesignSha256: DESIGN, protectedJobConflict: false,
      },
      request: {
        method: "POST", origin: "https://dev.cstlogistic.co.id",
        sessionCookie: "FAKE_SYNTHETIC_COOKIE_NOT_SIGNED",
        scope: ENGINEERING_REVIEW_DRAFT_SCOPE,
      },
      review: {
        reviewerAgent: "cst-engineering-reviewer", executorAgent: "gpt02-dev",
        sourceSha: SOURCE, designSha256: DESIGN,
        evidenceDigest: "b".repeat(64), recommendation: "APPROVED",
      },
    },
    csrfToken: "FAKE_SYNTHETIC_CSRF",
  };
}

function ports(): DraftOwnerChallengePorts {
  return {
    verifySignedSession: vi.fn(async () => ({
      subject: 1001, issuedAtMs: NOW - 10_000, expiresAtMs: NOW + 3 * 60_000,
    })),
    loadCurrentInternalUser: vi.fn(async () => ({
      id: 1001, role: "owner", accountType: "internal", status: "active",
    })),
    verifyIndependentTechnicalReview: vi.fn(async () => true),
    verifySessionCsrf: vi.fn(async () => true),
  };
}

function mustNeverAuthorize(r: {
  ownerApprovalRecorded: false; implementationAuthorized: false;
  mergePermitted: false; dispatchPermitted: false; releaseDecision: "NO_GO";
}) {
  expect(r.ownerApprovalRecorded).toBe(false);
  expect(r.implementationAuthorized).toBe(false);
  expect(r.mergePermitted).toBe(false);
  expect(r.dispatchPermitted).toBe(false);
  expect(r.releaseDecision).toBe("NO_GO");
}

describe("Issue #1947 draft-only session-bound Owner challenge (unmounted)", () => {
  it("issues synthetic intent only; never Owner approval", async () => {
    const store = createEngineeringOwnerDraftChallengeStore();
    const result = await store.issue(fixture(), ports(), NOW);
    expect(result.code).toBe("DRAFT_CHALLENGE_ISSUED");
    expect(result.state).toBe("TEST_ONLY");
    expect(result.challenge).toMatch(/^[0-9a-f]{48}$/);
    expect(result.expiresAtMs).toBe(NOW + 90_000);
    mustNeverAuthorize(result);
  });

  it("consumes one valid synthetic challenge and rejects its replay", async () => {
    const store = createEngineeringOwnerDraftChallengeStore();
    const data = fixture();
    const mock = ports();
    const issued = await store.issue(data, mock, NOW);
    const confirmation = { ...data, challenge: issued.challenge!, intent: DRAFT_REVIEW_INTENT };
    const accepted = await store.consume(confirmation, mock, NOW + 3000);
    expect(accepted.code).toBe("DRAFT_OWNER_INTENT_CAPTURED");
    expect(accepted.ownerIntentCaptured).toBe(true);
    mustNeverAuthorize(accepted);
    const retry = await store.consume(confirmation, mock, NOW + 4000);
    expect(retry.code).toBe("DRAFT_CHALLENGE_EXPIRED_OR_REPLAYED");
    mustNeverAuthorize(retry);
  });

  it("cannot create a challenge when real technical review is REVISE", async () => {
    const store = createEngineeringOwnerDraftChallengeStore();
    const x = fixture();
    x.preflight.review.recommendation = "REVISE";
    const result = await store.issue(x, ports(), NOW);
    expect(result.code).toBe("DRAFT_PREFLIGHT_NOT_ELIGIBLE");
    expect(result.challenge).toBeUndefined();
    mustNeverAuthorize(result);
  });

  it("requires an active Owner role before creating a challenge", async () => {
    const p = ports();
    p.loadCurrentInternalUser = vi.fn(async () => ({
      id: 1001, role: "manager", accountType: "internal", status: "active",
    }));
    expect((await createEngineeringOwnerDraftChallengeStore().issue(fixture(), p, NOW)).code)
      .toBe("DRAFT_PREFLIGHT_NOT_ELIGIBLE");
    expect(p.verifySessionCsrf).not.toHaveBeenCalled();
  });

  it("requires a verified browser CSRF token before issuance", async () => {
    const p = ports();
    p.verifySessionCsrf = vi.fn(async () => false);
    const result = await createEngineeringOwnerDraftChallengeStore().issue(fixture(), p, NOW);
    expect(result.code).toBe("DRAFT_CSRF_NOT_VERIFIED");
    expect(result.challenge).toBeUndefined();
  });

  it("does not trust a missing CSRF token", async () => {
    const x = fixture();
    x.csrfToken = undefined;
    expect((await createEngineeringOwnerDraftChallengeStore().issue(x, ports(), NOW)).code)
      .toBe("DRAFT_CSRF_NOT_VERIFIED");
  });

  it("blocks an untrusted origin before even trying CSRF", async () => {
    const p = ports();
    const x = fixture();
    x.preflight.request.origin = "https://attacker.example";
    const result = await createEngineeringOwnerDraftChallengeStore().issue(x, p, NOW);
    expect(result.code).toBe("DRAFT_PREFLIGHT_NOT_ELIGIBLE");
    expect(p.verifySessionCsrf).not.toHaveBeenCalled();
  });

  it("rejects a wrong session binding and burns the attempted challenge", async () => {
    const store = createEngineeringOwnerDraftChallengeStore();
    const x = fixture();
    const p = ports();
    const issued = await store.issue(x, p, NOW);
    const copy = fixture();
    copy.preflight.request.sessionCookie = "DIFFERENT_SYNTHETIC_COOKIE_12345";
    const rejected = await store.consume(
      { ...copy, intent: DRAFT_REVIEW_INTENT, challenge: issued.challenge! },
      p, NOW + 1,
    );
    expect(rejected.code).toBe("DRAFT_CHALLENGE_BINDING_MISMATCH");
    const retry = await store.consume(
      { ...x, intent: DRAFT_REVIEW_INTENT, challenge: issued.challenge! },
      p, NOW + 2,
    );
    expect(retry.code).toBe("DRAFT_CHALLENGE_EXPIRED_OR_REPLAYED");
  });

  it("rejects altered technical evidence and burns attempted challenge", async () => {
    const store = createEngineeringOwnerDraftChallengeStore();
    const x = fixture(), p = ports();
    const issued = await store.issue(x, p, NOW);
    const tampered = fixture();
    tampered.preflight.review.evidenceDigest = "a".repeat(64);
    const rejected = await store.consume(
      { ...tampered, intent: DRAFT_REVIEW_INTENT, challenge: issued.challenge! },
      p, NOW + 2,
    );
    expect(rejected.code).toBe("DRAFT_CHALLENGE_BINDING_MISMATCH");
  });

  it("rejects wrong intent and consumes the challenge", async () => {
    const store = createEngineeringOwnerDraftChallengeStore();
    const x = fixture(), p = ports();
    const issued = await store.issue(x, p, NOW);
    const result = await store.consume(
      { ...x, challenge: issued.challenge!, intent: "APPROVE_PRODUCTION" },
      p, NOW + 1000,
    );
    expect(result.code).toBe("DRAFT_INTENT_INVALID");
    const repeat = await store.consume(
      { ...x, challenge: issued.challenge!, intent: DRAFT_REVIEW_INTENT }, p, NOW + 2000,
    );
    expect(repeat.code).toBe("DRAFT_CHALLENGE_EXPIRED_OR_REPLAYED");
  });

  it("rejects expired challenge without creating any approval", async () => {
    const store = createEngineeringOwnerDraftChallengeStore();
    const x = fixture(), p = ports();
    const issued = await store.issue(x, p, NOW);
    const out = await store.consume(
      { ...x, challenge: issued.challenge!, intent: DRAFT_REVIEW_INTENT },
      p, NOW + 90_001,
    );
    expect(out.code).toBe("DRAFT_CHALLENGE_EXPIRED_OR_REPLAYED");
    mustNeverAuthorize(out);
  });

  it("supersedes old challenge for the same Owner and review scope", async () => {
    const store = createEngineeringOwnerDraftChallengeStore();
    const x = fixture(), p = ports();
    const first = await store.issue(x, p, NOW);
    const next = await store.issue(x, p, NOW + 1);
    expect(first.challenge).not.toBe(next.challenge);
    expect((await store.consume(
      { ...x, challenge: first.challenge!, intent: DRAFT_REVIEW_INTENT }, p, NOW + 5,
    )).code).toBe("DRAFT_CHALLENGE_EXPIRED_OR_REPLAYED");
    expect((await store.consume(
      { ...x, challenge: next.challenge!, intent: DRAFT_REVIEW_INTENT }, p, NOW + 5,
    )).code).toBe("DRAFT_OWNER_INTENT_CAPTURED");
  });

  it("rejects any real DEV production-type environment", async () => {
    const x = fixture();
    x.preflight.server.nodeEnv = "production";
    const result = await createEngineeringOwnerDraftChallengeStore().issue(x, ports(), NOW);
    expect(result.code).toBe("DRAFT_PREFLIGHT_NOT_ELIGIBLE");
  });

  it("denies missing independent review verifier evidence", async () => {
    const p = ports();
    p.verifyIndependentTechnicalReview = vi.fn(async () => false);
    expect((await createEngineeringOwnerDraftChallengeStore().issue(fixture(), p, NOW)).code)
      .toBe("DRAFT_PREFLIGHT_NOT_ELIGIBLE");
  });

  it("rejects protected B001/GPT02 conflict before challenge issuance", async () => {
    const x = fixture(); x.preflight.server.protectedJobConflict = true;
    expect((await createEngineeringOwnerDraftChallengeStore().issue(x, ports(), NOW)).code)
      .toBe("DRAFT_PREFLIGHT_NOT_ELIGIBLE");
  });

  it("rejects invalid challenge shape", async () => {
    const x = fixture(), p = ports();
    const store = createEngineeringOwnerDraftChallengeStore();
    expect((await store.consume(
      { ...x, intent: DRAFT_REVIEW_INTENT, challenge: "invalid" }, p, NOW,
    )).code).toBe("DRAFT_CHALLENGE_INVALID");
  });

  it("fails closed when CSRF verifier is offline", async () => {
    const p = ports();
    p.verifySessionCsrf = vi.fn(async () => { throw new Error("offline"); });
    const output = await createEngineeringOwnerDraftChallengeStore().issue(fixture(), p, NOW);
    expect(output.code).toBe("DRAFT_CSRF_NOT_VERIFIED");
  });

  it("handles parallel confirmations with at most one synthetic captured intent", async () => {
    const x = fixture(), p = ports();
    const store = createEngineeringOwnerDraftChallengeStore();
    const issued = await store.issue(x, p, NOW);
    const confirmation = { ...x, challenge: issued.challenge!, intent: DRAFT_REVIEW_INTENT };
    const results = await Promise.all([
      store.consume(confirmation, p, NOW + 100),
      store.consume(confirmation, p, NOW + 100),
    ]);
    expect(results.filter((r) => r.code === "DRAFT_OWNER_INTENT_CAPTURED")).toHaveLength(1);
    expect(results.filter((r) => r.code === "DRAFT_CHALLENGE_EXPIRED_OR_REPLAYED")).toHaveLength(1);
    for (const result of results) mustNeverAuthorize(result);
  });

  it("does not expose live Owner credentials, approval receipt, or signing fields", async () => {
    const issued = await createEngineeringOwnerDraftChallengeStore().issue(fixture(), ports(), NOW);
    expect(Object.keys(issued)).not.toContain("sessionToken");
    expect(Object.keys(issued)).not.toContain("ownerApprovalId");
    expect(Object.keys(issued)).not.toContain("signingPermitted");
    mustNeverAuthorize(issued);
  });
});
