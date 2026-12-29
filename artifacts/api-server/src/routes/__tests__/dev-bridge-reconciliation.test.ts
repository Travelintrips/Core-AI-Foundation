import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  record: vi.fn(),
  role: vi.fn(),
}));
vi.mock("../../services/devBridgeCommandReconciliationService.js", () => ({
  previewDevBridgeCommandReconciliation: mocks.preview,
  recordDevBridgeCommandReconciliation: mocks.record,
}));
vi.mock("../../middleware/internalAuth.js", () => ({
  requireAuth: (req: { internalUser?: unknown }, _res: unknown, next: () => void) => {
    req.internalUser = { id: 7, email: "owner@example.test", role: "owner" };
    next();
  },
  requireInternalRole: (role: string) => {
    mocks.role(role);
    return (_req: unknown, _res: unknown, next: () => void) => next();
  },
  requirePasswordChanged: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import router from "../dev-bridge-reconciliation.js";

const routeSource = readFileSync(new URL("../dev-bridge-reconciliation.ts", import.meta.url), "utf8");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(router);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("NODE_ENV", "development");
  mocks.preview.mockResolvedValue({
    found: true, eligible: true, outcome: "CANCELLED_NOT_EXECUTED",
    reasonCode: "STALE_UNCLAIMED_DEV_WAKE", fingerprint: "a".repeat(64),
    commandId: "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597",
    status: "RECEIVED", createdAt: "2026-12-02T21:23:24.556Z",
    workerId: "openclaw-dell-chatgpt-wake-dev", responseKinds: ["ACK"], ledgerEntryId: null,
  });
  mocks.record.mockResolvedValue({
    recorded: true, alreadyRecorded: false, ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    commandId: "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597",
    outcome: "CANCELLED_NOT_EXECUTED", fingerprint: "a".repeat(64),
  });
});

describe("DEV bridge reconciliation owner route", () => {
  it("binds both endpoints to a verified Owner session and the exact DEV origin", () => {
    expect(routeSource).toContain("requireAuth");
    expect(routeSource).toContain('requireInternalRole("owner")');
    expect(routeSource).toContain("requirePasswordChanged");
    expect(routeSource).toContain('process.env["APP_ENV"] !== "development"');
    expect(routeSource).toContain('process.env["NODE_ENV"] !== "development"');
    expect(routeSource).toContain('req.hostname.toLowerCase() !== HOST');
  });

  it("requires the exact DEV host and runtime", async () => {
    const response = await request(buildApp())
      .get("/internal/bridge-reconciliation/c5fe24e9-ceaf-4a81-aca0-c1f3f9904597/preview")
      .set("Host", "localhost");
    expect(response.status).toBe(404);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("previews the command through an owner-only route", async () => {
    const response = await request(buildApp())
      .get("/internal/bridge-reconciliation/c5fe24e9-ceaf-4a81-aca0-c1f3f9904597/preview")
      .set("Host", "dev.cstlogistic.co.id");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ eligible: true, reasonCode: "STALE_UNCLAIMED_DEV_WAKE" });
    expect(mocks.preview).toHaveBeenCalledWith("c5fe24e9-ceaf-4a81-aca0-c1f3f9904597");
  });

  it("requires same-origin JSON for a reconciliation write", async () => {
    const response = await request(buildApp())
      .post("/internal/bridge-reconciliation/c5fe24e9-ceaf-4a81-aca0-c1f3f9904597/record")
      .set("Host", "dev.cstlogistic.co.id")
      .send({ expectedFingerprint: "a".repeat(64), reason: "Owner authorized stale DEV reconciliation." });
    expect(response.status).toBe(403);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("records only after same-origin owner POST with an expected fingerprint", async () => {
    const response = await request(buildApp())
      .post("/internal/bridge-reconciliation/c5fe24e9-ceaf-4a81-aca0-c1f3f9904597/record")
      .set("Host", "dev.cstlogistic.co.id")
      .set("Origin", "https://dev.cstlogistic.co.id")
      .send({ expectedFingerprint: "a".repeat(64), reason: "Owner authorized stale DEV reconciliation." });
    expect(response.status).toBe(201);
    expect(mocks.record).toHaveBeenCalledWith({
      commandId: "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597",
      expectedFingerprint: "a".repeat(64),
      reason: "Owner authorized stale DEV reconciliation.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
  });
});
