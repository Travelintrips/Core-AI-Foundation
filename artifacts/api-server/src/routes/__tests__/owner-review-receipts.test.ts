import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createHash } from "node:crypto";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  issue: vi.fn(),
  getTarget: vi.fn(),
  getVersion: vi.fn(),
  activate: vi.fn(),
  getReceipt: vi.fn(),
  csrf: vi.fn(),
  verifyCsrf: vi.fn(),
  invalidate: vi.fn(),
  consume: vi.fn(),
  send: vi.fn(),
  verify: vi.fn(),
}));
vi.mock("../../services/ownerReviewDecisionReceiptService.js", () => ({
  issueOwnerReviewOtpChallenge: mocks.issue,
  getOwnerReviewTarget: mocks.getTarget,
  getOwnerReviewTargetVersion: mocks.getVersion,
  activateOwnerReviewOtpChallenge: mocks.activate,
  getOwnerReviewReceiptByChallenge: mocks.getReceipt,
  createOwnerReviewCsrfToken: mocks.csrf,
  verifyOwnerReviewCsrfToken: mocks.verifyCsrf,
  invalidateOwnerReviewOtpChallenge: mocks.invalidate,
  consumeOwnerReviewOtpChallenge: mocks.consume,
}));
vi.mock("../../services/emailService.js", () => ({
  sendEmail: mocks.send,
  verifyEmailTransport: mocks.verify,
}));
vi.mock("../../services/internalAuthService.js", () => ({
  SESSION_COOKIE_NAME: "internal_session",
}));
vi.mock("../../middleware/rateLimiter.js", () => ({
  loginLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../middleware/internalAuth.js", () => ({
  requireAuth: (
    req: import("express").Request,
    res: import("express").Response,
    next: import("express").NextFunction,
  ) => {
    if (req.cookies?.internal_session !== "owner-session") {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }
    req.internalUser = {
      id: 7,
      email: "owner@example.test",
      role: "owner",
      accountType: "internal",
      status: "active",
      mustChangePassword: false,
    } as never;
    next();
  },
  requireInternalRole:
    (...roles: string[]) =>
    (
      req: import("express").Request,
      res: import("express").Response,
      next: import("express").NextFunction,
    ) => {
      if (!roles.includes(req.internalUser?.role ?? "")) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      next();
    },
  requirePasswordChanged: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
}));

import ownerReviewReceiptsRouter from "../owner-review-receipts.js";

const app = express();
app.use(express.json());
app.use(require("cookie-parser")());
app.use(ownerReviewReceiptsRouter);

const payloadCanonical = '{"purpose":"DESIGN_ONLY"}';
const payloadSha256 = createHash("sha256").update(payloadCanonical).digest("hex");

const evidence = {
  reviewId: "PR-2055",
  targetVersion: "e".repeat(64),
  decision: "APPROVED_DESIGN_ONLY",
};

