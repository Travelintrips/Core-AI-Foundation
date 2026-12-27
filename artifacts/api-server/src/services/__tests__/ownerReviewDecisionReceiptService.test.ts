import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalOwnerReceiptPayload,
  fingerprintOwnerEmail,
  fingerprintOwnerSession,
  getOwnerReviewTarget,
  getOwnerReviewTargetVersion,
  verifyOwnerReviewCsrfToken,
} from "../ownerReviewDecisionReceiptService.js";

vi.mock("@workspace/db", () => ({ db: {}, internalUsersTable: { id: {} } }));
vi.mock("@workspace/db/schema", () => ({
  ownerReviewOtpChallengesTable: {},
  ownerReviewDecisionReceiptsTable: {},
}));

const originalPepper = process.env["OWNER_REVIEW_OTP_PEPPER"];
const targetKeys = [
  "OWNER_REVIEW_TARGET_REVIEW_ID",
  "OWNER_REVIEW_TARGET_SOURCE_SHA",
  "OWNER_REVIEW_TARGET_MANIFEST_SHA256",
  "OWNER_REVIEW_TARGET_REVIEWER_REPORT_SHA256",
  "OWNER_REVIEW_TARGET_REVIEWER_RUN_REF",
  "OWNER_REVIEW_TARGET_REVIEWER_VERDICT",
] as const;
const originalTarget = Object.fromEntries(
  targetKeys.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  if (originalPepper === undefined)
    delete process.env["OWNER_REVIEW_OTP_PEPPER"];
  else process.env["OWNER_REVIEW_OTP_PEPPER"] = originalPepper;
  for (const key of targetKeys) {
    const value = originalTarget[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Owner review receipt canonical integrity", () => {
  it("canonicalizes object keys recursively and produces a reproducible SHA-256", () => {
    const first = canonicalOwnerReceiptPayload({
      z: 3,
      a: { y: true, b: "x" },
    });
    const second = canonicalOwnerReceiptPayload({
      a: { b: "x", y: true },
      z: 3,
    });
    expect(first.canonical).toBe('{"a":{"b":"x","y":true},"z":3}');
    expect(first).toEqual(second);
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes the receipt digest when any bound value changes", () => {
    const base = canonicalOwnerReceiptPayload({
      purpose: "DESIGN_ONLY",
      sourceSha: "a".repeat(40),
      manifestSha256: "b".repeat(64),
    });
    const changed = canonicalOwnerReceiptPayload({
      purpose: "DESIGN_ONLY",
      sourceSha: "c".repeat(40),
      manifestSha256: "b".repeat(64),
    });
    expect(base.sha256).not.toBe(changed.sha256);
  });

  it("fingerprints email and session values with a dedicated pepper without exposing them", () => {
    process.env["OWNER_REVIEW_OTP_PEPPER"] =
      "synthetic-disposable-owner-review-pepper-32-bytes-minimum";
    const email = fingerprintOwnerEmail(" OWNER@example.test ");
    expect(email).toBe(fingerprintOwnerEmail("owner@example.test"));
    expect(email).toMatch(/^[a-f0-9]{64}$/);
    const session = fingerprintOwnerSession("synthetic-session-cookie");
    expect(session).toMatch(/^[a-f0-9]{64}$/);
    expect(session).not.toContain("synthetic-session-cookie");
  });

  it("requires a complete server-owned review target and rejects browser review-ID mismatch", () => {
    for (const key of targetKeys) delete process.env[key];
    expect(() => getOwnerReviewTarget()).toThrow(
      "OWNER_REVIEW_TARGET_NOT_CONFIGURED_OR_MISMATCHED",
    );
    process.env["OWNER_REVIEW_TARGET_REVIEW_ID"] = "PR-2055";
    process.env["OWNER_REVIEW_TARGET_SOURCE_SHA"] = "a".repeat(40);
    process.env["OWNER_REVIEW_TARGET_MANIFEST_SHA256"] = "b".repeat(64);
    process.env["OWNER_REVIEW_TARGET_REVIEWER_REPORT_SHA256"] = "c".repeat(64);
    process.env["OWNER_REVIEW_TARGET_REVIEWER_RUN_REF"] = "native-run-2055";
    process.env["OWNER_REVIEW_TARGET_REVIEWER_VERDICT"] = "PASS_SOURCE_ONLY";
    expect(getOwnerReviewTarget("PR-2055").sourceSha).toBe("a".repeat(40));
    process.env["OWNER_REVIEW_OTP_PEPPER"] = "synthetic-disposable-owner-review-pepper-32-bytes-minimum";
    const target = getOwnerReviewTarget();
    const version = getOwnerReviewTargetVersion(target);
    expect(getOwnerReviewTarget(target.reviewId, version)).toEqual(target);
    expect(getOwnerReviewTargetVersion(target)).toBe(version);
    process.env["OWNER_REVIEW_TARGET_MANIFEST_SHA256"] = "d".repeat(64);
    expect(getOwnerReviewTargetVersion(getOwnerReviewTarget())).not.toBe(version);
    expect(() => getOwnerReviewTarget(target.reviewId, version)).toThrow("OWNER_REVIEW_TARGET_SUPERSEDED");

    expect(() => getOwnerReviewTarget("PR-2056")).toThrow(
      "OWNER_REVIEW_TARGET_NOT_CONFIGURED_OR_MISMATCHED",
    );
  });

  it("fails closed when the dedicated OTP pepper is absent or too short", () => {
    delete process.env["OWNER_REVIEW_OTP_PEPPER"];
    expect(() => fingerprintOwnerEmail("owner@example.test")).toThrow(
      "OWNER_REVIEW_OTP_PEPPER_UNAVAILABLE",
    );
    process.env["OWNER_REVIEW_OTP_PEPPER"] = "short";
    expect(() => fingerprintOwnerSession("session")).toThrow(
      "OWNER_REVIEW_OTP_PEPPER_UNAVAILABLE",
    );
    expect(verifyOwnerReviewCsrfToken("session", "a".repeat(64))).toBe(false);
  });
});
