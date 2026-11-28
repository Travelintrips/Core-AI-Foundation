import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: null as null | { id: number; email: string; role: string; status: string; accountType: string; mustChangePassword: boolean },
  execute: vi.fn(),
}));
vi.mock("@workspace/db", () => ({ db: { transaction: vi.fn() } }));
vi.mock("../../middleware/internalAuth.js", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    if (!mocks.user) { res.status(401).json({ error: "Not authenticated" }); return; }
    req.internalUser = mocks.user;
    next();
  },
  requireInternalRole: (...roles: string[]) => (req: any, res: any, next: any) => {
    if (!req.internalUser || !roles.includes(req.internalUser.role)) { res.status(403).json({ error: "Forbidden" }); return; }
    next();
  },
  requirePasswordChanged: (req: any, res: any, next: any) => req.internalUser?.mustChangePassword
    ? res.status(403).json({ error: "Password change required" }) : next(),
}));
import { createGpt02OwnerE2eReviewRouter, GPT02_OWNER_E2E_REVIEW_IDS } from "../gpt02-owner-e2e-review.js";

const validRows = () => GPT02_OWNER_E2E_REVIEW_IDS.map((response_id) => ({
  response_id, response_kind: "COMPLETED", acknowledged_at: null,
  response_e2e: "E2E_VERIFIED", verified_assistant_reply: "true",
  browser_pairing_verified: "true", chatgpt_submitted: "true",
  delivery_code: "DELIVERY_CONFIRMED", command_status: "COMPLETED",
  command_type: "EXTERNAL_AGENT_WORK", command_source: "ai-core",
  capability: "chatgpt:wake",
  owner_channel: "ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86",
  target_conversation: "6ae4dd6b-a5f4-83ec-8fbc-dc9526e21a96",
  command_e2e: "E2E_VERIFIED", command_delivery: "DELIVERY_CONFIRMED",
}));

function makeApp() {
  const database = { transaction: (fn: (tx: { execute: typeof mocks.execute }) => unknown) => fn({ execute: mocks.execute }) } as never;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.headers.host = "dev.cstlogistic.co.id";
    req.headers.origin = "https://dev.cstlogistic.co.id";
    next();
  });
  app.use(createGpt02OwnerE2eReviewRouter(database));
  return app;
}

describe("GPT02 Owner E2E review is audit-only and not an MCP ACK", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user = { id: 2, email: "admcst001@gmail.com", role: "admin", status: "active", accountType: "internal", mustChangePassword: false };
    mocks.execute
      .mockResolvedValueOnce({ rows: [] }) // advisory lock
      .mockResolvedValueOnce({ rows: validRows() }) // exact evidence read
      .mockResolvedValueOnce({ rows: [] }) // no existing review
      .mockResolvedValueOnce({ rows: [{ id: 99, created_at: new Date("2026-11-29T00:00:00Z") }] }); // append audit
  });

  it("requires a signed-in internal Owner/Admin account", async () => {
    mocks.user = null;
    const res = await request(makeApp()).post("/ai/core-chat/gpt02-owner-e2e-review").send({ confirmation: "OWNER_REVIEWED_E2E_NOT_MCP_ACK" });
    expect(res.status).toBe(401);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("restricts the action to the primary Owner account", async () => {
    mocks.user = { id: 3, email: "someone@example.com", role: "admin", status: "active", accountType: "internal", mustChangePassword: false };
    const res = await request(makeApp()).post("/ai/core-chat/gpt02-owner-e2e-review").send({ confirmation: "OWNER_REVIEWED_E2E_NOT_MCP_ACK" });
    expect(res.status).toBe(403);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("requires an explicit non-MCP review confirmation", async () => {
    const res = await request(makeApp()).post("/ai/core-chat/gpt02-owner-e2e-review").send({ confirmation: "ACK" });
    expect(res.status).toBe(400);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("fails closed when any historical E2E evidence has changed", async () => {
    mocks.execute.mockReset();
    mocks.execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: validRows().slice(1) });
    const res = await request(makeApp()).post("/ai/core-chat/gpt02-owner-e2e-review").send({ confirmation: "OWNER_REVIEWED_E2E_NOT_MCP_ACK" });
    expect(res.status).toBe(409);
    expect(res.body.mcpAckVerified).toBe(false);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it("writes a separate Owner audit record and explicitly states no MCP ACK", async () => {
    const res = await request(makeApp()).post("/ai/core-chat/gpt02-owner-e2e-review").send({ confirmation: "OWNER_REVIEWED_E2E_NOT_MCP_ACK" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "OWNER_REVIEWED_E2E_NOT_MCP_ACK",
      auditId: 99,
      responseCount: 3,
      acknowledgedAtWritten: false,
      mcpAckVerified: false,
    });
    const insertCall = mocks.execute.mock.calls[3]?.[0] as { queryChunks?: Array<{ value?: unknown[] }> };
    const insertSql = (insertCall.queryChunks ?? []).map((chunk) => (chunk.value ?? []).join("")).join("");
    expect(insertSql).toContain("INSERT INTO ai_platform.ai_audit_logs");
    expect(insertSql).not.toContain("acknowledged_at");
  });

  it("returns the existing audit record idempotently without a second insert", async () => {
    mocks.execute.mockReset();
    mocks.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: validRows() })
      .mockResolvedValueOnce({ rows: [{ id: 99, created_at: new Date("2026-11-29T00:00:00Z") }] });
    const res = await request(makeApp()).post("/ai/core-chat/gpt02-owner-e2e-review").send({ confirmation: "OWNER_REVIEWED_E2E_NOT_MCP_ACK" });
    expect(res.status).toBe(200);
    expect(res.body.alreadyRecorded).toBe(true);
    expect(mocks.execute).toHaveBeenCalledTimes(3);
  });
});
