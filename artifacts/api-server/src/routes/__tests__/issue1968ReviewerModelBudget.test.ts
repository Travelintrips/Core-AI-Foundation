import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  ISSUE1968_REVIEW_TARGET_SHA,
  ISSUE1968_REVIEWER_COUNTER_KEY,
  ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS,
  consumeIssue1968ReviewerModelRequest,
} from "../issue1968ReviewerModelBudget.js";

const ID = "22222222-2222-4222-8222-222222222222";
const TOKEN_HASH = "a".repeat(64);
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

describe("Issue #1968 atomic model-request budget (separate from B001-06)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rejects invalid service IDs without a database write", async () => {
    const { update } = stubUpdate([{ id: ID }]);
    expect(await consumeIssue1968ReviewerModelRequest("not-a-uuid", TOKEN_HASH)).toBe(false);
    expect(await consumeIssue1968ReviewerModelRequest(null, TOKEN_HASH)).toBe(false);
    expect(await consumeIssue1968ReviewerModelRequest(ID, "not-a-token-hash")).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("accepts only the exact returned Issue #1968 service ID with one UPDATE", async () => {
    const { seen, update } = stubUpdate([{ id: ID }]);
    expect(await consumeIssue1968ReviewerModelRequest(ID, TOKEN_HASH)).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    expect(seen.predicate).toBeTruthy();
    expect(seen.values).toBeTruthy();
  });

  it("fails closed for inactive, expired, wrong-scope or exhausted credentials", async () => {
    const { update } = stubUpdate([]);
    expect(await consumeIssue1968ReviewerModelRequest(ID, TOKEN_HASH)).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("does not turn database failures into approved credits", async () => {
    stubUpdate([], true);
    await expect(consumeIssue1968ReviewerModelRequest(ID, TOKEN_HASH)).rejects.toThrow("DB_UNAVAILABLE");
  });

  it("uses a distinct counter and pins Issue, environment, identity, SHA and ten-minute TTL", async () => {
    const { seen } = stubUpdate([{ id: ID }]);
    await consumeIssue1968ReviewerModelRequest(ID, TOKEN_HASH);
    const where = dialect.sqlToQuery(seen.predicate as never);
    expect(where.sql).toContain("is_active");
    expect(where.sql).toContain("token_hash");
    expect(where.params).toContain(TOKEN_HASH);
    expect(where.sql).toContain("expires_at");
    expect(where.sql).toContain("clock_timestamp()");
    expect(where.sql).toContain("generationId");
    expect(where.sql).toContain("issuedAt");
    expect(where.sql).toContain("ARRAY['model:chat']::text[]");
    expect(where.params).toContain(ISSUE1968_REVIEWER_COUNTER_KEY);
    expect(where.sql).toContain("owner-issue1968-one-time-issuance");
    expect(where.sql).toContain("reviewerAgent");
    expect(where.sql).toContain("executorAgent");
    expect(where.sql).toContain("reviewTargetRepo");
    expect(where.sql).toContain("reviewTargetPr");
    expect(where.sql).toContain("reviewTargetSha");
    expect(where.sql).toContain("BETWEEN 0 AND");
    expect(where.params).toContain(ISSUE1968_REVIEW_TARGET_SHA);
    expect(where.params).toContain(ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS - 1);
    const values = seen.values!;
    const credit = dialect.sqlToQuery(values["metadata"] as never).sql;
    const active = dialect.sqlToQuery(values["isActive"] as never).sql;
    expect(credit).toContain("jsonb_set");
    expect(credit).toContain("to_jsonb");
    expect(active).toContain("<");
  });
});
