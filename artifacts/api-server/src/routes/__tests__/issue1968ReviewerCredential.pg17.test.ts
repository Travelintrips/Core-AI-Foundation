import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { drizzle } from "drizzle-orm/node-postgres";
import { hashAgentServiceToken } from "../../middleware/agentServiceAuth.js";

const authState = vi.hoisted(() => ({
  role: "owner",
  passwordChanged: true,
  sessionValid: true,
  ownerId: 7,
}));
vi.mock("../../services/internalAuthService.js", () => ({
  SESSION_COOKIE_NAME: "internal_session",
  verifySessionToken: (token: string) => token === "issue1968-pg17-owner-session" && authState.sessionValid
    ? { sub: authState.ownerId }
    : null,
  getInternalUserById: async (id: number) => id === authState.ownerId ? ({
    id,
    email: "issue1968-owner@example.test",
    role: authState.role,
    status: "active",
    accountType: "internal",
    mustChangePassword: !authState.passwordChanged,
  }) : null,
}));
vi.mock("../../services/aiAuditService.js", () => ({
  logAudit: vi.fn(async () => undefined),
}));

const ADMIN_URL = "postgresql://issue1968qa:issue1968qa@127.0.0.1:55492/issue1968qa";
const APP_URL = "postgresql://issue1968_app:issue1968_app@127.0.0.1:55492/issue1968qa";
const enabled = process.env["ISSUE1968_PG17_LOCAL_URL"] === ADMIN_URL;
const requireForDb = createRequire(new globalThis.URL("../../../../../lib/db/package.json", import.meta.url));
const { Pool } = requireForDb("pg") as { Pool: new (...args: any[]) => any };
const tokenTable = "ai_platform.ai_agent_service_tokens";
const auditTable = "ai_platform.ai_audit_logs";
const endpoint = "/ai/agent-runtime/credentials/issue1968-reviewer";
const host = "dev.cstlogistic.co.id";
const generationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let adminPool: any;
let appPool: any;
let database: any;
let app: express.Express;

function owner(req: request.Test) {
  return req
    .set("Host", host)
    .set("Origin", "https://" + host)
    .set("Cookie", "internal_session=issue1968-pg17-owner-session");
}

