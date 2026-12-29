import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const { mockClaim } = vi.hoisted(() => ({ mockClaim: vi.fn() }));

vi.mock("../../middleware/agentServiceAuth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../middleware/agentServiceAuth.js")>();
  return {
    ...actual,
    requireAgentServiceScope: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});

vi.mock("../../services/localCodingControlBridgeService.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/localCodingControlBridgeService.js")>();
  return { ...actual, claimCodingBridgeCommand: mockClaim };
});

async function buildApp() {
  const { default: router } = await import("../agent-runtime.js");
  const app = express();
  app.use(express.json());
  app.use(router);
  return app;
}

describe("DEV external-agent work-claim dispatch gate", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mockClaim.mockReset();
    delete process.env["APP_ENV"];
    delete process.env["AI_DEV_SAFE_WORKERS_ENABLED"];
    delete process.env["AI_DISPATCHER_ENABLED"];
  });

  it("fails closed when DEV worker flags are missing", async () => {
    process.env["APP_ENV"] = "development";
    mockClaim.mockResolvedValue(null);
    const res = await request(await buildApp())
      .post("/ai/agent-runtime/work/claim")
      .send({ clientId: "openclaw-vps-main", leaseSeconds: 120 });
    expect(res.status).toBe(204);
    expect(mockClaim).not.toHaveBeenCalled();
  }, 15000);

  it("does not let a live consumer claim new work when either DEV flag is OFF", async () => {
    process.env["APP_ENV"] = "development";
    process.env["AI_DEV_SAFE_WORKERS_ENABLED"] = "true";
    process.env["AI_DISPATCHER_ENABLED"] = "false";
    mockClaim.mockResolvedValue(null);
    const res = await request(await buildApp())
      .post("/ai/agent-runtime/work/claim")
      .send({ clientId: "openclaw-vps-main", leaseSeconds: 120 });
    expect(res.status).toBe(204);
    expect(mockClaim).not.toHaveBeenCalled();
  });

  it("allows the claim path only when both DEV flags are explicitly ON", async () => {
    process.env["APP_ENV"] = "development";
    process.env["AI_DEV_SAFE_WORKERS_ENABLED"] = "true";
    process.env["AI_DISPATCHER_ENABLED"] = "true";
    mockClaim.mockResolvedValue(null);
    const res = await request(await buildApp())
      .post("/ai/agent-runtime/work/claim")
      .send({ clientId: "openclaw-vps-main", leaseSeconds: 120 });
    expect(res.status).toBe(204);
    expect(mockClaim).toHaveBeenCalledTimes(1);
    expect(mockClaim).toHaveBeenCalledWith({ clientId: "openclaw-vps-main", leaseSeconds: 120, deepSeekReviewOneShot: false });
  });

  it("keeps the DEV-only claim gate out of non-DEV runtimes", async () => {
    process.env["APP_ENV"] = "production";
    process.env["AI_DEV_SAFE_WORKERS_ENABLED"] = "false";
    process.env["AI_DISPATCHER_ENABLED"] = "false";
    mockClaim.mockResolvedValue(null);
    const res = await request(await buildApp())
      .post("/ai/agent-runtime/work/claim")
      .send({ clientId: "openclaw-vps-main", leaseSeconds: 120 });
    expect(res.status).toBe(204);
    expect(mockClaim).toHaveBeenCalledTimes(1);
  });
});
