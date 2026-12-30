import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  if (process.env.AUTOMATED_OWNER_REVIEW_PG17_TEST_ENABLED !== "true") {
    return {
      db: {},
      automatedOwnerReviewReceiptsTable: {},
      __pool: { query: async () => { throw new Error("AUTOMATED_OWNER_REVIEW_PG17_TEST_DISABLED"); }, end: async () => {} },
    };
  }
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { createRequire } = await import("node:module");
  const requireFromDb = createRequire(new URL("../../../../../lib/db/package.json", import.meta.url));
  const pg = requireFromDb("pg");
  const { pgSchema, uuid, integer, text, timestamp } = await import("drizzle-orm/pg-core");
  const schema = pgSchema("ai_platform");
  const table = schema.table("ai_automated_owner_review_receipts", {
    id: uuid("id").primaryKey().defaultRandom(),
    reviewerPrincipal: text("reviewer_principal").notNull(),
    nonceHash: text("nonce_hash").notNull(),
    receiptDigest: text("receipt_digest").notNull(),
    repository: text("repository").notNull(),
    pullRequestNumber: integer("pull_request_number").notNull(),
    baseSha: text("base_sha").notNull(),
    headSha: text("head_sha").notNull(),
    diffSha256: text("diff_sha256").notNull(),
    verdict: text("verdict").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }).notNull(),
  });
  const pool = new pg.Pool({
    connectionString: "postgresql://user@127.0.0.1:55491/postgres",
    max: 8,
    connectionTimeoutMillis: 3000,
  });
  return { db: drizzle(pool), automatedOwnerReviewReceiptsTable: table, __pool: pool };
});

import { readFile } from "node:fs/promises";
import * as candidateStorage from "@workspace/db";
import { consumeAutomatedOwnerReviewReceipt } from "../automatedOwnerReviewReplayService.js";
import type { AutomatedOwnerReviewReceiptPayload } from "../automatedOwnerReviewReceipt.js";

const enabled = process.env.AUTOMATED_OWNER_REVIEW_PG17_TEST_ENABLED === "true";
const pool = (candidateStorage as unknown as { __pool: {
  query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
} }).__pool;

const now = 1_800_000_000_000;
const payload: AutomatedOwnerReviewReceiptPayload = {
  policyVersion: "1",
  reviewerPrincipal: "cst-owner-reviewer",
  repository: "Travelintrips/Core-AI-Foundation",
  pullRequestNumber: 2077,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  diffSha256: "c".repeat(64),
  verdict: "APPROVED",
  findingsDigest: "d".repeat(64),
  issuedAt: new Date(now - 1000).toISOString(),
  nonce: "pg17_nonce_123456789012345",
};

const runPg17 = enabled ? describe : describe.skip;

beforeAll(async () => {
  if (!enabled) return;
  await pool.query("CREATE SCHEMA IF NOT EXISTS ai_platform");
  await pool.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF; IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$");
  await pool.query("DROP TABLE IF EXISTS ai_platform.ai_automated_owner_review_receipts CASCADE");
  const migration = await readFile(new URL("../../migrations/20261230_automated_owner_review_receipts.sql", import.meta.url), "utf8");
  await pool.query(migration);
  await pool.query("TRUNCATE ai_platform.ai_automated_owner_review_receipts");
}, 15_000);

afterAll(async () => {
  if (!enabled) return;
  await pool.query("DROP TABLE IF EXISTS ai_platform.ai_automated_owner_review_receipts CASCADE");
  await pool.query("DROP FUNCTION IF EXISTS ai_platform.reject_automated_owner_review_receipt_mutation()");
  await pool.end();
}, 15_000);

runPg17("Automated Owner review replay ledger — disposable PostgreSQL 17", () => {
  it("allows exactly one winner for 32 concurrent uses of the same nonce", async () => {
    const results = await Promise.all(Array.from({ length: 32 }, () =>
      consumeAutomatedOwnerReviewReceipt({ payload, signature: "fixture-signature", now }),
    ));
    expect(results.filter((result) => result.consumed)).toHaveLength(1);
    expect(results.filter((result) => result.reason === "REPLAY_OR_DUPLICATE")).toHaveLength(31);
    const rows = await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_automated_owner_review_receipts");
    expect(rows.rows[0]?.count).toBe(1);
  });

  it("rejects reuse of the nonce even when the signature changes", async () => {
    const changed = { ...payload, nonce: "pg17_nonce_223456789012345" };
    expect((await consumeAutomatedOwnerReviewReceipt({ payload: changed, signature: "signature-a", now })).consumed).toBe(true);
    expect(await consumeAutomatedOwnerReviewReceipt({ payload: changed, signature: "signature-b", now })).toEqual({
      consumed: false,
      reason: "REPLAY_OR_DUPLICATE",
    });
  });

  it("rejects expired receipts without inserting a row", async () => {
    const expired = { ...payload, nonce: "pg17_nonce_323456789012345", issuedAt: new Date(now - 11 * 60_000).toISOString() };
    expect(await consumeAutomatedOwnerReviewReceipt({ payload: expired, signature: "signature", now })).toEqual({
      consumed: false,
      reason: "EXPIRED",
    });
    const rows = await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_automated_owner_review_receipts WHERE nonce_hash <> ''");
    expect(Number(rows.rows[0]?.count)).toBe(2);
  });

  it("denies browser roles and grants only append/read to service_role", async () => {
    const rows = await pool.query(`
      SELECT
        has_table_privilege('anon', 'ai_platform.ai_automated_owner_review_receipts', 'SELECT') AS anon_select,
        has_table_privilege('authenticated', 'ai_platform.ai_automated_owner_review_receipts', 'INSERT') AS authenticated_insert,
        has_table_privilege('service_role', 'ai_platform.ai_automated_owner_review_receipts', 'SELECT') AS service_select,
        has_table_privilege('service_role', 'ai_platform.ai_automated_owner_review_receipts', 'INSERT') AS service_insert,
        has_table_privilege('service_role', 'ai_platform.ai_automated_owner_review_receipts', 'UPDATE') AS service_update,
        has_table_privilege('service_role', 'ai_platform.ai_automated_owner_review_receipts', 'DELETE') AS service_delete
    `);
    expect(rows.rows[0]).toEqual({
      anon_select: false,
      authenticated_insert: false,
      service_select: true,
      service_insert: true,
      service_update: false,
      service_delete: false,
    });
  });

  it("rejects UPDATE and DELETE at the append-only trigger", async () => {
    await expect(pool.query("UPDATE ai_platform.ai_automated_owner_review_receipts SET verdict='REJECTED'"))
      .rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM ai_platform.ai_automated_owner_review_receipts"))
      .rejects.toThrow(/append-only/);
  });

  it("stores only nonce hashes and unique receipt digests", async () => {
    const rows = await pool.query("SELECT nonce_hash, receipt_digest FROM ai_platform.ai_automated_owner_review_receipts");
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const row of rows.rows) {
      expect(String(row.nonce_hash)).toMatch(/^[a-f0-9]{64}$/);
      expect(String(row.receipt_digest)).toMatch(/^[a-f0-9]{64}$/);
      expect(String(row.nonce_hash)).not.toContain("pg17_nonce");
    }
  });
});
