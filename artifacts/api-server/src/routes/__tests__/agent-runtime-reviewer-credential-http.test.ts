import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { createHash } from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import { REVIEWER_CREDENTIAL_NAME } from "../agentRuntimeReviewerCredentialPolicy.js";

const fixture = vi.hoisted(() => ({
  role: "owner" as string | null,
  row: null as null | Record<string, any>,
  selects: 0,
  writes: 0,
}));
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const endpoint = "/ai/agent-runtime/credentials";
const origin = "https://qa.example.test";
const body = { name: REVIEWER_CREDENTIAL_NAME, scopes: ["model:chat"] };
const dialect = new PgDialect();

vi.mock("../../middleware/internalAuth.js", async (original) => ({
  ...await original<typeof import("../../middleware/internalAuth.js")>(),
  requireAuth: (req: any, res: any, next: any) => {
    if (!fixture.role) { res.status(401).end(); return; }
    req.internalUser = { role: fixture.role, status: "active", accountType: "internal" };
    next();
  },
  requireInternalRole: (...roles: string[]) => (req: any,res: any,next: any) => {
    if (!roles.includes(req.internalUser?.role)) {res.status(403).end();return;}
    next();
  },
}));
vi.mock("../../services/aiSecretService.js", () => ({
  getProviderApiKey: () => null,
}));
vi.mock("../../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@workspace/db", async (original) => {
  const actual = await original<typeof import("@workspace/db")>();
  function queryRows(predicate?: any) {
    fixture.selects++;
    if (!fixture.row) return [];
    if (!predicate) return [fixture.row];
    const q = dialect.sqlToQuery(predicate);
    if (q.sql.includes('"token_hash"') && !q.params.includes(fixture.row.tokenHash)) return [];
    if (q.sql.includes('"name"') && !q.params.includes(fixture.row.name)) return [];
    if (q.sql.includes('"id"') && !q.params.includes(fixture.row.id)) return [];
    if (q.sql.includes('"is_active"') && !q.params.includes(fixture.row.isActive)) return [];
    return [fixture.row];
  }
  return {
    ...actual,
    withTransientDatabaseRetry: (fn: () => any) => Promise.resolve(fn()),
    db: {
      select: () => ({ from: () => ({
        where: (predicate: any) => ({ limit: async () => queryRows(predicate) }),
        orderBy: async () => queryRows(),
      }) }),
      insert: () => ({ values: (values: Record<string, any>) => ({ returning: async () => {
        fixture.writes++;
        fixture.row = { ...values, id: ID, isActive: true, createdAt: new Date(), lastUsedAt: null };
        return [{ id: ID, name: values.name }];
      } }) }),
      update: () => ({ set: (values: Record<string, any>) => ({
        where: (predicate: any) => {
          const apply = () => {
            const rows = queryRows(predicate);
            if (!rows.length) return [];
            fixture.writes++;
            fixture.row = { ...fixture.row, ...values };
            return [{ id: ID, name: fixture.row.name }];
          };
          return { returning: async () => apply(), then: (resolve: any,reject: any) => Promise.resolve(apply()).then(resolve,reject) };
        },
      }) }),
    },
  };
});
async function app() {
  const { default: router } = await import("../agent-runtime.js");
  const { requireAgentServiceScope } = await import("../../middleware/agentServiceAuth.js");
  const a = express();
  a.use(express.json());
  a.get("/qa/model", requireAgentServiceScope("model:chat"), (_req,res) => res.status(200).end());
  a.get("/qa/work", requireAgentServiceScope("agent:work"), (_req,res) => res.status(200).end());
  a.use(router);
  return a;
}
function post(a: express.Express, payload: unknown = body) {
  return request(a).post(endpoint).set("Host","qa.example.test").set("Origin",origin).send(payload);
}
describe("reviewer credential HTTP boundaries: isolated synthetic DB only", () => {
  beforeEach(() => {
    fixture.role = "owner";
    fixture.row = null;
    fixture.selects = 0;
    fixture.writes = 0;
    vi.stubEnv("APP_ENV","development");
    vi.stubEnv("AI_AGENT_RUNTIME_REVIEWER_CREDENTIALS_ENABLED","true");
    vi.stubGlobal("fetch", vi.fn(() => {throw new Error("NETWORK_DISABLED");}));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  it("rejects issuance when disabled without a DB write", async () => {
    vi.stubEnv("AI_AGENT_RUNTIME_REVIEWER_CREDENTIALS_ENABLED","false");
    expect((await post(await app())).status).toBe(403);
    expect(fixture.writes).toBe(0);
  });
  it("rejects admin and unauthenticated issuance", async () => {
    const a = await app();
    fixture.role = "admin";
    expect((await post(a)).status).toBe(403);
    fixture.role = null;
    expect((await post(a)).status).toBe(401);
    expect(fixture.writes).toBe(0);
  });
  it("rejects PROD, extra scopes and cross-origin requests", async () => {
    const a = await app();
    vi.stubEnv("APP_ENV","production");
    expect((await post(a)).status).toBe(403);
    vi.stubEnv("APP_ENV","development");
    expect((await post(a,{...body,scopes:["model:chat","agent:work"]})).status).toBe(403);
    expect((await request(a).post(endpoint).set("Host","qa.example.test").set("Origin","https://other.example.test").send(body)).status).toBe(403);
    expect(fixture.writes).toBe(0);
  });
  it("stores only a hash, exact scope and bounded expiration; no model access without separate gateway policy", async () => {
    const a = await app();
    const started = Date.now();
    const response = await post(a);
    expect(response.status).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    const token = response.body.token;
    expect(typeof token).toBe("string");
    expect(fixture.row?.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(fixture.row).not.toHaveProperty("token");
    expect(fixture.row?.scopes).toEqual(["model:chat"]);
    const expiry = new Date(response.body.expiresAt).getTime();
    expect(expiry).toBeGreaterThanOrEqual(started + 600000);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 600000);
    expect((await request(a).get("/qa/model").set("Authorization","Bearer "+token)).status).toBe(200);
    expect((await request(a).get("/qa/work").set("Authorization","Bearer "+token)).status).toBe(403);
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE","");
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS","");
    const denied = await request(a).post("/ai/agent-runtime/v1/chat/completions")
      .set("Authorization","Bearer "+token).send({
        model:"ai-core-agent",messages:[{role:"user",content:"synthetic"}],stream:false,
      });
    expect(denied.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("does not reissue an active reviewer credential", async () => {
    const a = await app();
    expect((await post(a)).status).toBe(201);
    expect((await post(a)).status).toBe(409);
    expect(fixture.writes).toBe(1);
  });
  it("rejects the token at its expiry using the existing authentication middleware", async () => {
    const a = await app();
    const issued = await post(a);
    fixture.row!.expiresAt = new Date(Date.now() - 1);
    expect((await request(a).get("/qa/model").set("Authorization","Bearer "+issued.body.token)).status).toBe(401);
  });
  it("allows only owner to revoke while issuance is disabled and denies subsequent authentication", async () => {
    const a = await app();
    const issued = await post(a);
    vi.stubEnv("AI_AGENT_RUNTIME_REVIEWER_CREDENTIALS_ENABLED","false");
    const revoke = () => request(a).post(endpoint+"/"+ID+"/revoke").set("Host","qa.example.test").set("Origin",origin);
    fixture.role = "admin";
    expect((await revoke()).status).toBe(404);
    fixture.role = "owner";
    expect((await revoke()).status).toBe(200);
    expect(fixture.row?.isActive).toBe(false);
    expect((await request(a).get("/qa/model").set("Authorization","Bearer "+issued.body.token)).status).toBe(401);
  });
});
