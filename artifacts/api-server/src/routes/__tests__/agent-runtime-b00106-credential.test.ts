import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { db } from "@workspace/db";
import { B00106_REVIEWER_NAME } from "../agentRuntimeOpenAiPolicy.js";
import { B00106_REVIEWER_SOURCE_BUNDLE_SHA256 } from "../b00106ReviewerModelBudget.js";

vi.mock("../../middleware/internalAuth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../middleware/internalAuth.js")>();
  return {
    ...actual,
    requireAuth: (req: { internalUser?: unknown, headers: Record<string, string> }, _res: unknown, next: () => void) => {
      req.internalUser = {
        id: 42,
        role: req.headers["x-test-role"] ?? "guest",
        status: "active",
        accountType: "internal",
        mustChangePassword: req.headers["x-test-password-change-required"] === "true",
      };
      next();
    },
    requireInternalRole: (...roles: string[]) =>
      (req: { headers: Record<string, string> }, res: { status: (n: number) => { json: (v: unknown) => void } }, next: () => void) =>
        roles.includes(req.headers["x-test-role"] ?? "guest")
          ? next() : res.status(403).json({ error: "TEST_ROLE_DENIED" }),
  };
});
vi.mock("../../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const ENDPOINT = "/ai/agent-runtime/credentials/b00106-reviewer";
const REVIEWER_ID = "33333333-3333-4333-8333-333333333333";
const REVOKE_ENDPOINT = ENDPOINT + "/" + REVIEWER_ID + "/revoke";
const host = "dev.cstlogistic.co.id";
const origin = "https://" + host;
let recorded: Record<string, unknown> | null = null;
let forceConflict = false;
let updateRows = 1;
let auditRows = 1;
let auditRecorded: Record<string, unknown> | null = null;
let transactionCalls = 0;

async function app() {
  const { default: router } = await import("../agent-runtime.js");
  const instance = express();
  instance.use(express.json());
  instance.use(router);
  return instance;
}

function asOwner(req: request.Test) {
  return req.set("Host", host).set("Origin", origin).set("x-test-role", "owner");
}

describe("B001-06 one-time-issuance reviewer credential HTTP (synthetic DB + auth)", () => {
  beforeEach(() => {
    process.env["APP_ENV"] = "development";
    process.env["B00106_REVIEWER_ISSUANCE_ENABLED"] = "true";
    forceConflict = false;
    recorded = null;
    updateRows = 1;
    auditRows = 1;
    auditRecorded = null;
    transactionCalls = 0;
    vi.spyOn(db, "transaction").mockImplementation((async (operation: (tx: any) => Promise<unknown>) => {
      transactionCalls += 1;
      const tx = {
        update: () => ({
          set: () => ({
            where: () => ({
              execute: async () => ({ rowCount: updateRows }),
            }),
          }),
        }),
        insert: () => ({
          values: (row: Record<string, unknown>) => ({
            execute: async () => {
              auditRecorded = row;
              return { rowCount: auditRows };
            },
          }),
        }),
      };
      return operation(tx);
    }) as never);
    vi.spyOn(db, "insert").mockImplementation((() => ({
      values: (row: Record<string, unknown>) => {
        recorded = row;
        return {
          onConflictDoNothing: () => ({
            returning: async () => forceConflict ? [] : [{
              id: "33333333-3333-4333-8333-333333333333",
              name: row["name"],
              expiresAt: row["expiresAt"],
            }],
          }),
        };
      },
    })) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env["APP_ENV"];
    delete process.env["B00106_REVIEWER_ISSUANCE_ENABLED"];
  });

  it("refuses generic non-expiring issuance under the reserved B001-06 name", async () => {
    const res = await asOwner(request(await app()).post("/ai/agent-runtime/credentials"))
      .send({ name: B00106_REVIEWER_NAME, scopes: ["model:chat"] });
    expect(res.status).toBe(403);
    expect(recorded).toBeNull();
  });
  it("requires the Owner role, not an admin role", async () => {
    const res = await request(await app()).post(ENDPOINT)
      .set("Host", host).set("Origin", origin).set("x-test-role", "admin").send({});
    expect(res.status).toBe(403);
    expect(recorded).toBeNull();
  });
  it("refuses Owner session with pending mandatory password change", async () => {
    const res = await asOwner(request(await app()).post(ENDPOINT))
      .set("x-test-password-change-required", "true").send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("MUST_CHANGE_PASSWORD");
    expect(recorded).toBeNull();
  });
  it("rejects missing same-origin proof", async () => {
    const res = await request(await app()).post(ENDPOINT)
      .set("Host", host).set("x-test-role", "owner").send({});
    expect(res.status).toBe(403);
    expect(recorded).toBeNull();
  });
  it("fails closed outside DEV", async () => {
    process.env["APP_ENV"] = "production";
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(recorded).toBeNull();
  });
  it("requires an explicit server-owned DEV issuance flag (default OFF)", async () => {
    delete process.env["B00106_REVIEWER_ISSUANCE_ENABLED"];
    const res = await asOwner(request(await app()).post(ENDPOINT))
      .set("x-owner-approval", "true").send({});
    expect(res.status).toBe(403);
    expect(recorded).toBeNull();
  });
  it("rejects non-exact issuance flag values", async () => {
    process.env["B00106_REVIEWER_ISSUANCE_ENABLED"] = "yes";
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(recorded).toBeNull();
  });
  it("issues only model:chat with short expiry when synthetic Owner is verified", async () => {
    const before = Date.now();
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.name).toBe(B00106_REVIEWER_NAME);
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(recorded).toMatchObject({
      name: B00106_REVIEWER_NAME,
      scopes: ["model:chat"],
      isActive: true,
      metadata: {
        purpose: "source-only-review",
        sourceBundleSha256: B00106_REVIEWER_SOURCE_BUNDLE_SHA256,
      },
    });
    const expiry = recorded?.["expiresAt"];
    expect(expiry).toBeInstanceOf(Date);
    expect((expiry as Date).getTime()).toBeGreaterThanOrEqual(before + 9 * 60_000);
    expect((expiry as Date).getTime()).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
  });
  it("rejects re-issuance after a unique-name collision", async () => {
    forceConflict = true;
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(409);
    expect(res.body.token).toBeUndefined();
  });

  it("revokes only the exact reviewer principal and writes an atomic Owner audit", async () => {
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT)).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ revoked: true, id: REVIEWER_ID });
    expect(transactionCalls).toBe(1);
    expect(auditRecorded).toMatchObject({
      module: "b00106_reviewer",
      action: "revoke_reviewer_credential",
      resourceId: REVIEWER_ID,
      resourceType: "ai_agent_service_token",
      actorId: "42",
      actorType: "internal_user",
      status: "success",
      details: {
        purpose: "source-only-review",
        sourceBundleSha256: B00106_REVIEWER_SOURCE_BUNDLE_SHA256,
      },
    });
    expect(JSON.stringify(auditRecorded)).not.toMatch(/tokenHash|apiKey|secret/i);
  });

  it("does not revoke when the Owner audit insert cannot be confirmed", async () => {
    auditRows = 0;
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT)).send({});
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("B001-06 reviewer revocation could not be confirmed.");
    expect(transactionCalls).toBe(1);
  });

  it("returns not found when no active B001-06 reviewer credential matches", async () => {
    updateRows = 0;
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT)).send({});
    expect(res.status).toBe(404);
    expect(auditRecorded).toBeNull();
  });

  it("requires a password-changed Owner session for revocation", async () => {
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT))
      .set("x-test-password-change-required", "true").send({});
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });

  it("keeps reviewer revocation DEV-only", async () => {
    process.env["APP_ENV"] = "production";
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });
});
