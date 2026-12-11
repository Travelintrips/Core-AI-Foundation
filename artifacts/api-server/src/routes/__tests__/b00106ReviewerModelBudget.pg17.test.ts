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
const table = "ai_platform.ai_agent_service_tokens";
let pool: any;
let database: NonNullable<Parameters<typeof consumeB00106ReviewerModelRequest>[1]>;

async function insert(metadata: Record<string, unknown>, overrides: {
  scopes?: string[];
  expiresAt?: Date;
  createdAt?: Date;
  name?: string;
} = {}) {
  const createdAt = overrides.createdAt ?? new Date(Date.now() - 60_000);
  const expiresAt = overrides.expiresAt ?? new Date(createdAt.getTime() + 9 * 60_000);
  await pool.query(
    `INSERT INTO ${table} (id, name, token_hash, scopes, is_active, created_at, expires_at, metadata)
     VALUES ($1, $2, $3, $4::text[], true, $5, $6, $7::jsonb)`,
    [
      ID, overrides.name ?? B00106_REVIEWER_NAME,
      "synthetic-sha256-not-secret", overrides.scopes ?? ["model:chat"],
      createdAt,
      expiresAt,
      JSON.stringify(metadata),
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
    database = drizzle(pool) as unknown as NonNullable<Parameters<typeof consumeB00106ReviewerModelRequest>[1]>;
    await pool.query("CREATE SCHEMA IF NOT EXISTS ai_platform");
    await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (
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
  });
  beforeEach(async () => { await pool.query(`TRUNCATE TABLE ${table}`); });
  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP TABLE IF EXISTS ${table}`);
      await pool.query("DROP SCHEMA IF EXISTS ai_platform");
      await pool.end();
    }
  });

  it("allows first model turn, then tracks DB counter", async () => {
    await insert(validMetadata());
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(true);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBe(1);
    expect(rows[0].is_active).toBe(true);
  });

  it("accepts the already-approved legacy credential and starts its budget without a generation id", async () => {
    await insert(legacyMetadata());
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(true);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBe(1);
    expect(rows[0].is_active).toBe(true);
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert({ ...legacyMetadata(), generationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
  });

  it("serializes concurrent requests, never exceeds budget, and revokes", async () => {
    await insert(validMetadata());
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      consumeB00106ReviewerModelRequest(ID, database)));
    expect(results.filter(Boolean)).toHaveLength(B00106_REVIEWER_MAX_MODEL_REQUESTS);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.b00106_model_requests_used).toBe(B00106_REVIEWER_MAX_MODEL_REQUESTS);
    expect(rows[0].is_active).toBe(false);
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
  });

  it("fails closed for an expired token", async () => {
    await insert(validMetadata(), {
      createdAt: new Date(Date.now() - 11 * 60_000),
      expiresAt: new Date(Date.now() - 60_000),
    });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
  });

  it("fails closed for a mismatched SHA or shared service scope", async () => {
    await insert({ ...validMetadata(), candidateSha: "f".repeat(40) });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert({ ...validMetadata(), sourceBundleSha256: "f".repeat(64) });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert(validMetadata(), { scopes: ["model:chat", "agent:work"] });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
  });

  it("fails closed on malformed counter, no free retry", async () => {
    await insert({ ...validMetadata(), b00106_model_requests_used: "not-an-integer" });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
  });

  it("does not treat explicit JSON null, numeric strings, or oversized numeric values as a fresh budget", async () => {
    await insert({ ...validMetadata(), b00106_model_requests_used: null });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert({ ...validMetadata(), b00106_model_requests_used: "1" });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
    await pool.query(`TRUNCATE TABLE ${table}`);
    await insert({ ...validMetadata(), b00106_model_requests_used: 2147483648 });
    expect(await consumeB00106ReviewerModelRequest(ID, database)).toBe(false);
  });
});
