import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { db } from "@workspace/db";
import { B00106_REVIEWER_NAME } from "../agentRuntimeOpenAiPolicy.js";

vi.mock("../../middleware/internalAuth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../middleware/internalAuth.js")>();
  return {
    ...actual,
    requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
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
const host = "dev.cstlogistic.co.id";
const origin = "https://" + host;
let recorded: Record<string, unknown> | null = null;
let forceConflict = false;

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

describe("B001-06 single-use scoped reviewer credential HTTP (synthetic DB + auth)", () => {
  beforeEach(() => {
    process.env["APP_ENV"] = "development";
    forceConflict = false;
    recorded = null;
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
      metadata: { purpose: "source-only-review" },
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
});
