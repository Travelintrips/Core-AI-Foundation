import { describe, expect, it, vi } from "vitest";
import {
  ENGINEERING_REVIEW_DRAFT_SCOPE,
  evaluateEngineeringOwnerDraftPreflight,
  type PreflightInput,
  type PreflightVerifierPorts,
} from "../engineeringReviewOwnerDraftPreflight.js";

const NOW_MS = Date.UTC(2026, 11, 4, 12, 0, 0);
const SOURCE_SHA = "6581745a9149ef5d6998b9f8ece11c697f5dba9c";
const DESIGN_SHA = "aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741";

function fixture(): PreflightInput {
  return {
    server: {
      nodeEnv: "development",
      appEnv: "development",
      featureEnabled: "true",
      allowedOrigin: "https://dev.cstlogistic.co.id",
      expectedOwnerId: 1001,
      expectedSourceSha: SOURCE_SHA,
      expectedDesignSha256: DESIGN_SHA,
      protectedJobConflict: false,
    },
    request: {
      method: "POST",
      origin: "https://dev.cstlogistic.co.id",
      sessionCookie: "synthetic-signed-cookie-not-a-real-token",
      scope: ENGINEERING_REVIEW_DRAFT_SCOPE,
    },
    review: {
      reviewerAgent: "cst-engineering-reviewer",
      executorAgent: "gpt02-dev",
      recommendation: "APPROVED",
      sourceSha: SOURCE_SHA,
      designSha256: DESIGN_SHA,
      evidenceDigest: "b".repeat(64),
    },
  };
}

function verifier(): PreflightVerifierPorts {
  return {
    verifySignedSession: vi.fn(async () => ({
      subject: 1001,
      issuedAtMs: NOW_MS - 60_000,
      expiresAtMs: NOW_MS + 60_000,
    })),
    loadCurrentInternalUser: vi.fn(async () => ({
      id: 1001, status: "active", accountType: "internal", role: "owner",
    })),
    verifyIndependentTechnicalReview: vi.fn(async () => true),
  };
}

