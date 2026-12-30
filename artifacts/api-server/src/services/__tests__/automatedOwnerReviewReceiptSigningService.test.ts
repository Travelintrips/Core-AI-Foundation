import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signAutomatedOwnerReviewCandidate } from "../automatedOwnerReviewReceiptSigningService.js";

const expected = {
  repository: "Travelintrips/Core-AI-Foundation",
  pullRequestNumber: 2078,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  diffSha256: "c".repeat(64),
};
const keys = generateKeyPairSync("ed25519");
const privateKeyPem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const env = {
  APP_ENV: "development",
  CST_AUTOMATED_OWNER_REVIEW_ENABLED: "true",
  CST_OWNER_REVIEWER_PRIVATE_KEY: privateKeyPem,
  CST_OWNER_REVIEWER_PUBLIC_KEY: publicKeyPem,
};
const diffFiles = [{
  path: "src/handler.ts",
  diffText: "@@ -1,1 +1,2 @@\n+export const safe = true;",
}];
const modelOutput = {
  verdict: "APPROVED",
  summary: "Reviewed the full changed diff and found no blocking security or correctness issues.",
  reviewedFiles: ["src/handler.ts"],
  findings: [],
  limitations: [],
  policyChecks: {
    securityReviewed: true,
    authorizationReviewed: true,
    dataIntegrityReviewed: true,
    concurrencyReviewed: true,
    regressionReviewed: true,
  },
};

describe("Automated Owner review receipt signing", () => {
  it("signs only validated semantic output and verifies the resulting receipt", () => {
    const result = signAutomatedOwnerReviewCandidate({
      modelOutput, expected, diffFiles, env, now: 1_800_000_000_000,
    });
    expect(result.receipt.reviewerPrincipal).toBe("cst-owner-reviewer");
    expect(result.receipt.signature.length).toBeGreaterThan(60);
    expect(result.receipt.headSha).toBe(expected.headSha);
  });

  it("fails closed when feature flag is off or signer key pair mismatches", () => {
    expect(() => signAutomatedOwnerReviewCandidate({
      modelOutput, expected, diffFiles, env: {}, now: 1_800_000_000_000,
    })).toThrow("AUTOMATED_OWNER_REVIEW_DISABLED");
    const other = generateKeyPairSync("ed25519");
    expect(() => signAutomatedOwnerReviewCandidate({
      modelOutput, expected, diffFiles,
      env: { ...env, CST_OWNER_REVIEWER_PUBLIC_KEY: other.publicKey.export({ type: "spki", format: "pem" }).toString() },
      now: 1_800_000_000_000,
    })).toThrow(/AUTOMATED_OWNER_REVIEW_SIGNER_KEY_MISMATCH/);
  });

  it("does not sign a model candidate with incomplete policy checks", () => {
    expect(() => signAutomatedOwnerReviewCandidate({
      modelOutput: {
        ...modelOutput,
        policyChecks: { ...modelOutput.policyChecks, securityReviewed: false },
      },
      expected, diffFiles, env, now: 1_800_000_000_000,
    })).toThrow(/AUTOMATED_OWNER_REVIEW_CANDIDATE_REJECTED/);
  });
});
