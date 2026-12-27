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
const RUNTIME_URL = "postgresql://aicore_dev_runtime:qa-runtime-only-local@127.0.0.1:55496/qa";
const RUN_ID = process.env["OPENCLAW_ROUTINE_PG17_RUN_ID"] ?? "";
const DATABASE_MARKER = `OPENCLAW_ROUTINE_PG17_TEST_RUN:${RUN_ID}`;
const enabled = process.env["OPENCLAW_ROUTINE_PG17_LOCAL_URL"] === URL &&
  process.env["SUPABASE_DEV_DATABASE_URL"] === URL &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(RUN_ID);
const requireForDb = createRequire(new globalThis.URL("../../../../../lib/db/package.json", import.meta.url));
const { Pool } = requireForDb("pg") as { Pool: new (...args: any[]) => any };
const ID = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
const HASH = "a".repeat(64);
const NAME = "openclaw-pc-worker-99";
const pool: any = enabled ? new Pool({ connectionString: URL, max: 40, connectionTimeoutMillis: 5000, application_name: `openclaw-budget-${RUN_ID}` }) : null;
const schema = await import("@workspace/db/schema");
const runtimePool: any = enabled ? new Pool({ connectionString: RUNTIME_URL, max: 40, connectionTimeoutMillis: 5000, application_name: `openclaw-budget-runtime-${RUN_ID}` }) : null;
const database = enabled ? drizzle(runtimePool, { schema: { aiAgentServiceTokensTable: schema.aiAgentServiceTokensTable } }) : null;
const service = { id: ID, name: NAME, scopes: ["model:chat"], authenticatedTokenHash: HASH };
let fixtureOwned = false;
let schemaOid: string | null = null;
let tableOid: string | null = null;

