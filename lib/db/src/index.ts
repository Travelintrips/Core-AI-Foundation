import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";
import { resolveDatabaseUrl } from "./env";
import { createCstDevOneJobSocketOptions } from "./cstOneJobDevSocketTransport";

const { Pool } = pg;

// Raw SQL in the app (outside Drizzle's schema-qualified query builder) uses
// unqualified table names, so every new connection must default its search
// path to our dedicated schema instead of "public".
//
const databaseUrl = resolveDatabaseUrl();
const disposableBridgeTest = process.env["CST_DISPOSABLE_TEST_DATABASE"] === "true";

function isLoopbackAddress(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const host = value.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "127.0.0.1/32" || host === "::1" || host === "::1/128" || host === "::ffff:127.0.0.1" || host === "::ffff:127.0.0.1/128";
}

function disposableBridgeTestPoolConfig(value: string) {
  const parsed = new URL(value);
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
      !isLoopbackAddress(host) || parsed.search !== "" || parsed.hash !== "" ||
      decodeURIComponent(parsed.username) !== "postgres" ||
      !/^bridge_reconciliation_test_[0-9a-f]{32}$/.test(database)) {
    throw new Error("CST_DISPOSABLE_TEST_DATABASE_URL_NOT_ALLOWED");
  }
  const port = parsed.port === "" ? 5432 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("CST_DISPOSABLE_TEST_DATABASE_PORT_INVALID");
  }
  return {
    host,
    port,
    database,
    user: decodeURIComponent(parsed.username),
    ...(parsed.password === "" ? {} : { password: decodeURIComponent(parsed.password) }),
    ssl: false as const,
  };
}
// Strict opt-in for one-job CST-DEV only. Disabled for all existing pools,
// unless an approved dedicated pilot identity and fixed Unix transport exist.
const oneJobSocketOptions = createCstDevOneJobSocketOptions(databaseUrl);

// Do not pass search_path through libpq's startup "options" parameter here.
// Supabase's transaction/session pooler rejects that startup parameter with
// "unsupported startup parameter in options: search_path". pg-pool's
// verify hook is awaited before a new client is handed to a caller, so this
// keeps the schema setup race-free while working with both direct Postgres and
// Supabase pooler connections.
const isProduction = process.env["NODE_ENV"] === "production";
// The Supabase direct database is limited to 60 sessions. Multiple deployed
// services each defaulting to 10 connections can exhaust that quota and cause
// misleading worker failures. Allow a per-process *reduction*, never an
// increase over the previous hard limit. Set PG_POOL_MAX=2 for an isolated
// Repository Analyzer worker after the DEV capacity and role checks pass.
const configuredPoolMax = Number(process.env["PG_POOL_MAX"]);
const poolMax = Number.isFinite(configuredPoolMax) && configuredPoolMax >= 1
  ? Math.max(1, Math.min(10, Math.floor(configuredPoolMax)))
  : isProduction ? 10 : 5;