beforeEach(() => {
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("OWNER_REVIEW_OTP_PEPPER",
    "synthetic-disposable-owner-review-pepper-32-bytes-minimum");
  vi.stubEnv("OWNER_REVIEW_ALLOWED_ORIGIN", "https://dev.cstlogistic.co.id");
  mocks.issue.mockImplementation(async () => ({
    target: await mocks.getTarget(),
    recipientEmail: "owner@example.test",
    id: "11111111-1111-4111-8111-111111111111",
    code: "12345678",
    expiresAt: new Date("2026-12-27T10:05:00.000Z"),
  }));
  mocks.getTarget.mockResolvedValue({
    targetRevision: "12345678-1234-4234-8234-123456789abc",
    reviewId: "PR-2055",
    sourceSha: "a".repeat(40),
    manifestSha256: "b".repeat(64),
    reviewerReportSha256: "c".repeat(64),
    reviewerRunRef: "openclaw-run-123",
    reviewerVerdict: "PASS_SOURCE_ONLY",
    project: "CST-DEV",
    environment: "development",
  });
  mocks.getVersion.mockReturnValue(evidence.targetVersion);
  mocks.activate.mockResolvedValue(true);
  mocks.getReceipt.mockResolvedValue(null);
  mocks.csrf.mockReturnValue("a".repeat(64));
  mocks.verifyCsrf.mockImplementation(
    (_cookie: string, token: string) => token === "a".repeat(64),
  );
  mocks.invalidate.mockResolvedValue(undefined);
  mocks.consume.mockResolvedValue({
    ok: true,
    receiptId: "22222222-2222-4222-8222-222222222222",
    payloadSha256,
    payloadCanonical,
  });
  mocks.verify.mockResolvedValue({ ok: true });
  mocks.send.mockResolvedValue({ ok: true });
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function ownerRequest(path = "/internal/owner-review/challenges") {
  return request(app)
    .post(path)
    .set("Cookie", "internal_session=owner-session")
    .set("Origin", "https://dev.cstlogistic.co.id")
    .set("Host", "dev.cstlogistic.co.id")
    .set("x-cst-owner-csrf", "a".repeat(64));
}

describe("Owner review decision receipt route", () => {
  it("sends a one-time code only to the database-derived Owner email", async () => {
    const response = await ownerRequest().send(evidence);
    expect(response.status).toBe(202);
    expect(mocks.issue).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 7,
        email: "owner@example.test",
        role: "owner",
      }),
      "owner-session",
      evidence,
    );
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "owner@example.test",
        module: "owner_review_receipt",
        action: "owner_review_otp_email",
      }),
    );
    expect(mocks.send.mock.calls[0][0].text).toContain("b".repeat(64));
    expect(mocks.send.mock.calls[0][0].text).toContain("c".repeat(64));
    expect(mocks.activate).toHaveBeenCalledOnce();
    expect(mocks.activate.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.send.mock.invocationCallOrder[0]);
    expect(response.body.transportAccepted).toBe(true);
    expect(response.body.deliveryProven).toBe(false);
    expect(response.body.purpose).toBe("DESIGN_ONLY");
  });

  it("returns the server-bound review target for Owner inspection", async () => {
    const response = await request(app)
      .get("/internal/owner-review/pending")
      .set("Cookie", "internal_session=owner-session")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .set("Host", "dev.cstlogistic.co.id");
    expect(response.status).toBe(200);
    expect(response.body.target.sourceSha).toBe("a".repeat(40));
    expect(response.body.targetVersion).toBe(evidence.targetVersion);
    expect(response.body.purpose).toBe("DESIGN_ONLY");
    expect(response.body.releaseDecision).toBe("NO_GO");
  });

  it("rejects a design approval when the server-bound reviewer verdict is not PASS_SOURCE_ONLY", async () => {
    mocks.getTarget.mockResolvedValue({
      reviewId: "PR-2055",
      sourceSha: "a".repeat(40),
      manifestSha256: "b".repeat(64),
      reviewerReportSha256: "c".repeat(64),
      reviewerRunRef: "openclaw-run-123",
      reviewerVerdict: "REVISE",
      project: "CST-DEV",
      environment: "development",
    });
    const response = await ownerRequest().send(evidence);
    expect(response.status).toBe(409);
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects browser-supplied evidence hashes instead of accepting them", async () => {
    const response = await ownerRequest().send({
      ...evidence,
      sourceSha: "f".repeat(40),
    });
    expect(response.status).toBe(400);
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("invalidates the challenge when the email transport throws", async () => {
    mocks.send.mockRejectedValue(new Error("synthetic SMTP failure"));
    const response = await ownerRequest().send(evidence);
    expect(response.status).toBe(503);
    expect(mocks.invalidate).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      7,
      "owner-session",
    );
  });

  it("invalidates the challenge when email transport rejects the message", async () => {
    mocks.send.mockResolvedValue({ ok: false, error: "smtp unavailable" });
    const response = await ownerRequest().send(evidence);
    expect(response.status).toBe(503);
    expect(mocks.invalidate).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      7,
      "owner-session",
    );
  });

  it("keeps a failed SMTP challenge ineligible even if invalidation fails", async () => {
    mocks.send.mockRejectedValue(new Error("smtp failed"));
    mocks.invalidate.mockRejectedValue(new Error("database unavailable"));
    expect((await ownerRequest().send(evidence)).status).toBe(503);
    expect(mocks.activate).not.toHaveBeenCalled();
  });

  it("does not report success when acceptance cannot be committed", async () => {
    mocks.activate.mockRejectedValue(new Error("database unavailable"));
    expect((await ownerRequest().send(evidence)).status).toBe(503);
  });

  it("does not expose unexpected issue errors", async () => {
    mocks.issue.mockRejectedValue(new Error("synthetic internal SQL detail"));
    const response = await ownerRequest().send(evidence);
    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).not.toContain("synthetic internal SQL detail");
  });

  it("rejects stale evidence before sending any email", async () => {
    mocks.getTarget.mockImplementationOnce(() => { throw new Error("OWNER_REVIEW_TARGET_SUPERSEDED"); });
    expect((await ownerRequest().send(evidence)).status).toBe(409);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("denies all read endpoints outside development", async () => {
    vi.stubEnv("APP_ENV", "production");
    for (const path of ["pending", "csrf", "receipts/11111111-1111-4111-8111-111111111111"]) {
      const response = await request(app).get("/internal/owner-review/" + path)
        .set("Cookie", "internal_session=owner-session")
        .set("Origin", "https://dev.cstlogistic.co.id").set("Host", "dev.cstlogistic.co.id");
      expect(response.status).toBe(503);
    }
  });

  it("reads back a committed receipt only through the bound session", async () => {
    mocks.getReceipt.mockResolvedValue({
      ok: true, receiptId: "22222222-2222-4222-8222-222222222222",
      payloadSha256, payloadCanonical,
    });
    const response = await request(app).get("/internal/owner-review/receipts/11111111-1111-4111-8111-111111111111")
      .set("Cookie", "internal_session=owner-session")
      .set("Origin", "https://dev.cstlogistic.co.id").set("Host", "dev.cstlogistic.co.id");
    expect(response.status).toBe(200);
    expect(response.body.releaseDecision).toBe("NO_GO");
    expect(response.body.payloadCanonical).toBe(payloadCanonical);
    expect(createHash("sha256").update(response.body.payloadCanonical).digest("hex")).toBe(response.body.payloadSha256);
    expect(JSON.parse(response.body.payloadCanonical)).toEqual(response.body.receipt);
    expect(mocks.getReceipt).toHaveBeenCalledWith(expect.objectContaining({ sessionCookie: "owner-session" }));
  });

  it("requires the exact configured HTTPS origin", async () => {
    const response = await request(app)
      .post("/internal/owner-review/challenges")
      .set("Cookie", "internal_session=owner-session")
      .set("Origin", "https://attacker.example")
      .set("Host", "dev.cstlogistic.co.id")
      .send(evidence);
    expect(response.status).toBe(403);
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it.each([
    "https://user@dev.cstlogistic.co.id",
    "https://dev.cstlogistic.co.id/extra",
    "https://dev.cstlogistic.co.id?x=1",
    "https://dev.cstlogistic.co.id#fragment",
  ])("fails closed when configured Owner origin is not an exact origin: %s", async (configured) => {
    vi.stubEnv("OWNER_REVIEW_ALLOWED_ORIGIN", configured);
    const response = await ownerRequest().send(evidence);
    expect(response.status).toBe(503);
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects a same-origin mutation without the session-bound CSRF token", async () => {
    const response = await request(app)
      .post("/internal/owner-review/challenges")
      .set("Cookie", "internal_session=owner-session")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .set("Host", "dev.cstlogistic.co.id")
      .send(evidence);
    expect(response.status).toBe(403);
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("does not accept a request without the existing Owner session", async () => {
    const response = await request(app)
      .post("/internal/owner-review/challenges")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .set("Host", "dev.cstlogistic.co.id")
      .send(evidence);
    expect(response.status).toBe(401);
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("returns an integrity-checkable design-only receipt with release held", async () => {
    const response = await ownerRequest(
      "/internal/owner-review/challenges/confirm",
    ).send({
      challengeId: "11111111-1111-4111-8111-111111111111",
      otp: "12345678",
    });
    expect(response.status).toBe(201);
    expect(mocks.consume).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "11111111-1111-4111-8111-111111111111",
        code: "12345678",
        owner: expect.objectContaining({ id: 7, role: "owner" }),
        sessionCookie: "owner-session",
      }),
    );
    expect(response.body.payloadCanonical).toBe(payloadCanonical);
    expect(createHash("sha256").update(response.body.payloadCanonical).digest("hex")).toBe(response.body.payloadSha256);
    expect(JSON.parse(response.body.payloadCanonical)).toEqual(response.body.receipt);
    expect(response.body.authority).toBe("OWNER_DESIGN_ONLY");
    expect(response.body.releaseDecision).toBe("NO_GO");
  });
});
