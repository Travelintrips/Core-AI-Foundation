import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const claimSource = readFileSync(new URL("../localCodingControlBridgeService.ts", import.meta.url), "utf8");
const migrationSource = readFileSync(new URL("../../migrations/20261229_dev_bridge_reconciliation_ledger.sql", import.meta.url), "utf8");

describe("DEV bridge reconciliation worker claim fence", () => {
  it("checks the append-only reconciliation ledger inside the atomic candidate claim query", () => {
    const start = claimSource.indexOf("export async function claimCodingBridgeCommand(");
    const end = claimSource.indexOf("const row = result.rows?.[0]", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const claim = claimSource.slice(start, end);
    expect(claim).toContain("WHERE metadata_json ->> 'assignedClientId' = ${input.clientId}::text");
    expect(claim).toContain("NOT EXISTS");
    expect(claim).toContain("ai_platform.ai_coding_bridge_reconciliation_ledger");
    expect(claim).toContain("reconciliation.command_id = ai_coding_bridge_commands.id");
    expect(claim.indexOf("NOT EXISTS")).toBeLessThan(claim.indexOf("FOR UPDATE SKIP LOCKED"));
  });

  it("defines a one-command append-only ledger with update/delete/truncate protection", () => {
    expect(migrationSource).toContain("CREATE TABLE IF NOT EXISTS ai_platform.ai_coding_bridge_reconciliation_ledger");
    expect(migrationSource).toContain("UNIQUE (command_id)");
    expect(migrationSource).toContain("ENABLE ROW LEVEL SECURITY");
    expect(migrationSource).toContain("GRANT SELECT, INSERT");
    expect(migrationSource).toContain("BEFORE UPDATE OR DELETE");
    expect(migrationSource).toContain("BEFORE TRUNCATE");
    expect(migrationSource).toContain("BEFORE UPDATE OF status");
    expect(migrationSource).toContain("BRIDGE_COMMAND_RECONCILED_NOT_EXECUTABLE");
    expect(migrationSource).toContain("SECURITY DEFINER");
    expect(migrationSource).toContain("SET search_path = pg_catalog, ai_platform");
    expect(migrationSource).not.toContain("UPDATE ai_platform.ai_coding_bridge_commands");
    expect(migrationSource).not.toContain("DELETE FROM ai_platform.ai_coding_bridge_commands");
  });
});
