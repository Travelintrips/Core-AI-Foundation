import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  consumeOpenClawRoutineDevRequest,
  OPENCLAW_ROUTINE_DEV_COUNTER_KEY,
  OPENCLAW_ROUTINE_DEV_DATE_KEY,
  OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY,
} from "../agentRuntimeOpenAiRoutineBudget.js";

vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  return { aiAgentServiceTokensTable: schema.aiAgentServiceTokensTable, db: {} };
});

const URL = "postgresql://qa:qa-only-local@127.0.0.1:55496/qa";
const enabled = process.env["OPENCLAW_ROUTINE_PG17_LOCAL_URL"] === URL && process.env["SUPABASE_DEV_DATABASE_URL"] === URL;
const requireForDb = createRequire(new globalThis.URL("../../../../../lib/db/package.json", import.meta.url));
const { Pool } = requireForDb("pg") as { Pool: new (...args: any[]) => any };
const ID = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
const HASH = "a".repeat(64);
const NAME = "openclaw-pc-worker-99";
const pool: any = enabled ? new Pool({ connectionString: URL, max: 40, connectionTimeoutMillis: 5000 }) : null;
const schema = await import("@workspace/db/schema");
const database = enabled ? drizzle(pool, { schema: { aiAgentServiceTokensTable: schema.aiAgentServiceTokensTable } }) : null;
const service = { id: ID, name: NAME, scopes: ["model:chat"], authenticatedTokenHash: HASH };

async function seed(metadata: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  await pool.query(
    `INSERT INTO ai_platform.ai_agent_service_tokens
      (id,name,token_hash,scopes,is_active,metadata,created_at,updated_at)
     VALUES ($1,$2,$3,$4::text[],$5,$6::jsonb,now(),now())`,
    [ID, NAME, HASH, ["model:chat"], true, JSON.stringify(metadata)],
  );
}
async function currentMetadata() {
  const result = await pool.query("SELECT metadata FROM ai_platform.ai_agent_service_tokens WHERE id=$1", [ID]);
  return result.rows[0]?.metadata as Record<string, unknown>;
}

