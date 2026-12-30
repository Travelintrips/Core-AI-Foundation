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
  // Schema and indexes are migration-owned. The runtime role intentionally has
  // DML access but is not the table owner, so runtime CREATE TABLE/INDEX would
  // fail with "must be owner" on hosted Supabase. Fail clearly if migrations
  // have not provisioned the table; never elevate the runtime role.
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
      ), FALSE) AS can_select,
      COALESCE((
        SELECT has_table_privilege(relation.oid, 'INSERT')
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'ai_platform'
          AND relation.relname = 'ai_agent_service_tokens'
          AND relation.relkind = 'r'
      ), FALSE) AS can_insert,
      COALESCE((
        SELECT has_table_privilege(relation.oid, 'UPDATE')
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'ai_platform'
          AND relation.relname = 'ai_agent_service_tokens'
          AND relation.relkind = 'r'
      ), FALSE) AS can_update
  `);
  const schemaRow = schema.rows?.[0] as
    | {
        table_exists?: boolean;
        can_select?: boolean;
        can_insert?: boolean;
        can_update?: boolean;
      }
    | undefined;
  if (schemaRow?.table_exists !== true) {
    throw new Error("AI_AGENT_SERVICE_TOKENS_SCHEMA_NOT_MIGRATED");
  }
  if (
    schemaRow.can_select !== true ||
    schemaRow.can_insert !== true ||
    schemaRow.can_update !== true
  ) {
    throw new Error("AI_AGENT_SERVICE_TOKENS_RUNTIME_DML_PRIVILEGES_MISSING");
  }

  const tokenHash = workerTokenHash();

  // Keep an existing canonical row aligned when the configured worker token is
  // rotated, but never overwrite another row that already owns the new hash.
  await db.execute(sql`
    UPDATE ai_platform.ai_agent_service_tokens AS token
    SET token_hash = ${tokenHash},
        scopes = ARRAY['model:chat','agent:presence','agent:work']::text[],
        is_active = TRUE,
        expires_at = NULL,
        metadata = token.metadata || '{"source":"gcp-ai-workers-bootstrap"}'::jsonb,
        updated_at = NOW()
    WHERE token.name = ${WORKER_TOKEN_NAME}
      AND token.token_hash <> ${tokenHash}
      AND NOT EXISTS (
        SELECT 1
        FROM ai_platform.ai_agent_service_tokens AS existing
        WHERE existing.token_hash = ${tokenHash}
      )
  `);

  // A token-hash conflict may only update the same canonical service row.
  // Never widen scopes on a different named service that happens to share a hash.
  const workerToken = await db.execute(sql`
    INSERT INTO ai_platform.ai_agent_service_tokens (
      name, token_hash, scopes, is_active, metadata, created_at, updated_at
    )
    VALUES (
      ${WORKER_TOKEN_NAME},
      ${tokenHash},
      ARRAY['model:chat','agent:presence','agent:work']::text[],
      TRUE,
      '{"source":"gcp-ai-workers-bootstrap"}'::jsonb,
      NOW(),
      NOW()
    )
    ON CONFLICT (token_hash) DO UPDATE
      SET scopes = EXCLUDED.scopes,
          is_active = TRUE,
          expires_at = NULL,
          metadata =
            ai_agent_service_tokens.metadata || EXCLUDED.metadata,
          updated_at = NOW()
      WHERE ai_agent_service_tokens.name = EXCLUDED.name
    RETURNING id
  `);
  if (!workerToken.rows?.length) {
    throw new Error("AI_CORE_WORKER_TOKEN_HASH_OWNED_BY_OTHER_SERVICE");
  }

  const pc2TokenHash = devPc2TokenHash();
  if (pc2TokenHash) {
    // DEV-only PC2 bootstrap uses a pre-provisioned token hash. The plaintext
    // token remains only on PC2. Preserve token_hash as the stable identity and
    // refuse to steal a hash already owned by another named service.
    await db.execute(sql`
      UPDATE ai_platform.ai_agent_service_tokens AS token
      SET token_hash = ${pc2TokenHash},
          scopes = ARRAY['agent:presence','agent:work']::text[],
          is_active = TRUE,
          expires_at = NULL,
          metadata = token.metadata || '{"source":"dev-pc2-hash-bootstrap"}'::jsonb,
          updated_at = NOW()
      WHERE token.name = ${DEV_PC2_TOKEN_NAME}
        AND token.token_hash <> ${pc2TokenHash}
        AND NOT EXISTS (
          SELECT 1
          FROM ai_platform.ai_agent_service_tokens AS existing
          WHERE existing.token_hash = ${pc2TokenHash}
        )
    `);

    const pc2Token = await db.execute(sql`
      INSERT INTO ai_platform.ai_agent_service_tokens (
        name, token_hash, scopes, is_active, expires_at, metadata, created_at, updated_at
      )
      VALUES (
        ${DEV_PC2_TOKEN_NAME},
        ${pc2TokenHash},
        ARRAY['agent:presence','agent:work']::text[],
        TRUE,
        NULL,
        '{"source":"dev-pc2-hash-bootstrap"}'::jsonb,
        NOW(),
        NOW()
      )
      ON CONFLICT (token_hash) DO UPDATE
        SET scopes = EXCLUDED.scopes,
            is_active = TRUE,
            expires_at = NULL,
            metadata = ai_agent_service_tokens.metadata || EXCLUDED.metadata,
            updated_at = NOW()
        WHERE ai_agent_service_tokens.name = EXCLUDED.name
      RETURNING id
    `);
    if (!pc2Token.rows?.length) {
      throw new Error("AI_CORE_DEV_PC2_TOKEN_HASH_OWNED_BY_OTHER_SERVICE");
    }
    logger.info({ name: DEV_PC2_TOKEN_NAME }, "[agent-runtime] DEV PC2 token hash bootstrap ensured");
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
