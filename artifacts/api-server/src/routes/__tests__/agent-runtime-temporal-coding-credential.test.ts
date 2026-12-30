import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { db } from "@workspace/db";

vi.mock("../../middleware/internalAuth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../middleware/internalAuth.js")>();
  return {
    ...actual,
    requireAuth: (req: any, _res: unknown, next: () => void) => {
      req.internalUser = {
        id: 42,
        role: req.headers["x-test-role"] ?? "guest",
        status: "active",
        accountType: "internal",
        mustChangePassword: false,
      };
      next();
    },
    requireInternalRole: (...roles: string[]) =>
      (req: any, res: any, next: () => void) =>
        roles.includes(req.internalUser?.role)
          ? next()
          : res.status(403).json({ error: "TEST_ROLE_DENIED" }),
  };
});

vi.mock("../../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const HOST = "dev.cstlogistic.co.id";
const ORIGIN = "https://" + HOST;
const TOKEN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

async function createApp() {
  const { default: router } = await import("../agent-runtime.js");
  const app = express();
  app.use(express.json());
  app.use(router);
  return app;
}

function owner(req: request.Test) {
  return req.set("Host", HOST).set("Origin", ORIGIN).set("x-test-role", "owner");
}

describe("DEV Temporal coding service credential issuance", () => {
  let inserted: Record<string, unknown> | null;

  beforeEach(() => {
    process.env["APP_ENV"] = "development";
    inserted = null;
    vi.spyOn(db, "select").mockImplementation((() => ({
      from: () => ({
        where: () => ({ limit: async () => [] }),
        orderBy: async () => [],
      }),
    })) as never);
    vi.spyOn(db, "insert").mockImplementation((() => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          inserted = values;
          return [{ id: TOKEN_ID, name: values["name"], expiresAt: values["expiresAt"] ?? null }];
        },
      }),
    })) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env["APP_ENV"];
  });

  it("issues one DEV-only coding scope to Owner, stores only its hash, and expires within 24 hours", async () => {
    const app = await createApp();
    const before = Date.now();
    const response = await owner(request(app).post("/ai/agent-runtime/credentials"))
      .send({ name: "ai-core-temporal-coding-dev", scopes: ["coding:orchestrate"] });

    expect(response.status).toBe(201);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.body).toMatchObject({ id: TOKEN_ID, name: "ai-core-temporal-coding-dev" });
    expect(typeof response.body.token).toBe("string");
    expect(response.body.token.length).toBeGreaterThan(40);
    expect(inserted).toMatchObject({
      name: "ai-core-temporal-coding-dev",
      scopes: ["coding:orchestrate"],
      metadata: {
        source: "workspace-admin",
        environment: "DEV",
        purpose: "temporal-coding-orchestrator",
      },
    });
    expect(inserted?.["tokenHash"]).toMatch(/^[a-f0-9]{64}$/);
    expect(inserted?.["tokenHash"]).not.toBe(response.body.token);
    expect(inserted).not.toHaveProperty("token");
    const expiresAt = inserted?.["expiresAt"];
    expect(expiresAt).toBeInstanceOf(Date);
    expect((expiresAt as Date).getTime()).toBeGreaterThan(before + 23 * 60 * 60 * 1000);
    expect((expiresAt as Date).getTime()).toBeLessThanOrEqual(before + 24 * 60 * 60 * 1000 + 1000);
  });

  it("rejects coding scope on any other worker identity", async () => {
    const response = await owner(request(await createApp()).post("/ai/agent-runtime/credentials"))
      .send({ name: "openclaw-pc-worker-dev", scopes: ["coding:orchestrate"] });
    expect(response.status).toBe(400);
    expect(inserted).toBeNull();
  });

  it("rejects mixed scopes on the dedicated Temporal coding identity", async () => {
    const response = await owner(request(await createApp()).post("/ai/agent-runtime/credentials"))
      .send({ name: "ai-core-temporal-coding-dev", scopes: ["coding:orchestrate", "agent:work"] });
    expect(response.status).toBe(400);
    expect(inserted).toBeNull();
  });

  it("requires Owner rather than Admin for the coding orchestration scope", async () => {
    const response = await request(await createApp())
      .post("/ai/agent-runtime/credentials")
      .set("Host", HOST).set("Origin", ORIGIN).set("x-test-role", "admin")
      .send({ name: "ai-core-temporal-coding-dev", scopes: ["coding:orchestrate"] });
    expect(response.status).toBe(403);
    expect(inserted).toBeNull();
  });

  it("refuses coding credential issuance outside DEV", async () => {
    process.env["APP_ENV"] = "production";
    const response = await owner(request(await createApp()).post("/ai/agent-runtime/credentials"))
      .send({ name: "ai-core-temporal-coding-dev", scopes: ["coding:orchestrate"] });
    expect(response.status).toBe(403);
    expect(inserted).toBeNull();
  });

  it("includes the dedicated DEV identity and expiry in the existing credentials list", async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    vi.spyOn(db, "select").mockImplementation((() => ({
      from: () => ({
        orderBy: async () => [{
          id: TOKEN_ID,
          name: "ai-core-temporal-coding-dev",
          scopes: ["coding:orchestrate"],
          isActive: true,
          expiresAt,
          createdAt: new Date(),
          lastUsedAt: null,
        }],
      }),
    })) as never);

    const response = await owner(request(await createApp()).get("/ai/agent-runtime/credentials"));
    expect(response.status).toBe(200);
    expect(response.body.credentials).toHaveLength(1);
    expect(response.body.credentials[0]).toMatchObject({
      id: TOKEN_ID,
      name: "ai-core-temporal-coding-dev",
      scopes: ["coding:orchestrate"],
      isActive: true,
      expiresAt: expiresAt.toISOString(),
    });
  });

  it("allows the existing revoke route to revoke only the dedicated DEV credential by ID", async () => {
    const select = vi.spyOn(db, "select").mockImplementation((() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{
            id: TOKEN_ID,
            name: "ai-core-temporal-coding-dev",
          }],
        }),
      }),
    })) as never);
    const update = vi.spyOn(db, "update").mockImplementation((() => ({
      set: () => ({
        where: () => ({
          returning: async () => [{ id: TOKEN_ID, name: "ai-core-temporal-coding-dev" }],
        }),
      }),
    })) as never);

    const response = await owner(request(await createApp()).post(
      "/ai/agent-runtime/credentials/" + TOKEN_ID + "/revoke",
    )).send({});

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ revoked: true, id: TOKEN_ID });
    expect(select).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });
});
