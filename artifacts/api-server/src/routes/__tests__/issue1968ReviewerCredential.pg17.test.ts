import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";
import { drizzle } from "drizzle-orm/node-postgres";
import { hashAgentServiceToken } from "../../middleware/agentServiceAuth.js";

const authState = vi.hoisted(() => ({
  role: "owner",
  passwordChanged: true,
  ownerId: 7,
}));
vi.mock("../../middleware/internalAuth.js", () => ({
  requireAuth: (req: { internalUser?: unknown }, _res: unknown, next: () => void) => {
    req.internalUser = { id: authState.ownerId };
    next();
  },
  requireInternalRole: (...roles: string[]) => (_req: unknown, res: { status: (n: number) => { json: (v: unknown) => void } }, next: () => void) => {
    roles.includes(authState.role) ? next() : res.status(403).json({ error: "TEST_ROLE_DENIED" });
  },
  requirePasswordChanged: (_req: unknown, res: { status: (n: number) => { json: (v: unknown) => void } }, next: () => void) => {
    authState.passwordChanged ? next() : res.status(403).json({ error: "PASSWORD_CHANGE_REQUIRED" });
  },
}));

const URL = "postgresql://issue1968qa:issue1968qa@127.0.0.1:55492/issue1968qa";
const enabled = process.env["ISSUE1968_PG17_LOCAL_URL"] === URL;
const requireForDb = createRequire(new globalThis.URL("../../../../../lib/db/package.json", import.meta.url));
const { Pool } = requireForDb("pg") as { Pool: new (...args: any[]) => any };
const tokenTable = "ai_platform.ai_agent_service_tokens";
const auditTable = "ai_platform.ai_audit_logs";
const endpoint = "/ai/agent-runtime/credentials/issue1968-reviewer";
const host = "dev.cstlogistic.co.id";
const generationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let pool: any;
let database: any;
let app: express.Express;

function owner(req: request.Test) {
  return req.set("Host", host).set("Origin", "https://" + host);
}

