import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { buildTokenUsageTelemetryWhere, hashAgentServiceToken } from "../agentServiceAuth.js";

describe("agentServiceAuth", () => {
  it("hashes agent tokens deterministically without returning the source token", () => {
    const token = "agent_test_0123456789abcdefghijklmnopqrstuvwxyz";
    const first = hashAgentServiceToken(token);
    const second = hashAgentServiceToken(token);

    expect(first).toBe(second);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).not.toContain(token);
  });

  it("produces distinct hashes for distinct tokens", () => {
    expect(hashAgentServiceToken("agent-a")).not.toBe(hashAgentServiceToken("agent-b"));
  });

  it("binds delayed usage telemetry to the exact active token generation", () => {
    const serviceId = "2695c9b6-c58e-41c4-bcd2-291f177b2bd9";
    const tokenHash = "a".repeat(64);
    const query = new PgDialect().sqlToQuery(buildTokenUsageTelemetryWhere(serviceId, tokenHash));

    expect(query.sql).toContain('"id" = $1');
    expect(query.sql).toContain('"token_hash" = $2');
    expect(query.sql).toContain('"is_active" = $3');
    expect(query.params).toEqual([serviceId, tokenHash, true]);
  });
});
