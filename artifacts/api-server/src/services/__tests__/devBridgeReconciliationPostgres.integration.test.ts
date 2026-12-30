import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "@workspace/db/pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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

  const ownerRpcMigration = readFileSync(
    new URL("../../migrations/20261230_dev_bridge_reconciliation_owner_rpc.sql", import.meta.url),
    "utf8",
  );
  const ownerPreviewRpcMigration = readFileSync(
    new URL("../../migrations/20261230_dev_bridge_reconciliation_preview_rpc.sql", import.meta.url),
    "utf8",
  );
  const recoveryReservationMigration = readFileSync(
    new URL("../../../../../scripts/migrations/20261108_gpt02_dev_recovery_reservations.sql", import.meta.url),
    "utf8",
  );
  const recoveryLineageMigration = readFileSync(
    new URL("../../../../../scripts/migrations/20261108_gpt02_dev_recovery_lineage_lease.sql", import.meta.url),
    "utf8",
  );
  const genericClaimBarrierMigration = readFileSync(
    new URL("../../../../../scripts/migrations/20261109_gpt02_dev_generic_claim_candidate_barrier.sql", import.meta.url),
    "utf8",
  );

  const commandAck = "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597";
  const commandConcurrentAck = "22222222-2222-4222-8222-222222222222";
  const responseConcurrentAck = "22222222-2222-4222-8222-222222222223";
  const commandConcurrentInsert = "33333333-3333-4333-8333-333333333333";
  const commandReceiverFirst = "44444444-4444-4444-8444-444444444444";
  const commandConcurrentClaim = "55555555-5555-4555-8555-555555555555";
  const commandClaimFirst = "66666666-6666-4666-8666-666666666666";
  const responseClaimFirst = "66666666-6666-4666-8666-666666666667";
  const commandOwnerRpc = "77777777-7777-4777-8777-777777777777";
  const responseOwnerRpc = "77777777-7777-4777-8777-777777777778";
  let claimCodingBridgeCommand: ((input: { clientId: string; targetCommandId?: string }) => Promise<{ status: string; metadata: Record<string, unknown> } | null>) | null = null;
  let previewDevBridgeCommandReconciliation: ((commandId: string) => Promise<{ found: false; commandId: string } | { found: true; eligible: boolean; fingerprint: string; reasonCode: string }>) | null = null;
  let recordDevBridgeCommandReconciliation: ((input: { commandId: string; expectedFingerprint: string; reason: string; actor: { id: number; email: string; role: string } }) => Promise<{ recorded: boolean; alreadyRecorded?: boolean; code?: string; reasonCode?: string; ledgerEntryId?: string; commandId?: string; outcome?: string; fingerprint?: string }>) | null = null;
  let servicePool: Pool | null = null;
  let disposableTargetValidated = false;
  let fixtureSchemaCreated = false;
  let fixturePublicWrappersCreated = false;
  const previousAppEnv = process.env["APP_ENV"];
  const previousNodeEnv = process.env["NODE_ENV"];
  const previousProdDatabaseUrl = process.env["SUPABASE_PROD_DATABASE_URL"];
  const previousDevDatabaseUrl = process.env["SUPABASE_DEV_DATABASE_URL"];
  const previousDevUrl = process.env["SUPABASE_URL_DEV"];
  const previousDevServiceKey = process.env["SUPABASE_SERVICE_ROLE_KEY_DEV"];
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
    expect(identity.rows[0]?.server_address).toMatch(/^(127\.0\.0\.1(?:\/32)?|::1|10(?:\.\d{1,3}){3}(?:\/32)?|172\.(?:1[6-9]|2[0-9]|3[01])(?:\.\d{1,3}){2}(?:\/32)?|192\.168(?:\.\d{1,3}){2}(?:\/32)?)$/);
    disposableTargetValidated = true;

    for (const role of [
      { name: "anon", sql: "CREATE ROLE anon NOLOGIN" },
      { name: "authenticated", sql: "CREATE ROLE authenticated NOLOGIN" },
      { name: "service_role", sql: "CREATE ROLE service_role NOLOGIN BYPASSRLS" },
      { name: "limited_runtime", sql: "CREATE ROLE limited_runtime NOLOGIN" },
      { name: "aicore_dev_runtime", sql: "CREATE ROLE aicore_dev_runtime NOLOGIN" },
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
    fixtureSchemaCreated = true;
    await pool.query("CREATE TABLE ai_platform.ai_human_tasks (id integer PRIMARY KEY)");
    await pool.query("INSERT INTO ai_platform.ai_human_tasks(id) VALUES (6)");
    await pool.query("CREATE TABLE ai_platform.internal_users (id integer PRIMARY KEY, email text NOT NULL, role text NOT NULL, account_type text NOT NULL, status text NOT NULL, must_change_password boolean NOT NULL)");
    await pool.query("INSERT INTO ai_platform.internal_users(id,email,role,account_type,status,must_change_password) VALUES (7, 'owner@example.test', 'owner', 'internal', 'active', false)");
    await pool.query(
      "CREATE TABLE ai_platform.ai_coding_bridge_commands (" +
      "id uuid PRIMARY KEY, task_id uuid, external_command_id text NOT NULL DEFAULT '', source text NOT NULL DEFAULT 'test', " +
      "command_type text NOT NULL DEFAULT 'INSTRUCTION', instruction text NOT NULL DEFAULT '', authority_json jsonb NOT NULL DEFAULT '{}'::jsonb, " +
      "metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb, status text NOT NULL DEFAULT 'RECEIVED', created_at timestamptz NOT NULL DEFAULT now(), received_at timestamptz NOT NULL DEFAULT now(), " +
      "processed_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()); " +
      "CREATE TABLE ai_platform.ai_coding_bridge_responses (" +
      "id uuid PRIMARY KEY DEFAULT gen_random_uuid(), command_id uuid NOT NULL REFERENCES ai_platform.ai_coding_bridge_commands(id), " +
      "kind text NOT NULL, acknowledged_at timestamptz, metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now());",
    );
    await pool.query(
      "INSERT INTO ai_platform.ai_coding_bridge_commands(id) VALUES ($1),($2),($3),($4),($5),($6),($7)",
      [commandAck, commandConcurrentAck, commandConcurrentInsert, commandReceiverFirst, commandConcurrentClaim, commandClaimFirst, commandOwnerRpc],
    );
    await pool.query(
      "INSERT INTO ai_platform.ai_coding_bridge_responses(id, command_id, kind) VALUES ($1,$2,'ACK'),($3,$4,'ACK'),($5,$6,'ACK'),($7,$8,'ACK'),($9,$10,'ACK')",
      [
        "5de26213-b847-4a67-951a-8b0cb8910579", commandAck,
        responseConcurrentAck, commandConcurrentAck,
        responseReceiverFirst, commandReceiverFirst,
        responseClaimFirst, commandClaimFirst,
        responseOwnerRpc, commandOwnerRpc,
      ],
    );
    const claimEventId = "d".repeat(64);
    const claimChallenge = "c".repeat(64);
    const claimTask = "Review stale GPT02 DEV wake command";
    const claimTargetConversation = "6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe";
    const claimOwnerChannel = "ai-engine-oauth:" + "d".repeat(64);
    const claimMetadata = {
      assignedClientId: "openclaw-dell-chatgpt-wake-dev",
      capability: "chatgpt:wake",
      devOnly: true,
      explicitWorkerTarget: true,
      conversationId: claimOwnerChannel,
      targetConversationId: claimTargetConversation,
      eventId: claimEventId,
      correlationId: "gpt02-partial:" + claimEventId.slice(0, 48),
      assistantAttestationChallenge: claimChallenge,
      requestedInstructionHash: createHash("sha256").update(claimTask).digest("hex"),
      wakeBinding: {
        version: 1,
        accountAlias: "GPT02",
        ownerChannel: claimOwnerChannel,
        targetConversationId: claimTargetConversation,
        workerId: "openclaw-dell-chatgpt-wake-dev",
        browserProfile: "gpt02-dell-dev",
        bindingFingerprint: "8".repeat(64),
      },
    };
    const claimAuthority = {
      authority: "ai-core",
      clientId: "openclaw-dell-chatgpt-wake-dev",
      role: "bounded_device_executor",
      policyVersion: 1,
      capabilities: ["chatgpt:wake", "device:hostname", "tools:bounded"],
      permissions: {
        codingWorkspaceWrite: false,
        gitCommit: false,
        gitPush: false,
        productionDeploy: false,
      },
    };
    const claimInstruction = "DEV_CHATGPT_WAKE_V2 conversation=" + claimTargetConversation +
      " event=" + claimEventId + " challenge=" + claimChallenge +
      " task=" + Buffer.from(claimTask, "utf8").toString("base64url");
    for (const [index, claimCommandId] of [commandConcurrentClaim, commandClaimFirst, commandOwnerRpc, commandReceiverFirst].entries()) {
      await pool.query(
        "UPDATE ai_platform.ai_coding_bridge_commands SET external_command_id=$2, source='ai-core', " +
        "command_type='EXTERNAL_AGENT_WORK', instruction=$3, authority_json=$4::jsonb, metadata_json=$5::jsonb, " +
        "created_at=NOW()-INTERVAL '2 days' WHERE id=$1",
        [
          claimCommandId,
          "dev-chatgpt-wake:" + ["e", "f", "d", "c"][index]!.repeat(64),
          claimInstruction,
          JSON.stringify(claimAuthority),
          JSON.stringify(claimMetadata),
        ],
      );
    }
    await pool.query("GRANT USAGE ON SCHEMA ai_platform TO service_role, limited_runtime");
    await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ai_platform.ai_coding_bridge_commands TO service_role");
    await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ai_platform.ai_coding_bridge_responses TO service_role");
    await pool.query(migration);
    // The disposable database must not contain pre-existing public RPCs: cleanup
    // owns only signatures proven absent before this fixture creates them.
    const preexistingWrappers = await pool.query(
      "SELECT to_regprocedure('public.read_dev_bridge_reconciliation_entry(uuid)') AS read_rpc, " +
      "to_regprocedure('public.record_dev_bridge_command_reconciliation_rpc(uuid,jsonb,text,text,integer,text,jsonb)') AS record_rpc, " +
      "to_regprocedure('public.preview_dev_bridge_command_reconciliation_rpc(uuid)') AS preview_rpc",
    );
    expect(preexistingWrappers.rows[0]).toEqual({ read_rpc: null, record_rpc: null, preview_rpc: null });
    // Set cleanup ownership before the first DDL. The RPC migrations are
    // transactional, and IF EXISTS cleanup handles a partial fixture setup.
    fixturePublicWrappersCreated = true;
    // Simulate legacy direct grants preserved by CREATE OR REPLACE FUNCTION.
    await pool.query("CREATE FUNCTION ai_platform.read_dev_bridge_reconciliation_entry(uuid) RETURNS text LANGUAGE sql AS 'SELECT NULL::text'");
    await pool.query("CREATE FUNCTION public.read_dev_bridge_reconciliation_entry(uuid) RETURNS text LANGUAGE sql AS 'SELECT NULL::text'");
    await pool.query("CREATE FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid,jsonb,text,text,integer,text,jsonb) RETURNS jsonb LANGUAGE sql AS 'SELECT ''{}''::jsonb'");
    await pool.query("CREATE FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid,jsonb,text,text,integer,text,jsonb) RETURNS jsonb LANGUAGE sql AS 'SELECT ''{}''::jsonb'");
    await pool.query("GRANT EXECUTE ON FUNCTION ai_platform.read_dev_bridge_reconciliation_entry(uuid), public.read_dev_bridge_reconciliation_entry(uuid), ai_platform.record_dev_bridge_command_reconciliation(uuid,jsonb,text,text,integer,text,jsonb), public.record_dev_bridge_command_reconciliation_rpc(uuid,jsonb,text,text,integer,text,jsonb) TO aicore_dev_runtime");
    await pool.query(ownerRpcMigration);
    await pool.query(ownerPreviewRpcMigration);
    // Install the actual existing GPT02 recovery reservation, lineage and
    // generic-claim barrier migrations on this disposable PostgreSQL fixture.
    // Keep the explicit authorization setting and all three migrations on one
    // dedicated session so no application/DEV database can be selected.
    const migrationClient = await pool.connect();
    try {
      await migrationClient.query("SET ai_core.dev_migration_authorized = 'true'");
      await migrationClient.query(recoveryReservationMigration);
      await migrationClient.query(recoveryLineageMigration);
      await migrationClient.query(genericClaimBarrierMigration);
    } finally {
      migrationClient.release();
    }
    await pool.query("GRANT SELECT, INSERT ON ai_platform.ai_coding_bridge_reconciliation_ledger TO limited_runtime");

    // Bind the actual production claim function to this disposable loopback DB.
    // The schema verifier is stubbed only because this fixture intentionally
    // creates the exact tables/columns used by the claim SQL, not the full app schema.
    process.env["APP_ENV"] = "production";
    process.env["SUPABASE_PROD_DATABASE_URL"] = testUrl!;
    vi.doMock("../codingControlBridgeSchemaService.js", () => ({
      ensureCodingControlBridgeTables: vi.fn().mockResolvedValue(undefined),
    }));
    try {
      const databaseModule = await import("@workspace/db");
      process.env["APP_ENV"] = "development";
      process.env["NODE_ENV"] = "development";
      process.env["SUPABASE_URL_DEV"] = "https://xssrfshdrtdfupgqwfdw.supabase.co";
      process.env["SUPABASE_SERVICE_ROLE_KEY_DEV"] = "integration-test-service-role-key";
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const rpcName = new URL(String(input)).pathname.split("/").at(-1);
        const args = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const result = await asRole("service_role", async client => {
          if (rpcName === "read_dev_bridge_reconciliation_entry") {
            const read = await client.query("SELECT public.read_dev_bridge_reconciliation_entry($1) AS result", [args["p_command_id"]]);
            return read.rows[0]?.result ?? null;
          }
          if (rpcName === "preview_dev_bridge_command_reconciliation_rpc") {
            const preview = await client.query(
              "SELECT public.preview_dev_bridge_command_reconciliation_rpc($1) AS result",
              [args["p_command_id"]],
            );
            return preview.rows[0]?.result;
          }
          if (rpcName === "record_dev_bridge_command_reconciliation_rpc") {
            const write = await client.query(
              "SELECT public.record_dev_bridge_command_reconciliation_rpc($1,$2::jsonb,$3,$4,$5,$6,$7::jsonb) AS result",
              [args["p_command_id"], JSON.stringify(args["p_expected_snapshot"]), args["p_expected_fingerprint"], args["p_reason"], args["p_actor_user_id"], args["p_actor_email"], JSON.stringify(args["p_evidence"])],
            );
            return write.rows[0]?.result;
          }
          throw new Error("Unexpected reconciliation RPC " + rpcName);
        });
        return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
      });
      servicePool = databaseModule.pool;
      const serviceIdentity = await servicePool.query(
        "SELECT current_database() AS database_name, inet_server_addr()::text AS server_address",
      );
      expect(serviceIdentity.rows[0]).toMatchObject({ database_name: "bridge_reconciliation_test" });
      expect(serviceIdentity.rows[0]?.server_address).toMatch(/^(127\.0\.0\.1(?:\/32)?|::1|10(?:\.\d{1,3}){3}(?:\/32)?|172\.(?:1[6-9]|2[0-9]|3[01])(?:\.\d{1,3}){2}(?:\/32)?|192\.168(?:\.\d{1,3}){2}(?:\/32)?)$/);
      const claimColumns = await pool.query(
        "SELECT column_name FROM information_schema.columns " +
        "WHERE table_schema='ai_platform' AND table_name='ai_coding_bridge_commands'",
      );
      expect(claimColumns.rows.map(row => row.column_name)).toEqual(expect.arrayContaining([
        "id", "task_id", "external_command_id", "source", "command_type", "instruction",
        "authority_json", "metadata_json", "status", "received_at", "processed_at", "updated_at",
      ]));
      const bridgeService = await import("../localCodingControlBridgeService.js");
      const reconciliationService = await import("../devBridgeCommandReconciliationService.js");
      claimCodingBridgeCommand = bridgeService.claimCodingBridgeCommand;
      previewDevBridgeCommandReconciliation = reconciliationService.previewDevBridgeCommandReconciliation;
      recordDevBridgeCommandReconciliation = reconciliationService.recordDevBridgeCommandReconciliation;
    } catch (error) {
      await servicePool?.end().catch(() => undefined);
      if (previousAppEnv === undefined) delete process.env["APP_ENV"]; else process.env["APP_ENV"] = previousAppEnv;
      if (previousNodeEnv === undefined) delete process.env["NODE_ENV"]; else process.env["NODE_ENV"] = previousNodeEnv;
      if (previousProdDatabaseUrl === undefined) delete process.env["SUPABASE_PROD_DATABASE_URL"]; else process.env["SUPABASE_PROD_DATABASE_URL"] = previousProdDatabaseUrl;
      if (previousDevDatabaseUrl === undefined) delete process.env["SUPABASE_DEV_DATABASE_URL"]; else process.env["SUPABASE_DEV_DATABASE_URL"] = previousDevDatabaseUrl;
      if (previousDevUrl === undefined) delete process.env["SUPABASE_URL_DEV"]; else process.env["SUPABASE_URL_DEV"] = previousDevUrl;
      if (previousDevServiceKey === undefined) delete process.env["SUPABASE_SERVICE_ROLE_KEY_DEV"]; else process.env["SUPABASE_SERVICE_ROLE_KEY_DEV"] = previousDevServiceKey;
      throw error;
    }
  }, 30_000);

  afterAll(async () => {
    try {
      await servicePool?.end().catch(() => undefined);
      if (disposableTargetValidated && fixturePublicWrappersCreated) {
        await pool.query("DROP FUNCTION IF EXISTS public.preview_dev_bridge_command_reconciliation_rpc(uuid)");
        await pool.query("DROP FUNCTION IF EXISTS public.record_dev_bridge_command_reconciliation_rpc(uuid,jsonb,text,text,integer,text,jsonb)");
        await pool.query("DROP FUNCTION IF EXISTS public.read_dev_bridge_reconciliation_entry(uuid)");
      }
      if (disposableTargetValidated && fixtureSchemaCreated) {
        await pool.query("DROP SCHEMA IF EXISTS ai_platform CASCADE");
      }
    } finally {
      await pool.end();
      if (previousAppEnv === undefined) delete process.env["APP_ENV"]; else process.env["APP_ENV"] = previousAppEnv;
      if (previousNodeEnv === undefined) delete process.env["NODE_ENV"]; else process.env["NODE_ENV"] = previousNodeEnv;
      if (previousProdDatabaseUrl === undefined) delete process.env["SUPABASE_PROD_DATABASE_URL"]; else process.env["SUPABASE_PROD_DATABASE_URL"] = previousProdDatabaseUrl;
      if (previousDevDatabaseUrl === undefined) delete process.env["SUPABASE_DEV_DATABASE_URL"]; else process.env["SUPABASE_DEV_DATABASE_URL"] = previousDevDatabaseUrl;
      if (previousDevUrl === undefined) delete process.env["SUPABASE_URL_DEV"]; else process.env["SUPABASE_URL_DEV"] = previousDevUrl;
      if (previousDevServiceKey === undefined) delete process.env["SUPABASE_SERVICE_ROLE_KEY_DEV"]; else process.env["SUPABASE_SERVICE_ROLE_KEY_DEV"] = previousDevServiceKey;
      vi.unstubAllGlobals();
    }
  });
  it("allows only service_role to execute both Owner preview RPC layers", async () => {
    for (const role of ["anon", "authenticated", "aicore_dev_runtime"]) {
      const publicAcl = await pool.query(
        "SELECT has_function_privilege($1, 'public.preview_dev_bridge_command_reconciliation_rpc(uuid)', 'EXECUTE') AS allowed",
        [role],
      );
      const privateAcl = await pool.query(
        "SELECT has_function_privilege($1, 'ai_platform.preview_dev_bridge_command_reconciliation(uuid)', 'EXECUTE') AS allowed",
        [role === "PUBLIC" ? "public" : role],
      );
      expect(publicAcl.rows[0]?.allowed, `${role} public wrapper execute`).toBe(false);
      expect(privateAcl.rows[0]?.allowed, `${role} private function execute`).toBe(false);
    }
    const publicDefaultAcl = await pool.query(
      "SELECT bool_or(x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS allowed FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = 'public.preview_dev_bridge_command_reconciliation_rpc(uuid)'::regprocedure",
    );
    const privateDefaultAcl = await pool.query(
      "SELECT bool_or(x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS allowed FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = 'ai_platform.preview_dev_bridge_command_reconciliation(uuid)'::regprocedure",
    );
    expect(publicDefaultAcl.rows[0]?.allowed).not.toBe(true);
    expect(privateDefaultAcl.rows[0]?.allowed).not.toBe(true);
    const servicePublicAcl = await asRole("service_role", client => client.query(
      "SELECT has_function_privilege(current_user, 'public.preview_dev_bridge_command_reconciliation_rpc(uuid)', 'EXECUTE') AS allowed",
    ));
    const servicePrivateAcl = await asRole("service_role", client => client.query(
      "SELECT has_function_privilege(current_user, 'ai_platform.preview_dev_bridge_command_reconciliation(uuid)', 'EXECUTE') AS allowed",
    ));
    expect(servicePublicAcl.rows[0]?.allowed).toBe(true);
    expect(servicePrivateAcl.rows[0]?.allowed).toBe(true);
    const serviceResult = await asRole("service_role", client => client.query(
      "SELECT public.preview_dev_bridge_command_reconciliation_rpc($1) AS result",
      [commandAck],
    ));
    expect(serviceResult.rows[0]?.result).toMatchObject({
      found: true,
      commandId: commandAck,
      snapshot: { id: commandAck, status: "RECEIVED", responses: [{ kind: "ACK" }] },
      ledgerEntryId: null,
    });
  });

  it("verifies the effective EXECUTE boundary for all six Owner reconciliation RPC functions", async () => {
    const signatures = [
      "ai_platform.read_dev_bridge_reconciliation_entry(uuid)",
      "public.read_dev_bridge_reconciliation_entry(uuid)",
      "ai_platform.preview_dev_bridge_command_reconciliation(uuid)",
      "public.preview_dev_bridge_command_reconciliation_rpc(uuid)",
      "ai_platform.record_dev_bridge_command_reconciliation(uuid,jsonb,text,text,integer,text,jsonb)",
      "public.record_dev_bridge_command_reconciliation_rpc(uuid,jsonb,text,text,integer,text,jsonb)",
    ];
    for (const signature of signatures) {
      const acl = await pool.query(
        "SELECT p.proacl, p.proowner, has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_allowed, " +
        "has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_allowed, " +
        "has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_allowed, " +
        "has_function_privilege('aicore_dev_runtime', p.oid, 'EXECUTE') AS runtime_allowed " +
        "FROM pg_proc p WHERE p.oid = to_regprocedure($1)",
        [signature],
      );
      expect(acl.rowCount, signature).toBe(1);
      expect(acl.rows[0]?.service_allowed, signature).toBe(true);
      expect(acl.rows[0]?.anon_allowed, signature).toBe(false);
      expect(acl.rows[0]?.authenticated_allowed, signature).toBe(false);
      expect(acl.rows[0]?.runtime_allowed, signature).toBe(false);
      const publicAcl = await pool.query(
        "SELECT coalesce(bool_or(x.grantee=0 AND x.privilege_type='EXECUTE'), false) AS allowed " +
        "FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x " +
        "WHERE p.oid = to_regprocedure($1)",
        [signature],
      );
      expect(publicAcl.rows[0]?.allowed, signature).toBe(false);
    }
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

  it("rejects Owner record through the actual RPC when receiver consumes ACK after preview", async () => {
    if (!previewDevBridgeCommandReconciliation || !recordDevBridgeCommandReconciliation) {
      throw new Error("actual reconciliation service was not loaded against the disposable database");
    }
    const preview = await previewDevBridgeCommandReconciliation(commandReceiverFirst);
    expect(preview).toMatchObject({ found: true, eligible: true, reasonCode: "STALE_UNCLAIMED_DEV_WAKE" });
    if (!preview.found || !preview.eligible) throw new Error("receiver-first fixture must be eligible before ACK");
    const rawPreview = await asRole("service_role", client => client.query(
      "SELECT public.preview_dev_bridge_command_reconciliation_rpc($1) AS result",
      [commandReceiverFirst],
    ));
    const expectedSnapshot = rawPreview.rows[0]?.result?.snapshot;
    expect(expectedSnapshot).toBeTruthy();
    await asRole("service_role", async client => {
      await client.query(
        "UPDATE ai_platform.ai_coding_bridge_responses SET acknowledged_at=now() WHERE id=$1",
        [responseReceiverFirst],
      );
      const write = await client.query(
        "SELECT public.record_dev_bridge_command_reconciliation_rpc($1,$2::jsonb,$3,$4,$5,$6,$7::jsonb) AS result",
        [
          commandReceiverFirst,
          JSON.stringify(expectedSnapshot),
          preview.fingerprint,
          "Owner authorized receiver-first ACK race integration test.",
          7,
          "owner@example.test",
          JSON.stringify({ source: "isolated-postgres-integration", scenario: "ack-first-stale-snapshot" }),
        ],
      );
      expect(write.rows[0]?.result).toMatchObject({ recorded: false, code: "STALE_SNAPSHOT" });
    });
    const result = await recordDevBridgeCommandReconciliation({
      commandId: commandReceiverFirst,
      expectedFingerprint: preview.fingerprint,
      reason: "Owner authorized receiver-first ACK race integration test.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toMatchObject({ recorded: false, code: "HOLD", reasonCode: "ACK_ALREADY_CONSUMED" });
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

  it("prevents the actual generic claim function from claiming while Owner reconciliation locks and records the command", async () => {
    if (!claimCodingBridgeCommand) throw new Error("actual claimCodingBridgeCommand was not loaded against the disposable database");
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query(
        "SELECT id FROM ai_platform.ai_coding_bridge_commands WHERE id=$1 FOR UPDATE",
        [commandConcurrentClaim],
      );
      await owner.query(
        "INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger " +
        "(command_id, external_command_id, snapshot_fingerprint, outcome, reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json) " +
        "VALUES ($1, 'dev-chatgpt-wake:race-claim', $2, 'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', " +
        "'Concurrent claim fence test', 7, 'owner@example.test', 'owner', '{}'::jsonb)",
        [commandConcurrentClaim, "f".repeat(64)],
      );

      // The production claim uses FOR UPDATE SKIP LOCKED, so it must skip the
      // Owner-locked row without waiting or changing its status.
      const duringOwnerTransaction = await claimCodingBridgeCommand({
        clientId: "cst-review-worker",
        targetCommandId: commandConcurrentClaim,
      });
      expect(duringOwnerTransaction).toBeNull();

      await owner.query("COMMIT");
      const afterOwnerCommit = await claimCodingBridgeCommand({
        clientId: "cst-review-worker",
        targetCommandId: commandConcurrentClaim,
      });
      expect(afterOwnerCommit).toBeNull();

      const ledger = await pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_reconciliation_ledger WHERE command_id=$1",
        [commandConcurrentClaim],
      );
      expect(ledger.rows[0]?.count).toBe(1);
      const state = await pool.query(
        "SELECT status, metadata_json ? 'claimToken' AS has_claim_token " +
        "FROM ai_platform.ai_coding_bridge_commands WHERE id=$1",
        [commandConcurrentClaim],
      );
      expect(state.rows[0]).toEqual({ status: "RECEIVED", has_claim_token: false });
    } catch (error) {
      await owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      owner.release();
    }
  });

  it("holds Owner reconciliation when the actual generic claim commits first", async () => {
    if (!claimCodingBridgeCommand || !previewDevBridgeCommandReconciliation || !recordDevBridgeCommandReconciliation) {
      throw new Error("actual claim and reconciliation services were not loaded against the disposable database");
    }
    const preview = await previewDevBridgeCommandReconciliation(commandClaimFirst);
    if (!preview.found || !preview.eligible) throw new Error("claim-first fixture must be eligible before claim");
    const claimed = await claimCodingBridgeCommand({
      clientId: "openclaw-dell-chatgpt-wake-dev",
      targetCommandId: commandClaimFirst,
    });
    expect(claimed).not.toBeNull();
    expect(claimed?.status).toBe("PROCESSING");
    expect(claimed?.metadata["claimToken"]).toEqual(expect.any(String));

    const result = await recordDevBridgeCommandReconciliation({
      commandId: commandClaimFirst,
      expectedFingerprint: preview.fingerprint,
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toMatchObject({ recorded: false, code: "HOLD", reasonCode: "COMMAND_NOT_RECEIVED" });

    const state = await pool.query(
      "SELECT status, metadata_json ? 'claimToken' AS has_claim_token " +
      "FROM ai_platform.ai_coding_bridge_commands WHERE id=$1",
      [commandClaimFirst],
    );
    expect(state.rows[0]).toEqual({ status: "PROCESSING", has_claim_token: true });
    const ledger = await pool.query(
      "SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_reconciliation_ledger WHERE command_id=$1",
      [commandClaimFirst],
    );
    expect(ledger.rows[0]?.count).toBe(0);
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
      ).then(
        () => ({ error: null as unknown }),
        (error: unknown) => ({ error }),
      );
      await waitForLockWait(receiverPid);
      await owner.query("COMMIT");
      const ackResult = await ackUpdate;
      expect(ackResult.error).toMatchObject({ message: "BRIDGE_RESPONSE_RECONCILED_IMMUTABLE" });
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
      ).then(
        () => ({ error: null as unknown }),
        (error: unknown) => ({ error }),
      );
      await waitForLockWait(workerPid);
      await owner.query("COMMIT");
      const insertResult = await insertResponse;
      expect(insertResult.error).toMatchObject({ message: "BRIDGE_RESPONSE_RECONCILED_IMMUTABLE" });
    } catch (error) {
      await owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      owner.release();
      worker.release();
    }
  });

  it("fails closed when the persisted Owner role is NULL", async () => {
    if (!previewDevBridgeCommandReconciliation || !recordDevBridgeCommandReconciliation) {
      throw new Error("actual reconciliation service was not loaded against the disposable database");
    }
    const preview = await previewDevBridgeCommandReconciliation(commandOwnerRpc);
    if (!preview.found || !preview.eligible) throw new Error("expected an eligible real Owner preview");
    try {
      await pool.query("ALTER TABLE ai_platform.internal_users ALTER COLUMN role DROP NOT NULL");
      await pool.query("UPDATE ai_platform.internal_users SET role=NULL WHERE id=7");
      const result = await recordDevBridgeCommandReconciliation({
        commandId: commandOwnerRpc,
        expectedFingerprint: preview.fingerprint,
        reason: "Owner NULL-role rejection integration test.",
        actor: { id: 7, email: "owner@example.test", role: "owner" },
      });
      expect(result).toMatchObject({ recorded: false, code: "HOLD", reasonCode: "OWNER_IDENTITY_REJECTED" });
      const ledger = await pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_reconciliation_ledger WHERE command_id=$1",
        [commandOwnerRpc],
      );
      expect(ledger.rows[0]?.count).toBe(0);
    } finally {
      await pool.query("UPDATE ai_platform.internal_users SET role='owner' WHERE id=7");
      await pool.query("ALTER TABLE ai_platform.internal_users ALTER COLUMN role SET NOT NULL");
    }
  });

  it("executes the actual Owner preview-to-record-to-replay path with its returned fingerprint", async () => {
    if (!previewDevBridgeCommandReconciliation || !recordDevBridgeCommandReconciliation) {
      throw new Error("actual reconciliation service was not loaded against the disposable database");
    }
    const commandId = commandOwnerRpc;
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    expect(preview).toMatchObject({
      found: true,
      eligible: true,
      outcome: "CANCELLED_NOT_EXECUTED",
      reasonCode: "STALE_UNCLAIMED_DEV_WAKE",
      commandId,
      status: "RECEIVED",
    });
    if (!preview.found || !preview.eligible) throw new Error("expected an eligible real Owner preview");
    const actor = { id: 7, email: "owner@example.test", role: "owner" };
    const reason = "Owner authorized isolated PostgreSQL reconciliation integration test.";
    const recorded = await recordDevBridgeCommandReconciliation({
      commandId, expectedFingerprint: preview.fingerprint, reason, actor,
    });
    expect(recorded).toMatchObject({
      recorded: true, alreadyRecorded: false, commandId, outcome: "CANCELLED_NOT_EXECUTED",
      fingerprint: preview.fingerprint,
    });
    if (!recorded.recorded) throw new Error("expected the actual service to record reconciliation");
    const replay = await recordDevBridgeCommandReconciliation({
      commandId, expectedFingerprint: preview.fingerprint, reason, actor,
    });
    expect(replay).toMatchObject({
      recorded: true, alreadyRecorded: true, commandId,
      ledgerEntryId: recorded.ledgerEntryId, fingerprint: preview.fingerprint,
    });
    const [ledger, state] = await Promise.all([
      pool.query("SELECT id::text FROM ai_platform.ai_coding_bridge_reconciliation_ledger WHERE command_id=$1", [commandId]),
      pool.query(
        "SELECT c.status, r.kind, r.acknowledged_at FROM ai_platform.ai_coding_bridge_commands c " +
        "JOIN ai_platform.ai_coding_bridge_responses r ON r.command_id=c.id WHERE c.id=$1",
        [commandId],
      ),
    ]);
    expect(ledger.rows).toEqual([{ id: recorded.ledgerEntryId }]);
    expect(state.rows).toEqual([{ status: "RECEIVED", kind: "ACK", acknowledged_at: null }]);
  });
});
