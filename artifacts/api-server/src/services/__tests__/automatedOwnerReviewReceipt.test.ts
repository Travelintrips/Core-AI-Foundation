import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isAutomatedOwnerReviewEnabled,
  validateAutomatedOwnerReviewReceipt,
  type AutomatedOwnerReviewReceiptPayload,
} from "../automatedOwnerReviewReceipt.js";

const expected = {
  repository: "Travelintrips/Core-AI-Foundation",
  pullRequestNumber: 2077,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  diffSha256: "c".repeat(64),
};
const keys = generateKeyPairSync("ed25519");
const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

function signedReceipt(overrides: Partial<AutomatedOwnerReviewReceiptPayload> = {}) {
  const payload: AutomatedOwnerReviewReceiptPayload = {
    policyVersion: "1",
    reviewerPrincipal: "cst-owner-reviewer",
    ...expected,
    verdict: "APPROVED",
    findingsDigest: "d".repeat(64),
    issuedAt: new Date(1_800_000_000_000).toISOString(),
    nonce: "nonce_12345678901234567890",
    ...overrides,
  };
  const canonical = JSON.stringify({
    policyVersion: payload.policyVersion,
    reviewerPrincipal: payload.reviewerPrincipal,
    repository: payload.repository,
    pullRequestNumber: payload.pullRequestNumber,
    baseSha: payload.baseSha,
    headSha: payload.headSha,
    diffSha256: payload.diffSha256,
    verdict: payload.verdict,
    findingsDigest: payload.findingsDigest,
    issuedAt: payload.issuedAt,
    nonce: payload.nonce,
  });
  return {
    ...payload,
    signature: sign(null, Buffer.from(canonical), keys.privateKey).toString("base64url"),
  };
}

describe("automated Owner review receipt guard", () => {
  it("keeps activation default-off and DEV-only", () => {
    expect(isAutomatedOwnerReviewEnabled({})).toBe(false);
    expect(isAutomatedOwnerReviewEnabled({
      APP_ENV: "production",
      CST_AUTOMATED_OWNER_REVIEW_ENABLED: "true",
      CST_OWNER_REVIEWER_PUBLIC_KEY: publicKeyPem,
    })).toBe(false);
    expect(isAutomatedOwnerReviewEnabled({
      APP_ENV: "development",
      CST_AUTOMATED_OWNER_REVIEW_ENABLED: "true",
      CST_OWNER_REVIEWER_PUBLIC_KEY: publicKeyPem,
    })).toBe(true);
  });

  it("accepts a correctly signed receipt bound to the exact PR and commit", () => {
    const now = 1_800_000_000_000;
    const result = validateAutomatedOwnerReviewReceipt({
      receipt: signedReceipt(),
      expected,
      publicKeyPem,
      now,
    });
    expect(result.valid).toBe(true);
  });

  it("rejects a receipt for a different commit or diff", () => {
    const result = validateAutomatedOwnerReviewReceipt({
      receipt: signedReceipt(),
      expected: { ...expected, headSha: "e".repeat(40) },
      publicKeyPem,
      now: 1_800_000_000_000,
    });
    expect(result).toEqual({ valid: false, reason: "REVIEW_TARGET_MISMATCH" });
  });

  it("rejects expired and future-dated receipts", () => {
    const now = 1_800_000_000_000;
    expect(validateAutomatedOwnerReviewReceipt({
      receipt: signedReceipt({ issuedAt: new Date(now - 11 * 60_000).toISOString() }),
      expected, publicKeyPem, now,
    })).toEqual({ valid: false, reason: "RECEIPT_EXPIRED_OR_FUTURE_DATED" });
    expect(validateAutomatedOwnerReviewReceipt({
      receipt: signedReceipt({ issuedAt: new Date(now + 60_000).toISOString() }),
      expected, publicKeyPem, now,
    })).toEqual({ valid: false, reason: "RECEIPT_EXPIRED_OR_FUTURE_DATED" });
  });

  it("rejects forged signatures and reviewer identity substitution", () => {
    const receipt = signedReceipt();
    expect(validateAutomatedOwnerReviewReceipt({
      receipt: { ...receipt, signature: "A".repeat(86) },
      expected, publicKeyPem, now: 1_800_000_000_000,
    })).toEqual({ valid: false, reason: "SIGNATURE_INVALID" });
    expect(validateAutomatedOwnerReviewReceipt({
      receipt: signedReceipt({ reviewerPrincipal: "bizportal" }),
      expected, publicKeyPem, now: 1_800_000_000_000,
    })).toEqual({ valid: false, reason: "REVIEWER_PROVENANCE_MISMATCH" });
  });

  it("rejects unknown fields and malformed receipt envelopes", () => {
    expect(validateAutomatedOwnerReviewReceipt({
      receipt: { ...signedReceipt(), extra: true },
      expected, publicKeyPem, now: 1_800_000_000_000,
    })).toEqual({ valid: false, reason: "RECEIPT_SCHEMA_INVALID" });
    expect(validateAutomatedOwnerReviewReceipt({
      receipt: null, expected, publicKeyPem, now: 1_800_000_000_000,
    })).toEqual({ valid: false, reason: "RECEIPT_NOT_OBJECT" });
  });
});
