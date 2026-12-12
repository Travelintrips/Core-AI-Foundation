import { describe, expect, it, vi } from "vitest";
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

  it("expires idle token-generation cache entries on a timer independent of request volume", async () => {
    vi.useFakeTimers();
    try {
      vi.resetModules();
      const auth = await import("../agentServiceAuth.js");
      const key = "synthetic-service-id:" + "a".repeat(64);
      auth.rememberAgentTokenUsageUpdate(key, Date.now());
      expect(auth.hasAgentTokenUsageUpdate(key)).toBe(true);

      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(auth.hasAgentTokenUsageUpdate(key)).toBe(true);

      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(auth.hasAgentTokenUsageUpdate(key)).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.resetModules();
    }
  });
});
