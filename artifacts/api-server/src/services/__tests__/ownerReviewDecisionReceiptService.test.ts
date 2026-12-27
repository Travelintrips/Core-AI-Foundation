import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalOwnerReceiptPayload,
  fingerprintOwnerEmail,
  fingerprintOwnerSession,
  getOwnerReviewTarget,
  getOwnerReviewTargetVersion,
  verifyOwnerReviewCsrfToken,
} from "../ownerReviewDecisionReceiptService.js";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@workspace/db", () => ({ db: { execute: mocks.execute }, internalUsersTable: { id: {} } }));
vi.mock("@workspace/db/schema", () => ({
  ownerReviewOtpChallengesTable: {},
  ownerReviewDecisionReceiptsTable: {},
}));

const originalPepper = process.env["OWNER_REVIEW_OTP_PEPPER"];
const originalAppEnv = process.env["APP_ENV"];
const targetRow = {
  revision: "12345678-1234-4234-8234-123456789abc",
  review_id: "PR-2056",
  source_sha: "a".repeat(40),
  manifest_sha256: "b".repeat(64),
  reviewer_report_sha256: "c".repeat(64),
  reviewer_run_ref: "native-run-2056",
  reviewer_verdict: "PASS_SOURCE_ONLY",
};

afterEach(() => {
  if (originalPepper === undefined) delete process.env["OWNER_REVIEW_OTP_PEPPER"];
  else process.env["OWNER_REVIEW_OTP_PEPPER"] = originalPepper;
  if (originalAppEnv === undefined) delete process.env["APP_ENV"];
  else process.env["APP_ENV"] = originalAppEnv;
  mocks.execute.mockReset();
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

  it("requires the shared target and rejects stale version or mismatched review ID", async () => {
    process.env["APP_ENV"] = "development";
    process.env["OWNER_REVIEW_OTP_PEPPER"] = "synthetic-disposable-owner-review-pepper-32-bytes-minimum";
    mocks.execute.mockResolvedValue({ rows: [] });
    await expect(getOwnerReviewTarget()).rejects.toThrow("OWNER_REVIEW_TARGET_NOT_CONFIGURED_OR_MISMATCHED");
    mocks.execute.mockResolvedValue({ rows: [targetRow] });
    const target = await getOwnerReviewTarget("PR-2056");
    expect(target.sourceSha).toBe("a".repeat(40));
    const version = getOwnerReviewTargetVersion(target);
    expect(await getOwnerReviewTarget(target.reviewId, version)).toEqual(target);
    expect(getOwnerReviewTargetVersion(target)).toBe(version);
    mocks.execute.mockResolvedValue({ rows: [{ ...targetRow, revision: "abcdefab-abcd-4abc-8abc-abcdefabcdef" }] });
    expect(getOwnerReviewTargetVersion(await getOwnerReviewTarget())).not.toBe(version);
    await expect(getOwnerReviewTarget(target.reviewId, version)).rejects.toThrow("OWNER_REVIEW_TARGET_SUPERSEDED");
    await expect(getOwnerReviewTarget("PR-2055")).rejects.toThrow("OWNER_REVIEW_TARGET_NOT_CONFIGURED_OR_MISMATCHED");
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
