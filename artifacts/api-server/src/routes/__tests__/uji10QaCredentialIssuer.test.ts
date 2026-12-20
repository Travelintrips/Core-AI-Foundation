import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { UJI10_QA_GRANT, UJI10_QA_HOST, UJI10_QA_ROLES, createUji10QaCredentialRouter } from "../uji10QaModelGrant.js";

const auth = vi.hoisted(() => ({ owner: true }));
vi.mock("../../middleware/internalAuth.js", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    if (!auth.owner) return res.sendStatus(401);
    req.internalUser = { id: "synthetic-owner" }; next();
  },
  requireInternalRole: () => (_req: any, _res: any, next: any) => next(),
  requirePasswordChanged: (_req: any, _res: any, next: any) => next(),
}));

function app() {
  const result = express();
  result.use(express.json());
  result.use(createUji10QaCredentialRouter());
  return result;
}
function issue(application: ReturnType<typeof app>, origin = "https://" + UJI10_QA_HOST) {
  return request(application).post("/ai/agent-runtime/credentials/uji10-qa")
    .set("Host", UJI10_QA_HOST).set("Origin", origin).send({});
}
describe("UJI-10 QA issuer (synthetic data)", () => {
  beforeEach(() => {
    auth.owner = true;
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID", UJI10_QA_GRANT);
    vi.stubEnv("AI_DISPATCHER_ENABLED", "false");
    vi.stubEnv("AI_DEV_SAFE_WORKERS_ENABLED", "false");
    vi.stubEnv("AI_PRODUCTION_WORKERS_ALLOWED", "false");
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", "");
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("requires authenticated Owner, exact origin and enable flag before DB access", async () => {
    const tx = vi.spyOn(db, "transaction");
    const application = app();
    auth.owner = false;
    expect((await issue(application)).status).toBe(401);
    auth.owner = true;
    expect((await issue(application, "https://aicore.cstlogistic.co.id")).status).toBe(403);
    vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID", "");
    expect((await issue(application)).status).toBe(403);
    expect(tx).not.toHaveBeenCalled();
  });
  it("inserts a one-time pair with exact identities and only model:chat; duplicate cannot renew", async () => {
    let rows: any[] = [];
    let audit: any;
    let attempts = 0;
    vi.spyOn(db, "transaction").mockImplementation((async (operation: (tx: any) => Promise<unknown>) => {
      attempts += 1;
      let inserts = 0;
      return operation({ insert: () => ({ values: (v: any) => {
        inserts += 1;
        if (inserts === 1) {
          rows = v;
          return { onConflictDoNothing: () => ({ returning: async () => attempts === 1 ? rows.map(r => ({ id: r.id })) : [] }) };
        }
        audit = v;
        return { execute: async () => ({ rowCount: 1 }) };
      } }) });
    }) as never);
    const application = app();
    const created = await issue(application);
    expect(created.status).toBe(201);
    expect(created.headers["cache-control"]).toContain("no-store");
    expect(created.body.roles).toHaveLength(2);
    expect(rows.map(row => row.id)).toEqual(UJI10_QA_ROLES.map(role => role.id));
    for (const [i, row] of rows.entries()) {
      expect(row.scopes).toEqual(["model:chat"]);
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(900_000);
      expect(row.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(row.tokenHash).not.toBe(created.body.roles[i].token);
      expect(row.metadata.requestsUsed).toBe(0);
      expect(row).not.toHaveProperty("token");
    }
    expect(JSON.stringify(audit)).not.toContain(created.body.roles[0].token);
    const duplicated = await issue(application);
    expect(duplicated.status).toBe(409);
    expect(duplicated.body).not.toHaveProperty("roles");
  });
});
