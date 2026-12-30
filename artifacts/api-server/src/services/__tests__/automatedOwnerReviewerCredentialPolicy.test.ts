import { describe, expect, it } from "vitest";
import {
  AUTOMATED_OWNER_REVIEWER_CLIENT_ID,
  AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS,
  automatedOwnerReviewerCredentialExpiry,
  validateAutomatedOwnerReviewerCredentialRequest,
  isAutomatedOwnerReviewerIdentityAllowed,
} from "../automatedOwnerReviewerCredentialPolicy.js";

describe("Automated Owner Reviewer credential policy", () => {
  it("accepts only the dedicated reviewer principal with presence, work, and model scopes", () => {
    expect(validateAutomatedOwnerReviewerCredentialRequest({
      name: AUTOMATED_OWNER_REVIEWER_CLIENT_ID,
      scopes: ["agent:presence", "agent:work", "model:chat"],
    })).toEqual({ valid: true, name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work", "model:chat"] });
  });

  it("rejects PC worker identity, broad scopes, wildcard, and extra fields", () => {
    for (const input of [
      { name: "openclaw-pc-worker-2", scopes: ["agent:work"] },
      { name: "cst-owner-reviewer", scopes: ["*"] },
      { name: "cst-owner-reviewer", scopes: ["agent:work"] },
      { name: "cst-owner-reviewer", scopes: ["agent:presence"] },
      { name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work"] },
      { name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work", "model:chat", "admin"] },
      { name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work"], expiresAt: null },
      null,
    ]) {
      expect(validateAutomatedOwnerReviewerCredentialRequest(input).valid).toBe(false);
    }
  });

  it("expires the dedicated least-privilege reviewer service token after 30 days", () => {
    const now = 1_800_000_000_000;
    expect(automatedOwnerReviewerCredentialExpiry(now).getTime() - now)
      .toBe(AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS);
  });
});

describe("Automated Owner Reviewer service identity binding", () => {
  it("rejects a generic worker token claiming reviewer work", () => {
    expect(isAutomatedOwnerReviewerIdentityAllowed("openclaw-pc-worker-2", "cst-owner-reviewer")).toBe(false);
    expect(isAutomatedOwnerReviewerIdentityAllowed("openclaw-vps-main", "cst-owner-reviewer")).toBe(false);
  });

  it("allows only the dedicated reviewer token to claim reviewer work", () => {
    expect(isAutomatedOwnerReviewerIdentityAllowed("cst-owner-reviewer", "cst-owner-reviewer")).toBe(true);
  });

  it("prevents reviewer token from claiming any other agent identity", () => {
    expect(isAutomatedOwnerReviewerIdentityAllowed("cst-owner-reviewer", "openclaw-vps-main")).toBe(false);
    expect(isAutomatedOwnerReviewerIdentityAllowed("cst-owner-reviewer", "openclaw-pc-worker")).toBe(false);
  });
});
