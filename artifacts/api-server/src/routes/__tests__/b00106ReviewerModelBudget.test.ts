import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  B00106_REVIEWER_MAX_MODEL_REQUESTS,
  B00106_REVIEWER_SOURCE_COMMIT,
  B00106_REVIEWER_SOURCE_BUNDLE_SHA256,
  consumeB00106ReviewerModelRequest,
} from "../b00106ReviewerModelBudget.js";
import { B00106_REVIEWER_LEGACY_ISSUER_SOURCE } from "../agentRuntimeOpenAiPolicy.js";

const ID = "11111111-1111-4111-8111-111111111111";
const dialect = new PgDialect();

function stubUpdate(rows: Array<{ id: string }>, throwOnReturning = false) {
  const seen: { values?: Record<string, unknown>; predicate?: unknown } = {};
  const update = vi.spyOn(db, "update").mockImplementation((() => ({
    set: (values: Record<string, unknown>) => {
      seen.values = values;
      return {
        where: (predicate: unknown) => {
          seen.predicate = predicate;
          return {
            returning: async () => {
              if (throwOnReturning) throw new Error("DB_UNAVAILABLE");
              return rows;
            },
          };
        },
      };
    },
  })) as never);
  return { seen, update };
}

describe("B001-06 atomic model-request budget (synthetic DB, source only)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rejects an invalid service identifier without a database write", async () => {
    const { update } = stubUpdate([{ id: ID }]);
    expect(await consumeB00106ReviewerModelRequest("not-a-uuid")).toBe(false);
    expect(await consumeB00106ReviewerModelRequest(null)).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("accepts only an exact returned service id and uses one UPDATE", async () => {
    const { seen, update } = stubUpdate([{ id: ID }]);
    expect(await consumeB00106ReviewerModelRequest(ID)).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    expect(seen.predicate).toBeTruthy();
    expect(seen.values).toBeTruthy();
  });

  it("fails closed when row is inactive, expired or request budget exhausted", async () => {
    const { update } = stubUpdate([]);
    expect(await consumeB00106ReviewerModelRequest(ID)).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("never masks a database failure as an approved credit", async () => {
    stubUpdate([], true);
    await expect(consumeB00106ReviewerModelRequest(ID)).rejects.toThrow("DB_UNAVAILABLE");
  });

  it("renders atomic SQL with expiry, exact scope, pinned SHA and max budget", async () => {
    const { seen } = stubUpdate([{ id: ID }]);
    await consumeB00106ReviewerModelRequest(ID);
    const where = dialect.sqlToQuery(seen.predicate as never);
    const whereSql = where.sql;
    expect(whereSql).toContain("is_active");
    expect(whereSql).toContain("expires_at");
    expect(whereSql).toContain("created_at");
    expect(whereSql).toContain("clock_timestamp()");
    expect(whereSql).toContain("make_interval");
    expect(whereSql).toContain("generationId");
    expect(where.params).toContain(B00106_REVIEWER_LEGACY_ISSUER_SOURCE);
    expect(whereSql).toContain("ARRAY['model:chat']::text[]");
    expect(whereSql).toContain("CASE");
    expect(whereSql).toContain("jsonb_typeof");
    expect(where.params).toContain("b00106_model_requests_used");
    expect(whereSql).toContain("candidateSha");
    expect(whereSql).toContain("sourceBundleSha256");
    expect(whereSql).toContain("BETWEEN 0 AND");
    expect(whereSql).toContain("~");
    expect(whereSql).toContain("^(0|1|2|3)$");
    expect(where.params).toContain(B00106_REVIEWER_SOURCE_COMMIT);
    expect(where.params).toContain(B00106_REVIEWER_SOURCE_BUNDLE_SHA256);
    expect(where.params).toContain(B00106_REVIEWER_MAX_MODEL_REQUESTS - 1);

    const values = seen.values!;
    const credit = dialect.sqlToQuery(values["metadata"] as never).sql;
    const active = dialect.sqlToQuery(values["isActive"] as never).sql;
    expect(credit).toContain("jsonb_set");
    expect(credit).toContain("to_jsonb");
    expect(active).toContain("<");
  });
});