describe("CST-DEV #1947 Owner bootstrap preflight (draft ONLY, no app route)", () => {
  it("always returns a non-authorizing result, even with all synthetic checks passing", async () => {
    const result = await evaluateEngineeringOwnerDraftPreflight(fixture(), verifier(), NOW_MS);
    expect(result).toEqual({
      state: "DRAFT_PREFLIGHT_ELIGIBLE",
      code: "DRAFT_PREFLIGHT_ELIGIBLE",
      ownerApprovalRecorded: false,
      implementationAuthorized: false,
      mergePermitted: false,
      dispatchPermitted: false,
      releaseDecision: "NO_GO",
    });
  });

  it("rejects a disabled feature flag and a wrong runtime environment", async () => {
    const a = fixture();
    a.server.featureEnabled = undefined;
    const ports = verifier();
    expect((await evaluateEngineeringOwnerDraftPreflight(a, ports, NOW_MS)).code)
      .toBe("DEV_PREFLIGHT_DISABLED");

    const b = fixture();
    b.server.nodeEnv = "production";
    expect((await evaluateEngineeringOwnerDraftPreflight(b, ports, NOW_MS)).code)
      .toBe("DEV_PREFLIGHT_DISABLED");
    expect(ports.verifySignedSession).not.toHaveBeenCalled();
  });

  it("rejects origin mismatch and GET before any session access", async () => {
    const a = fixture();
    a.request.origin = "https://attacker.example";
    const ports = verifier();
    expect((await evaluateEngineeringOwnerDraftPreflight(a, ports, NOW_MS)).code)
      .toBe("ORIGIN_NOT_TRUSTED");

    const b = fixture();
    b.request.method = "GET";
    expect((await evaluateEngineeringOwnerDraftPreflight(b, ports, NOW_MS)).code)
      .toBe("ORIGIN_NOT_TRUSTED");
    expect(ports.verifySignedSession).not.toHaveBeenCalled();
  });

  it("rejects the wrong purpose and any mismatched immutable source/design digest", async () => {
    const a = fixture();
    a.request.scope = "GPT02_RELOCK_CST_DEV";
    expect((await evaluateEngineeringOwnerDraftPreflight(a, verifier(), NOW_MS)).code)
      .toBe("SCOPE_NOT_ALLOWED");

    const b = fixture();
    b.review.designSha256 = "a".repeat(64);
    expect((await evaluateEngineeringOwnerDraftPreflight(b, verifier(), NOW_MS)).code)
      .toBe("SOURCE_OR_DESIGN_SHA_MISMATCH");

    const c = fixture();
    c.review.evidenceDigest = "not-a-real-digest";
    expect((await evaluateEngineeringOwnerDraftPreflight(c, verifier(), NOW_MS)).code)
      .toBe("SOURCE_OR_DESIGN_SHA_MISMATCH");
  });

  it("fails closed on a protected GPT02/B001 file reservation or job conflict", async () => {
    const input = fixture();
    input.server.protectedJobConflict = true;
    expect((await evaluateEngineeringOwnerDraftPreflight(input, verifier(), NOW_MS)).code)
      .toBe("PROTECTED_JOB_CONFLICT");
  });

  it("does not treat the real technical REVISE state as review approval", async () => {
    const input = fixture();
    input.review.recommendation = "REVISE";
    const ports = verifier();
    expect((await evaluateEngineeringOwnerDraftPreflight(input, ports, NOW_MS)).code)
      .toBe("TECHNICAL_REVIEW_NOT_APPROVED");
    expect(ports.verifySignedSession).not.toHaveBeenCalled();
  });

  it("prevents self-review or switching the authorized reviewer principal", async () => {
    const input = fixture();
    input.review.reviewerAgent = "gpt02-dev";
    expect((await evaluateEngineeringOwnerDraftPreflight(input, verifier(), NOW_MS)).code)
      .toBe("REVIEWER_NOT_INDEPENDENT");
  });

  it("requires an existing signed Owner session; ADMIN_API_KEY alone is never an input", async () => {
    const input = fixture();
    input.request.sessionCookie = undefined;
    expect((await evaluateEngineeringOwnerDraftPreflight(input, verifier(), NOW_MS)).code)
      .toBe("SIGNED_SESSION_REQUIRED");
  });

  it("rejects a mismatched Owner ID, expired or stale session", async () => {
    const a = fixture();
    const mismatch = verifier();
    mismatch.verifySignedSession = vi.fn(async () => ({
      subject: 1002, issuedAtMs: NOW_MS - 60_000, expiresAtMs: NOW_MS + 60_000,
    }));
    expect((await evaluateEngineeringOwnerDraftPreflight(a, mismatch, NOW_MS)).code)
      .toBe("OWNER_IDENTITY_NOT_VERIFIED");

    const stale = verifier();
    stale.verifySignedSession = vi.fn(async () => ({
      subject: 1001, issuedAtMs: NOW_MS - 21 * 60_000, expiresAtMs: NOW_MS + 60_000,
    }));
    expect((await evaluateEngineeringOwnerDraftPreflight(fixture(), stale, NOW_MS)).code)
      .toBe("OWNER_SESSION_STALE");

    const expired = verifier();
    expired.verifySignedSession = vi.fn(async () => ({
      subject: 1001, issuedAtMs: NOW_MS - 60_000, expiresAtMs: NOW_MS - 1,
    }));
    expect((await evaluateEngineeringOwnerDraftPreflight(fixture(), expired, NOW_MS)).code)
      .toBe("OWNER_SESSION_STALE");
  });

  it("rejects an active internal manager or a deactivated Owner", async () => {
    const manager = verifier();
    manager.loadCurrentInternalUser = vi.fn(async () => ({
      id: 1001, status: "active", accountType: "internal", role: "manager",
    }));
    expect((await evaluateEngineeringOwnerDraftPreflight(fixture(), manager, NOW_MS)).code)
      .toBe("OWNER_ROLE_REQUIRED");

    const revoked = verifier();
    revoked.loadCurrentInternalUser = vi.fn(async () => ({
      id: 1001, status: "inactive", accountType: "internal", role: "owner",
    }));
    expect((await evaluateEngineeringOwnerDraftPreflight(fixture(), revoked, NOW_MS)).code)
      .toBe("OWNER_ROLE_REQUIRED");
  });

  it("fails closed when an existing session or independent technical review verifier is unavailable", async () => {
    const sessionFailure = verifier();
    sessionFailure.verifySignedSession = vi.fn(async () => { throw new Error("no session"); });
    expect((await evaluateEngineeringOwnerDraftPreflight(fixture(), sessionFailure, NOW_MS)).code)
      .toBe("SIGNED_SESSION_REQUIRED");

    const reviewFailure = verifier();
    reviewFailure.verifyIndependentTechnicalReview = vi.fn(async () => false);
    expect((await evaluateEngineeringOwnerDraftPreflight(fixture(), reviewFailure, NOW_MS)).code)
      .toBe("REVIEW_EVIDENCE_NOT_VERIFIED");

    const reviewException = verifier();
    reviewException.verifyIndependentTechnicalReview = vi.fn(async () => { throw new Error("unavailable"); });
    expect((await evaluateEngineeringOwnerDraftPreflight(fixture(), reviewException, NOW_MS)).code)
      .toBe("REVIEW_EVIDENCE_NOT_VERIFIED");
  });

  it("has no approval side-effect ports and never returns APPROVED or GO", async () => {
    const output = await evaluateEngineeringOwnerDraftPreflight(fixture(), verifier(), NOW_MS);
    expect(Object.keys(output)).not.toContain("approvalId");
    expect(Object.values(output)).not.toContain("APPROVED");
    expect(Object.values(output)).not.toContain("GO");
    expect(output.implementationAuthorized).toBe(false);
  });

  it("rejects a trusted hostname if an attacker adds any URL path to Origin", async () => {
    const input = fixture();
    input.request.origin = "https://dev.cstlogistic.co.id/unexpected-path";
    expect((await evaluateEngineeringOwnerDraftPreflight(input, verifier(), NOW_MS)).code)
      .toBe("ORIGIN_NOT_TRUSTED");
  });

  it("requires exactly 40 source SHA characters and 64 evidence digest characters", async () => {
    const wrongSource = fixture();
    wrongSource.server.expectedSourceSha = "a".repeat(39);
    expect((await evaluateEngineeringOwnerDraftPreflight(wrongSource, verifier(), NOW_MS)).code)
      .toBe("SOURCE_OR_DESIGN_SHA_MISMATCH");

    const wrongEvidence = fixture();
    wrongEvidence.review.evidenceDigest = "a".repeat(63);
    expect((await evaluateEngineeringOwnerDraftPreflight(wrongEvidence, verifier(), NOW_MS)).code)
      .toBe("SOURCE_OR_DESIGN_SHA_MISMATCH");
  });

});
