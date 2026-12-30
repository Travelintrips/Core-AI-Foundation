import { describe, expect, it } from "vitest";
import {
  AUTOMATED_OWNER_REVIEWER_CLIENT_ID,
  AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS,
  automatedOwnerReviewerCredentialExpiry,
  validateAutomatedOwnerReviewerCredentialRequest,
} from "../automatedOwnerReviewerCredentialPolicy.js";

describe("Automated Owner Reviewer credential policy", () => {
  it("accepts only the dedicated reviewer principal and agent:work scope", () => {
    expect(validateAutomatedOwnerReviewerCredentialRequest({
      name: AUTOMATED_OWNER_REVIEWER_CLIENT_ID,
      scopes: ["agent:work"],
    })).toEqual({ valid: true, name: "cst-owner-reviewer", scopes: ["agent:work"] });
  });

  it("rejects PC worker identity, broad scopes, wildcard, and extra fields", () => {
    for (const input of [
      { name: "openclaw-pc-worker-2", scopes: ["agent:work"] },
      { name: "cst-owner-reviewer", scopes: ["*"] },
      { name: "cst-owner-reviewer", scopes: ["agent:work", "model:chat"] },
      { name: "cst-owner-reviewer", scopes: ["agent:work"], expiresAt: null },
      null,
    ]) {
      expect(validateAutomatedOwnerReviewerCredentialRequest(input).valid).toBe(false);
    }
  });

  it("expires the reviewer credential after a bounded 30-minute lease", () => {
    const now = 1_800_000_000_000;
    expect(automatedOwnerReviewerCredentialExpiry(now).getTime() - now)
      .toBe(AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS);
  });
});
