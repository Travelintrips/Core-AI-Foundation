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
let tableCreated = false;
let schemaCreated = false;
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
      "SELECT current_database() AS database, current_user AS role, inet_server_port() AS port, inet_server_addr()::text AS address",
    );
    const target = identity.rows[0];
    const serverAddress = typeof target?.address === "string" ? target.address.split("/")[0] : "";
    if (target?.database !== "postgres" || target?.role !== "b00106qa" ||
        target?.port !== 55491 || !["127.0.0.1", "::1"].includes(serverAddress)) {
      throw new Error("B00106_PG17_TEST_TARGET_NOT_ISOLATED");
    }

    const existing = await pool.query("SELECT to_regclass($1) AS relation", [table]);
    if (existing.rows[0]?.relation) {
      throw new Error("B00106_PG17_REFUSING_TO_TOUCH_PREEXISTING_TABLE");
    }
    const schema = await pool.query(
      "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name='ai_platform') AS exists",
    );
    schemaCreated = !schema.rows[0]?.exists;
    if (schemaCreated) await pool.query("CREATE SCHEMA ai_platform");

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
    tableCreated = true;
    process.env["APP_ENV"] = "development";
  });

  beforeEach(async () => {
    if (tableCreated) await pool.query(`TRUNCATE TABLE ${table}`);
  });

  afterAll(async () => {
    if (pool) {
      if (tableCreated) await pool.query(`DROP TABLE ${table}`);
      if (schemaCreated) await pool.query("DROP SCHEMA ai_platform");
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

  it("rechecks lease expiry after waiting for the row lock", async () => {
    await insert(validMetadata(), { expiresAt: new Date(Date.now() + 1200) });
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [ID]);
      const pendingDebit = consumeB00106ReviewerModelRequest(ID, TOKEN_HASH, database);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await blocker.query("COMMIT");
      expect(await pendingDebit).toBe(false);
      const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
      expect(rows[0].metadata.b00106_model_requests_used).toBe(0);
      expect(rows[0].is_active).toBe(true);
    } finally {
      try { await blocker.query("ROLLBACK"); } catch {}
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
