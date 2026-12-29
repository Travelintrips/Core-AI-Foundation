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
  const pool = new Pool({ connectionString: testUrl, max: 6 });
  const migration = readFileSync(
    new URL("../../migrations/20261229_dev_bridge_reconciliation_ledger.sql", import.meta.url),
    "utf8",
  );

  const commandAck = "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597";
  const commandConcurrentAck = "22222222-2222-4222-8222-222222222222";
  const responseConcurrentAck = "22222222-2222-4222-8222-222222222223";
  const commandConcurrentInsert = "33333333-3333-4333-8333-333333333333";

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
    ]) {
      const existing = await pool.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [role.name]);
      if (existing.rowCount === 0) await pool.query(role.sql);
      else if (role.name === "service_role" && existing.rows[0]?.rolbypassrls !== true) {
        throw new Error("service_role must have BYPASSRLS in the disposable integration database");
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
      "INSERT INTO ai_platform.ai_coding_bridge_commands(id) VALUES ($1),($2),($3)",
      [commandAck, commandConcurrentAck, commandConcurrentInsert],
    );
    await pool.query(
      "INSERT INTO ai_platform.ai_coding_bridge_responses(id, command_id, kind) VALUES ($1,$2,'ACK'),($3,$4,'ACK')",
      ["5de26213-b847-4a67-951a-8b0cb8910579", commandAck, responseConcurrentAck, commandConcurrentAck],
    );
    await pool.query("GRANT USAGE ON SCHEMA ai_platform TO service_role");
    await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ai_platform.ai_coding_bridge_commands TO service_role");
    await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ai_platform.ai_coding_bridge_responses TO service_role");
    await pool.query(migration);
  }, 30_000);

  afterAll(async () => {
    await pool.query("DROP SCHEMA IF EXISTS ai_platform CASCADE").catch(() => undefined);
    await pool.end();
  });

  it("allows service_role access but keeps anonymous ledger reads denied", async () => {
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
    await expect(pool.query(
      "UPDATE ai_platform.ai_coding_bridge_commands SET status='PROCESSING' WHERE id=$1",
      [commandAck],
    )).rejects.toThrow("BRIDGE_COMMAND_RECONCILED_IMMUTABLE");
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

  it("serializes concurrent ACK consumption behind Owner reconciliation", async () => {
    const owner = await pool.connect();
    const receiver = await pool.connect();
    let ackUpdate: Promise<unknown> | undefined;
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

      ackUpdate = receiver.query(
        "UPDATE ai_platform.ai_coding_bridge_responses SET acknowledged_at=now() WHERE id=$1",
        [responseConcurrentAck],
      );
      const firstOutcome = await Promise.race([
        ackUpdate.then(() => "completed", () => "rejected"),
        new Promise<string>(resolve => setTimeout(() => resolve("waiting"), 100)),
      ]);
      expect(firstOutcome).toBe("waiting");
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
    let insertResponse: Promise<unknown> | undefined;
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
      insertResponse = worker.query(
        "INSERT INTO ai_platform.ai_coding_bridge_responses(command_id,kind) VALUES ($1,'PROGRESS')",
        [commandConcurrentInsert],
      );
      const firstOutcome = await Promise.race([
        insertResponse.then(() => "completed", () => "rejected"),
        new Promise<string>(resolve => setTimeout(() => resolve("waiting"), 100)),
      ]);
      expect(firstOutcome).toBe("waiting");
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
