import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertDevelopmentDatabaseIsolation,
  resolveDatabaseUrl,
} from "../lib/db/src/env.ts";

const dev = "abcdefghijklmnopqrst";
const prod = "zyxwvutsrqponmlkjihgf";
const pooler = "aws-1-ap-southeast-2.pooler.supabase.com";
const env = {
  APP_ENV: "development",
  NODE_ENV: "development",
  SUPABASE_URL_DEV: "https://" + dev + ".supabase.co",
};

describe("DEV database isolation for versioned VPS releases", () => {
  it("accepts custom Supabase pooler users when the project ref is DEV", () => {
    for (const role of ["postgres", "app_worker", "cst-worker"]) {
      const url = "postgresql://" + role + "." + dev +
        ":test@"+pooler+":6543/postgres";
      assert.doesNotThrow(() => assertDevelopmentDatabaseIsolation(url, env));
      assert.equal(resolveDatabaseUrl({ ...env, SUPABASE_DEV_DATABASE_URL: url }), url);
    }
  });
  it("accepts Supabase direct database hosts with the exact DEV project", () => {
    const url = "postgresql://postgres:test@db." + dev + ".supabase.co:5432/postgres";
    assert.doesNotThrow(() => assertDevelopmentDatabaseIsolation(url, env));
  });
  it("rejects production or unverifiable connections without exceptions", () => {
    const wrong = [
      "postgresql://cst." + prod + ":test@" + pooler + ":6543/postgres",
      "postgresql://postgres:test@" + pooler + ":6543/postgres",
      "postgresql://cst." + dev + ".extra:test@" + pooler + ":6543/postgres",
      "postgresql://postgres:test@db." + prod + ".supabase.co:5432/postgres",
      "postgresql://postgres:test@database.example.net:5432/postgres",
    ];
    for (const url of wrong) {
      assert.throws(() => assertDevelopmentDatabaseIsolation(url, env),
        /isolation violation|must identify/);
    }
  });
  it("rejects a missing DEV identity even for a matching pooler username", () => {
    const url = "postgresql://worker." + dev + ":test@" + pooler + ":6543/postgres";
    assert.throws(() => assertDevelopmentDatabaseIsolation(url, { APP_ENV: "development" }),
      /SUPABASE_URL_DEV/);
  });
});

describe("explicit isolated QA database mode", () => {
  const qaDb = "cst_qa_pr2089";
  const qaRole = qaDb + "_runtime";
  const url = "postgresql://" + qaRole + ":" + "a".repeat(48) + "@127.0.0.1:5432/" + qaDb;
  const qa = {
    APP_ENV: "development", NODE_ENV: "development",
    AI_DEV_BACKGROUND_RUNTIME_ENABLED: "false",
    CST_DEV_QA_DATABASE_MODE: "isolated-qa",
    CST_DEV_QA_DATABASE_URL: url,
  };
  it("allows only explicit separate QA configuration; normal DEV guard still denies loopback", () => {
    assert.equal(resolveDatabaseUrl(qa), url);
    assert.throws(() => assertDevelopmentDatabaseIsolation(url, env), /must identify/);
    assert.throws(() => resolveDatabaseUrl({...qa, CST_DEV_QA_DATABASE_MODE: undefined}), /ENVIRONMENT_DENIED/);
    assert.throws(() => resolveDatabaseUrl({...qa, NODE_ENV: "production"}), /ENVIRONMENT_DENIED/);
    assert.throws(() => resolveDatabaseUrl({...qa, APP_ENV: "production"}), /ENVIRONMENT_DENIED/);
    assert.throws(() => resolveDatabaseUrl({...qa, AI_DEV_BACKGROUND_RUNTIME_ENABLED: undefined}), /ENVIRONMENT_DENIED/);
  });
  it("rejects remote hosts, alternate roles/databases and DSN options", () => {
    for (const unsafe of [
      url.replace("127.0.0.1", "localhost"),
      url.replace("127.0.0.1", "db.example.net"),
      url.replace("127.0.0.1", "db." + dev + ".supabase.co"),
      url.replace("127.0.0.1", "127.0.0.2"),
      url.replace(":5432/", ":6543/"),
      url.replace(qaRole, "postgres"),
      url.replace("/" + qaDb, "/postgres"),
      url.replace("a".repeat(48), "short"),
      url + "?host=db.example.net",
      url + "#fragment",
    ]) assert.throws(() => resolveDatabaseUrl({...qa, CST_DEV_QA_DATABASE_URL: unsafe}), /CST_DEV_QA_DATABASE_/);
  });
  it("rejects ambiguous live credentials, role/host overrides and unscoped runtime", () => {
    for (const key of [
      "SUPABASE_DEV_DATABASE_URL", "SUPABASE_DATABASE_URL_DEV", "SUPABASE_PROD_DATABASE_URL",
      "SUPABASE_DATABASE_URL", "SUPABASE_URL_DEV", "VITE_SUPABASE_URL_DEV",
      "DATABASE_URL", "GCP_SECRET_MANAGER_BOOTSTRAP_JSON", "OPENAI_API_KEY",
      "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "PGHOST", "PGHOSTADDR", "PGPORT",
      "PGUSER", "PGDATABASE", "PGPASSWORD", "PGSERVICE", "PGOPTIONS", "PGSSLMODE",
    ]) assert.throws(() => resolveDatabaseUrl({...qa, [key]: "test"}), /LIVE_CONFIGURATION_DENIED/);
    for (const key of [
      "AI_DEV_SAFE_WORKERS_ENABLED", "AI_CORE_DEV_CONTINUITY_ENABLED",
      "CST_TEAM_DEV_DB_SOCKET_TRANSPORT_ENABLED", "AI_DISPATCHER_ENABLED",
      "AI_SCHEDULER_ENABLED", "OLLAMA_WORKER_RUNTIME_ENABLED",
    ]) assert.throws(() => resolveDatabaseUrl({...qa, [key]: "true"}), /UNSCOPED_RUNTIME_DENIED/);
  });
  it("checks the actual server-side session identity and role before use", async () => {
    const { assertIsolatedQaDatabaseSession } =
      await import("../lib/db/src/isolatedQaDatabase.ts");
    const correct = {
      database_name: qaDb, role_name: qaRole, session_role: qaRole,
      server_host: "127.0.0.1", server_port: 5432, qa_scope: qaDb,
      restricted_role: true, no_role_memberships: true, not_database_owner: true,
    };
    const client = row => ({query: async () => ({rows: [row]})});
    await assert.doesNotReject(() => assertIsolatedQaDatabaseSession(client(correct), url));
    for (const [key, wrong] of Object.entries({
      database_name: "postgres", role_name: "postgres", session_role: "postgres",
      server_host: "192.168.1.5", server_port: 6543, qa_scope: null,
      restricted_role: false, no_role_memberships: false, not_database_owner: false,
    })) {
      await assert.rejects(() => assertIsolatedQaDatabaseSession(client({...correct, [key]: wrong}), url),
        /SESSION_IDENTITY_DENIED/);
    }
    await assert.rejects(() => assertIsolatedQaDatabaseSession({query: async () => ({rows: []})}, url),
      /SESSION_IDENTITY_DENIED/);
  });
});
