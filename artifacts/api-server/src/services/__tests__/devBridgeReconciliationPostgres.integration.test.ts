import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "@workspace/db/pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const testUrl = process.env["DEV_BRIDGE_RECONCILIATION_TEST_DATABASE_URL"];
const enabled = Boolean(testUrl);

function assertDisposableLoopbackUrl(value: string): void {
  const parsed = new URL(value);
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname) ||
      database !== "bridge_reconciliation_test" ||
      parsed.username !== "postgres") {
    throw new Error("DEV_BRIDGE_RECONCILIATION_TEST_DATABASE_URL must target local postgres/bridge_reconciliation_test only");
  }
}

const suite = enabled ? describe : describe.skip;

suite("DEV bridge reconciliation PostgreSQL integration", () => {
  const pool = new Pool({ connectionString: testUrl, max: 8 });
  const migration = readFileSync(
    new URL("../../migrations/20261229_dev_bridge_reconciliation_ledger.sql", import.meta.url),
    "utf8",
  );

  const commandAck = "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597";
  const commandConcurrentAck = "22222222-2222-4222-8222-222222222222";
  const responseConcurrentAck = "22222222-2222-4222-8222-222222222223";
  const commandConcurrentInsert = "33333333-3333-4333-8333-333333333333";
  const commandReceiverFirst = "44444444-4444-4444-8444-444444444444";
  const responseReceiverFirst = "44444444-4444-4444-8444-444444444445";

  async function asRole<T>(role: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("SET ROLE " + role);
      return await operation(client);
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }
  }

  async function waitForLockWait(pid: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const state = await pool.query(
        "SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1",
        [pid],
      );
      if (state.rows[0]?.wait_event_type === "Lock") return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("Expected backend " + pid + " to wait on a PostgreSQL row lock");
  }

  async function insertLedger(commandId: string, suffix: string): Promise<void> {
    await asRole("service_role", async client => {
      await client.query(
        "INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger " +
        "(command_id, external_command_id, snapshot_fingerprint, outcome, reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json) " +
        "VALUES ($1, $2, $3, 'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', " +
        "'Isolated PostgreSQL integration test reconciliation', 7, 'owner@example.test', 'owner', '{}'::jsonb)",
        [commandId, "dev-chatgpt-wake:" + suffix, suffix.repeat(64).slice(0, 64)],
      );
    });
  }

  beforeAll(async () => {
    assertDisposableLoopbackUrl(testUrl!);
    const identity = await pool.query(
      "SELECT current_database() AS database_name, inet_server_addr()::text AS server_address, current_user AS current_user",
    );
    expect(identity.rows[0]).toMatchObject({
      database_name: "bridge_reconciliation_test",
      current_user: "postgres",
    });
    expect(identity.rows[0]?.server_address).toMatch(/^(127\.0\.0\.1(?:\/32)?|::1)$/);

    for (const role of [
      { name: "anon", sql: "CREATE ROLE anon NOLOGIN" },
      { name: "authenticated", sql: "CREATE ROLE authenticated NOLOGIN" },
      { name: "service_role", sql: "CREATE ROLE service_role NOLOGIN BYPASSRLS" },
      { name: "limited_runtime", sql: "CREATE ROLE limited_runtime NOLOGIN" },
    ]) {
      const existing = await pool.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [role.name]);
      if (existing.rowCount === 0) await pool.query(role.sql);
      else if (role.name === "service_role" && existing.rows[0]?.rolbypassrls !== true) {
        throw new Error("service_role must have BYPASSRLS in the disposable integration database");
      } else if (role.name === "limited_runtime" && existing.rows[0]?.rolbypassrls !== false) {
        throw new Error("limited_runtime must not have BYPASSRLS in the disposable integration database");
      }
    }

    await pool.query("CREATE SCHEMA ai_platform");
    await pool.query(
      "CREATE TABLE ai_platform.ai_coding_bridge_commands (" +
      "id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'RECEIVED', metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb); " +
      "CREATE TABLE ai_platform.ai_coding_bridge_responses (" +
      "id uuid PRIMARY KEY DEFAULT gen_random_uuid(), command_id uuid NOT NULL REFERENCES ai_platform.ai_coding_bridge_commands(id), " +
      "kind text NOT NULL, acknowledged_at timestamptz, metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now());",
    );
    await pool.query(
      "INSERT INTO ai_platform.ai_coding_bridge_commands(id) VALUES ($1),($2),($3),($4)",
      [commandAck, commandConcurrentAck, commandConcurrentInsert, commandReceiverFirst],
    );
    await pool.query(
      "INSERT INTO ai_platform.ai_coding_bridge_responses(id, command_id, kind) VALUES ($1,$2,'ACK'),($3,$4,'ACK'),($5,$6,'ACK')",
      [
        "5de26213-b847-4a67-951a-8b0cb8910579", commandAck,
        responseConcurrentAck, commandConcurrentAck,
        responseReceiverFirst, commandReceiverFirst,
      ],
    );
    await pool.query("GRANT USAGE ON SCHEMA ai_platform TO service_role, limited_runtime");
    await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ai_platform.ai_coding_bridge_commands TO service_role");
    await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ai_platform.ai_coding_bridge_responses TO service_role");
    await pool.query(migration);
    await pool.query("GRANT SELECT, INSERT ON ai_platform.ai_coding_bridge_reconciliation_ledger TO limited_runtime");
  }, 30_000);

  afterAll(async () => {
    await pool.query("DROP SCHEMA IF EXISTS ai_platform CASCADE").catch(() => undefined);
    await pool.end();
  });

  it("allows service_role access but keeps anonymous and non-BYPASSRLS ledger writes denied", async () => {
    await insertLedger(commandAck, "a");
    await asRole("service_role", async client => {
      const result = await client.query(
        "SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_reconciliation_ledger",
      );
      expect(result.rows[0]?.count).toBe(1);
    });
    await expect(asRole("anon", client =>
      client.query("SELECT count(*) FROM ai_platform.ai_coding_bridge_reconciliation_ledger"),
    )).rejects.toThrow(/permission denied/i);
    await expect(asRole("limited_runtime", client =>
      client.query(
        "INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger " +
        "(command_id, external_command_id, snapshot_fingerprint, outcome, reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json) " +
        "VALUES ($1, 'dev-chatgpt-wake:limited', $2, 'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', " +
        "'limited role must fail RLS', 7, 'owner@example.test', 'owner', '{}'::jsonb)",
        [commandReceiverFirst, "e".repeat(64)],
      ),
    )).rejects.toThrow(/row-level security/i);
  });

  it("keeps the ledger append-only and fences command and response mutations", async () => {
    await expect(pool.query(
      "UPDATE ai_platform.ai_coding_bridge_reconciliation_ledger SET reason='tampered' WHERE command_id=$1",
      [commandAck],
    )).rejects.toThrow("BRIDGE_RECONCILIATION_LEDGER_APPEND_ONLY");
    await expect(pool.query(
      "DELETE FROM ai_platform.ai_coding_bridge_reconciliation_ledger WHERE command_id=$1",
      [commandAck],
    )).rejects.toThrow("BRIDGE_RECONCILIATION_LEDGER_APPEND_ONLY");
    await expect(pool.query("TRUNCATE ai_platform.ai_coding_bridge_reconciliation_ledger"))
      .rejects.toThrow("BRIDGE_RECONCILIATION_LEDGER_APPEND_ONLY");
    await expect(pool.query(
      "UPDATE ai_platform.ai_coding_bridge_commands SET status='PROCESSING' WHERE id=$1",
      [commandAck],
    )).rejects.toThrow("BRIDGE_COMMAND_RECONCILED_IMMUTABLE");
    await expect(pool.query(
      "DELETE FROM ai_platform.ai_coding_bridge_commands WHERE id=$1",
      [commandAck],
    )).rejects.toThrow(/foreign key constraint/i);
    await expect(pool.query(
      "UPDATE ai_platform.ai_coding_bridge_responses SET acknowledged_at=now() WHERE command_id=$1",
      [commandAck],
    )).rejects.toThrow("BRIDGE_RESPONSE_RECONCILED_IMMUTABLE");
    await expect(pool.query(
      "DELETE FROM ai_platform.ai_coding_bridge_responses WHERE command_id=$1",
      [commandAck],
    )).rejects.toThrow("BRIDGE_RESPONSE_RECONCILED_IMMUTABLE");
    await expect(pool.query(
      "INSERT INTO ai_platform.ai_coding_bridge_responses(command_id,kind) VALUES ($1,'PROGRESS')",
      [commandAck],
    )).rejects.toThrow("BRIDGE_RESPONSE_RECONCILED_IMMUTABLE");
    await expect(pool.query(
      "UPDATE ai_platform.ai_coding_bridge_responses SET command_id=$2 WHERE id=$1",
      ["5de26213-b847-4a67-951a-8b0cb8910579", commandConcurrentAck],
    )).rejects.toThrow("BRIDGE_RESPONSE_COMMAND_ID_IMMUTABLE");
  });

  it("pins trigger functions to postgres with a fixed search_path and explicit runtime execute", async () => {
    const result = await pool.query(
      "SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig, " +
      "has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute " +
      "FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace " +
      "WHERE n.nspname='ai_platform' AND p.proname IN (" +
      "'reject_bridge_reconciliation_ledger_mutation'," +
      "'reject_reconciled_bridge_command_claim'," +
      "'reject_reconciled_bridge_response_mutation') ORDER BY p.proname",
    );
    expect(result.rows).toHaveLength(3);
    for (const row of result.rows) {
      expect(row).toMatchObject({ prosecdef: true, owner: "postgres", service_execute: true });
      expect(row.proconfig).toContain("search_path=pg_catalog, ai_platform");
    }
  });

  it("allows response writes for a command that is not reconciled", async () => {
    await asRole("service_role", async client => {
      await client.query(
        "INSERT INTO ai_platform.ai_coding_bridge_responses(command_id,kind) VALUES ($1,'PROGRESS')",
        [commandConcurrentInsert],
      );
      await client.query(
        "UPDATE ai_platform.ai_coding_bridge_responses SET acknowledged_at=now() WHERE command_id=$1",
        [commandConcurrentInsert],
      );
    });
  });

  it("records receiver-first ACK consumption before Owner preview without creating a ledger row", async () => {
    await asRole("service_role", async client => {
      await client.query(
        "UPDATE ai_platform.ai_coding_bridge_responses SET acknowledged_at=now() WHERE id=$1",
        [responseReceiverFirst],
      );
    });
    const state = await pool.query(
      "SELECT acknowledged_at IS NOT NULL AS ack_consumed FROM ai_platform.ai_coding_bridge_responses WHERE id=$1",
      [responseReceiverFirst],
    );
    const ledger = await pool.query(
      "SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_reconciliation_ledger WHERE command_id=$1",
      [commandReceiverFirst],
    );
    expect(state.rows[0]?.ack_consumed).toBe(true);
    expect(ledger.rows[0]?.count).toBe(0);
  });

  it("re-applies the migration without deleting existing reconciliation evidence", async () => {
    const before = await pool.query(
      "SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_reconciliation_ledger",
    );
    await pool.query(migration);
    const after = await pool.query(
      "SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_reconciliation_ledger",
    );
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
    await expect(pool.query(
      "UPDATE ai_platform.ai_coding_bridge_commands SET status='PROCESSING' WHERE id=$1",
      [commandAck],
    )).rejects.toThrow("BRIDGE_COMMAND_RECONCILED_IMMUTABLE");
  });

  it("serializes concurrent ACK consumption behind Owner reconciliation", async () => {
    const owner = await pool.connect();
    const receiver = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query(
        "SELECT id FROM ai_platform.ai_coding_bridge_commands WHERE id=$1 FOR UPDATE",
        [commandConcurrentAck],
      );
      await owner.query(
        "SELECT id FROM ai_platform.ai_coding_bridge_responses WHERE command_id=$1 FOR UPDATE",
        [commandConcurrentAck],
      );
      await owner.query(
        "INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger " +
        "(command_id, external_command_id, snapshot_fingerprint, outcome, reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json) " +
        "VALUES ($1, 'dev-chatgpt-wake:race-ack', $2, 'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', " +
        "'Concurrent ACK race test', 7, 'owner@example.test', 'owner', '{}'::jsonb)",
        [commandConcurrentAck, "b".repeat(64)],
      );

      const receiverPid = Number((await receiver.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
      const ackUpdate = receiver.query(
        "UPDATE ai_platform.ai_coding_bridge_responses SET acknowledged_at=now() WHERE id=$1",
        [responseConcurrentAck],
      );
      await waitForLockWait(receiverPid);
      await owner.query("COMMIT");
      await expect(ackUpdate).rejects.toThrow("BRIDGE_RESPONSE_RECONCILED_IMMUTABLE");
    } catch (error) {
      await owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      owner.release();
      receiver.release();
    }
  });

  it("serializes concurrent response insertion behind Owner reconciliation", async () => {
    const owner = await pool.connect();
    const worker = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query(
        "SELECT id FROM ai_platform.ai_coding_bridge_commands WHERE id=$1 FOR UPDATE",
        [commandConcurrentInsert],
      );
      await owner.query(
        "INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger " +
        "(command_id, external_command_id, snapshot_fingerprint, outcome, reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json) " +
        "VALUES ($1, 'dev-chatgpt-wake:race-insert', $2, 'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', " +
        "'Concurrent response insert race test', 7, 'owner@example.test', 'owner', '{}'::jsonb)",
        [commandConcurrentInsert, "c".repeat(64)],
      );
      const workerPid = Number((await worker.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
      const insertResponse = worker.query(
        "INSERT INTO ai_platform.ai_coding_bridge_responses(command_id,kind) VALUES ($1,'PROGRESS')",
        [commandConcurrentInsert],
      );
      await waitForLockWait(workerPid);
      await owner.query("COMMIT");
      await expect(insertResponse).rejects.toThrow("BRIDGE_RESPONSE_RECONCILED_IMMUTABLE");
    } catch (error) {
      await owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      owner.release();
      worker.release();
    }
  });
});
