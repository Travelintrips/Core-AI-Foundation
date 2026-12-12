import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { drizzle } from "drizzle-orm/node-postgres";
// Use the already installed workspace DB driver; do not change the lockfile.
const requireForDb = createRequire(new globalThis.URL("../../../../../lib/db/package.json", import.meta.url));
const { Pool } = requireForDb("pg") as { Pool: new (...args: any[]) => any };
import {
  B00106_REVIEWER_SOURCE_COMMIT,
  B00106_REVIEWER_SOURCE_BUNDLE_SHA256,
  B00106_REVIEWER_MAX_MODEL_REQUESTS,
  consumeB00106ReviewerModelRequest,
} from "../b00106ReviewerModelBudget.js";
import {
  B00106_REVIEWER_ISSUER_SOURCE,
  B00106_REVIEWER_LEGACY_ISSUER_SOURCE,
  B00106_REVIEWER_NAME,
} from "../agentRuntimeOpenAiPolicy.js";

const URL = "postgresql://b00106qa@127.0.0.1:55491/postgres";
const enabled = process.env["B00106_PG17_LOCAL_URL"] === URL;
const ID = "11111111-1111-4111-8111-111111111111";
const TOKEN_HASH = "a".repeat(64);
const OLD_TOKEN_HASH = "b".repeat(64);
const table = "ai_platform.ai_agent_service_tokens";
let pool: any;
let tableOid: string | null = null;
let schemaOid: string | null = null;
let database: NonNullable<Parameters<typeof consumeB00106ReviewerModelRequest>[2]>;
const originalAppEnv = process.env["APP_ENV"];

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
      ID, overrides.name ?? B00106_REVIEWER_NAME,
      overrides.tokenHash ?? TOKEN_HASH, overrides.scopes ?? ["model:chat"],
      createdAt, expiresAt, JSON.stringify(metadata),
    ],
  );
}

async function assertOwnedTestTable() {
  if (!tableOid) throw new Error("B00106_PG17_TEST_TABLE_NOT_CREATED_BY_THIS_RUN");
  const current = await pool.query("SELECT to_regclass($1)::oid::text AS oid", [table]);
  if (current.rows[0]?.oid !== tableOid) {
    throw new Error("B00106_PG17_TEST_TABLE_OWNERSHIP_CHANGED");
  }
}

const validMetadata = () => ({
  source: B00106_REVIEWER_ISSUER_SOURCE,
  purpose: "source-only-review",
  candidateSha: B00106_REVIEWER_SOURCE_COMMIT,
  sourceBundleSha256: B00106_REVIEWER_SOURCE_BUNDLE_SHA256,
  generationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  b00106_model_requests_used: 0,
});

const legacyMetadata = () => ({
  source: B00106_REVIEWER_LEGACY_ISSUER_SOURCE,
  purpose: "source-only-review",
  candidateSha: B00106_REVIEWER_SOURCE_COMMIT,
  sourceBundleSha256: B00106_REVIEWER_SOURCE_BUNDLE_SHA256,
});

describe.skipIf(!enabled)("B001-06 atomic budget against isolated local PostgreSQL 17", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 16, connectionTimeoutMillis: 2500 });
    database = drizzle(pool) as unknown as NonNullable<Parameters<typeof consumeB00106ReviewerModelRequest>[2]>;

    const identity = await pool.query(
      "SELECT current_database() AS database, current_user AS role, inet_server_port() AS port, inet_server_addr()::text AS address, current_setting('server_version_num')::integer AS version_num",
    );
    const target = identity.rows[0];
    const serverAddress = typeof target?.address === "string"
      ? target.address.split("/")[0].replace(/^::ffff:/i, "")
      : "";
    const octets = serverAddress.split(".").map(Number);
    const privateIPv4 = octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) && (
      octets[0] === 10 ||
      (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
      (octets[0] === 192 && octets[1] === 168) ||
      octets[0] === 127
    );
    const privateIPv6 = serverAddress === "::1" || /^(?:fc|fd)/i.test(serverAddress);
    // The test always connects to 127.0.0.1:55491. Local PostgreSQL
    // listens on 55491 directly; the GitHub service container maps runner
    // port 55491 to its internal PostgreSQL port 5432.
    if (target?.database !== "postgres" || target?.role !== "b00106qa" ||
        ![5432, 55491].includes(target?.port) || !(privateIPv4 || privateIPv6) ||
        target?.version_num < 170000 || target?.version_num >= 180000) {
      throw new Error("B00106_PG17_TEST_TARGET_NOT_ISOLATED");
    }

    const existing = await pool.query("SELECT to_regclass($1) AS relation", [table]);
    if (existing.rows[0]?.relation) {
      throw new Error("B00106_PG17_REFUSING_TO_TOUCH_PREEXISTING_TABLE");
    }
    const schema = await pool.query(
      "SELECT oid::text AS oid FROM pg_namespace WHERE nspname='ai_platform'",
    );
    if (!schema.rows[0]?.oid) {
      await pool.query("CREATE SCHEMA ai_platform");
      const createdSchema = await pool.query(
        "SELECT oid::text AS oid FROM pg_namespace WHERE nspname='ai_platform'",
      );
      schemaOid = createdSchema.rows[0]?.oid ?? null;
    }

    // CREATE (not IF NOT EXISTS) proves this run created the exact test table.
    await pool.query(`CREATE TABLE ${table} (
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
    const createdTable = await pool.query("SELECT to_regclass($1)::oid::text AS oid", [table]);
    tableOid = createdTable.rows[0]?.oid ?? null;
    if (!tableOid) throw new Error("B00106_PG17_TEST_TABLE_OID_MISSING");
    process.env["APP_ENV"] = "development";
  });

  beforeEach(async () => {
    await assertOwnedTestTable();
    await pool.query(`TRUNCATE TABLE ${table}`);
  });

  afterAll(async () => {
    if (pool) {
      if (tableOid) {
        const currentTable = await pool.query("SELECT to_regclass($1)::oid::text AS oid", [table]);
        if (currentTable.rows[0]?.oid === tableOid) {
          await pool.query(`DROP TABLE ${table}`);
        }
      }
      if (schemaOid) {
        const currentSchema = await pool.query(
          "SELECT oid::text AS oid FROM pg_namespace WHERE nspname='ai_platform'",
        );
        if (currentSchema.rows[0]?.oid === schemaOid) {
          const objects = await pool.query(
            "SELECT count(*)::integer AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='ai_platform'",
          );
          if (objects.rows[0]?.count === 0) await pool.query("DROP SCHEMA ai_platform");
        }
      }
      await pool.end();
    }
    if (originalAppEnv === undefined) delete process.env["APP_ENV"];
    else process.env["APP_ENV"] = originalAppEnv;
  });

  it("allows first model turn, then tracks DB counter", async () => {
    await insert(validMetadata());
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(true);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBe(1);
    expect(rows[0].is_active).toBe(true);
  });

  it("accepts the already-approved legacy credential without a generation ID", async () => {
    await insert(legacyMetadata());
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(true);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBe(1);
    expect(rows[0].is_active).toBe(true);
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert({ ...legacyMetadata(), generationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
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

  it("rechecks lease expiry after the debit is confirmed waiting for the row lock", async () => {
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
      const waitDeadline = Date.now() + 1000;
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
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert({ ...validMetadata(), sourceBundleSha256: "f".repeat(64) });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
    await pool.query(`TRUNCATE TABLE ${table}`);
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
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert({ ...validMetadata(), b00106_model_requests_used: "1" });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert({ ...validMetadata(), b00106_model_requests_used: 2147483648 });
    expect(await consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database)).toBe(false);
  });
});
