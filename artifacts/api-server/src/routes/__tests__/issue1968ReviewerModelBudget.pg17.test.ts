import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  ISSUE1968_REVIEW_TARGET_SHA,
  ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
  ISSUE1968_REVIEW_TARGET_REPO,
  ISSUE1968_REVIEW_TARGET_PR,
  ISSUE1968_REVIEWER_NAME,
  ISSUE1968_REVIEWER_TTL_MS,
  ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS,
  consumeIssue1968ReviewerModelRequest,
} from "../issue1968ReviewerModelBudget.js";

const URL = "postgresql://issue1968qa:issue1968qa@127.0.0.1:55492/issue1968qa";
const enabled = process.env["ISSUE1968_PG17_LOCAL_URL"] === URL;
const ID = "22222222-2222-4222-8222-222222222222";
const OLD_TOKEN_HASH = "a".repeat(64);
const NEW_TOKEN_HASH = "b".repeat(64);
const OLD_GENERATION_ID = "11111111-1111-4111-8111-111111111111";
const NEW_GENERATION_ID = "22222222-2222-4222-8222-222222222222";
const table = "ai_platform.ai_agent_service_tokens";
const requireForDb = createRequire(new globalThis.URL("../../../../../lib/db/package.json", import.meta.url));
const { Pool } = requireForDb("pg") as { Pool: new (...args: any[]) => any };
let pool: any;
let database: NonNullable<Parameters<typeof consumeIssue1968ReviewerModelRequest>[2]>;

function leaseMetadata(issuedAt: Date, overrides: Record<string, unknown> = {}) {
  return {
    source: "owner-issue1968-one-time-issuance",
    issuedAt: issuedAt.toISOString(),
    generationId: OLD_GENERATION_ID,
    issue: 1968,
    environment: "CST-DEV",
    purpose: "source-only-review",
    reviewerAgent: "cst-engineering-reviewer",
    executorAgent: "gpt02-dev",
    reviewTargetRepo: ISSUE1968_REVIEW_TARGET_REPO,
    reviewTargetPr: ISSUE1968_REVIEW_TARGET_PR,
    reviewTargetSha: ISSUE1968_REVIEW_TARGET_SHA,
    reviewTargetPatchSha256: ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
    ...overrides,
  };
}

async function insert(overrides: {
  tokenHash?: string;
  scopes?: string[];
  issuedAt?: Date;
  expiresAt?: Date;
  metadata?: Record<string, unknown>;
} = {}) {
  const issuedAt = overrides.issuedAt ?? new Date(Date.now() - 60_000);
  const expiresAt = overrides.expiresAt ?? new Date(issuedAt.getTime() + ISSUE1968_REVIEWER_TTL_MS);
  await pool.query(
    `INSERT INTO ${table}
      (id, name, token_hash, scopes, is_active, created_at, expires_at, metadata)
     VALUES ($1, $2, $3, $4::text[], true, $5, $6, $7::jsonb)`,
    [
      ID,
      ISSUE1968_REVIEWER_NAME,
      overrides.tokenHash ?? OLD_TOKEN_HASH,
      overrides.scopes ?? ["model:chat"],
      new Date(Date.now() - 24 * 60 * 60_000),
      expiresAt,
      JSON.stringify(overrides.metadata ?? leaseMetadata(issuedAt)),
    ],
  );
}