async function seed(metadata: Record<string, unknown> = {}) {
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
  const identity = await pool.query(`SELECT current_database() AS db, current_user AS role,
    inet_server_port() AS port, current_setting('server_version_num')::int AS version,
    (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
    shobj_description(oid, 'pg_database') AS marker
    FROM pg_database WHERE datname=current_database()`);
  const row = identity.rows[0];
  if (row.db !== "qa" || row.role !== "qa" || row.port !== 5432 ||
      row.superuser !== true || row.version < 170000 || row.version >= 180000 || row.marker !== DATABASE_MARKER) {
    throw new Error("OPENCLAW_ROUTINE_PG17_TARGET_NOT_RUN_OWNED");
  }
  const existing = await pool.query(`SELECT nspname FROM pg_namespace WHERE nspname='ai_platform'`);
  if (existing.rowCount !== 0) throw new Error("OPENCLAW_ROUTINE_PG17_REFUSING_PREEXISTING_SCHEMA");
  const runtimeIdentity = await runtimePool.query(`SELECT current_database() AS db, current_user AS role,
    r.rolsuper, r.rolbypassrls, shobj_description(d.oid, 'pg_database') AS marker
    FROM pg_roles r CROSS JOIN pg_database d WHERE r.rolname=current_user AND d.datname=current_database()`);
  const runtime = runtimeIdentity.rows[0];
  if (runtime?.db !== "qa" || runtime.role !== "aicore_dev_runtime" || runtime.rolsuper !== false ||
      runtime.rolbypassrls !== false || runtime.marker !== DATABASE_MARKER) {
    throw new Error("OPENCLAW_ROUTINE_PG17_RUNTIME_IDENTITY_INVALID");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE SCHEMA ai_platform");
    schemaOid = (await client.query("SELECT oid::text AS oid FROM pg_namespace WHERE nspname='ai_platform'")).rows[0]?.oid;
    await client.query(`CREATE TABLE ai_platform.ai_agent_service_tokens (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text UNIQUE NOT NULL, token_hash text NOT NULL UNIQUE,
      scopes text[] NOT NULL DEFAULT ARRAY['model:chat']::text[], is_active boolean NOT NULL DEFAULT true,
      last_used_at timestamptz, expires_at timestamptz,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    tableOid = (await client.query("SELECT 'ai_platform.ai_agent_service_tokens'::regclass::oid::text AS oid")).rows[0]?.oid;
    await client.query(`CREATE INDEX ai_agent_service_tokens_active_idx ON ai_platform.ai_agent_service_tokens(is_active);
      ALTER TABLE ai_platform.ai_agent_service_tokens ENABLE ROW LEVEL SECURITY;
      GRANT USAGE ON SCHEMA ai_platform TO aicore_dev_runtime;
      GRANT SELECT, UPDATE ON ai_platform.ai_agent_service_tokens TO aicore_dev_runtime;
      CREATE POLICY ai_agent_service_tokens_dev_runtime_select ON ai_platform.ai_agent_service_tokens FOR SELECT TO aicore_dev_runtime USING (true);
      CREATE POLICY ai_agent_service_tokens_dev_runtime_update ON ai_platform.ai_agent_service_tokens FOR UPDATE TO aicore_dev_runtime USING (true) WITH CHECK (true);
      CREATE POLICY aicore_dev_runtime_token_lookup ON ai_platform.ai_agent_service_tokens FOR SELECT TO aicore_dev_runtime USING (is_active=true);
      CREATE POLICY aicore_dev_runtime_token_usage_update ON ai_platform.ai_agent_service_tokens FOR UPDATE TO aicore_dev_runtime USING (is_active=true) WITH CHECK (is_active=true);`);
    await client.query("COMMIT");
    fixtureOwned = true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});
// The outer QA runner owns the disposable container lifecycle. Never DROP
// schema/table by name or TRUNCATE here, even if ownership appears valid.
async function resetOwnedFixture(client: any) {
  if (!fixtureOwned || !schemaOid || !tableOid) throw new Error("OPENCLAW_ROUTINE_PG17_FIXTURE_NOT_OWNED");
  const marker = await client.query(`SELECT shobj_description(oid, 'pg_database') AS marker
    FROM pg_database WHERE datname=current_database()`);
  if (marker.rows[0]?.marker !== DATABASE_MARKER) throw new Error("OPENCLAW_ROUTINE_PG17_RESET_OWNERSHIP_CHANGED");
  await client.query("LOCK TABLE ai_platform.ai_agent_service_tokens IN ACCESS EXCLUSIVE MODE");
  const objects = await client.query(`SELECT n.oid::text AS schema_oid, c.oid::text AS table_oid,
    shobj_description(d.oid, 'pg_database') AS marker
    FROM pg_namespace n JOIN pg_class c ON c.relnamespace=n.oid
    CROSS JOIN pg_database d WHERE d.datname=current_database() AND n.nspname='ai_platform' AND c.relname='ai_agent_service_tokens'`);
  if (objects.rows[0]?.marker !== DATABASE_MARKER) throw new Error("OPENCLAW_ROUTINE_PG17_RESET_OWNERSHIP_CHANGED");
  if (objects.rows[0]?.schema_oid !== schemaOid || objects.rows[0]?.table_oid !== tableOid) {
    throw new Error("OPENCLAW_ROUTINE_PG17_RESET_OBJECT_CHANGED");
  }
  await client.query("DELETE FROM ai_platform.ai_agent_service_tokens WHERE id=$1 AND name=$2 AND token_hash=$3", [ID, NAME, HASH]);
}
afterAll(async () => {
  if (!enabled) return;
  try {
    await runtimePool.end();
  } finally {
    await pool.end();
  }
});
beforeEach(async () => {
  if (!enabled) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await resetOwnedFixture(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

describe.skipIf(!enabled)("routine OpenAI budget on disposable PostgreSQL 17", () => {
  it("uses the actual DEV-style non-owner runtime role with RLS active", async () => {
    const result = await runtimePool.query(`SELECT current_user AS role, row_security_active('ai_platform.ai_agent_service_tokens'::regclass) AS rls_active,
      has_table_privilege(current_user,'ai_platform.ai_agent_service_tokens','SELECT') AS can_select,
      has_table_privilege(current_user,'ai_platform.ai_agent_service_tokens','UPDATE') AS can_update,
      pg_get_userbyid(c.relowner) AS owner FROM pg_class c WHERE c.oid='ai_platform.ai_agent_service_tokens'::regclass`);
    expect(result.rows[0]).toEqual({ role: "aicore_dev_runtime", rls_active: true, can_select: true, can_update: true, owner: "qa" });
  });

  it("proves the isolated role cannot DELETE fixture rows without a grant", async () => {
    // This is a fixture privilege boundary, not a claim about all live grants.
    // Existing permissive DEV-style policies do not isolate rows; the exact
    // application identity predicate is checked by the stale-identity tests.
    await seed({ retained: true });
    await expect(runtimePool.query("DELETE FROM ai_platform.ai_agent_service_tokens WHERE id=$1", [ID])).rejects.toMatchObject({ code: "42501" });
    expect(await currentMetadata()).toEqual({ retained: true });
  });

  it("uses the PostgreSQL wall clock for the default budget reservation", async () => {
    await seed();
    const before = (await pool.query("SELECT clock_timestamp() AS ts")).rows[0].ts;
    expect(await consumeOpenClawRoutineDevRequest(service, database!)).toBe(true);
    const after = (await pool.query("SELECT clock_timestamp() AS ts")).rows[0].ts;
    const result = await pool.query("SELECT updated_at, metadata FROM ai_platform.ai_agent_service_tokens WHERE id=$1", [ID]);
    const row = result.rows[0];
    expect(row.updated_at.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(row.updated_at.getTime()).toBeLessThanOrEqual(after.getTime());
    expect(row.metadata[OPENCLAW_ROUTINE_DEV_DATE_KEY]).toBe(row.updated_at.toISOString().slice(0, 10));
  });

  it("refuses reset with changed object ownership and preserves the row", async () => {
    await seed({ retained: true });
    const client = await pool.connect();
    const original = tableOid;
    try {
      await client.query("BEGIN");
      tableOid = "0";
      await expect(resetOwnedFixture(client)).rejects.toThrow("OPENCLAW_ROUTINE_PG17_RESET_OBJECT_CHANGED");
    } finally {
      tableOid = original;
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await currentMetadata()).toEqual({ retained: true });
  });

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
      let clockValue = new Date("2026-12-25T23:59:59.000Z");
      const pending = consumeOpenClawRoutineDevRequest(service, database!, () => {
        clockCalls += 1;
        return new Date(clockValue);
      });
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const wait = await pool.query(`SELECT wait_event_type FROM pg_stat_activity
          WHERE application_name=$1 AND state='active' AND wait_event_type='Lock'`, [`openclaw-budget-runtime-${RUN_ID}`]);
        if (wait.rowCount === 1) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      expect(clockCalls).toBe(0);
      clockValue = new Date("2026-12-26T00:00:01.000Z");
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

  it("denies an expired token at budget reservation without a debit", async () => {
    await seed();
    await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET expires_at=now()-interval '1 minute' WHERE id=$1", [ID]);
    expect(await consumeOpenClawRoutineDevRequest(service, database!)).toBe(false);
    expect(await currentMetadata()).toEqual({});
  });

  it("denies a token that expires while waiting for the row lock", async () => {
    await seed({ retained: true });
    await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET expires_at=clock_timestamp()+interval '4 seconds' WHERE id=$1", [ID]);
    const locker = await pool.connect();
    let pending: Promise<boolean> | undefined;
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM ai_platform.ai_agent_service_tokens WHERE id=$1 FOR UPDATE", [ID]);
      pending = consumeOpenClawRoutineDevRequest(service, database!);
      let blocked = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const wait = await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock'", ["openclaw-budget-runtime-" + RUN_ID]);
        if (wait.rowCount === 1) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      expect((await locker.query("SELECT expires_at > clock_timestamp() AS valid FROM ai_platform.ai_agent_service_tokens WHERE id=$1", [ID])).rows[0].valid).toBe(true);
      await locker.query("SELECT pg_sleep(4.1)");
      await locker.query("COMMIT");
      expect(await pending).toBe(false);
      expect(await currentMetadata()).toEqual({ retained: true });
    } finally {
      await locker.query("ROLLBACK").catch(() => undefined);
      locker.release();
      await pending?.catch(() => undefined);
    }
  }, 15000);

  it("denies a token whose scope changes while waiting for the row lock", async () => {
    await seed({ retained: true });
    const locker = await pool.connect();
    let pending: Promise<boolean> | undefined;
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM ai_platform.ai_agent_service_tokens WHERE id=$1 FOR UPDATE", [ID]);
      pending = consumeOpenClawRoutineDevRequest(service, database!);
      let blocked = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const wait = await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock'", ["openclaw-budget-runtime-" + RUN_ID]);
        if (wait.rowCount === 1) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      await locker.query("UPDATE ai_platform.ai_agent_service_tokens SET scopes=ARRAY['model:chat','agent:work'] WHERE id=$1", [ID]);
      await locker.query("COMMIT");
      expect(await pending).toBe(false);
      expect(await currentMetadata()).toEqual({ retained: true });
    } finally {
      await locker.query("ROLLBACK").catch(() => undefined);
      locker.release();
      await pending?.catch(() => undefined);
    }
  }, 15000);

  it("rolls back failed counter updates and leaves no partial budget debit", async () => {
    await seed();
    // Single multi-statement query: PostgreSQL rolls back both DDL statements if either fails.
    await pool.query(`CREATE FUNCTION ai_platform.openclaw_budget_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic update failure'; END $$;
      CREATE TRIGGER openclaw_budget_test_fail BEFORE UPDATE ON ai_platform.ai_agent_service_tokens FOR EACH ROW EXECUTE FUNCTION ai_platform.openclaw_budget_test_fail();`);
    try {
      await expect(consumeOpenClawRoutineDevRequest(service, database!)).rejects.toThrow();
    } finally {
      await pool.query("DROP TRIGGER openclaw_budget_test_fail ON ai_platform.ai_agent_service_tokens");
      await pool.query("DROP FUNCTION ai_platform.openclaw_budget_test_fail()");
    }
    expect(await currentMetadata()).toEqual({});
  });
});
