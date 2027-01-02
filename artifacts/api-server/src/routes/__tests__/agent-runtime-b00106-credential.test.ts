import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { db } from "@workspace/db";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  B00106_REVIEWER_NAME,
  B00106_REVIEWER_ISSUER_SOURCE,
  B00106_REVIEWER_LEGACY_ISSUER_SOURCE,
  B00106_REVIEWER_LEGACY_SOURCE_COMMIT,
  B00106_REVIEWER_LEGACY_SOURCE_BUNDLE_SHA256,
} from "../agentRuntimeOpenAiPolicy.js";
import {
  B00106_REVIEWER_SOURCE_COMMIT,
  B00106_REVIEWER_SOURCE_BUNDLE_SHA256,
} from "../b00106ReviewerModelBudget.js";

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
const STATUS_ENDPOINT = ENDPOINT + "/status";
const REVIEWER_ID = "33333333-3333-4333-8333-333333333333";
const GENERATION_ID = "44444444-4444-4444-8444-444444444444";
const STALE_GENERATION_ID = "55555555-5555-4555-8555-555555555555";
const REVOKE_ENDPOINT = ENDPOINT + "/" + REVIEWER_ID + "/revoke";
const TEST_CANDIDATE_SHA = "e".repeat(40);
const TEST_SOURCE_BUNDLE_SHA256 = "f".repeat(64);
const host = "dev.cstlogistic.co.id";
const origin = "https://" + host;

type ReviewerRow = {
  id: string;
  name: string;
  scopes: string[];
  isActive: boolean;
  expiresAt: Date | null;
  createdAt: Date;
  metadata: Record<string, unknown>;
  tokenHash?: string;
  requestCountPresent?: boolean;
  requestCountType?: string | null;
  requestCountText?: string | null;
};
let reviewerRows: ReviewerRow[] = [];
let duplicateRetirementRows = 1;
let approvedUpdateRows = 1;
let auditRows = 1;
let auditInsertCalls = 0;
let updatedCredential: Record<string, unknown> | null = null;
let auditRecorded: Record<string, unknown> | null = null;
let transactionCalls = 0;

function legacyRow(overrides: Partial<ReviewerRow> = {}): ReviewerRow {
  const now = Date.now();
  return {
    id: REVIEWER_ID,
    name: B00106_REVIEWER_NAME,
    scopes: ["model:chat"],
    isActive: false,
    expiresAt: new Date(now - 60_000),
    createdAt: new Date(now - 10 * 60_000),
    tokenHash: "legacy-hash",
    metadata: {
      source: B00106_REVIEWER_LEGACY_ISSUER_SOURCE,
      purpose: "source-only-review",
      candidateSha: B00106_REVIEWER_LEGACY_SOURCE_COMMIT,
      sourceBundleSha256: B00106_REVIEWER_LEGACY_SOURCE_BUNDLE_SHA256,
      b00106_generation_finalized: true,
      b00106_finalized_generation_id: "legacy",
    },
    ...overrides,
  };
}

function currentRow(overrides: Partial<ReviewerRow> = {}): ReviewerRow {
  const now = Date.now();
  return legacyRow({
    isActive: true,
    expiresAt: new Date(now + 9 * 60_000),
    createdAt: new Date(now - 60_000),
    tokenHash: "current-hash",
    metadata: {
      source: B00106_REVIEWER_ISSUER_SOURCE,
      purpose: "source-only-review",
      candidateSha: TEST_CANDIDATE_SHA,
      sourceBundleSha256: TEST_SOURCE_BUNDLE_SHA256,
      generationId: GENERATION_ID,
      issuedAt: new Date().toISOString(),
      b00106_model_requests_used: 1,
    },
    ...overrides,
  });
}