describe.skipIf(!enabled)("Issue #1968 reviewer issuer against isolated PostgreSQL 17 with RLS", () => {
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: ADMIN_URL, max: 16, connectionTimeoutMillis: 2500 });
    await adminPool.query("DROP SCHEMA IF EXISTS ai_platform CASCADE");
    await adminPool.query("REVOKE ALL PRIVILEGES ON DATABASE issue1968qa FROM issue1968_app").catch(() => undefined);
    await adminPool.query("DROP OWNED BY issue1968_app").catch(() => undefined);
    await adminPool.query("DROP ROLE IF EXISTS issue1968_app");
    await adminPool.query("CREATE ROLE issue1968_app LOGIN PASSWORD 'issue1968_app' NOSUPERUSER NOBYPASSRLS");
    await adminPool.query("GRANT CONNECT ON DATABASE issue1968qa TO issue1968_app");
    await adminPool.query("CREATE SCHEMA ai_platform");
    await adminPool.query(`CREATE TABLE ${tokenTable} (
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
    await adminPool.query(`CREATE TABLE ${auditTable} (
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

    await adminPool.query(`ALTER TABLE ${tokenTable} ENABLE ROW LEVEL SECURITY`);
    await adminPool.query(`ALTER TABLE ${tokenTable} FORCE ROW LEVEL SECURITY`);
    await adminPool.query(`CREATE POLICY issue1968_app_select ON ${tokenTable}
      FOR SELECT TO issue1968_app
      USING (name = 'openclaw-issue1968-reviewer-dev')`);
    await adminPool.query(`CREATE POLICY issue1968_app_insert ON ${tokenTable}
      FOR INSERT TO issue1968_app
      WITH CHECK (
        name = 'openclaw-issue1968-reviewer-dev'
        AND scopes = ARRAY['model:chat']::text[]
        AND metadata->>'issue' = '1968'
        AND metadata->>'environment' = 'CST-DEV'
      )`);
    await adminPool.query(`CREATE POLICY issue1968_app_update ON ${tokenTable}
      FOR UPDATE TO issue1968_app
      USING (name = 'openclaw-issue1968-reviewer-dev')
      WITH CHECK (
        name = 'openclaw-issue1968-reviewer-dev'
        AND scopes = ARRAY['model:chat']::text[]
        AND metadata->>'issue' = '1968'
        AND metadata->>'environment' = 'CST-DEV'
      )`);
    await adminPool.query(`ALTER TABLE ${auditTable} ENABLE ROW LEVEL SECURITY`);
    await adminPool.query(`ALTER TABLE ${auditTable} FORCE ROW LEVEL SECURITY`);
    await adminPool.query(`CREATE POLICY issue1968_app_audit_insert ON ${auditTable}
      FOR INSERT TO issue1968_app
      WITH CHECK (
        module = 'agent_runtime_credentials'
        AND action IN ('issue_issue1968_reviewer_credential', 'revoke_issue1968_reviewer_credential')
        AND details->>'issue' = '1968'
      )`);

    await adminPool.query(`GRANT USAGE ON SCHEMA ai_platform TO issue1968_app`);
    await adminPool.query(`GRANT SELECT, INSERT, UPDATE ON ${tokenTable} TO issue1968_app`);
    await adminPool.query(`GRANT INSERT ON ${auditTable} TO issue1968_app`);
    await adminPool.query("GRANT USAGE, SELECT ON SEQUENCE ai_platform.ai_audit_logs_id_seq TO issue1968_app");

    appPool = new Pool({ connectionString: APP_URL, max: 16, connectionTimeoutMillis: 2500 });
    database = drizzle(appPool);
    const { createIssue1968ReviewerCredentialRouter } = await import("../issue1968-reviewer-credential.js");
    app = express();
    app.use(cookieParser());
    app.use(express.json());
    app.use(createIssue1968ReviewerCredentialRouter(database));
  });

  beforeEach(async () => {
    process.env["APP_ENV"] = "development";
    process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"] = "true";
    process.env["ISSUE1968_REVIEW_TARGET_SHA"] = "439574cc0954c3113f593050d908adeae9d6e201";
    authState.role = "owner";
    authState.passwordChanged = true;
    authState.sessionValid = true;
    await adminPool.query(`DELETE FROM ${auditTable} WHERE resource_type='ai_agent_service_token'`);
    await adminPool.query(`DELETE FROM ${tokenTable}`);
  });

  afterAll(async () => {
    delete process.env["APP_ENV"];
    delete process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"];
    delete process.env["ISSUE1968_REVIEW_TARGET_SHA"];
    if (appPool) await appPool.end();
    if (adminPool) {
      await adminPool.query("DROP SCHEMA IF EXISTS ai_platform CASCADE");
      await adminPool.query("REVOKE ALL PRIVILEGES ON DATABASE issue1968qa FROM issue1968_app").catch(() => undefined);
      await adminPool.query("DROP OWNED BY issue1968_app").catch(() => undefined);
      await adminPool.query("DROP ROLE IF EXISTS issue1968_app");
      await adminPool.end();
    }
  });

  it("runs the real session, Owner RBAC and password-change middleware chain", async () => {
    const unauthenticated = await request(app).post(endpoint).set("Host", host).set("Origin", "https://" + host).send({});
    expect(unauthenticated.status).toBe(401);

    authState.role = "admin";
    const admin = await owner(request(app).post(endpoint)).send({});
    expect(admin.status).toBe(403);

    authState.role = "owner";
    authState.passwordChanged = false;
    const password = await owner(request(app).post(endpoint)).send({});
    expect(password.status).toBe(403);

    authState.passwordChanged = true;
    const issued = await owner(request(app).post(endpoint)).send({});
    expect(issued.status).toBe(201);
    const { rows } = await adminPool.query(`SELECT id FROM ${tokenTable} WHERE name=$1`, ["openclaw-issue1968-reviewer-dev"]);
    expect(rows).toHaveLength(1);
  });

  it("enforces deployed-equivalent grants and FORCE RLS for the reviewer app role", async () => {
    await adminPool.query(
      `INSERT INTO ${tokenTable} (name, token_hash, scopes, is_active, metadata)
       VALUES ($1, $2, ARRAY['model:chat']::text[], true, '{}'::jsonb)`,
      ["unrelated-worker", "f".repeat(64)],
    );
    const visible = await appPool.query(`SELECT name FROM ${tokenTable} WHERE name=$1`, ["unrelated-worker"]);
    expect(visible.rows).toHaveLength(0);
    await expect(appPool.query(
      `INSERT INTO ${tokenTable} (name, token_hash, scopes, is_active, metadata)
       VALUES ($1, $2, ARRAY['model:chat']::text[], true, '{}'::jsonb)`,
      ["unrelated-worker-2", "e".repeat(64)],
    )).rejects.toMatchObject({ code: "42501" });
  });

  it("atomically issues, audits, renews by generation, and rejects stale revocation", async () => {
    const first = await owner(request(app).post(endpoint)).send({});
    expect(first.status).toBe(201);
    expect(first.body.token).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(first.body.generationId).toMatch(generationIdPattern);

    const { rows: firstRows } = await adminPool.query(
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
    const { rows: firstAudit } = await adminPool.query(
      `SELECT action FROM ${auditTable} WHERE resource_id=$1`,
      [firstRows[0].id],
    );
    expect(firstAudit.map((row: { action: string }) => row.action)).toEqual(["issue_issue1968_reviewer_credential"]);

    await adminPool.query(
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

    const { rows: renewedRows } = await adminPool.query(
      `SELECT is_active, token_hash, metadata FROM ${tokenTable} WHERE id=$1`,
      [firstRows[0].id],
    );
    expect(renewedRows[0].is_active).toBe(true);
    expect(renewedRows[0].token_hash).toBe(hashAgentServiceToken(renewed.body.token));
    expect(renewedRows[0].metadata.generationId).toBe(renewed.body.generationId);

    const revokeEndpoint = endpoint + "/" + firstRows[0].id + "/revoke";
    const staleRevoke = await owner(request(app).post(revokeEndpoint)).send({ generationId: first.body.generationId });
    expect(staleRevoke.status).toBe(404);
    const { rows: stillActive } = await adminPool.query(`SELECT is_active FROM ${tokenTable} WHERE id=$1`, [firstRows[0].id]);
    expect(stillActive[0].is_active).toBe(true);

    const currentRevoke = await owner(request(app).post(revokeEndpoint)).send({ generationId: renewed.body.generationId });
    expect(currentRevoke.status).toBe(200);
    const { rows: revoked } = await adminPool.query(`SELECT is_active FROM ${tokenTable} WHERE id=$1`, [firstRows[0].id]);
    expect(revoked[0].is_active).toBe(false);
    const { rows: audits } = await adminPool.query(`SELECT action FROM ${auditTable} WHERE resource_id=$1 ORDER BY id`, [firstRows[0].id]);
    expect(audits.map((row: { action: string }) => row.action)).toEqual([
      "issue_issue1968_reviewer_credential",
      "issue_issue1968_reviewer_credential",
      "revoke_issue1968_reviewer_credential",
    ]);
  });

  it("recovers safely from a lost one-time issuance response by revoke-and-reissue", async () => {
    const first = await owner(request(app).post(endpoint)).send({});
    expect(first.status).toBe(201);
    const firstGeneration = first.body.generationId;
    const { rows } = await adminPool.query(
      `SELECT id, token_hash FROM ${tokenTable} WHERE name=$1`,
      ["openclaw-issue1968-reviewer-dev"],
    );

    // Simulate the Owner client losing the one-time response: a retry cannot reveal the token again.
    const retry = await owner(request(app).post(endpoint)).send({});
    expect(retry.status).toBe(409);
    expect(retry.body.token).toBeUndefined();

    const revokeEndpoint = endpoint + "/" + rows[0].id + "/revoke";
    const revoked = await owner(request(app).post(revokeEndpoint)).send({ generationId: firstGeneration });
    expect(revoked.status).toBe(200);
    const replacement = await owner(request(app).post(endpoint)).send({});
    expect(replacement.status).toBe(201);
    expect(replacement.body.generationId).not.toBe(firstGeneration);

    const { rows: replacementRows } = await adminPool.query(
      `SELECT token_hash, metadata FROM ${tokenTable} WHERE id=$1`,
      [rows[0].id],
    );
    expect(replacementRows[0].token_hash).toBe(hashAgentServiceToken(replacement.body.token));
    expect(replacementRows[0].token_hash).not.toBe(rows[0].token_hash);
    expect(replacementRows[0].metadata.generationId).toBe(replacement.body.generationId);
  });

  it("rolls back the credential row if audit persistence fails", async () => {
    await adminPool.query(`ALTER TABLE ${auditTable}
      ADD CONSTRAINT issue1968_test_force_audit_failure
      CHECK (action <> 'issue_issue1968_reviewer_credential')`);
    try {
      const response = await owner(request(app).post(endpoint)).send({});
      expect(response.status).toBe(503);
      expect(response.body.token).toBeUndefined();
      const { rows } = await adminPool.query(`SELECT id FROM ${tokenTable} WHERE name=$1`, ["openclaw-issue1968-reviewer-dev"]);
      expect(rows).toHaveLength(0);
    } finally {
      await adminPool.query(`ALTER TABLE ${auditTable} DROP CONSTRAINT IF EXISTS issue1968_test_force_audit_failure`);
    }
  });

  it("keeps reviewer revocation Owner-only and DEV-only", async () => {
    const issued = await owner(request(app).post(endpoint)).send({});
    expect(issued.status).toBe(201);
    const { rows } = await adminPool.query(`SELECT id FROM ${tokenTable} WHERE name=$1`, ["openclaw-issue1968-reviewer-dev"]);
    const revokeEndpoint = endpoint + "/" + rows[0].id + "/revoke";

    authState.role = "admin";
    const admin = await owner(request(app).post(revokeEndpoint)).send({ generationId: issued.body.generationId });
    expect(admin.status).toBe(403);
    authState.role = "owner";

    process.env["APP_ENV"] = "production";
    const prod = await owner(request(app).post(revokeEndpoint)).send({ generationId: issued.body.generationId });
    expect(prod.status).toBe(403);
    process.env["APP_ENV"] = "development";

    const { rows: stateRows } = await adminPool.query(`SELECT is_active FROM ${tokenTable} WHERE id=$1`, [rows[0].id]);
    expect(stateRows[0].is_active).toBe(true);
  });
});
