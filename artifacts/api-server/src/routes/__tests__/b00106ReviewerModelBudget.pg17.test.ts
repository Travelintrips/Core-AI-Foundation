import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { drizzle } from "drizzle-orm/node-postgres";
const requireForDb = createRequire(new globalThis.URL("../../../../../lib/db/package.json", import.meta.url));
const { Pool } = requireForDb("pg") as { Pool: new (...args: any[]) => any };
import {
  B00106_REVIEWER_LEGACY_SOURCE_COMMIT,
  B00106_REVIEWER_LEGACY_SOURCE_BUNDLE_SHA256,
  B00106_REVIEWER_ISSUER_SOURCE,
  B00106_REVIEWER_LEGACY_ISSUER_SOURCE,
} from "../agentRuntimeOpenAiPolicy.js";
import {
  B00106_REVIEWER_MAX_MODEL_REQUESTS,
  consumeB00106ReviewerModelRequest,
} from "../b00106ReviewerModelBudget.js";

const BASE_URL = "postgresql://b00106qa@127.0.0.1:55491/postgres";
const enabled = process.env["B00106_PG17_LOCAL_URL"] === BASE_URL;
const TEST_CANDIDATE_SHA = "e".repeat(40);
const TEST_SOURCE_BUNDLE_SHA256 = "f".repeat(64);
const ID = "11111111-1111-4111-8111-111111111111";
const TOKEN_HASH = "a".repeat(64);
const OLD_TOKEN_HASH = "b".repeat(64);
const table = "ai_platform.ai_agent_service_tokens";
let adminPool: any;
let pool: any;
let databaseName: string | null = null;
let databaseOid: string | null = null;
let databaseComment: string | null = null;
let schemaOid: string | null = null;
let tableOid: string | null = null;
let database: NonNullable<Parameters<typeof consumeB00106ReviewerModelRequest>[2]>;
const originalAppEnv = process.env["APP_ENV"];
const originalCandidateSha = process.env["B00106_REVIEWER_CANDIDATE_SHA"];
const originalBundleSha = process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"];

function quoteIdentifier(value: string): string {
  if (!/^[a-z0-9_]+$/.test(value)) throw new Error("B00106_TEST_DATABASE_IDENTIFIER_INVALID");
  return '"' + value + '"';
}

function isPrivateServerAddress(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const address = value.split("/")[0].replace(/^::ffff:/i, "");
  const octets = address.split(".").map(Number);
  const privateIPv4 = octets.length === 4 &&
    octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) && (
      octets[0] === 10 ||
      (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
      (octets[0] === 192 && octets[1] === 168) ||
      octets[0] === 127
    );
  return privateIPv4 || address === "::1" || /^(?:fc|fd)/i.test(address);
}

function assertPostgres17Identity(target: any, expectedDatabase: string): void {
  if (target?.database !== expectedDatabase || target?.role !== "b00106qa" ||
      ![5432, 55491].includes(target?.port) ||
      !isPrivateServerAddress(target?.address) ||
      target?.version_num < 170000 || target?.version_num >= 180000) {
    throw new Error("B00106_PG17_TEST_TARGET_NOT_ISOLATED");
  }
}

async function insert(metadata: Record<string, unknown>, overrides: {
  scopes?: string[];
  expiresAt?: Date;
  createdAt?: Date;
  name?: string;
  tokenHash?: string;
} = {}) {
  const createdAt = overrides.createdAt ?? new Date(Date.now() - 60_000);
  const expiresAt = overrides.expiresAt ?? new Date(createdAt.getTime() + 9 * 60_000);
  await pool.query(
    `INSERT INTO ${table} (id, name, token_hash, scopes, is_active, created_at, expires_at, metadata)
     VALUES ($1, $2, $3, $4::text[], true, $5, $6, $7::jsonb)`,
    [
      ID, overrides.name ?? "openclaw-pc-worker-413",
      overrides.tokenHash ?? TOKEN_HASH, overrides.scopes ?? ["model:chat"],
      createdAt, expiresAt, JSON.stringify(metadata),
    ],
  );
}

async function assertOwnedTestTable(client: any): Promise<void> {
  if (!tableOid || !schemaOid) throw new Error("B00106_TEST_OBJECT_OWNERSHIP_NOT_ESTABLISHED");
  await client.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  const result = await client.query(
    `SELECT c.oid::text AS table_oid, n.oid::text AS schema_oid,
            pg_get_userbyid(c.relowner) AS table_owner,
            pg_get_userbyid(n.nspowner) AS schema_owner,
            current_user AS current_role, current_database() AS current_database
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='ai_platform' AND c.relname='ai_agent_service_tokens' AND c.relkind='r'`,
  );
  if (result.rows[0]?.table_oid !== tableOid || result.rows[0]?.schema_oid !== schemaOid ||
      result.rows[0]?.table_owner !== "b00106qa" || result.rows[0]?.schema_owner !== "b00106qa" ||
      result.rows[0]?.current_role !== "b00106qa" || result.rows[0]?.current_database !== databaseName) {
    throw new Error("B00106_TEST_TABLE_OR_SCHEMA_OWNERSHIP_CHANGED");
  }
}

