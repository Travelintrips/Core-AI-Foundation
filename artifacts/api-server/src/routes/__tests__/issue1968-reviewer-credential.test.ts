import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  ownerRole: "owner",
  ownerId: 7,
  insertCalled: 0,
  updateCalled: 0,
  auditRows: [] as Array<Record<string, unknown>>,
}));
vi.mock("@workspace/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@workspace/db")>();
  return {
    ...actual,
    db: {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => state.rows.filter(x => x.name === "openclaw-issue1968-reviewer-dev") }),
        }),
      }),
      insert: (table: unknown) => ({
        values: (row: Record<string, unknown>) => {
          if (table === actual.aiAuditLogsTable) {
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
                return [{ id: created.id, name: created.name, expiresAt: created.expiresAt }];
              },
            }),
          };
        },
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              state.updateCalled++;
              const row = state.rows.find(x => x.name === "openclaw-issue1968-reviewer-dev" && x.isActive === false);
              if (!row) return [];
              Object.assign(row, patch);
              return [{ id: row.id, name: row.name, expiresAt: row.expiresAt }];
            },
          }),
        }),
      }),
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
    process.env["ISSUE1968_REVIEWER_CANDIDATE_SHA"] = "439574cc0954c3113f593050d908adeae9d6e201";
    state.rows = [];
    state.ownerRole = "owner";
    state.insertCalled = 0;
    state.updateCalled = 0;
    state.auditRows = [];
  });
  afterEach(() => {
    delete process.env["APP_ENV"];
    delete process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"];
    delete process.env["ISSUE1968_REVIEWER_CANDIDATE_SHA"];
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
    process.env["ISSUE1968_REVIEWER_CANDIDATE_SHA"] = "0".repeat(40);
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
        candidateSha: "439574cc0954c3113f593050d908adeae9d6e201",
      },
    });
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBeGreaterThanOrEqual(before + 9 * 60_000);
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    const issuedAt = new Date((state.rows[0]!.metadata as Record<string, string>).issuedAt);
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBe(issuedAt.getTime() + 10 * 60_000);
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
    state.rows = [{ id: "33333333-3333-4333-8333-333333333333", name: "openclaw-issue1968-reviewer-dev", isActive: false }];
    const res = await owner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(201);
    expect(state.updateCalled).toBe(1);
    expect(state.rows[0]!.scopes).toEqual(["model:chat"]);
    const issuedAt = new Date((state.rows[0]!.metadata as Record<string, string>).issuedAt);
    expect(issuedAt.getTime()).toBeGreaterThanOrEqual(Date.now() - 5_000);
    expect((state.rows[0]!.expiresAt as Date).getTime()).toBe(issuedAt.getTime() + 10 * 60_000);
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{64}$/);
  });
  it("rejects extra request fields", async () => {
    const res = await owner(request(await app()).post(ENDPOINT)).send({ candidateSha: "caller-controlled" });
    expect(res.status).toBe(400);
    expect(state.insertCalled).toBe(0);
  });
});