beforeAll(async () => {
  if (!enabled) return;
  const identity = await pool.query("SELECT current_database() AS db, current_user AS role, inet_server_port() AS port, current_setting('server_version_num')::int AS version");
  const row = identity.rows[0];
  if (row.db !== "qa" || row.role !== "qa" || row.port !== 5432 || row.version < 170000 || row.version >= 180000) {
    throw new Error("OPENCLAW_ROUTINE_PG17_TARGET_NOT_ISOLATED");
  }
  await pool.query("CREATE SCHEMA IF NOT EXISTS ai_platform");
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_platform.ai_agent_service_tokens (
    id uuid PRIMARY KEY, name text NOT NULL, token_hash text NOT NULL, scopes text[] NOT NULL,
    is_active boolean NOT NULL DEFAULT true, metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
  )`);
});
afterAll(async () => {
  if (!enabled) return;
  await pool.query("DROP SCHEMA IF EXISTS ai_platform CASCADE");
  await pool.end();
});
beforeEach(async () => {
  if (!enabled) return;
  await pool.query("DROP TRIGGER IF EXISTS openclaw_budget_test_fail ON ai_platform.ai_agent_service_tokens");
  await pool.query("DROP FUNCTION IF EXISTS ai_platform.openclaw_budget_test_fail()");
  await pool.query("TRUNCATE ai_platform.ai_agent_service_tokens");
});

describe.skipIf(!enabled)("routine OpenAI budget on disposable PostgreSQL 17", () => {
  it("serializes 32 concurrent claims and never exceeds the 30-request daily cap", async () => {
    await seed();
    const results = await Promise.all(Array.from({ length: 32 }, () => consumeOpenClawRoutineDevRequest(service, database!)));
    expect(results.filter(Boolean)).toHaveLength(OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY);
    expect(results.filter((value) => !value)).toHaveLength(2);
    const metadata = await currentMetadata();
    expect(metadata[OPENCLAW_ROUTINE_DEV_COUNTER_KEY]).toBe(30);
    expect(metadata[OPENCLAW_ROUTINE_DEV_DATE_KEY]).toBe(new Date().toISOString().slice(0, 10));
  });

  it("allows exactly one of two concurrent claims when one daily credit remains", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await seed({ [OPENCLAW_ROUTINE_DEV_DATE_KEY]: today, [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 29 });
    const results = await Promise.all([
      consumeOpenClawRoutineDevRequest(service, database!),
      consumeOpenClawRoutineDevRequest(service, database!),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await currentMetadata())[OPENCLAW_ROUTINE_DEV_COUNTER_KEY]).toBe(30);
  });

  it("rolls a valid prior-day counter exactly once under concurrent claims", async () => {
    const prior = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    await seed({ [OPENCLAW_ROUTINE_DEV_DATE_KEY]: prior, [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 30 });
    const results = await Promise.all(Array.from({ length: 32 }, () => consumeOpenClawRoutineDevRequest(service, database!)));
    expect(results.filter(Boolean)).toHaveLength(30);
    const metadata = await currentMetadata();
    expect(metadata[OPENCLAW_ROUTINE_DEV_COUNTER_KEY]).toBe(30);
    expect(metadata[OPENCLAW_ROUTINE_DEV_DATE_KEY]).toBe(new Date().toISOString().slice(0, 10));
  });

  it("uses the UTC date captured after a contended row lock is released across midnight", async () => {
    await seed({ [OPENCLAW_ROUTINE_DEV_DATE_KEY]: "2026-12-25", [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 30 });
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM ai_platform.ai_agent_service_tokens WHERE id=$1 FOR UPDATE", [ID]);
      let clockCalls = 0;
      const pending = consumeOpenClawRoutineDevRequest(service, database!, () => {
        clockCalls += 1;
        return new Date("2026-12-26T00:00:01.000Z");
      });
      await new Promise((resolve) => setTimeout(resolve, 75));
      await locker.query("COMMIT");
      expect(await pending).toBe(true);
      expect(clockCalls).toBe(1);
      const metadata = await currentMetadata();
      expect(metadata[OPENCLAW_ROUTINE_DEV_DATE_KEY]).toBe("2026-12-26");
      expect(metadata[OPENCLAW_ROUTINE_DEV_COUNTER_KEY]).toBe(1);
    } finally {
      await locker.query("ROLLBACK").catch(() => undefined);
      locker.release();
    }
  });

  it("rejects stale token, inactive service and changed scope without changing the counter", async () => {
    await seed();
    expect(await consumeOpenClawRoutineDevRequest({ ...service, authenticatedTokenHash: "b".repeat(64) }, database!)).toBe(false);
    await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET is_active=false WHERE id=$1", [ID]);
    expect(await consumeOpenClawRoutineDevRequest(service, database!)).toBe(false);
    await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET is_active=true, scopes=ARRAY['model:chat','agent:work'] WHERE id=$1", [ID]);
    expect(await consumeOpenClawRoutineDevRequest(service, database!)).toBe(false);
    expect(await currentMetadata()).toEqual({});
  });

  it("rolls back failed counter updates and leaves no partial budget debit", async () => {
    await seed();
    await pool.query(`CREATE FUNCTION ai_platform.openclaw_budget_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic update failure'; END $$`);
    await pool.query("CREATE TRIGGER openclaw_budget_test_fail BEFORE UPDATE ON ai_platform.ai_agent_service_tokens FOR EACH ROW EXECUTE FUNCTION ai_platform.openclaw_budget_test_fail()");
    await expect(consumeOpenClawRoutineDevRequest(service, database!)).rejects.toThrow();
    await pool.query("DROP TRIGGER openclaw_budget_test_fail ON ai_platform.ai_agent_service_tokens");
    await pool.query("DROP FUNCTION ai_platform.openclaw_budget_test_fail()");
    expect(await currentMetadata()).toEqual({});
  });
});
