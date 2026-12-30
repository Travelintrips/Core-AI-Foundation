import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("submit idempotency runtime schema ownership", () => {
  const source = readFileSync(
    new URL("../submitIdempotencyService.ts", import.meta.url),
    "utf8",
  );

  it("verifies migration-owned table and index without runtime DDL", () => {
    expect(source).toContain("pg_catalog.pg_class");
    expect(source).toContain("ai_submit_idempotency_expires_at_idx");
    expect(source).toContain("AI_SUBMIT_IDEMPOTENCY_SCHEMA_NOT_MIGRATED");
    expect(source).toContain("AI_SUBMIT_IDEMPOTENCY_RUNTIME_DML_PRIVILEGES_MISSING");
    expect(source).toContain("has_table_privilege(relation.oid, 'DELETE')");
    expect(source).not.toContain("CREATE TABLE IF NOT EXISTS ai_platform.ai_submit_idempotency");
    expect(source).not.toContain("CREATE INDEX IF NOT EXISTS ai_submit_idempotency_expires_at_idx");
  });

  it("runs expiry cleanup only after migration-owned schema verification", () => {
    const verifyAt = source.indexOf("AI_SUBMIT_IDEMPOTENCY_SCHEMA_NOT_MIGRATED");
    const cleanupAt = source.indexOf("DELETE FROM ai_platform.ai_submit_idempotency");
    expect(verifyAt).toBeGreaterThanOrEqual(0);
    expect(cleanupAt).toBeGreaterThan(verifyAt);
  });
});
