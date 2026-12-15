import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  B00106_REVIEWER_MAX_MODEL_REQUESTS,
  B00106_REVIEWER_COUNTER_KEY,
  consumeB00106ReviewerModelRequest,
} from "../b00106ReviewerModelBudget.js";
import { getB00106ReviewerTargetManifest } from "../agentRuntimeOpenAiPolicy.js";
import {
  B00106_REVIEWER_ISSUER_SOURCE,
} from "../agentRuntimeOpenAiPolicy.js";

const ID = "11111111-1111-4111-8111-111111111111";
const TOKEN_HASH = "a".repeat(64);
const TEST_CANDIDATE_SHA = "e".repeat(40);
const TEST_SOURCE_BUNDLE_SHA256 = "f".repeat(64);
const dialect = new PgDialect();
const originalAppEnv = process.env["APP_ENV"];

function stubTransaction(lockedRows: Array<{ id: string }>, updatedRows: Array<{ id: string }> = lockedRows) {
  const seen: {
    lockPredicate?: unknown;
    updatePredicate?: unknown;
    values?: Record<string, unknown>;
    lockCalls: number;
    updateCalls: number;
    lockForUpdate: boolean;
  } = { updateCalls: 0, lockCalls: 0, lockForUpdate: false };
  const transaction = vi.spyOn(db, "transaction").mockImplementation((async (operation: (tx: any) => Promise<unknown>) => {
    const tx = {
      select: () => ({
        from: () => ({
          where: (predicate: unknown) => {
            seen.lockPredicate = predicate;
            return {
              for: (mode: string) => {
                seen.lockForUpdate = mode === "update";
                return {
                  limit: async () => {
                    seen.lockCalls += 1;
                    return lockedRows;
                  },
                };
              },
            };
          },
        }),
      }),
      update: () => {
        seen.updateCalls += 1;
        return {
          set: (values: Record<string, unknown>) => {
            seen.values = values;
            return {
              where: (predicate: unknown) => {
                seen.updatePredicate = predicate;
                return {
                  returning: async () => updatedRows,
                };
              },
            };
          },
        };
      },
    };
    return operation(tx);
  }) as never);
  return { seen, transaction };
}

