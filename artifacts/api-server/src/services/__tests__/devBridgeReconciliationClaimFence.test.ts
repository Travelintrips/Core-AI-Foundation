import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const claimSource = readFileSync(new URL("../localCodingControlBridgeService.ts", import.meta.url), "utf8");
const serviceSource = readFileSync(new URL("../devBridgeCommandReconciliationService.ts", import.meta.url), "utf8");
const migrationSource = readFileSync(new URL("../../migrations/20261229_dev_bridge_reconciliation_ledger.sql", import.meta.url), "utf8");
const p1HardeningMigrationSource = readFileSync(new URL("../../migrations/20261230_dev_bridge_reconciliation_p1_hardening.sql", import.meta.url), "utf8");
const claimReadRpcMigrationSource = readFileSync(new URL("../../migrations/20261231_dev_bridge_reconciliation_claim_read_rpc.sql", import.meta.url), "utf8");

describe("DEV bridge reconciliation database fences", () => {
  it("takes the global write gate and fence lock without tuple-locking command or response rows", () => {
    const start = p1HardeningMigrationSource.indexOf("CREATE OR REPLACE FUNCTION ai_platform.record_dev_bridge_command_reconciliation(");
    const end = p1HardeningMigrationSource.indexOf("ALTER FUNCTION ai_platform.record_dev_bridge_command_reconciliation", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const recordFunction = p1HardeningMigrationSource.slice(start, end);
    expect(recordFunction).toContain("FROM ai_platform.ai_coding_bridge_commands");
    expect(recordFunction).toContain("WHERE id = p_command_id;");
    expect(recordFunction).toContain("pg_advisory_xact_lock(2075, 20261230)");
    expect(recordFunction).toContain("FROM ai_platform.ai_coding_bridge_command_fence");
    expect(recordFunction).toContain("FOR UPDATE");
    expect(recordFunction).toContain("OWNER_REQUIRES_READ_COMMITTED");
    expect(recordFunction).not.toMatch(/FROM ai_platform\.ai_coding_bridge_commands\s+WHERE id = p_command_id\s+FOR UPDATE/);
    expect(recordFunction).not.toMatch(/FROM ai_platform\.ai_coding_bridge_responses\s+WHERE command_id = p_command_id[\s\S]*?FOR UPDATE/);
    expect(recordFunction).not.toMatch(/FROM ai_platform\.internal_users\s+WHERE id = p_actor_user_id\s+FOR SHARE/);
    expect(recordFunction.indexOf("INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger")).toBeLessThan(recordFunction.indexOf("UPDATE ai_platform.ai_coding_bridge_command_fence"));
    expect(recordFunction).toContain("WHERE command_id = p_command_id");
    expect(recordFunction).toContain("ORDER BY created_at, id");
    expect(recordFunction).toContain("IF v_snapshot IS DISTINCT FROM p_expected_snapshot");
  });

  it("keeps the append-only ledger and fence state in separate, ordered DEV migrations", () => {
    expect(migrationSource).toContain("CREATE TABLE IF NOT EXISTS ai_platform.ai_coding_bridge_reconciliation_ledger");
    expect(p1HardeningMigrationSource).toContain("CREATE TABLE IF NOT EXISTS ai_platform.ai_coding_bridge_command_fence");
    expect(p1HardeningMigrationSource).toContain("INSERT INTO ai_platform.ai_coding_bridge_command_fence");
    expect(p1HardeningMigrationSource).toContain("BRIDGE_COMMAND_FENCE_BACKFILL_INCOMPLETE");
    expect(p1HardeningMigrationSource).toContain("DROP CONSTRAINT IF EXISTS ai_coding_bridge_reconciliation_ledger_command_id_fkey");
    expect(p1HardeningMigrationSource).toContain("CREATE OR REPLACE FUNCTION ai_platform.assert_dev_bridge_reconciliation_command_exists()");
    expect(p1HardeningMigrationSource).toContain("BRIDGE_RECONCILIATION_LEDGER_ORPHAN_PREFLIGHT_FAILED");
    expect(p1HardeningMigrationSource).toContain("ENABLE ROW LEVEL SECURITY");
    expect(migrationSource).toContain("UNIQUE (command_id)");
    expect(migrationSource).toContain("ENABLE ROW LEVEL SECURITY");
    expect(migrationSource).toContain("GRANT SELECT, INSERT");
    expect(migrationSource).toContain("BEFORE UPDATE OR DELETE");
    expect(migrationSource).toContain("BEFORE TRUNCATE");
    expect(migrationSource).toContain("ALTER FUNCTION ai_platform.reject_reconciled_bridge_command_claim() OWNER TO postgres");
    expect(migrationSource).toContain("REVOKE ALL ON FUNCTION ai_platform.reject_reconciled_bridge_command_claim() FROM PUBLIC");
    expect(migrationSource).toContain("BEFORE UPDATE");
    expect(migrationSource).toContain("BRIDGE_COMMAND_RECONCILED_IMMUTABLE");
    expect(migrationSource).not.toContain("UPDATE ai_platform.ai_coding_bridge_commands");
    expect(migrationSource).not.toContain("DELETE FROM ai_platform.ai_coding_bridge_commands");
  });

  it("fences response INSERT, UPDATE and DELETE after reconciliation", () => {
    expect(p1HardeningMigrationSource).toContain("CREATE OR REPLACE FUNCTION ai_platform.reject_reconciled_bridge_response_mutation()");
    expect(p1HardeningMigrationSource).toContain("BEFORE INSERT OR UPDATE OR DELETE");
    expect(p1HardeningMigrationSource).toContain("BRIDGE_RESPONSE_RECONCILED_IMMUTABLE");
    expect(p1HardeningMigrationSource).toContain("BRIDGE_RESPONSE_COMMAND_ID_IMMUTABLE");
    expect(p1HardeningMigrationSource).toContain("WHERE command_id = target_command_id");
    expect(migrationSource).toContain("FOR UPDATE");
    expect(p1HardeningMigrationSource).toContain("ALTER FUNCTION ai_platform.reject_reconciled_bridge_response_mutation() OWNER TO postgres");
    expect(p1HardeningMigrationSource).toContain("BRIDGE_RECONCILIATION_REQUIRES_READ_COMMITTED");
    expect(p1HardeningMigrationSource).toContain("ai_coding_bridge_response_reconciliation_write_gate");
  });

  it("drains effective table and column ledger INSERT grants in a committed phase before the atomic lock/trigger transition", () => {
    const revoke = p1HardeningMigrationSource.indexOf("REVOKE INSERT ON TABLE ai_platform.ai_coding_bridge_reconciliation_ledger FROM PUBLIC CASCADE");
    const columnRevoke = p1HardeningMigrationSource.indexOf("REVOKE INSERT (%I) ON TABLE ai_platform.ai_coding_bridge_reconciliation_ledger FROM %I CASCADE");
    const allRoleLoop = p1HardeningMigrationSource.indexOf("SELECT rolname FROM pg_roles WHERE rolname <> 'postgres'");
    const firstCommit = p1HardeningMigrationSource.indexOf("COMMIT;", revoke);
    const secondBegin = p1HardeningMigrationSource.indexOf("BEGIN;", firstCommit);
    const phaseTwoPreflight = p1HardeningMigrationSource.indexOf("BRIDGE_LEDGER_EFFECTIVE_INSERT_PRIVILEGE_NOT_REVOKED_PHASE2", secondBegin);
    const commandLock = p1HardeningMigrationSource.indexOf("LOCK TABLE ai_platform.ai_coding_bridge_commands");
    const responseLock = p1HardeningMigrationSource.indexOf("LOCK TABLE ai_platform.ai_coding_bridge_responses");
    const actorLock = p1HardeningMigrationSource.indexOf("LOCK TABLE ai_platform.internal_users");
    const ledgerLock = p1HardeningMigrationSource.indexOf("LOCK TABLE ai_platform.ai_coding_bridge_reconciliation_ledger");
    expect(revoke).toBeGreaterThanOrEqual(0);
    expect(allRoleLoop).toBeGreaterThan(revoke);
    expect(columnRevoke).toBeGreaterThan(allRoleLoop);
    expect(firstCommit).toBeGreaterThan(columnRevoke);
    expect(secondBegin).toBeGreaterThan(firstCommit);
    expect(phaseTwoPreflight).toBeGreaterThan(secondBegin);
    expect(commandLock).toBeGreaterThan(phaseTwoPreflight);
    expect(responseLock).toBeGreaterThan(commandLock);
    expect(actorLock).toBeGreaterThan(responseLock);
    expect(ledgerLock).toBeGreaterThan(actorLock);
    expect(p1HardeningMigrationSource).toContain("SET lock_timeout = '10s'");
    expect(p1HardeningMigrationSource).not.toContain("BRIDGE_LEDGER_EFFECTIVE_INSERT_PRIVILEGE_NOT_REVOKED_PHASE1");
    expect(p1HardeningMigrationSource).toContain("BRIDGE_LEDGER_EFFECTIVE_INSERT_PRIVILEGE_NOT_REVOKED_PHASE2");
  });
  it("serializes every protected DML statement before row locks and blocks TRUNCATE", () => {
    expect(p1HardeningMigrationSource).toContain("pg_advisory_xact_lock(2075, 20261230)");
    expect(p1HardeningMigrationSource).toContain("BEFORE INSERT OR UPDATE OR DELETE ON ai_platform.ai_coding_bridge_commands");
    expect(p1HardeningMigrationSource).toContain("BEFORE INSERT OR UPDATE OR DELETE ON ai_platform.ai_coding_bridge_responses");
    expect(p1HardeningMigrationSource).toContain("ENABLE ALWAYS TRIGGER ai_coding_bridge_reconciliation_write_gate");
    expect(p1HardeningMigrationSource).toContain("ENABLE ALWAYS TRIGGER ai_coding_bridge_response_reconciliation_write_gate");
    expect(p1HardeningMigrationSource).toContain("BRIDGE_COMMAND_RESPONSE_TRUNCATE_FORBIDDEN");
    expect(p1HardeningMigrationSource).toContain("OWNER_REQUIRES_READ_COMMITTED");
    expect(p1HardeningMigrationSource).toContain("REVOKE INSERT ON ai_platform.ai_coding_bridge_reconciliation_ledger");
  });
  it("keeps the generic worker claim query fenced before row selection", () => {
    const start = claimSource.indexOf("export async function claimCodingBridgeCommand(");
    const end = claimSource.indexOf("const row = result.rows?.[0]", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const claim = claimSource.slice(start, end);
    expect(claim).toContain("NOT ai_platform.is_dev_bridge_command_reconciled(ai_coding_bridge_commands.id)");
    expect(claim).not.toContain("ai_platform.ai_coding_bridge_reconciliation_ledger");
    expect(claim.indexOf("is_dev_bridge_command_reconciled")).toBeLessThan(claim.indexOf("FOR UPDATE SKIP LOCKED"));
    expect(claim).toContain("SET status = 'PROCESSING'");
  });


  it("uses a narrow SECURITY DEFINER predicate instead of granting runtime SELECT on the evidence ledger", () => {
    expect(claimReadRpcMigrationSource).toContain("CREATE OR REPLACE FUNCTION ai_platform.is_dev_bridge_command_reconciled(");
    expect(claimReadRpcMigrationSource).toContain("RETURNS boolean");
    expect(claimReadRpcMigrationSource).toContain("SECURITY DEFINER");
    expect(claimReadRpcMigrationSource).toContain("SET search_path = pg_catalog, ai_platform");
    expect(claimReadRpcMigrationSource).toContain("ALTER FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid) OWNER TO postgres");
    expect(claimReadRpcMigrationSource).toContain("REVOKE ALL ON FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid)");
    expect(claimReadRpcMigrationSource).toContain("GRANT EXECUTE ON FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid)");
    expect(claimReadRpcMigrationSource).not.toMatch(/GRANT SELECT[^;]*ai_coding_bridge_reconciliation_ledger/i);
  });

  it("documents the manual DEV-only migration and non-destructive rollback", () => {
    expect(migrationSource).toContain("DEV-ONLY MANUAL MIGRATION");
    expect(migrationSource).toContain("SUPABASE_DATABASE_URL_DEV only");
    expect(migrationSource).toContain("-- ROLLBACK:");
    expect(migrationSource).toContain("Never add this file to the production migration");
  });
});