const poolConfig = {
  ...(disposableBridgeTest ? disposableBridgeTestPoolConfig(databaseUrl) : { connectionString: databaseUrl }),
  ...(disposableBridgeTest ? {} : (oneJobSocketOptions ?? {})),
  // Production stays at 10 application connections by default, and can opt
  // into a smaller per-process maximum (1..10). No environment may exceed 10.
  max: poolMax,
  idleTimeoutMillis: isProduction ? 10_000 : 30_000,
  connectionTimeoutMillis: isProduction ? 3_000 : 8_000,
  application_name: "core-ai-foundation",
  verify: (
    client: { query: (sql: string) => Promise<unknown>; connection?: { stream?: { remoteAddress?: string } } },
    done: (err?: Error) => void,
  ) => {
    const initializeSession = async (): Promise<void> => {
      if (disposableBridgeTest) {
        if (!isLoopbackAddress(client.connection?.stream?.remoteAddress)) {
          throw new Error("CST_DISPOSABLE_TEST_SOCKET_PEER_NOT_LOOPBACK");
        }
        const identity = await client.query(
          "SELECT current_database() AS database_name, current_user AS current_user, " +
            "inet_server_addr()::text AS server_address, inet_server_port() AS server_port, " +
            "current_setting('server_version_num')::integer AS server_version_num",
        ) as { rows?: Array<Record<string, unknown>> };
        const row = identity.rows?.[0];
        await client.query("SET lock_timeout = '5s'");
        if (!row || row["database_name"] !== new URL(databaseUrl).pathname.slice(1) ||
            row["current_user"] !== "postgres" ||
            typeof row["server_address"] !== "string" ||
            !Number.isInteger(row["server_port"]) || Number(row["server_port"]) < 1 ||
            !Number.isInteger(row["server_version_num"]) ||
            Number(row["server_version_num"]) < 170000 ||
            Number(row["server_version_num"]) >= 180000) {
          throw new Error("CST_DISPOSABLE_TEST_SERVER_IDENTITY_NOT_VERIFIED");
        }
      }
      // The DEV Supabase role currently advertises default_transaction_read_only
      // = on even though the server is not in recovery. Queue lifecycle writes
      // and SELECT ... FOR UPDATE SKIP LOCKED require an explicit read-write
      // session. Production keeps its existing transaction-pooler behavior.
      if (!isProduction) {
        await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE");
      }
      await client.query("SET search_path TO ai_platform, public");
    };

    initializeSession()
      .then(() => done())
      .catch((err: unknown) => done(err instanceof Error ? err : new Error(String(err))));
  },
};

export const pool = new Pool(poolConfig);

const TRANSIENT_DB_CODES = new Set([
  "08000", "08001", "08003", "08004", "08006", "08007",
  "57P01", "57P02", "57P03", "53300",
]);

function isTransientDatabaseConnectionErrorAtDepth(
  error: unknown,
  depth: number,
): boolean {
  if (depth > 4) return false;
  const candidate = error as { code?: unknown; message?: unknown; cause?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : "";
  const message = String(candidate?.message ?? error ?? "").toLowerCase();
  const directMatch = TRANSIENT_DB_CODES.has(code) ||
    /timeout exceeded when trying to connect|connection terminated unexpectedly|connection reset|connection refused|connection timed out|server closed the connection unexpectedly|terminating connection due to administrator command|too many connections|remaining connection slots are reserved|econnreset|econnrefused|etimedout/.test(message);
  if (directMatch) return true;

  const cause = candidate?.cause;
  return cause != null && cause !== error
    ? isTransientDatabaseConnectionErrorAtDepth(cause, depth + 1)
    : false;
}

export function isTransientDatabaseConnectionError(error: unknown): boolean {
  return isTransientDatabaseConnectionErrorAtDepth(error, 0);
}

function isDatabaseAuthenticationErrorAtDepth(
  error: unknown,
  depth: number,
): boolean {
  if (depth > 4) return false;
  const candidate = error as { code?: unknown; message?: unknown; cause?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : "";
  const message = String(candidate?.message ?? error ?? "").toLowerCase();

  // 28P01 = invalid_password. Supavisor can also protect itself with a short
  // circuit breaker after repeated failed handshakes; treat that state as the
  // same permanent credential fault for the lifetime of this process.
  if (
    code === "28P01" ||
    /password authentication failed|invalid password|too many authentication failures|circuit breaker.*auth_error|authentication failures.*temporarily blocked/.test(message)
  ) {
    return true;
  }

  const cause = candidate?.cause;
  return cause != null && cause !== error
    ? isDatabaseAuthenticationErrorAtDepth(cause, depth + 1)
    : false;
}

export function isDatabaseAuthenticationError(error: unknown): boolean {
  return isDatabaseAuthenticationErrorAtDepth(error, 0);
}

export async function withTransientDatabaseRetry<T>(
  operation: () => Promise<T>,
  options: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const attempts = Math.max(1, Math.min(5, Math.floor(options.attempts ?? 3)));
  const baseDelayMs = Math.max(25, Math.min(2_000, Math.floor(options.baseDelayMs ?? 200)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isTransientDatabaseConnectionError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
  throw lastError;
}

export const db = drizzle(pool, { schema });

// Additional admin read connections use the same installed Postgres driver.
export { Pool as PostgresPool } from "pg";
export type { PoolClient as PostgresPoolClient } from "pg";

export * from "./schema";
export * from "./env";