describe.skipIf(!enabled)("Issue #1968 reviewer issuer against isolated PostgreSQL 17", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 16, connectionTimeoutMillis: 2500 });
    database = drizzle(pool);
    await pool.query("CREATE SCHEMA IF NOT EXISTS ai_platform");
    await pool.query(`CREATE TABLE IF NOT EXISTS ${tokenTable} (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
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
    await pool.query(`CREATE TABLE IF NOT EXISTS ${auditTable} (
      id serial PRIMARY KEY,
      module text NOT NULL,
      action text NOT NULL,
      resource_id text,
      resource_type text,
      actor_id text,
      tenant_id text,
      actor_type text,
      details jsonb,
      status text NOT NULL DEFAULT 'success',
      ip_address text,
      duration integer,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { createIssue1968ReviewerCredentialRouter } = await import("../issue1968-reviewer-credential.js");
    app = express();
    app.use(express.json());
    app.use(createIssue1968ReviewerCredentialRouter(database));
  });

  beforeEach(async () => {
    process.env["APP_ENV"] = "development";
    process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"] = "true";
    process.env["ISSUE1968_REVIEW_TARGET_SHA"] = "439574cc0954c3113f593050d908adeae9d6e201";
    authState.role = "owner";
    authState.passwordChanged = true;
    await pool.query(`DELETE FROM ${auditTable} WHERE resource_type='ai_agent_service_token'`);
    await pool.query(`DELETE FROM ${tokenTable} WHERE name='openclaw-issue1968-reviewer-dev'`);
  });

  afterAll(async () => {
    delete process.env["APP_ENV"];
    delete process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"];
    delete process.env["ISSUE1968_REVIEW_TARGET_SHA"];
    if (pool) {
      await pool.query(`DROP TABLE IF EXISTS ${auditTable}`);
      await pool.query(`DROP TABLE IF EXISTS ${tokenTable}`);
      await pool.query("DROP SCHEMA IF EXISTS ai_platform");
      await pool.end();
    }
  });

  it("enforces Owner and changed-password authorization against the real database route", async () => {
    authState.role = "admin";
    const admin = await owner(request(app).post(endpoint)).send({});
    expect(admin.status).toBe(403);
    authState.role = "owner";
    authState.passwordChanged = false;
    const password = await owner(request(app).post(endpoint)).send({});
    expect(password.status).toBe(403);
    const { rows } = await pool.query(`SELECT id FROM ${tokenTable} WHERE name=$1`, ["openclaw-issue1968-reviewer-dev"]);
    expect(rows).toHaveLength(0);
  });

  it("atomically issues, audits, renews by generation, and rejects stale revocation", async () => {
    const first = await owner(request(app).post(endpoint)).send({});
    expect(first.status).toBe(201);
    expect(first.body.token).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(first.body.generationId).toMatch(generationIdPattern);

    const { rows: firstRows } = await pool.query(
      `SELECT id, token_hash, scopes, is_active, expires_at, metadata
         FROM ${tokenTable} WHERE name=$1`,
      ["openclaw-issue1968-reviewer-dev"],
    );
    expect(firstRows).toHaveLength(1);
    expect(firstRows[0].token_hash).toBe(hashAgentServiceToken(first.body.token));
    expect(firstRows[0].scopes).toEqual(["model:chat"]);
    expect(firstRows[0].metadata.generationId).toBe(first.body.generationId);
    expect(firstRows[0].metadata.reviewTargetPatchSha256).toBe("ce5a771d1fe2e71ece0495aba326d73ce0064426d542fefad9dad50e745d7137");
    expect(JSON.stringify(firstRows[0])).not.toContain(first.body.token);
    const { rows: firstAudit } = await pool.query(
      `SELECT action FROM ${auditTable} WHERE resource_id=$1`,
      [firstRows[0].id],
    );
    expect(firstAudit.map((row: { action: string }) => row.action)).toEqual(["issue_issue1968_reviewer_credential"]);

    await pool.query(
      `UPDATE ${tokenTable} SET expires_at=clock_timestamp()-interval '1 second'
        WHERE id=$1 AND metadata->>'generationId'=$2`,
      [firstRows[0].id, first.body.generationId],
    );
    const renewals = await Promise.all([
      owner(request(app).post(endpoint)).send({}),
      owner(request(app).post(endpoint)).send({}),
    ]);
    expect(renewals.map(result => result.status).sort()).toEqual([201, 409]);
    const renewed = renewals.find(result => result.status === 201)!;
    expect(renewed.body.generationId).toMatch(generationIdPattern);
    expect(renewed.body.generationId).not.toBe(first.body.generationId);

    const { rows: renewedRows } = await pool.query(
      `SELECT is_active, token_hash, metadata FROM ${tokenTable} WHERE id=$1`,
      [firstRows[0].id],
    );
    expect(renewedRows[0].is_active).toBe(true);
    expect(renewedRows[0].token_hash).toBe(hashAgentServiceToken(renewed.body.token));
    expect(renewedRows[0].metadata.generationId).toBe(renewed.body.generationId);

    const revokeEndpoint = endpoint + "/" + firstRows[0].id + "/revoke";
    const staleRevoke = await owner(request(app).post(revokeEndpoint)).send({ generationId: first.body.generationId });
    expect(staleRevoke.status).toBe(404);
    const { rows: stillActive } = await pool.query(`SELECT is_active FROM ${tokenTable} WHERE id=$1`, [firstRows[0].id]);
    expect(stillActive[0].is_active).toBe(true);

    const currentRevoke = await owner(request(app).post(revokeEndpoint)).send({ generationId: renewed.body.generationId });
    expect(currentRevoke.status).toBe(200);
    const { rows: revoked } = await pool.query(`SELECT is_active FROM ${tokenTable} WHERE id=$1`, [firstRows[0].id]);
    expect(revoked[0].is_active).toBe(false);
    const { rows: audits } = await pool.query(`SELECT action FROM ${auditTable} WHERE resource_id=$1 ORDER BY id`, [firstRows[0].id]);
    expect(audits.map((row: { action: string }) => row.action)).toEqual([
      "issue_issue1968_reviewer_credential",
      "issue_issue1968_reviewer_credential",
      "revoke_issue1968_reviewer_credential",
    ]);
  });

  it("rolls back the credential row if audit persistence fails", async () => {
    await pool.query(`ALTER TABLE ${auditTable}
      ADD CONSTRAINT issue1968_test_force_audit_failure
      CHECK (action <> 'issue_issue1968_reviewer_credential')`);
    try {
      const response = await owner(request(app).post(endpoint)).send({});
      expect(response.status).toBe(503);
      expect(response.body.token).toBeUndefined();
      const { rows } = await pool.query(`SELECT id FROM ${tokenTable} WHERE name=$1`, ["openclaw-issue1968-reviewer-dev"]);
      expect(rows).toHaveLength(0);
    } finally {
      await pool.query(`ALTER TABLE ${auditTable} DROP CONSTRAINT IF EXISTS issue1968_test_force_audit_failure`);
    }
  });

  it("keeps reviewer revocation Owner-only and DEV-only", async () => {
    const issued = await owner(request(app).post(endpoint)).send({});
    expect(issued.status).toBe(201);
    const { rows } = await pool.query(`SELECT id FROM ${tokenTable} WHERE name=$1`, ["openclaw-issue1968-reviewer-dev"]);
    const revokeEndpoint = endpoint + "/" + rows[0].id + "/revoke";

    authState.role = "admin";
    const admin = await owner(request(app).post(revokeEndpoint)).send({ generationId: issued.body.generationId });
    expect(admin.status).toBe(403);
    authState.role = "owner";

    process.env["APP_ENV"] = "production";
    const prod = await owner(request(app).post(revokeEndpoint)).send({ generationId: issued.body.generationId });
    expect(prod.status).toBe(403);
    process.env["APP_ENV"] = "development";

    const { rows: stateRows } = await pool.query(`SELECT is_active FROM ${tokenTable} WHERE id=$1`, [rows[0].id]);
    expect(stateRows[0].is_active).toBe(true);
  });
});
