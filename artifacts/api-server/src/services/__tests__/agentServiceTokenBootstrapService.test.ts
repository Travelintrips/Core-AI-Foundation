import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("agent service token bootstrap idempotency", () => {
  it("treats the scoped worker token hash as the stable bootstrap identity", () => {
    const source = readFileSync(
      new URL("../agentServiceTokenBootstrapService.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("UPDATE ai_platform.ai_agent_service_tokens AS token");
    expect(source).not.toContain("INSERT INTO ai_platform.ai_agent_service_tokens");
    expect(source).toContain("existing.token_hash = ${tokenHash}");
    expect(source).toContain("AI_CORE_WORKER_OWNER_ISSUED_TOKEN_ROW_MISSING");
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
    expect(source).toContain('"source":"dev-pc2-hash-bootstrap"');
  });

  it("does not run runtime DDL against migration-owned token tables", () => {
    const source = readFileSync(
      new URL("../agentServiceTokenBootstrapService.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("pg_catalog.pg_class");
    expect(source).toContain("AI_AGENT_SERVICE_TOKENS_SCHEMA_NOT_MIGRATED");
    expect(source).toContain("AI_AGENT_SERVICE_TOKENS_RUNTIME_DML_PRIVILEGES_MISSING");
    expect(source).toContain("has_table_privilege(relation.oid, 'UPDATE')");
    expect(source).not.toContain("has_table_privilege(relation.oid, 'INSERT')");
    expect(source).not.toContain("CREATE TABLE IF NOT EXISTS ai_platform.ai_agent_service_tokens");
    expect(source).not.toContain("CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_service_tokens_name_uidx");
    expect(source).not.toContain("CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_service_tokens_hash_uidx");
  });

  it("never widens scopes when a token hash belongs to a different service", () => {
    const source = readFileSync(
      new URL("../agentServiceTokenBootstrapService.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("existing.name <> ${WORKER_TOKEN_NAME}");
    expect(source).toContain("existing.name <> ${DEV_PC2_TOKEN_NAME}");
    expect(source).toContain("AI_CORE_WORKER_TOKEN_HASH_OWNED_BY_OTHER_SERVICE");
    expect(source).toContain("AI_CORE_DEV_PC2_TOKEN_HASH_OWNED_BY_OTHER_SERVICE");
    expect(source).toContain("AI_CORE_DEV_PC2_OWNER_ISSUED_TOKEN_ROW_MISSING");
    expect(source.match(/RETURNING id/g)).toHaveLength(2);
    expect(source).not.toContain("INSERT INTO ai_platform.ai_agent_service_tokens");
  });
});