describe("B001-06 atomic model-request budget (synthetic DB, source only)", () => {
  beforeEach(() => {
    process.env["APP_ENV"] = "development";
    process.env["B00106_REVIEWER_CANDIDATE_SHA"] = TEST_CANDIDATE_SHA;
    process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"] = TEST_SOURCE_BUNDLE_SHA256;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (originalAppEnv === undefined) delete process.env["APP_ENV"];
    else process.env["APP_ENV"] = originalAppEnv;
    delete process.env["B00106_REVIEWER_CANDIDATE_SHA"];
    delete process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"];
  });

  it("rejects invalid environment, service ID, or authenticated token hash without a transaction", async () => {
    const { transaction } = stubTransaction([{ id: ID }]);
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, db)).toBe(true);
    transaction.mockClear();
    expect(await consumeB00106ReviewerModelRequest("not-a-uuid", TOKEN_HASH)).toBe(false);
    expect(await consumeB00106ReviewerModelRequest(null, TOKEN_HASH)).toBe(false);
    expect(await consumeB00106ReviewerModelRequest(ID, "not-a-hash")).toBe(false);
    process.env["APP_ENV"] = "production";
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH)).toBe(false);
    expect(transaction).toHaveBeenCalledTimes(0);
  });

  it("propagates transaction failures without granting credit", async () => {
    const failure = new Error("synthetic transaction failure");
    const tx = vi.spyOn(db, "transaction").mockRejectedValueOnce(failure);
    await expect(consumeB00106ReviewerModelRequest(ID, TOKEN_HASH)).rejects.toBe(failure);
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it("rejects an update returning a different service", async () => {
    const { transaction } = stubTransaction([{ id: ID }], [{ id: "22222222-2222-4222-8222-222222222222" }]);
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH)).toBe(false);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("locks and debits only the exact token hash that authenticated the request", async () => {
    const { seen, transaction } = stubTransaction([{ id: ID }]);
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH)).toBe(true);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(seen.updateCalls).toBe(1);
    expect(seen.lockCalls).toBe(1);
    const lock = dialect.sqlToQuery(seen.lockPredicate as never);
    const update = dialect.sqlToQuery(seen.updatePredicate as never);
    expect(seen.lockForUpdate).toBe(true);
    expect(lock.sql).toContain('"token_hash"');
    expect(update.sql).toContain('"token_hash"');
    expect(lock.params).toContain(TOKEN_HASH);
    expect(update.params).toContain(TOKEN_HASH);
  });

  it("does not debit or reach a provider when the old token hash no longer matches", async () => {
    const { seen } = stubTransaction([]);
    expect(await consumeB00106ReviewerModelRequest(ID, "b".repeat(64))).toBe(false);
    expect(seen.updateCalls).toBe(0);
    expect(seen.values).toBeUndefined();
    expect(seen.updatePredicate).toBeUndefined();
  });

  it("fails closed when the row is inactive, expired, or its request budget is exhausted", async () => {
    const { seen } = stubTransaction([{ id: ID }], []);
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH)).toBe(false);
    expect(seen.updateCalls).toBe(1);
    const where = dialect.sqlToQuery(seen.updatePredicate as never);
    expect(where.sql).toContain("clock_timestamp()");
    expect(where.sql).toContain("expires_at");
  });

  it("renders an exact lock and atomic update with SHA, source, scope, lease and max budget", async () => {
    const { seen } = stubTransaction([{ id: ID }]);
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH)).toBe(true);
    const where = dialect.sqlToQuery(seen.updatePredicate as never);
    expect(seen.lockForUpdate).toBe(true);
    expect(where.sql).toContain("is_active");
    expect(where.sql).toContain("token_hash");
    expect(where.sql).toContain("expires_at");
    expect(where.sql).toContain("created_at");
    expect(where.sql).toContain("clock_timestamp()");
    expect(where.sql).toContain("make_interval");
    expect(where.sql).toContain("generationId");
    expect(where.params).toContain(B00106_REVIEWER_ISSUER_SOURCE);
    expect(where.params).not.toContain("owner-b00106-one-time-issuance");
    expect(where.sql).toContain("ARRAY['model:chat']::text[]");
    expect(where.sql).toContain("CASE");
    expect(where.sql).toContain("jsonb_typeof");
    expect(where.params).toContain("b00106_model_requests_used");
    expect(where.sql).toContain("candidateSha");
    expect(where.sql).toContain("sourceBundleSha256");
    expect(where.sql).toContain("BETWEEN 0 AND");
    expect(where.sql).toContain("^(0|1|2|3)");
    expect(where.sql).toContain("0+)?$");
    const targetManifest = getB00106ReviewerTargetManifest();
    expect(targetManifest).toEqual({
      candidateSha: TEST_CANDIDATE_SHA,
      sourceBundleSha256: TEST_SOURCE_BUNDLE_SHA256,
    });
    expect(where.params).toContain(TEST_CANDIDATE_SHA);
    expect(where.params).toContain(TEST_SOURCE_BUNDLE_SHA256);
    expect(where.params).toContain(B00106_REVIEWER_MAX_MODEL_REQUESTS - 1);

    const values = seen.values!;
    const credit = dialect.sqlToQuery(values["metadata"] as never).sql;
    const active = dialect.sqlToQuery(values["isActive"] as never).sql;
    expect(credit).toContain("jsonb_set");
    expect(credit).toContain("to_jsonb");
    expect(active).toContain("<");
  });

  it("allows model debit only for modern generations with an explicit counter", async () => {
    const { seen } = stubTransaction([{ id: ID }]);
    await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH);
    const where = dialect.sqlToQuery(seen.updatePredicate as never);
    expect(where.sql).toContain("generationId");
    expect(where.params).toContain(B00106_REVIEWER_COUNTER_KEY);
    expect(where.params).toContain(B00106_REVIEWER_ISSUER_SOURCE);
  });
});
