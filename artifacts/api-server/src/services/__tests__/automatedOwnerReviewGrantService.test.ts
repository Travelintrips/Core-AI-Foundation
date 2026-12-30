import { describe, expect, it } from "vitest";
import {
  AUTOMATED_OWNER_REVIEW_GRANT_TTL_MS,
  validateAutomatedOwnerReviewGrantBinding,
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
