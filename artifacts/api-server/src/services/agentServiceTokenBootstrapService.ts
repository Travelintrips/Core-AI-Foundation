import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { logger } from "../lib/logger.js";

const DEFAULT_WORKER_TOKEN_HASH =
  "f55a77cc62cffba99c3f24cee68fd69e8dc78a88d52b8e945755ca7bf8ce18c5";
const WORKER_TOKEN_NAME = "gcp-ai-workers-primary";
const DEV_PC2_TOKEN_NAME = "openclaw-pc-worker-2";

let ensurePromise: Promise<void> | null = null;

function devPc2TokenHash(): string | null {
  if (process.env["NODE_ENV"] === "production") return null;
  const configured = process.env["AI_CORE_DEV_PC2_AGENT_TOKEN_HASH"]?.trim().toLowerCase();
  if (!configured) return null;
  if (!/^[a-f0-9]{64}$/.test(configured)) {
    throw new Error("AI_CORE_DEV_PC2_AGENT_TOKEN_HASH must be a SHA-256 hex digest");
  }
  return configured;
}

function workerTokenHash(): string {
  const configured = (
    process.env["AI_CORE_WORKER_TOKEN_HASH"] ?? DEFAULT_WORKER_TOKEN_HASH
  ).trim().toLowerCase();

  if (!/^[a-f0-9]{64}$/.test(configured)) {
    throw new Error("AI_CORE_WORKER_TOKEN_HASH must be a SHA-256 hex digest");
  }

  return configured;
}

async function ensureInternal(): Promise<void> {
  // The Owner/issuer provisions and rotates canonical service-token rows.
  // Runtime only verifies the owner-issued row; it never creates or mutates credentials.
  const schema = await db.execute(sql`
    SELECT
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'ai_platform'
          AND relation.relname = 'ai_agent_service_tokens'
          AND relation.relkind = 'r'
      ) AS table_exists,
      COALESCE((
        SELECT has_table_privilege(relation.oid, 'SELECT')
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'ai_platform'
          AND relation.relname = 'ai_agent_service_tokens'
          AND relation.relkind = 'r'
      ), FALSE) AS can_select
  `);
  const schemaRow = schema.rows?.[0] as
    | {
        table_exists?: boolean;
        can_select?: boolean;
      }
    | undefined;
  if (schemaRow?.table_exists !== true) {
    throw new Error("AI_AGENT_SERVICE_TOKENS_SCHEMA_NOT_MIGRATED");
  }
  if (schemaRow.can_select !== true) {
    throw new Error("AI_AGENT_SERVICE_TOKENS_RUNTIME_SELECT_PRIVILEGE_MISSING");
  }

  const tokenHash = workerTokenHash();

  // Runtime verifies the issuer-managed row; hash rotation is performed only
  // through the existing Owner credential issuer, never by API startup.
  const workerToken = await db.execute(sql`
    SELECT
      token_hash = ${tokenHash} AS token_hash_matches,
      (scopes @> ARRAY['model:chat','agent:presence','agent:work']::text[]
        AND scopes <@ ARRAY['model:chat','agent:presence','agent:work']::text[]
        AND cardinality(scopes) = 3) AS scopes_match,
      (is_active IS TRUE AND expires_at IS NULL) AS active_permanent
    FROM ai_platform.ai_agent_service_tokens
    WHERE name = ${WORKER_TOKEN_NAME}
    LIMIT 1
  `);
  const workerState = workerToken.rows?.[0] as
    | { token_hash_matches?: boolean; scopes_match?: boolean; active_permanent?: boolean }
    | undefined;
  if (!workerState) {
    throw new Error("AI_CORE_WORKER_OWNER_ISSUED_TOKEN_ROW_MISSING");
  }
  if (workerState.token_hash_matches !== true) {
    throw new Error("AI_CORE_WORKER_TOKEN_HASH_MISMATCH_REQUIRES_OWNER_ROTATION");
  }
  if (workerState.scopes_match !== true || workerState.active_permanent !== true) {
    throw new Error("AI_CORE_WORKER_TOKEN_POLICY_MISMATCH_REQUIRES_OWNER_REVIEW");
  }

  const pc2TokenHash = devPc2TokenHash();
  if (pc2TokenHash) {
    // DEV-only PC2 token is also provisioned and rotated by the Owner issuer.
    const pc2Token = await db.execute(sql`
      SELECT
        token_hash = ${pc2TokenHash} AS token_hash_matches,
        (scopes @> ARRAY['agent:presence','agent:work']::text[]
          AND scopes <@ ARRAY['agent:presence','agent:work']::text[]
          AND cardinality(scopes) = 2) AS scopes_match,
        (is_active IS TRUE AND expires_at IS NULL) AS active_permanent
      FROM ai_platform.ai_agent_service_tokens
      WHERE name = ${DEV_PC2_TOKEN_NAME}
      LIMIT 1
    `);
    const pc2State = pc2Token.rows?.[0] as
      | { token_hash_matches?: boolean; scopes_match?: boolean; active_permanent?: boolean }
      | undefined;
    if (!pc2State) {
      throw new Error("AI_CORE_DEV_PC2_OWNER_ISSUED_TOKEN_ROW_MISSING");
    }
    if (pc2State.token_hash_matches !== true) {
      throw new Error("AI_CORE_DEV_PC2_TOKEN_HASH_MISMATCH_REQUIRES_OWNER_ROTATION");
    }
    if (pc2State.scopes_match !== true || pc2State.active_permanent !== true) {
      throw new Error("AI_CORE_DEV_PC2_TOKEN_POLICY_MISMATCH_REQUIRES_OWNER_REVIEW");
    }
    logger.info({ name: DEV_PC2_TOKEN_NAME }, "[agent-runtime] DEV PC2 owner-issued token verified");
  }

  logger.info({ name: WORKER_TOKEN_NAME }, "[agent-runtime] worker token bootstrap ensured");
}

export async function ensureAgentServiceTokenBootstrap(): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = ensureInternal().catch((error) => {
      ensurePromise = null;
      throw error;
    });
  }
  return ensurePromise;
}