describe.skipIf(!enabled)("Issue #1968 reviewer atomic budget against isolated PostgreSQL 17", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 16, connectionTimeoutMillis: 2500 });
    database = drizzle(pool) as unknown as NonNullable<Parameters<typeof consumeIssue1968ReviewerModelRequest>[2]>;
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

  beforeEach(async () => {
    await pool.query(`DELETE FROM ${table} WHERE id=$1`, [ID]);
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP TABLE IF EXISTS ${table}`);
      await pool.query("DROP SCHEMA IF EXISTS ai_platform");
      await pool.end();
    }
  });

  it("serializes concurrent requests and revokes after exactly four accepted model turns", async () => {
    await insert();
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)));
    expect(results.filter(Boolean)).toHaveLength(ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS);
    const { rows } = await pool.query(`SELECT metadata, is_active FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.issue1968_model_requests_used).toBe(ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS);
    expect(rows[0].is_active).toBe(false);
    expect(await consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(false);
  });

  it("rejects an in-flight request authenticated with the previous token hash after renewal", async () => {
    await insert();
    expect(await consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(true);

    const renewedAt = new Date();
    const renewedExpiry = new Date(renewedAt.getTime() + ISSUE1968_REVIEWER_TTL_MS);
    await pool.query(
      `UPDATE ${table}
          SET token_hash=$2, is_active=true, expires_at=$3, updated_at=now(), metadata=$4::jsonb
        WHERE id=$1`,
      [ID, NEW_TOKEN_HASH, renewedExpiry, JSON.stringify(leaseMetadata(renewedAt, { generationId: NEW_GENERATION_ID }))],
    );

    expect(await consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(false);
    expect(await consumeIssue1968ReviewerModelRequest(ID, NEW_TOKEN_HASH, database)).toBe(true);
    const { rows } = await pool.query(`SELECT metadata FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].metadata.issue1968_model_requests_used).toBe(1);
  });

  it("prevents a stale renewal or revoke from affecting a replacement generation", async () => {
    await insert({ metadata: leaseMetadata(new Date(Date.now() - 60_000), { generationId: OLD_GENERATION_ID }) });
    await pool.query(`UPDATE ${table} SET is_active=false WHERE id=$1`, [ID]);
    const renewedAt = new Date();
    const renewedExpiry = new Date(renewedAt.getTime() + ISSUE1968_REVIEWER_TTL_MS);
    const renewal = await pool.query(
      `UPDATE ${table}
          SET token_hash=$2, is_active=true, expires_at=$3, metadata=$4::jsonb
        WHERE id=$1
          AND metadata->>'generationId'=$5
          AND (is_active=false OR expires_at <= clock_timestamp())
        RETURNING id`,
      [ID, NEW_TOKEN_HASH, renewedExpiry, JSON.stringify(leaseMetadata(renewedAt, { generationId: NEW_GENERATION_ID })), OLD_GENERATION_ID],
    );
    expect(renewal.rowCount).toBe(1);

    const staleRenewal = await pool.query(
      `UPDATE ${table}
          SET token_hash=$2, is_active=true, expires_at=$3, metadata=$4::jsonb
        WHERE id=$1 AND metadata->>'generationId'=$5
        RETURNING id`,
      [ID, OLD_TOKEN_HASH, new Date(Date.now() + ISSUE1968_REVIEWER_TTL_MS), JSON.stringify(leaseMetadata(new Date(), { generationId: OLD_GENERATION_ID })), OLD_GENERATION_ID],
    );
    expect(staleRenewal.rowCount).toBe(0);

    const staleRevoke = await pool.query(
      `UPDATE ${table} SET is_active=false
        WHERE id=$1 AND is_active=true AND metadata->>'generationId'=$2
        RETURNING id`,
      [ID, OLD_GENERATION_ID],
    );
    expect(staleRevoke.rowCount).toBe(0);
    const { rows } = await pool.query(`SELECT is_active, metadata FROM ${table} WHERE id=$1`, [ID]);
    expect(rows[0].is_active).toBe(true);
    expect(rows[0].metadata.generationId).toBe(NEW_GENERATION_ID);
  });

  it("rejects a request that waits on a row lock until after lease expiry", async () => {
    const issuedAt = new Date(Date.now() - 9 * 60_000);
    await insert({
      issuedAt,
      expiresAt: new Date(Date.now() + 2_500),
      metadata: leaseMetadata(issuedAt, { generationId: OLD_GENERATION_ID }),
    });
    const lockClient = await pool.connect();
    try {
      await lockClient.query("BEGIN");
      await lockClient.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [ID]);
      const pendingAdmission = consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database);
      await new Promise(resolve => setTimeout(resolve, 2_800));
      await lockClient.query("COMMIT");
      expect(await pendingAdmission).toBe(false);
    } finally {
      await lockClient.query("ROLLBACK").catch(() => undefined);
      lockClient.release();
    }
  });

  it("rejects a wrong token hash, wrong scope, or wrong review-target SHA", async () => {
    await insert();
    expect(await consumeIssue1968ReviewerModelRequest(ID, NEW_TOKEN_HASH, database)).toBe(false);

    await pool.query(`UPDATE ${table} SET scopes=$2::text[] WHERE id=$1`, [ID, ["model:chat", "agent:work"]]);
    expect(await consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(false);

    await pool.query(
      `UPDATE ${table} SET scopes=$2::text[], metadata=jsonb_set(metadata, '{reviewTargetSha}', to_jsonb($3::text)) WHERE id=$1`,
      [ID, ["model:chat"], "f".repeat(40)],
    );
    expect(await consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(false);
  });

  it("rejects a wrong target repository or pull request number", async () => {
    await insert({ metadata: leaseMetadata(new Date(Date.now() - 60_000), { reviewTargetRepo: "Travelintrips/Core-AI-Foundation" }) });
    expect(await consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(false);
    await pool.query(`DELETE FROM ${table} WHERE id=$1`, [ID]);
    await insert({ metadata: leaseMetadata(new Date(Date.now() - 60_000), { reviewTargetPr: 1984 }) });
    expect(await consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(false);
  });

  it("fails closed for an expired lease", async () => {
    const issuedAt = new Date(Date.now() - 20 * 60_000);
    await insert({
      issuedAt,
      expiresAt: new Date(Date.now() - 10 * 60_000),
    });
    expect(await consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).toBe(false);
  });

  it("fails closed for a malformed request counter", async () => {
    await insert({ metadata: leaseMetadata(new Date(Date.now() - 60_000), { issue1968_model_requests_used: "not-an-integer" }) });
    await expect(consumeIssue1968ReviewerModelRequest(ID, OLD_TOKEN_HASH, database)).rejects.toThrow();
  });
});
