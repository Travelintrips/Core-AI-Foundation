import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { PgDialect } from "drizzle-orm/pg-core";
import { ISSUE1968_REVIEW_TARGET_PATCH_SHA256 } from "../issue1968ReviewerContract.js";

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  ownerRole: "owner",
  ownerId: 7,
  insertCalled: 0,
  updateCalled: 0,
  auditRows: [] as Array<Record<string, unknown>>,
  auditFailure: false,
  transactionCalls: 0,
}));
vi.mock("@workspace/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@workspace/db")>();
  const makeTx = () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => state.rows.filter(x => x.name === "openclaw-issue1968-reviewer-dev").map(x => ({ id: x.id, isActive: x.isActive, expiresAt: x.expiresAt, generationId: (x.metadata as Record<string, unknown> | undefined)?.generationId ?? null })),
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: (row: Record<string, unknown>) => {
        if (table === actual.aiAuditLogsTable) {
          if (state.auditFailure) throw new Error("AUDIT_DB_UNAVAILABLE");
          state.auditRows.push(row);
          return Promise.resolve();
        }
        state.insertCalled++;
        return {
          onConflictDoNothing: () => ({
            returning: async () => {
              if (state.rows.some(x => x.name === row.name)) return [];
              const created = { id: "33333333-3333-4333-8333-333333333333", ...row };
              state.rows.push(created);
              return [{ id: created.id, name: created.name, expiresAt: created.expiresAt, generationId: (created.metadata as Record<string, unknown>)?.generationId }];
            },
          }),
        };
      },
    }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: (predicate: unknown) => ({
          returning: async () => {
            state.updateCalled++;
            const query = dialect.sqlToQuery(predicate as never);
            const generationParams = query.params.filter(value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value));
            const expectedGeneration = query.sql.includes("generationId") ? generationParams[generationParams.length - 1] : undefined;
            const row = state.rows.find(x => x.name === "openclaw-issue1968-reviewer-dev" &&
              (expectedGeneration === undefined || (x.metadata as Record<string, unknown> | undefined)?.generationId === expectedGeneration) &&
              (patch.isActive === false ? x.isActive === true :
                x.isActive === false || (!!x.expiresAt && new Date(x.expiresAt as string).getTime() <= Date.now())));
            if (!row) return [];
            Object.assign(row, patch);
            return [{ id: row.id, name: row.name, expiresAt: row.expiresAt, generationId: (row.metadata as Record<string, unknown> | undefined)?.generationId }];
          },
        }),
      }),
    }),
  });
  return {
    ...actual,
    db: {
      ...makeTx(),
      transaction: async (callback: (tx: ReturnType<typeof makeTx>) => Promise<unknown>) => {
        state.transactionCalls++;
        const beforeRows = structuredClone(state.rows);
        const beforeAudit = structuredClone(state.auditRows);
        try {
          return await callback(makeTx());
        } catch (error) {
          state.rows = beforeRows;
          state.auditRows = beforeAudit;
          throw error;
        }
      },
    },
  };
});
vi.mock("../../middleware/internalAuth.js", () => ({
  requireAuth: (req: { internalUser?: unknown }, _res: unknown, next: () => void) => {
    req.internalUser = { id: state.ownerId };
    next();
  },
  requireInternalRole: (...roles: string[]) => (_req: unknown, res: { status: (n: number) => { json: (v: unknown) => void } }, next: () => void) => {
    roles.includes(state.ownerRole) ? next() : res.status(403).json({ error: "TEST_ROLE_DENIED" });
  },
  requirePasswordChanged: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const dialect = new PgDialect();
const GENERATION_OLD = "11111111-1111-4111-8111-111111111111";
const GENERATION_NEW = "22222222-2222-4222-8222-222222222222";
const HOST = "dev.cstlogistic.co.id";
const ORIGIN = "https://" + HOST;
const ENDPOINT = "/ai/agent-runtime/credentials/issue1968-reviewer";
async function app() {
  const { createIssue1968ReviewerCredentialRouter } = await import("../issue1968-reviewer-credential.js");
  const instance = express();
  instance.use(express.json());
  instance.use(createIssue1968ReviewerCredentialRouter());
  return instance;
}
function owner(req: request.Test) {
  return req.set("Host", HOST).set("Origin", ORIGIN);
}
describe("Issue #1968 Owner-only reviewer credential issuer", () => {
  beforeEach(() => {
    process.env["APP_ENV"] = "development";
    process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"] = "true";
    process.env["ISSUE1968_REVIEW_TARGET_SHA"] = "439574cc0954c3113f593050d908adeae9d6e201";
    state.rows = [];
    state.ownerRole = "owner";
    state.insertCalled = 0;
    state.updateCalled = 0;
    state.auditRows = [];
    state.auditFailure = false;
    state.transactionCalls = 0;
  });
  afterEach(() => {
    delete process.env["APP_ENV"];
    delete process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"];
    delete process.env["ISSUE1968_REVIEW_TARGET_SHA"];
    vi.resetModules();
  });
  it("is default-off when the server issuance gate is absent", async () => {
    delete process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"];
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(state.insertCalled).toBe(0);
  });
  it("is DEV-only", async () => {
    process.env["APP_ENV"] = "production";
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(state.insertCalled).toBe(0);
  });
  it("requires the exact pinned candidate SHA", async () => {
    process.env["ISSUE1968_REVIEW_TARGET_SHA"] = "0".repeat(40);
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(state.insertCalled).toBe(0);
  });
  it("requires the Owner role, not admin", async () => {
    state.ownerRole = "admin";
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(state.insertCalled).toBe(0);
  });
  it("requires same-origin DEV host", async () => {
    const res = await request(await app()).post(ENDPOINT).set("Host", "prod.cstlogistic.co.id").set("Origin", "https://prod.cstlogistic.co.id").send({});
    expect(res.status).toBe(403);
    expect(state.insertCalled).toBe(0);
  });
  it("issues only model:chat with ten-minute expiry and one-time response token", async () => {
    const before = Date.now();
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.name).toBe("openclaw-issue1968-reviewer-dev");
    expect(res.body.generationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(state.rows[0]).toMatchObject({
      name: "openclaw-issue1968-reviewer-dev",
      scopes: ["model:chat"],
      isActive: true,
      metadata: {
        issue: 1968,
        environment: "CST-DEV",
        purpose: "source-only-review",
        reviewerAgent: "cst-engineering-reviewer",
        executorAgent: "gpt02-dev",
        reviewTargetRepo: "Travelintrips/AI-Task-Hub",
        reviewTargetPr: 360,
        reviewTargetSha: "439574cc0954c3113f593050d908adeae9d6e201",
        reviewTargetPatchSha256: ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
        generationId: res.body.generationId,
      },
    });
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBeGreaterThanOrEqual(before + 9 * 60_000);
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    const issuedAt = new Date((state.rows[0]!.metadata as Record<string, string>).issuedAt);
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBe(issuedAt.getTime() + 10 * 60_000);
    expect(state.transactionCalls).toBe(1);
    expect(state.auditRows).toHaveLength(1);
    expect(state.auditRows[0]).toMatchObject({ action: "issue_issue1968_reviewer_credential", status: "success" });
  });
  it("does not issue a second token while a prior credential remains active", async () => {
    state.rows = [{ id: "33333333-3333-4333-8333-333333333333", name: "openclaw-issue1968-reviewer-dev", isActive: true }];
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(409);
    expect(res.body.token).toBeUndefined();
  });
  it("renews only a revoked credential and replaces its hash", async () => {
    state.rows = [{ id: "33333333-3333-4333-8333-333333333333", name: "openclaw-issue1968-reviewer-dev", isActive: false, expiresAt: new Date(Date.now() - 60_000), metadata: { generationId: GENERATION_OLD } }];
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(201);
    expect(state.updateCalled).toBe(1);
    expect(state.rows[0]!.scopes).toEqual(["model:chat"]);
    const issuedAt = new Date((state.rows[0]!.metadata as Record<string, string>).issuedAt);
    expect(issuedAt.getTime()).toBeGreaterThanOrEqual(Date.now() - 5_000);
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBe(issuedAt.getTime() + 10 * 60_000);
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{64}$/);
  });
  it("rolls back credential creation when the audit insert fails", async () => {
    state.auditFailure = true;
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(503);
    expect(res.body.token).toBeUndefined();
    expect(state.rows).toHaveLength(0);
    expect(state.auditRows).toHaveLength(0);
  });
  it("allows an expired-but-active row to be renewed", async () => {
    state.rows = [{
      id: "33333333-3333-4333-8333-333333333333",
      name: "openclaw-issue1968-reviewer-dev",
      isActive: true,
      expiresAt: new Date(Date.now() - 60_000),
      metadata: { generationId: GENERATION_OLD },
    }];
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(201);
    expect(state.rows[0]!.isActive).toBe(true);
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBeGreaterThan(Date.now());
  });
  it("requires Owner and audits reviewer revocation in one transaction", async () => {
    state.rows = [{
      id: "33333333-3333-4333-8333-333333333333",
      name: "openclaw-issue1968-reviewer-dev",
      isActive: true,
      metadata: { generationId: GENERATION_OLD },
    }];
    state.ownerRole = "admin";
    const endpoint = "/ai/agent-runtime/credentials/issue1968-reviewer/33333333-3333-4333-8333-333333333333/revoke";
    const denied = await owner(request(await app()).post(endpoint)).send({ generationId: GENERATION_OLD });
    expect(denied.status).toBe(403);
    expect(state.rows[0]!.isActive).toBe(true);
    state.ownerRole = "owner";
    const revoked = await owner(request(await app()).post(endpoint)).send({ generationId: GENERATION_OLD });
    expect(revoked.status).toBe(200);
    expect(state.rows[0]!.isActive).toBe(false);
    expect(state.auditRows.some(x => x.action === "revoke_issue1968_reviewer_credential")).toBe(true);
  });
  it("does not let a stale revoke disable a replacement credential generation", async () => {
    state.rows = [{
      id: "33333333-3333-4333-8333-333333333333",
      name: "openclaw-issue1968-reviewer-dev",
      isActive: true,
      metadata: { generationId: GENERATION_NEW },
    }];
    const endpoint = "/ai/agent-runtime/credentials/issue1968-reviewer/33333333-3333-4333-8333-333333333333/revoke";
    const res = await owner(request(await app()).post(endpoint)).send({ generationId: GENERATION_OLD });
    expect(res.status).toBe(404);
    expect(state.rows[0]!.isActive).toBe(true);
    expect(state.auditRows).toHaveLength(0);
  });
  it("requires DEV environment for reviewer revocation", async () => {
    state.rows = [{
      id: "33333333-3333-4333-8333-333333333333",
      name: "openclaw-issue1968-reviewer-dev",
      isActive: true,
      metadata: { generationId: GENERATION_OLD },
    }];
    process.env["APP_ENV"] = "production";
    const endpoint = "/ai/agent-runtime/credentials/issue1968-reviewer/33333333-3333-4333-8333-333333333333/revoke";
    const res = await owner(request(await app()).post(endpoint)).send({ generationId: GENERATION_OLD });
    expect(res.status).toBe(403);
    expect(state.rows[0]!.isActive).toBe(true);
  });
  it("allows only one competing renewal from the same previous generation", async () => {
    state.rows = [{
      id: "33333333-3333-4333-8333-333333333333",
      name: "openclaw-issue1968-reviewer-dev",
      isActive: false,
      expiresAt: new Date(Date.now() - 60_000),
      metadata: { generationId: GENERATION_OLD },
    }];
    const instance = await app();
    const results = await Promise.all([
      owner(request(instance).post(ENDPOINT)).send({}),
      owner(request(instance).post(ENDPOINT)).send({}),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect(state.rows).toHaveLength(1);
    expect(state.auditRows.filter(r => r.action === "issue_issue1968_reviewer_credential")).toHaveLength(1);
  });
  it("rolls back reviewer revocation if the audit insert fails", async () => {
    state.rows = [{
      id: "33333333-3333-4333-8333-333333333333",
      name: "openclaw-issue1968-reviewer-dev",
      isActive: true,
      metadata: { generationId: GENERATION_OLD },
    }];
    state.auditFailure = true;
    const endpoint = "/ai/agent-runtime/credentials/issue1968-reviewer/33333333-3333-4333-8333-333333333333/revoke";
    const res = await owner(request(await app()).post(endpoint)).send({ generationId: GENERATION_OLD });
    expect(res.status).toBe(503);
    expect(state.rows[0]!.isActive).toBe(true);
  });
  it("rejects extra request fields", async () => {
    const res = await owner(request(await app()).post(ENDPOINT)).send({ reviewTargetSha: "caller-controlled" });
    expect(res.status).toBe(400);
    expect(state.insertCalled).toBe(0);
  });
});