function materializeReviewerRow(row: ReviewerRow): ReviewerRow {
  const copy = structuredClone(row);
  const key = "b00106_model_requests_used";
  if (copy.requestCountPresent === undefined) {
    copy.requestCountPresent = Object.prototype.hasOwnProperty.call(copy.metadata, key);
  }
  if (copy.requestCountType === undefined) {
    const value = copy.metadata[key];
    copy.requestCountType = !copy.requestCountPresent
      ? null
      : value === null ? "null" : typeof value;
  }
  if (copy.requestCountText === undefined) {
    const value = copy.metadata[key];
    copy.requestCountText = copy.requestCountPresent && value !== null ? String(value) : null;
  }
  return copy;
}

function queryFor(rows: ReviewerRow[]) {
  const query: any = {
    where: () => query,
    orderBy: () => query,
    for: () => query,
    limit: async (count: number) => rows.slice(0, count).map(materializeReviewerRow),
    then: (resolve: (value: ReviewerRow[]) => unknown, reject: (reason: unknown) => unknown) =>
      Promise.resolve(rows.map(materializeReviewerRow)).then(resolve, reject),
  };
  return query;
}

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

describe("B001-06 Owner reviewer credential lifecycle (synthetic DB + auth)", () => {
  beforeEach(() => {
    process.env["APP_ENV"] = "development";
    process.env["B00106_REVIEWER_CANDIDATE_SHA"] = TEST_CANDIDATE_SHA;
    process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"] = TEST_SOURCE_BUNDLE_SHA256;
    process.env["B00106_REVIEWER_ISSUANCE_ENABLED"] = "true";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = REVIEWER_ID;
    reviewerRows = [legacyRow()];
    duplicateRetirementRows = 1;
    approvedUpdateRows = 1;
    auditRows = 1;
    auditInsertCalls = 0;
    updatedCredential = null;
    auditRecorded = null;
    transactionCalls = 0;

    vi.spyOn(db, "select").mockImplementation((() => ({
      from: () => ({
        where: () => queryFor(reviewerRows),
        orderBy: () => queryFor(reviewerRows),
      }),
    })) as never);

    vi.spyOn(db, "transaction").mockImplementation((async (operation: (tx: any) => Promise<unknown>) => {
      transactionCalls += 1;
      const before = reviewerRows.map((row) => structuredClone(row));
      const tx = {
        execute: async () => ({ rows: [] }),
        select: () => ({
          from: () => ({
            where: () => queryFor(reviewerRows),
          }),
        }),
        update: () => ({
          set: (values: Record<string, unknown>) => ({
            where: () => {
              const isDuplicateRetirement = typeof values["name"] === "string" && values["name"].includes("-superseded-");
              const target = isDuplicateRetirement
                ? reviewerRows.find((row) => row.name === B00106_REVIEWER_NAME)
                : reviewerRows.find((row) => row.id === REVIEWER_ID);
              const affectedRows = isDuplicateRetirement ? duplicateRetirementRows : approvedUpdateRows;
              const applyValues = () => {
                if (!target) return;
                const nextValues = { ...values };
                const metadataExpression = values["metadata"] as { queryChunks?: unknown[] } | undefined;
                if (metadataExpression && Array.isArray(metadataExpression.queryChunks)) {
                  const previousMetadata = target.metadata;
                  nextValues["metadata"] = {
                    ...previousMetadata,
                    b00106_generation_finalized: true,
                    b00106_finalized_generation_id:
                      typeof previousMetadata["generationId"] === "string"
                        ? previousMetadata["generationId"]
                        : "legacy",
                  };
                }
                Object.assign(target, nextValues);
              };
              return {
                returning: async () => {
                  updatedCredential = values;
                  if (affectedRows !== 1 || !target) return [];
                  applyValues();
                  return [{ id: target.id, expiresAt: target.expiresAt }];
                },
                execute: async () => {
                  if (affectedRows === 1 && target) applyValues();
                  return { rowCount: affectedRows };
                },
              };
            },
          }),
        }),
        insert: () => ({
          values: (row: Record<string, unknown>) => ({
            execute: async () => {
              auditInsertCalls += 1;
              auditRecorded = row;
              return { rowCount: auditRows };
            },
          }),
        }),
      };
      try {
        return await operation(tx);
      } catch (error) {
        reviewerRows = before;
        throw error;
      }
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env["APP_ENV"];
    delete process.env["B00106_REVIEWER_CANDIDATE_SHA"];
    delete process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"];
    delete process.env["B00106_REVIEWER_ISSUANCE_ENABLED"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"];
  });

  it("refuses generic non-expiring issuance under the reserved B001-06 name", async () => {
    const res = await asOwner(request(await app()).post("/ai/agent-runtime/credentials"))
      .send({ name: B00106_REVIEWER_NAME, scopes: ["model:chat"] });
    expect(res.status).toBe(403);
    expect(updatedCredential).toBeNull();
  });

  it("refuses generic reissue of an ordinary-name row whose UUID is reviewer-designated", async () => {
    const reservedId = "88888888-8888-4888-8888-888888888888";
    reviewerRows = [legacyRow({
      id: reservedId,
      name: "openclaw-pc-worker-88",
      isActive: false,
    })];
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = REVIEWER_ID + " " + reservedId;
    const update = vi.spyOn(db, "update").mockImplementation((() => {
      throw new Error("UNEXPECTED_GENERIC_REVIEWER_REISSUE");
    }) as never);
    const res = await asOwner(request(await app()).post("/ai/agent-runtime/credentials"))
      .send({ name: "openclaw-pc-worker-88", scopes: ["agent:work"] });
    expect(res.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("binds generic reissue to the exact ordinary name observed before the update", async () => {
    const row = legacyRow({
      id: "99999999-9999-4999-8999-999999999999",
      name: "openclaw-pc-worker-88",
      isActive: false,
    });
    let selectCalls = 0;
    let updatePredicate: unknown;
    vi.spyOn(db, "select").mockImplementation((() => ({
      from: () => ({
        where: () => {
          selectCalls += 1;
          if (selectCalls === 1) return queryFor([row]);
          // Simulate a concurrent rename after the initial name lookup but
          // before the issuer checks active state and attempts its UPDATE.
          row.name = B00106_REVIEWER_NAME;
          return queryFor([]);
        },
      }),
    })) as never);
    vi.spyOn(db, "update").mockImplementation((() => ({
      set: () => ({
        where: (predicate: unknown) => {
          updatePredicate = predicate;
          return { returning: async () => [] };
        },
      }),
    })) as never);

    const res = await asOwner(request(await app()).post("/ai/agent-runtime/credentials"))
      .send({ name: "openclaw-pc-worker-88", scopes: ["agent:work"] });
    expect(res.status).toBe(409);
    expect(row.name).toBe(B00106_REVIEWER_NAME);
    expect(row.isActive).toBe(false);
    const query = new PgDialect().sqlToQuery(updatePredicate as never);
    expect(query.sql).toContain('"id" = $1');
    expect(query.sql).toContain('"name" = $2');
    expect(query.sql).toContain('"is_active" = $3');
    expect(query.params).toContain("openclaw-pc-worker-88");
  });

  it("preserves ordinary worker expiry when reissuing an inactive credential", async () => {
    const expiry = new Date(Date.now() + 3600_000);
    const row = legacyRow({
      id: "99999999-9999-4999-8999-999999999999",
      name: "openclaw-pc-worker-88",
      isActive: false,
      expiresAt: expiry,
    });
    let calls = 0;
    let values: Record<string, unknown> | undefined;
    vi.spyOn(db, "select").mockImplementation((() => ({
      from: () => ({ where: () => queryFor(++calls === 1 ? [row] : []) }),
    })) as never);
    vi.spyOn(db, "update").mockImplementation((() => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => ({ returning: async () => {
          values = patch;
          Object.assign(row, patch);
          return [{ id: row.id, name: row.name }];
        } }),
      }),
    })) as never);
    const res = await asOwner(request(await app()).post("/ai/agent-runtime/credentials"))
      .send({ name: "openclaw-pc-worker-88", scopes: ["agent:work"] });
    expect(res.status).toBe(201);
    expect(values).not.toHaveProperty("expiresAt");
    expect(row.expiresAt).toEqual(expiry);
    expect(row.isActive).toBe(true);
  });

  it("keeps canonical, expired, and superseded reviewer rows out of the generic worker list", async () => {
    const expiredId = "66666666-6666-4666-8666-666666666666";
    const supersededId = "77777777-7777-4777-8777-777777777777";
    reviewerRows = [
      legacyRow(),
      legacyRow({ id: expiredId, name: `${B00106_REVIEWER_NAME}-expired-${expiredId.slice(0, 8)}` }),
      legacyRow({ id: supersededId, name: `${B00106_REVIEWER_NAME}-superseded-${supersededId.slice(0, 8)}` }),
    ];
    const res = await asOwner(request(await app()).get("/ai/agent-runtime/credentials"));
    expect(res.status).toBe(200);
    expect(res.body.credentials).toEqual([]);
  });

  it("refuses generic worker revocation for canonical and archived reviewer identities", async () => {
    const expiredId = "66666666-6666-4666-8666-666666666666";
    const supersededId = "77777777-7777-4777-8777-777777777777";
    const update = vi.spyOn(db, "update").mockImplementation((() => {
      throw new Error("UNEXPECTED_GENERIC_REVIEWER_REVOKE");
    }) as never);
    const targets = [
      legacyRow(),
      legacyRow({ id: expiredId, name: `${B00106_REVIEWER_NAME}-expired-${expiredId.slice(0, 8)}` }),
      legacyRow({ id: supersededId, name: `${B00106_REVIEWER_NAME}-superseded-${supersededId.slice(0, 8)}` }),
    ];
    for (const target of targets) {
      reviewerRows = [target];
      const res = await asOwner(request(await app()).post(`/ai/agent-runtime/credentials/${target.id}/revoke`)).send({});
      expect(res.status).toBe(404);
    }
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses generic worker revocation for a UUID in an ambiguous reviewer allowlist", async () => {
    const otherId = "88888888-8888-4888-8888-888888888888";
    reviewerRows = [legacyRow({ id: otherId, name: "openclaw-pc-worker-88" })];
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = REVIEWER_ID + "," + otherId;
    const update = vi.spyOn(db, "update").mockImplementation((() => {
      throw new Error("UNEXPECTED_GENERIC_REVIEWER_REVOKE");
    }) as never);
    const res = await asOwner(request(await app()).post(`/ai/agent-runtime/credentials/${otherId}/revoke`)).send({});
    expect(res.status).toBe(404);
    expect(update).not.toHaveBeenCalled();
  });

  it("requires the Owner role, not an admin role", async () => {
    const res = await request(await app()).post(ENDPOINT)
      .set("Host", host).set("Origin", origin).set("x-test-role", "admin").send({});
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });

  it("refuses Owner session with pending mandatory password change", async () => {
    const res = await asOwner(request(await app()).post(ENDPOINT))
      .set("x-test-password-change-required", "true").send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("MUST_CHANGE_PASSWORD");
    expect(transactionCalls).toBe(0);
  });

  it("rejects missing same-origin proof", async () => {
    const res = await request(await app()).post(ENDPOINT)
      .set("Host", host).set("x-test-role", "owner").send({});
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });

  it("rejects a non-DEV host even when the Owner session is valid", async () => {
    const res = await request(await app()).post(ENDPOINT)
      .set("Host", "cstlogistic.co.id").set("Origin", "https://cstlogistic.co.id")
      .set("x-test-role", "owner").send({});
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });

  it("fails closed outside DEV", async () => {
    process.env["APP_ENV"] = "production";
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });

  it("requires an explicit server-owned DEV issuance flag (default OFF)", async () => {
    delete process.env["B00106_REVIEWER_ISSUANCE_ENABLED"];
    const res = await asOwner(request(await app()).post(ENDPOINT))
      .set("x-owner-approval", "true").send({});
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });

  it("rejects non-exact issuance flag values", async () => {
    process.env["B00106_REVIEWER_ISSUANCE_ENABLED"] = "yes";
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });

  it("rotates an expired legacy credential in place and returns only the new secret once", async () => {
    const beforeHash = reviewerRows[0].tokenHash;
    const beforeId = reviewerRows[0].id;
    const before = Date.now();
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store, private");
    expect(res.body.id).toBe(beforeId);
    expect(res.body.name).toBe(B00106_REVIEWER_NAME);
    expect(res.body.generationId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(updatedCredential).toMatchObject({
      name: B00106_REVIEWER_NAME,
      scopes: ["model:chat"],
      isActive: true,
      metadata: {
        source: B00106_REVIEWER_ISSUER_SOURCE,
        purpose: "source-only-review",
        candidateSha: TEST_CANDIDATE_SHA,
        sourceBundleSha256: TEST_SOURCE_BUNDLE_SHA256,
        b00106_model_requests_used: 0,
      },
    });
    expect(updatedCredential?.["tokenHash"]).not.toBe(beforeHash);
    expect(reviewerRows[0].id).toBe(beforeId);
    expect(reviewerRows[0].tokenHash).not.toBe(beforeHash);
    expect(reviewerRows[0].metadata["generationId"]).toBe(res.body.generationId);
    const expiry = updatedCredential?.["expiresAt"];
    expect(expiry).toBeInstanceOf(Date);
    expect((expiry as Date).getTime()).toBeGreaterThanOrEqual(before + 9 * 60_000);
    expect((expiry as Date).getTime()).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    expect(auditRecorded).toMatchObject({
      action: "rotate_reviewer_credential",
      resourceId: beforeId,
      actorId: "42",
      details: {
        previousServiceId: beforeId,
        previousGenerationId: null,
        generationId: res.body.generationId,
        leaseMinutes: 10,
        maxModelRequests: 4,
      },
    });
    expect(JSON.stringify(auditRecorded)).not.toMatch(/tokenHash|apiKey|secret/i);
  });

  it("retires an expired duplicate identity and rotates only the allowlisted UUID", async () => {
    const duplicateId = "66666666-6666-4666-8666-666666666666";
    reviewerRows = [
      legacyRow({
        name: `${B00106_REVIEWER_NAME}-expired-${REVIEWER_ID.slice(0, 8)}`,
        isActive: false,
      }),
      currentRow({
        id: duplicateId,
        createdAt: new Date(Date.now() - 10 * 60_000),
        expiresAt: new Date(Date.now() - 60_000),
      }),
    ];
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(201);
    expect(res.body.id).toBe(REVIEWER_ID);
    expect(reviewerRows[0].id).toBe(REVIEWER_ID);
    expect(reviewerRows[0].name).toBe(B00106_REVIEWER_NAME);
    expect(reviewerRows[1].id).toBe(duplicateId);
    expect(reviewerRows[1].name).toBe(`${B00106_REVIEWER_NAME}-superseded-${duplicateId.slice(0, 8)}`);
    expect(reviewerRows[1].isActive).toBe(false);
  });

  it("rolls back duplicate retirement when the approved-row rotation loses its race", async () => {
    const duplicateId = "66666666-6666-4666-8666-666666666666";
    reviewerRows = [
      legacyRow({
        name: `${B00106_REVIEWER_NAME}-expired-${REVIEWER_ID.slice(0, 8)}`,
        isActive: false,
      }),
      currentRow({
        id: duplicateId,
        createdAt: new Date(Date.now() - 10 * 60_000),
        expiresAt: new Date(Date.now() - 60_000),
      }),
    ];
    const before = reviewerRows.map((row) => structuredClone(row));
    approvedUpdateRows = 0;
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(409);
    expect(reviewerRows).toEqual(before);
    expect(reviewerRows[1].name).toBe(B00106_REVIEWER_NAME);
    expect(reviewerRows[1].isActive).toBe(true);
  });

  it("rotates a revoked generation without changing the already-approved service UUID", async () => {
    const oldExpiry = new Date(Date.now() - 60_000);
    const revokedRow = currentRow({
      isActive: false,
      createdAt: new Date(oldExpiry.getTime() - 9 * 60_000),
      expiresAt: oldExpiry,
    });
    revokedRow.metadata["b00106_generation_finalized"] = true;
    revokedRow.metadata["b00106_finalized_generation_id"] = GENERATION_ID;
    reviewerRows = [revokedRow];
    const previousHash = reviewerRows[0].tokenHash;
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(201);
    expect(res.body.id).toBe(REVIEWER_ID);
    expect(res.body.generationId).not.toBe(GENERATION_ID);
    expect(reviewerRows[0].tokenHash).not.toBe(previousHash);
    expect(reviewerRows[0].metadata["generationId"]).toBe(res.body.generationId);
    expect(auditRecorded).toMatchObject({
      action: "rotate_reviewer_credential",
      resourceId: REVIEWER_ID,
      details: {
        previousServiceId: REVIEWER_ID,
        previousGenerationId: GENERATION_ID,
        generationId: res.body.generationId,
      },
    });
  });

  it("rolls back token rotation if the Owner audit cannot be confirmed", async () => {
    const previousHash = reviewerRows[0].tokenHash;
    auditRows = 0;
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(503);
    expect(res.body.token).toBeUndefined();
    expect(reviewerRows[0].tokenHash).toBe(previousHash);
    expect(reviewerRows[0].metadata["source"]).toBe(B00106_REVIEWER_LEGACY_ISSUER_SOURCE);
  });

  it("blocks duplicate issuance while the current reviewer lease is active", async () => {
    reviewerRows = [currentRow()];
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(409);
    expect(res.body.token).toBeUndefined();
    expect(updatedCredential).toBeNull();
    expect(auditRecorded).toBeNull();
  });

  it("refuses issuance when the Owner-approved service allowlist is ambiguous", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = REVIEWER_ID + ", " + STALE_GENERATION_ID;
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(409);
    expect(res.body.token).toBeUndefined();
    expect(transactionCalls).toBe(0);
  });

  it("fails closed if the Owner-approved principal is not provisioned", async () => {
    reviewerRows = [];
    const res = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/not provisioned/i);
    expect(res.body.token).toBeUndefined();
  });

  it("does not return token hashes or secrets from the status endpoint", async () => {
    const res = await asOwner(request(await app()).get(STATUS_ENDPOINT));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      state: "expired",
      id: REVIEWER_ID,
      name: B00106_REVIEWER_NAME,
      canReissue: true,
      canRevoke: false,
      maxRequests: 4,
      leaseMinutes: 10,
    });
    expect(res.body.token).toBeUndefined();
    expect(res.body.tokenHash).toBeUndefined();
  });

  it("keeps expired unfinalized generations expired and non-reissuable when the target is stale", async () => {
    const now = Date.now();
    const prior = currentRow();
    reviewerRows = [currentRow({
      isActive: true,
      createdAt: new Date(now - 120_000),
      expiresAt: new Date(now - 60_000),
      metadata: { ...prior.metadata, candidateSha: "d".repeat(40) },
    })];

    const status = await asOwner(request(await app()).get(STATUS_ENDPOINT));
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      state: "expired",
      canReissue: false,
      canRevoke: true,
    });
  });

  it("does not label a generation stale when the current target manifest is unavailable", async () => {
    const previousSha = process.env["B00106_REVIEWER_CANDIDATE_SHA"];
    const previousBundle = process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"];
    delete process.env["B00106_REVIEWER_CANDIDATE_SHA"];
    delete process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"];
    try {
      const now = Date.now();
      const prior = currentRow();
      reviewerRows = [currentRow({
        isActive: false,
        createdAt: new Date(now - 120_000),
        expiresAt: new Date(now - 60_000),
        metadata: {
          ...prior.metadata,
          candidateSha: "d".repeat(40),
          b00106_generation_finalized: true,
          b00106_finalized_generation_id: GENERATION_ID,
        },
      })];

      const status = await asOwner(request(await app()).get(STATUS_ENDPOINT));
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({
        state: "target_unavailable",
        canReissue: false,
        canRevoke: false,
      });
    } finally {
      if (previousSha === undefined) delete process.env["B00106_REVIEWER_CANDIDATE_SHA"];
      else process.env["B00106_REVIEWER_CANDIDATE_SHA"] = previousSha;
      if (previousBundle === undefined) delete process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"];
      else process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"] = previousBundle;
    }
  });

  it("reports a finalized stale target as reissuable and the issuer accepts the same eligibility", async () => {
    const now = Date.now();
    const prior = currentRow();
    reviewerRows = [currentRow({
      isActive: false,
      createdAt: new Date(now - 120_000),
      expiresAt: new Date(now - 60_000),
      metadata: {
        ...prior.metadata,
        candidateSha: "d".repeat(40),
        b00106_generation_finalized: true,
        b00106_finalized_generation_id: GENERATION_ID,
      },
    })];

    const status = await asOwner(request(await app()).get(STATUS_ENDPOINT));
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      state: "stale",
      canReissue: true,
      canRevoke: false,
      generationId: GENERATION_ID,
    });

    const issued = await asOwner(request(await app()).post(ENDPOINT)).send({});
    expect(issued.status).toBe(201);
    expect(issued.body.id).toBe(REVIEWER_ID);
    expect(issued.body.generationId).not.toBe(GENERATION_ID);
    expect(updatedCredential?.["metadata"]).toMatchObject({
      candidateSha: TEST_CANDIDATE_SHA,
      sourceBundleSha256: TEST_SOURCE_BUNDLE_SHA256,
    });
  });

  it("rejects status requests with a noncanonical DEV host or foreign origin", async () => {
    const wrongHost = await request(await app()).get(STATUS_ENDPOINT)
      .set("Host", host + ":443").set("Origin", origin).set("x-test-role", "owner");
    expect(wrongHost.status).toBe(403);
    const foreignOrigin = await request(await app()).get(STATUS_ENDPOINT)
      .set("Host", host).set("Origin", "https://cstlogistic.co.id").set("x-test-role", "owner");
    expect(foreignOrigin.status).toBe(403);
  });

  it("allows a same-origin browser status GET without an Origin header", async () => {
    const res = await request(await app()).get(STATUS_ENDPOINT)
      .set("Host", host).set("sec-fetch-site", "same-origin").set("x-test-role", "owner");
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(REVIEWER_ID);
  });

  it("reads the archived row only when its UUID matches the Owner-approved allowlist", async () => {
    reviewerRows = [legacyRow({
      name: `${B00106_REVIEWER_NAME}-expired-${REVIEWER_ID.slice(0, 8)}`,
      isActive: false,
    })];
    const res = await asOwner(request(await app()).get(STATUS_ENDPOINT));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      state: "expired",
      id: REVIEWER_ID,
      name: B00106_REVIEWER_NAME,
      canReissue: true,
      canRevoke: false,
    });
    expect(res.body.tokenHash).toBeUndefined();
  });

  it("marks an active archived approved row invalid instead of advertising it as usable", async () => {
    reviewerRows = [legacyRow({
      name: `${B00106_REVIEWER_NAME}-expired-${REVIEWER_ID.slice(0, 8)}`,
      isActive: true,
      expiresAt: new Date(Date.now() + 9 * 60_000),
    })];
    const res = await asOwner(request(await app()).get(STATUS_ENDPOINT));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      state: "invalid",
      id: REVIEWER_ID,
      canReissue: false,
      canRevoke: false,
    });
  });

  it("reports a missing reserved principal without inventing a new allowlist identity", async () => {
    reviewerRows = [];
    const res = await asOwner(request(await app()).get(STATUS_ENDPOINT));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      state: "approved_principal_not_provisioned",
      canReissue: false,
      canRevoke: false,
    });
  });

  it("revokes only the current generation and writes an atomic Owner audit", async () => {
    reviewerRows = [currentRow()];
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT))
      .send({ generationId: GENERATION_ID });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ revoked: true, id: REVIEWER_ID, generationId: GENERATION_ID });
    expect(transactionCalls).toBe(1);
    expect(reviewerRows[0].isActive).toBe(false);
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
        sourceBundleSha256: TEST_SOURCE_BUNDLE_SHA256,
        generationId: GENERATION_ID,
      },
    });
    expect(JSON.stringify(auditRecorded)).not.toMatch(/tokenHash|apiKey|secret/i);
  });

  it("finalizes an exhausted four-request generation and is idempotent", async () => {
    const exhausted = currentRow();
    exhausted.isActive = false;
    exhausted.metadata["b00106_model_requests_used"] = 4;
    reviewerRows = [exhausted];
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT))
      .send({ generationId: GENERATION_ID });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ revoked: true, id: REVIEWER_ID, generationId: GENERATION_ID });
    expect(reviewerRows[0].isActive).toBe(false);
    expect(reviewerRows[0].metadata).toMatchObject({
      b00106_generation_finalized: true,
      b00106_finalized_generation_id: GENERATION_ID,
    });
    expect(auditRecorded).toMatchObject({
      action: "finalize_exhausted_reviewer_generation",
      resourceId: REVIEWER_ID,
      details: { generationId: GENERATION_ID, wasActive: false, requestCount: 4 },
    });
    const firstAudit = structuredClone(auditRecorded);
    const repeated = await asOwner(request(await app()).post(REVOKE_ENDPOINT))
      .send({ generationId: GENERATION_ID });
    expect(repeated.status).toBe(200);
    expect(auditRecorded).toEqual(firstAudit);
    const status = await asOwner(request(await app()).get(STATUS_ENDPOINT));
    expect(status.body).toMatchObject({ state: "exhausted", canRevoke: false });
  });

  it("does not revoke a replacement when a stale page submits the previous generation", async () => {
    reviewerRows = [currentRow()];
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT))
      .send({ generationId: STALE_GENERATION_ID });
    expect(res.status).toBe(404);
    expect(reviewerRows[0].isActive).toBe(true);
    expect(auditRecorded).toBeNull();
  });

  it("rolls back revocation if the Owner audit cannot be confirmed", async () => {
    reviewerRows = [currentRow()];
    auditRows = 0;
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT))
      .send({ generationId: GENERATION_ID });
    expect(res.status).toBe(503);
    expect(reviewerRows[0].isActive).toBe(true);
    expect(transactionCalls).toBe(1);
  });

  it("requires the generation field for revocation", async () => {
    reviewerRows = [currentRow()];
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT)).send({});
    expect(res.status).toBe(400);
    expect(transactionCalls).toBe(0);
  });

  it("requires a password-changed Owner session for revocation", async () => {
    reviewerRows = [currentRow()];
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT))
      .set("x-test-password-change-required", "true")
      .send({ generationId: GENERATION_ID });
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });

  it("keeps reviewer revocation DEV-only", async () => {
    process.env["APP_ENV"] = "production";
    reviewerRows = [currentRow()];
    const res = await asOwner(request(await app()).post(REVOKE_ENDPOINT))
      .send({ generationId: GENERATION_ID });
    expect(res.status).toBe(403);
    expect(transactionCalls).toBe(0);
  });
});