async function resetTestTable(): Promise<void> {
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await assertOwnedTestTable(client);
    await client.query(`TRUNCATE TABLE ${table}`);
    await client.query("COMMIT");
    transactionOpen = false;
  } finally {
    if (transactionOpen) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    client.release();
  }
}

const validMetadata = () => ({
  source: B00106_REVIEWER_ISSUER_SOURCE,
  purpose: "source-only-review",
  candidateSha: TEST_CANDIDATE_SHA,
  sourceBundleSha256: TEST_SOURCE_BUNDLE_SHA256,
  generationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  b00106_model_requests_used: 0,
});

const legacyMetadata = () => ({
  source: B00106_REVIEWER_LEGACY_ISSUER_SOURCE,
  purpose: "source-only-review",
  candidateSha: B00106_REVIEWER_LEGACY_SOURCE_COMMIT,
  sourceBundleSha256: B00106_REVIEWER_LEGACY_SOURCE_BUNDLE_SHA256,
});

describe.skipIf(!enabled)("B001-06 atomic budget against a disposable PostgreSQL 17 database", () => {
  beforeAll(async () => {
    process.env["APP_ENV"] = "development";
    process.env["B00106_REVIEWER_CANDIDATE_SHA"] = TEST_CANDIDATE_SHA;
    process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"] = TEST_SOURCE_BUNDLE_SHA256;

    adminPool = new Pool({ connectionString: BASE_URL, max: 4, connectionTimeoutMillis: 2500 });
    const adminIdentity = await adminPool.query(
      `SELECT current_database() AS database, current_user AS role,
              inet_server_port() AS port, inet_server_addr()::text AS address,
              current_setting('server_version_num')::integer AS version_num,
              r.rolsuper AS is_superuser, r.rolcreatedb AS can_create_database
       FROM pg_roles r WHERE r.rolname=current_user`,
    );
    const admin = adminIdentity.rows[0];
    assertPostgres17Identity(admin, "postgres");
    if (admin?.is_superuser !== true && admin?.can_create_database !== true) {
      throw new Error("B00106_TEST_ROLE_CANNOT_CREATE_DISPOSABLE_DATABASE");
    }

    const runId = randomUUID().replace(/-/g, "");
    databaseName = "b00106qa_test_" + runId;
    databaseComment = "B00106_PG17_TEST_RUN:" + runId;
    const databaseIdentifier = quoteIdentifier(databaseName);
    const existing = await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [databaseName]);
    if (existing.rows.length !== 0) throw new Error("B00106_TEST_DATABASE_NAME_COLLISION");

    await adminPool.query(`CREATE DATABASE ${databaseIdentifier} OWNER b00106qa TEMPLATE template0`);
    await adminPool.query(`COMMENT ON DATABASE ${databaseIdentifier} IS '${databaseComment}'`);

    const createdDatabase = await adminPool.query(
      `SELECT d.oid::text AS oid, r.rolname AS owner,
              shobj_description(d.oid, 'pg_database') AS comment
       FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba WHERE d.datname=$1`,
      [databaseName],
    );
    if (createdDatabase.rows[0]?.owner !== "b00106qa" ||
        createdDatabase.rows[0]?.comment !== databaseComment ||
        typeof createdDatabase.rows[0]?.oid !== "string") {
      throw new Error("B00106_TEST_DATABASE_OWNERSHIP_NOT_ESTABLISHED");
    }
    databaseOid = createdDatabase.rows[0].oid;

    const testUrl = BASE_URL.replace(/\/postgres$/, "/" + databaseName);
    pool = new Pool({ connectionString: testUrl, max: 16, connectionTimeoutMillis: 2500 });
    database = drizzle(pool) as unknown as NonNullable<Parameters<typeof consumeB00106ReviewerModelRequest>[2]>;
    const testIdentity = await pool.query(
      `SELECT current_database() AS database, current_user AS role,
              inet_server_port() AS port, inet_server_addr()::text AS address,
              current_setting('server_version_num')::integer AS version_num`,
    );
    assertPostgres17Identity(testIdentity.rows[0], databaseName);

    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const existingSchema = await client.query(
        "SELECT oid::text AS oid FROM pg_namespace WHERE nspname='ai_platform'",
      );
      const existingTable = await client.query("SELECT to_regclass('ai_platform.ai_agent_service_tokens') AS relation");
      if (existingSchema.rows.length !== 0 || existingTable.rows[0]?.relation) {
        throw new Error("B00106_REFUSING_TO_TOUCH_PREEXISTING_TEST_SCHEMA_OR_TABLE");
      }
      await client.query("CREATE SCHEMA ai_platform AUTHORIZATION b00106qa");
      await client.query(`CREATE TABLE ${table} (
        id uuid PRIMARY KEY,
        name text NOT NULL UNIQUE,
        token_hash text NOT NULL UNIQUE,
        scopes text[] NOT NULL,
        is_active boolean NOT NULL DEFAULT true,
        last_used_at timestamptz,
        expires_at timestamptz,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      const createdObjects = await client.query(
        `SELECT n.oid::text AS schema_oid, c.oid::text AS table_oid
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='ai_platform' AND c.relname='ai_agent_service_tokens' AND c.relkind='r'`,
      );
      schemaOid = createdObjects.rows[0]?.schema_oid ?? null;
      tableOid = createdObjects.rows[0]?.table_oid ?? null;
      if (!schemaOid || !tableOid) throw new Error("B00106_TEST_OBJECT_OIDS_MISSING");
      await client.query("COMMIT");
      transactionOpen = false;
    } finally {
      if (transactionOpen) {
        try { await client.query("ROLLBACK"); } catch {}
      }
      client.release();
    }
  });

  beforeEach(async () => {
    await resetTestTable();
  });

  afterAll(async () => {
    let cleanupError: unknown = null;
    try {
      if (pool && databaseName && databaseOid && databaseComment && schemaOid && tableOid) {
        const objects = await pool.query(
          `SELECT
             (SELECT count(*)::integer FROM pg_namespace
              WHERE nspname NOT IN ('pg_catalog','information_schema','public')
                AND nspname !~ '^pg_') AS custom_schemas,
             (SELECT count(*)::integer FROM pg_class c
              JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='ai_platform' AND c.relkind IN ('r','p','v','m','S','f')) AS user_relations,
             (SELECT count(*)::integer FROM pg_class c
              JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='ai_platform' AND c.relname='ai_agent_service_tokens'
                AND c.oid=$1::oid
                AND pg_get_userbyid(c.relowner)='b00106qa'
                AND pg_get_userbyid(n.nspowner)='b00106qa') AS owned_table`,
          [tableOid],
        );
        if (objects.rows[0]?.custom_schemas !== 1 ||
            objects.rows[0]?.user_relations !== 1 ||
            objects.rows[0]?.owned_table !== 1) {
          throw new Error("B00106_TEST_DATABASE_CONTAINS_UNEXPECTED_OBJECTS; PRESERVING_DATABASE");
        }
        await pool.end();
        pool = null;

        const databaseInfo = await adminPool.query(
          `SELECT d.oid::text AS oid, r.rolname AS owner,
                  shobj_description(d.oid, 'pg_database') AS comment
           FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba WHERE d.datname=$1`,
          [databaseName],
        );
        if (databaseInfo.rows[0]?.oid !== databaseOid ||
            databaseInfo.rows[0]?.owner !== "b00106qa" ||
            databaseInfo.rows[0]?.comment !== databaseComment) {
          throw new Error("B00106_REFUSING_TO_DROP_DATABASE_WITH_CHANGED_IDENTITY");
        }
        const connections = await adminPool.query(
          "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=$1",
          [databaseName],
        );
        if (connections.rows[0]?.count !== 0) {
          throw new Error("B00106_REFUSING_TO_DROP_DATABASE_WITH_ACTIVE_CONNECTIONS");
        }
        await adminPool.query(`DROP DATABASE ${quoteIdentifier(databaseName)}`);
      }
    } catch (error) {
      cleanupError = error;
    } finally {
      if (pool) {
        try { await pool.end(); } catch {}
      }
      if (adminPool) {
        try { await adminPool.end(); } catch {}
      }
      if (originalAppEnv === undefined) delete process.env["APP_ENV"];
      else process.env["APP_ENV"] = originalAppEnv;
      if (originalCandidateSha === undefined) delete process.env["B00106_REVIEWER_CANDIDATE_SHA"];
      else process.env["B00106_REVIEWER_CANDIDATE_SHA"] = originalCandidateSha;
      if (originalBundleSha === undefined) delete process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"];
      else process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"] = originalBundleSha;
    }
    if (cleanupError) throw cleanupError;
  });

  it("allows first modern model turn, then tracks DB counter", async () => {
    await insert(validMetadata());
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(true);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBe(1);
    expect(rows[0].is_active).toBe(true);
  });

  it("does not allow a legacy credential to consume model budget", async () => {
    await insert(legacyMetadata());
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBeUndefined();
    expect(rows[0].is_active).toBe(true);
  });

  it("rejects an old authenticated token after rotation and leaves the new generation budget unchanged", async () => {
    await insert(validMetadata(), { tokenHash: TOKEN_HASH });
    await pool.query(`UPDATE ${table} SET token_hash=$2 WHERE id=$1`, [ID, OLD_TOKEN_HASH]);
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
    let result = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(result.rows[0].metadata.b00106_model_requests_used).toBe(0);
    expect(result.rows[0].is_active).toBe(true);
    expect(await consumeB00106ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(true);
    result = await pool.query(`SELECT metadata FROM ${table} WHERE id=$1`, [ID]);
    expect(result.rows[0].metadata.b00106_model_requests_used).toBe(1);
  });

  it("serializes concurrent requests, never exceeds budget, and revokes", async () => {
    await insert(validMetadata());
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)));
    expect(results.filter(Boolean)).toHaveLength(B00106_REVIEWER_MAX_MODEL_REQUESTS);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBe(B00106_REVIEWER_MAX_MODEL_REQUESTS);
    expect(rows[0].is_active).toBe(false);
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
  });

  it("rechecks lease expiry only after the debit is confirmed waiting on the row lock", async () => {
    const expiresAt = new Date(Date.now() + 2500);
    await insert(validMetadata(), { expiresAt });
    const blocker = await pool.connect();
    let blockerTransactionOpen = false;
    let pendingDebit: Promise<boolean> | null = null;
    try {
      await blocker.query("BEGIN");
      blockerTransactionOpen = true;
      const blockerPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await blocker.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [ID]);

      pendingDebit = consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database);
      let observedLockWait = false;
      const waitDeadline = Date.now() + 1500;
      while (!observedLockWait && Date.now() < waitDeadline) {
        const waiting = await pool.query(
          `SELECT pid FROM pg_stat_activity
           WHERE datname=current_database()
             AND wait_event_type='Lock'
             AND $1 = ANY(pg_blocking_pids(pid))
             AND query ILIKE '%ai_agent_service_tokens%'`,
          [blockerPid],
        );
        observedLockWait = waiting.rows.length > 0;
        if (!observedLockWait) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!observedLockWait) throw new Error("B00106_DEBIT_DID_NOT_WAIT_ON_HELD_REVIEWER_ROW_LOCK");

      const waitUntilAfterExpiry = Math.max(0, expiresAt.getTime() + 100 - Date.now());
      await new Promise((resolve) => setTimeout(resolve, waitUntilAfterExpiry));
      await blocker.query("COMMIT");
      blockerTransactionOpen = false;
      expect(await pendingDebit).toBe(false);
      const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
      expect(rows[0].metadata.b00106_model_requests_used).toBe(0);
      expect(rows[0].is_active).toBe(true);
    } finally {
      if (blockerTransactionOpen) {
        try { await blocker.query("ROLLBACK"); } catch {}
      }
      if (pendingDebit) await pendingDebit.catch(() => false);
      blocker.release();
    }
  });

  it("fails closed for an expired token", async () => {
    await insert(validMetadata(), {
      createdAt: new Date(Date.now() - 11 * 60_000),
      expiresAt: new Date(Date.now() - 60_000),
    });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
  });

  it("fails closed for a mismatched SHA or shared service scope", async () => {
    await insert({ ...validMetadata(), candidateSha: "f".repeat(40) });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
    await resetTestTable();
    await insert({ ...validMetadata(), sourceBundleSha256: "a".repeat(64) });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
    await resetTestTable();
    await insert(validMetadata(), { scopes: ["model:chat", "agent:work"] });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
  });

  it("fails closed on malformed counter, with no free retry", async () => {
    await insert({ ...validMetadata(), b00106_model_requests_used: "not-an-integer" });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
  });

  it("accepts an integral JSONB decimal counter consistently with the JavaScript status parser", async () => {
    await insert(validMetadata());
    await pool.query(
      `UPDATE ${table} SET metadata = jsonb_set(metadata, '{b00106_model_requests_used}', '1.0'::jsonb, true) WHERE id=$1`,
      [ID],
    );
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(true);
    const { rows } = await pool.query(`SELECT metadata FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBe(2);
  });

  it("does not treat explicit JSON null, numeric strings, or oversized numeric values as a fresh budget", async () => {
    await insert({ ...validMetadata(), b00106_model_requests_used: null });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
    await resetTestTable();
    await insert({ ...validMetadata(), b00106_model_requests_used: "1" });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
    await resetTestTable();
    await insert({ ...validMetadata(), b00106_model_requests_used: 2147483648 });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
  });
});
