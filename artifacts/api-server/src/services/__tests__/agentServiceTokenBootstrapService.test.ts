import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("agent service token bootstrap idempotency", () => {
  it("verifies the immutable Owner-issued worker token without rotating it at runtime", () => {
    const source = readFileSync(
      new URL("../agentServiceTokenBootstrapService.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("token_hash = ${tokenHash} AS token_hash_matches");
    expect(source).toContain("AI_CORE_WORKER_OWNER_ISSUED_TOKEN_ROW_MISSING");
    expect(source).toContain("AI_CORE_WORKER_TOKEN_HASH_MISMATCH_REQUIRES_OWNER_ROTATION");
    expect(source).not.toContain("INSERT INTO ai_platform.ai_agent_service_tokens");
    expect(source).not.toContain("UPDATE ai_platform.ai_agent_service_tokens");
  });

  it("bootstraps the PC2 token only from a DEV-only SHA-256 hash with bounded scopes", () => {
    const source = readFileSync(
      new URL("../agentServiceTokenBootstrapService.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain('AI_CORE_DEV_PC2_AGENT_TOKEN_HASH');
    expect(source).toContain('process.env["NODE_ENV"] === "production"');
    expect(source).toContain('DEV_PC2_TOKEN_NAME = "openclaw-pc-worker-2"');
    expect(source).toContain("ARRAY['agent:presence','agent:work']::text[]");
    expect(source).toContain("DEV PC2 owner-issued token verified");
    expect(source).toContain("AI_CORE_DEV_PC2_TOKEN_HASH_MISMATCH_REQUIRES_OWNER_ROTATION");
  });

  it("does not run runtime DDL against migration-owned token tables", () => {
    const source = readFileSync(
      new URL("../agentServiceTokenBootstrapService.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("pg_catalog.pg_class");
    expect(source).toContain("AI_AGENT_SERVICE_TOKENS_SCHEMA_NOT_MIGRATED");
    expect(source).toContain("AI_AGENT_SERVICE_TOKENS_RUNTIME_SELECT_PRIVILEGE_MISSING");
    expect(source).toContain("has_table_privilege(relation.oid, 'SELECT')");
    expect(source).not.toContain("has_table_privilege(relation.oid, 'UPDATE')");
    expect(source).not.toContain("has_table_privilege(relation.oid, 'INSERT')");
    expect(source).not.toContain("CREATE TABLE IF NOT EXISTS ai_platform.ai_agent_service_tokens");
    expect(source).not.toContain("CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_service_tokens_name_uidx");
    expect(source).not.toContain("CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_service_tokens_hash_uidx");
  });

  it("requires Owner-managed rotation and verifies the optional DEV PC2 row without mutation", () => {
    const source = readFileSync(
      new URL("../agentServiceTokenBootstrapService.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("AI_CORE_WORKER_TOKEN_HASH_MISMATCH_REQUIRES_OWNER_ROTATION");
    expect(source).toContain("AI_CORE_DEV_PC2_TOKEN_HASH_MISMATCH_REQUIRES_OWNER_ROTATION");
    expect(source).toContain("AI_CORE_DEV_PC2_OWNER_ISSUED_TOKEN_ROW_MISSING");
    expect(source).toContain("scopes @> ARRAY['agent:presence','agent:work']::text[]");
    expect(source).toContain("scopes <@ ARRAY['agent:presence','agent:work']::text[]");
    expect(source).toContain("cardinality(scopes) = 2");
    expect(source).toContain("cardinality(scopes) = 3");
    expect(source).not.toContain("INSERT INTO ai_platform.ai_agent_service_tokens");
    expect(source).not.toContain("UPDATE ai_platform.ai_agent_service_tokens");
    expect(source).not.toContain("RETURNING id");
  });
});
