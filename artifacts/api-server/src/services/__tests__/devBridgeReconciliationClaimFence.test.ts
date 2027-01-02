import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const claimSource = readFileSync(new URL("../localCodingControlBridgeService.ts", import.meta.url), "utf8");
const serviceSource = readFileSync(new URL("../devBridgeCommandReconciliationService.ts", import.meta.url), "utf8");
const migrationSource = readFileSync(new URL("../../migrations/20261229_dev_bridge_reconciliation_ledger.sql", import.meta.url), "utf8");
const ownerRpcMigrationSource = readFileSync(new URL("../../migrations/20261230_dev_bridge_reconciliation_owner_rpc.sql", import.meta.url), "utf8");

describe("DEV bridge reconciliation database fences", () => {
  it("locks the command and all response rows inside the atomic Owner record RPC", () => {
    const start = ownerRpcMigrationSource.indexOf("CREATE OR REPLACE FUNCTION ai_platform.record_dev_bridge_command_reconciliation(");
    const end = ownerRpcMigrationSource.indexOf("ALTER FUNCTION ai_platform.record_dev_bridge_command_reconciliation", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const recordFunction = ownerRpcMigrationSource.slice(start, end);
    expect(recordFunction).toContain("WHERE id = p_command_id");
    expect(recordFunction).toContain("FOR UPDATE");
    expect(recordFunction).toContain("WHERE command_id = p_command_id");
    expect(recordFunction).toContain("ORDER BY created_at, id");
    expect(recordFunction).toContain("IF v_snapshot IS DISTINCT FROM p_expected_snapshot");
  });

  it("keeps the append-only ledger and command fence in the same migration", () => {
    expect(migrationSource).toContain("CREATE TABLE IF NOT EXISTS ai_platform.ai_coding_bridge_reconciliation_ledger");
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
    expect(migrationSource).toContain("CREATE OR REPLACE FUNCTION ai_platform.reject_reconciled_bridge_response_mutation()");
    expect(migrationSource).toContain("BEFORE INSERT OR UPDATE OR DELETE");
    expect(migrationSource).toContain("BRIDGE_RESPONSE_RECONCILED_IMMUTABLE");
    expect(migrationSource).toContain("BRIDGE_RESPONSE_COMMAND_ID_IMMUTABLE");
    expect(migrationSource).toContain("WHERE command.id = target_command_id");
    expect(migrationSource).toContain("FOR UPDATE");
    expect(migrationSource).toContain("ALTER FUNCTION ai_platform.reject_reconciled_bridge_response_mutation() OWNER TO postgres");
  });

  it("keeps the generic worker claim query fenced before row selection", () => {
    const start = claimSource.indexOf("export async function claimCodingBridgeCommand(");
    const end = claimSource.indexOf("const row = result.rows?.[0]", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const claim = claimSource.slice(start, end);
    expect(claim).toContain("NOT EXISTS");
    expect(claim).toContain("ai_platform.ai_coding_bridge_reconciliation_ledger");
    expect(claim).toContain("reconciliation.command_id = ai_coding_bridge_commands.id");
    expect(claim.indexOf("NOT EXISTS")).toBeLessThan(claim.indexOf("FOR UPDATE SKIP LOCKED"));
    expect(claim).toContain("SET status = 'PROCESSING'");
  });

  it("documents the manual DEV-only migration and non-destructive rollback", () => {
    expect(migrationSource).toContain("DEV-ONLY MANUAL MIGRATION");
    expect(migrationSource).toContain("SUPABASE_DATABASE_URL_DEV only");
    expect(migrationSource).toContain("-- ROLLBACK:");
    expect(migrationSource).toContain("Never add this file to the production migration");
  });
});
