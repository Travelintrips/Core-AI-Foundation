/**
 * Explicit local QA database mode. This is not a DEV Supabase alternative:
 * the normal DEV guard remains unchanged. Deploy only in a disposable,
 * network-isolated namespace with a dedicated non-privileged QA login.
 * No operational credentials are loaded and no worker is authorized here.
 */
const MODE = "isolated-qa";
const QA_URL = "CST_DEV_QA_DATABASE_URL";
const QA_MODE = "CST_DEV_QA_DATABASE_MODE";

function deny(reason: string): never {
  // Never include a DSN, password or environment value in diagnostics.
  throw new Error("CST_DEV_QA_DATABASE_" + reason);
}

export function isolatedQaDatabaseModeRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[QA_MODE] || env[QA_URL]);
}

function parseQaUrl(value: string | undefined): { url: string; database: string; role: string } {
  if (!value) deny("URL_REQUIRED");
  let parsed: URL;
  try { parsed = new URL(value); } catch { deny("URL_INVALID"); }
  if (parsed.protocol !== "postgresql:" || parsed.hostname !== "127.0.0.1" ||
      parsed.port !== "5432" || parsed.search || parsed.hash ||
      !/^\/cst_qa_[a-z0-9]{1,24}$/.test(parsed.pathname)) {
    deny("DESTINATION_DENIED");
  }
  const database = parsed.pathname.slice(1);
  const role = database + "_runtime";
  if (parsed.username !== role || !/^[A-Za-z0-9_-]{32,128}$/.test(parsed.password)) {
    deny("ROLE_OR_CREDENTIAL_DENIED");
  }
  return { url: value, database, role };
}

export function resolveIsolatedQaDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env[QA_MODE] !== MODE ||
      env.APP_ENV !== "development" || env.NODE_ENV !== "development" ||
      env.AI_DEV_BACKGROUND_RUNTIME_ENABLED !== "false") {
    deny("ENVIRONMENT_DENIED");
  }
  // Keep the normal production/DEV configuration mutually exclusive.
  // Reject driver transport overrides, cloud secret loading, and live provider
  // credentials rather than falling back to another destination.
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    if (/^(?:SUPABASE_|VITE_SUPABASE_|PG(?:HOST|HOSTADDR|PORT|DATABASE|USER|PASSWORD|SERVICE|SERVICEFILE|OPTIONS|SSL.*|PASSFILE)$)/.test(key) ||
        ["DATABASE_URL", "GCP_SECRET_MANAGER_BOOTSTRAP_JSON",
         "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY"].includes(key)) {
      deny("LIVE_CONFIGURATION_DENIED");
    }
  }
  if (["AI_DEV_SAFE_WORKERS_ENABLED", "AI_CORE_DEV_CONTINUITY_ENABLED",
       "CST_TEAM_DEV_DB_SOCKET_TRANSPORT_ENABLED", "AI_DISPATCHER_ENABLED",
       "AI_SCHEDULER_ENABLED", "OLLAMA_WORKER_RUNTIME_ENABLED"].some(
         key => env[key] && env[key] !== "false")) {
    deny("UNSCOPED_RUNTIME_DENIED");
  }
  return parseQaUrl(env[QA_URL]).url;
}

type QaSessionRow = Record<string, unknown>;
export async function assertIsolatedQaDatabaseSession(
  client: { query: (sql: string) => Promise<{ rows: QaSessionRow[] }> },
  url: string,
): Promise<void> {
  const { database, role } = parseQaUrl(url);
  // Check real server-side database and login identity before handing a
  // connection to the application. The marker is provisioned by the separate
  // QA DB admin, not injected through PGOPTIONS or a connection-string option.
  const result = await client.query(`
    SELECT current_database() AS database_name,
           current_user AS role_name,
           session_user AS session_role,
           host(inet_server_addr()) AS server_host,
           inet_server_port() AS server_port,
           current_setting('cst.qa_scope', true) AS qa_scope,
           NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR
                r.rolcreaterole OR r.rolreplication OR r.rolinherit) AS restricted_role,
           NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) AS no_role_memberships,
           d.datdba <> r.oid AS not_database_owner
      FROM pg_catalog.pg_roles r
      JOIN pg_catalog.pg_database d ON d.datname = current_database()
     WHERE r.rolname = session_user
  `);
  const row = result.rows.length === 1 ? result.rows[0] : undefined;
  if (!row || row.database_name !== database || row.role_name !== role ||
      row.session_role !== role || row.server_host !== "127.0.0.1" ||
      row.server_port !== 5432 || row.qa_scope !== database ||
      row.restricted_role !== true || row.no_role_memberships !== true ||
      row.not_database_owner !== true) {
    deny("SESSION_IDENTITY_DENIED");
  }
}
