import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  record: vi.fn(),
  getInternalUserById: vi.fn(),
  verifySessionToken: vi.fn(),
  logAudit: vi.fn(),
}));
vi.mock("../../services/devBridgeCommandReconciliationService.js", () => ({
  previewDevBridgeCommandReconciliation: mocks.preview,
  recordDevBridgeCommandReconciliation: mocks.record,
}));
vi.mock("../../services/internalAuthService.js", () => ({
  SESSION_COOKIE_NAME: "cst_internal_session",
  verifySessionToken: mocks.verifySessionToken,
  getInternalUserById: mocks.getInternalUserById,
}));
vi.mock("../../services/aiAuditService.js", () => ({
  logAudit: mocks.logAudit,
}));
vi.mock("@workspace/db", () => ({
  INTERNAL_ROLES: ["owner", "admin"],
}));

import router from "../dev-bridge-reconciliation.js";

const routeSource = readFileSync(new URL("../dev-bridge-reconciliation.ts", import.meta.url), "utf8");
const ownerCookie = "cst_internal_session=valid-owner-session";
const commandId = "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597";
const recordPath = `/internal/bridge-reconciliation/${commandId}/record`;
const previewPath = `/internal/bridge-reconciliation/${commandId}/preview`;
const recordBody = {
  expectedFingerprint: "a".repeat(64),
  reason: "Owner authorized stale DEV reconciliation.",
};

function buildApp() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use(router);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("NODE_ENV", "development");
  mocks.verifySessionToken.mockReturnValue({ sub: "7" });
  mocks.getInternalUserById.mockResolvedValue({
    id: 7,
    email: "owner@example.test",
    role: "owner",
    status: "active",
    accountType: "internal",
    mustChangePassword: false,
  });
  mocks.logAudit.mockResolvedValue(undefined);
  mocks.preview.mockResolvedValue({
    found: true, eligible: true, outcome: "CANCELLED_NOT_EXECUTED",
    reasonCode: "STALE_UNCLAIMED_DEV_WAKE", fingerprint: "a".repeat(64),
    commandId, status: "RECEIVED", createdAt: "2026-12-02T21:23:24.556Z",
    workerId: "openclaw-dell-chatgpt-wake-dev", responseKinds: ["ACK"], ledgerEntryId: null,
  });
  mocks.record.mockResolvedValue({
    recorded: true, alreadyRecorded: false, ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    commandId, outcome: "CANCELLED_NOT_EXECUTED", fingerprint: "a".repeat(64),
  });
});

describe("DEV bridge reconciliation owner route", () => {

  it("denies a missing session with 401 before preview", async () => {
    const response = await request(buildApp()).get(previewPath).set("Host", "dev.cstlogistic.co.id");
    expect(response.status).toBe(401);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("denies an invalid or expired session token with 401 before preview", async () => {
    mocks.verifySessionToken.mockReturnValue(null);
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(401);
    expect(mocks.getInternalUserById).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("denies a session whose subject no longer resolves to a user", async () => {
    mocks.getInternalUserById.mockResolvedValue(null);
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(401);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("denies an inactive internal user before preview", async () => {
    mocks.getInternalUserById.mockResolvedValue({
      id: 7, email: "owner@example.test", role: "owner", status: "inactive",
      accountType: "internal", mustChangePassword: false,
    });
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(403);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.logAudit).toHaveBeenCalledWith(
      "internal_auth", "access_internal_route", previewPath, "internal_route", "failure",
      expect.objectContaining({ userId: 7, status: "inactive" }),
    );
  });

  it("checks internal role before the password-change gate", async () => {
    mocks.getInternalUserById.mockResolvedValue({
      id: 8, email: "admin@example.test", role: "admin", status: "active",
      accountType: "internal", mustChangePassword: true,
    });
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: "Forbidden: internal role required" });
    expect(mocks.preview).not.toHaveBeenCalled();
  });
  it("denies an authenticated non-Owner with 403 before preview", async () => {
    mocks.getInternalUserById.mockResolvedValue({
      id: 8, email: "admin@example.test", role: "admin", status: "active",
      accountType: "internal", mustChangePassword: false,
    });
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(403);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.logAudit).toHaveBeenCalledWith(
      "internal_auth", "access_internal_route", previewPath, "internal_route", "failure",
      expect.objectContaining({ userId: 8, role: "admin" }),
    );
  });

  it("denies an Owner session that still requires a password change", async () => {
    mocks.getInternalUserById.mockResolvedValue({
      id: 7, email: "owner@example.test", role: "owner", status: "active",
      accountType: "internal", mustChangePassword: true,
    });
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: "MUST_CHANGE_PASSWORD" });
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("returns 404 when only one development environment marker is set", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(404);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("requires the exact DEV host and runtime", async () => {
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "localhost")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(404);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("previews the command through the authenticated Owner route", async () => {
    const response = await request(buildApp())
      .get(previewPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ eligible: true, reasonCode: "STALE_UNCLAIMED_DEV_WAKE" });
    expect(mocks.preview).toHaveBeenCalledWith(commandId);
    expect(mocks.logAudit).toHaveBeenCalledWith(
      "internal_auth", "access_internal_route", previewPath, "internal_route", "success",
      expect.objectContaining({ userId: 7, role: "owner" }),
    );
  });

  it("requires same-origin JSON for a reconciliation write", async () => {
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie)
      .send(recordBody);
    expect(response.status).toBe(403);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("denies a missing session with 401 before a record write", async () => {
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .send(recordBody);
    expect(response.status).toBe(401);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("denies an authenticated non-Owner with 403 before a record write", async () => {
    mocks.getInternalUserById.mockResolvedValue({
      id: 8, email: "admin@example.test", role: "admin", status: "active",
      accountType: "internal", mustChangePassword: false,
    });
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie)
      .send(recordBody);
    expect(response.status).toBe(403);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("rejects a mismatched Origin on a valid Owner POST", async () => {
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Origin", "https://evil.example")
      .set("Cookie", ownerCookie)
      .send(recordBody);
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: "DEV_BRIDGE_RECONCILIATION_SAME_ORIGIN_REQUIRED" });
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("rejects an opaque null Origin on a valid Owner POST", async () => {
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Origin", "null")
      .set("Cookie", ownerCookie)
      .send(recordBody);
    expect(response.status).toBe(403);
    expect(mocks.record).not.toHaveBeenCalled();
  });
  it("rejects a POST with a correct Origin but an incorrect Host", async () => {
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "localhost")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie)
      .send(recordBody);
    expect(response.status).toBe(404);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("rejects a same-origin POST with a non-JSON content type", async () => {
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie)
      .set("Content-Type", "text/plain")
      .send(JSON.stringify(recordBody));
    expect(response.status).toBe(415);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("records only after same-origin Owner POST with an expected fingerprint", async () => {
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie)
      .send(recordBody);
    expect(response.status).toBe(201);
    expect(mocks.record).toHaveBeenCalledWith({
      commandId,
      ...recordBody,
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
  });

  it.each([
    ["NOT_FOUND", 404],
    ["ALREADY_RECONCILED", 409],
    ["HOLD", 422],
  ] as const)("maps service result %s to HTTP %i", async (code, status) => {
    mocks.record.mockResolvedValue({ recorded: false, code });
    const response = await request(buildApp())
      .post(recordPath)
      .set("Host", "dev.cstlogistic.co.id")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .set("Cookie", ownerCookie)
      .send(recordBody);
    expect(response.status).toBe(status);
  });
});
