import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Source regression checks only. These do not apply SQL or claim a live RLS,
// database transition, signed attestation, publication or reader E2E result.
const source = readFileSync(
  new URL("../../../../../scripts/migrations/20261203_gpt02_canonical_publication_intents_DEV_ONLY.sql", import.meta.url),
  "utf8",
);
const sql = source.replace(/--[^\n]*/g, "");
const policy = (name: string) => {
  const text = sql.match(new RegExp("CREATE POLICY " + name + "\\b[\\s\\S]*?;"))?.[0];
  expect(text, name).toBeDefined();
  return text!;
};
const table = "ai_platform.gpt02_canonical_publication_intents";
const guard = "ai_platform.gpt02_canonical_publication_intent_guard";

describe("canonical publication migration security boundaries (source only)", () => {
  it("is an atomic new-object migration scoped to the fixed DEV target", () => {
    expect(sql.trim()).toMatch(/^BEGIN;[\s\S]*COMMIT;$/);
    expect(sql).toContain("GPT02_CANONICAL_MIGRATION_OBJECT_ALREADY_EXISTS");
    expect(sql).toContain("CHECK (environment = 'development')");
    expect(sql).toContain("CHECK (project_id = 'xssrfshdrtdfupgqwfdw')");
    expect(sql).toContain("CHECK (scope = 'GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV')");
    expect(sql).toContain("canonical_path = '/run/credentials/gpt02-reader-custody/worker-attestation.json'");
    expect(sql).not.toMatch(/CREATE\s+OR\s+REPLACE|DROP\s+(?:TABLE|POLICY|FUNCTION)|ALTER\s+(?:ROLE|USER|DEFAULT\s+PRIVILEGES)/i);
  });

  it("permanently binds credential and nonce without state or expiry recycling", () => {
    expect(sql).toMatch(/CONSTRAINT gpt02_canonical_credential_nonce_once UNIQUE \(credential_id, nonce\)/);
    expect(sql.match(/ON DELETE RESTRICT/g)).toHaveLength(3);
    expect(sql).toContain("TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE'");
    expect(sql).toContain("GPT02_CANONICAL_INTENT_PERMANENT");
    expect(sql).toContain("BEFORE TRUNCATE ON " + table);
    expect(sql).not.toMatch(/ON\s+DELETE\s+CASCADE|CREATE\s+UNIQUE\s+INDEX[\s\S]*?WHERE/i);
  });

  it("bounds authorization, ACK and proof validity and rejects expired transitions", () => {
    for (const fragment of [
      "authorized_at - ack_verified_at <= 60000",
      "expires_at - authorized_at <= 60000",
      "expires_at - ack_verified_at <= 60000",
      "NEW.authorized_at > now_ms OR NEW.expires_at <= now_ms",
      "now_ms - NEW.ack_verified_at > 60000",
      "OLD.expires_at <= now_ms",
      "expires_at <= (envelope->'receipt'->>'expiresAt')::bigint",
    ]) expect(sql).toContain(fragment);
    for (const column of ["ack_verified_at", "authorized_at", "expires_at", "claimed_at", "verified_at"]) {
      expect(sql).toMatch(new RegExp("\\b" + column + " bigint"));
    }
  });

  it("makes proof and identity immutable and permits only consume then readback", () => {
    expect(sql.match(/to_jsonb\((?:NEW|OLD)\) - ARRAY\['state', 'claim_id', 'claimed_at', 'verified_at'\]/g)).toHaveLength(2);
    expect(sql).toContain("GPT02_CANONICAL_BINDING_IMMUTABLE");
    expect(sql).toContain("OLD.state = 'AUTHORIZED' AND NEW.state = 'CLAIMED'");
    expect(sql).toContain("OLD.state = 'CLAIMED' AND NEW.state = 'VERIFIED'");
    expect(sql).toContain("NEW.claim_id IS DISTINCT FROM OLD.claim_id");
    expect(sql).toContain("NEW.claimed_at IS DISTINCT FROM OLD.claimed_at");
    expect(sql).toContain("GPT02_CANONICAL_TRANSITION_DENIED");
    expect(sql.match(/IF OLD\.state = '[^']+' AND NEW\.state = '[^']+' THEN/g)).toEqual([
      "IF OLD.state = 'AUTHORIZED' AND NEW.state = 'CLAIMED' THEN",
      "IF OLD.state = 'CLAIMED' AND NEW.state = 'VERIFIED' THEN",
    ]);
    expect(sql).not.toMatch(/SET\s+state\s*=\s*'AUTHORIZED'/i);
  });

  it("keeps invoker security and never exposes the trigger as a reader callable", () => {
    expect(sql).toContain("SECURITY INVOKER");
    expect(sql).toContain("SET search_path TO pg_catalog");
    expect(sql).not.toMatch(/SECURITY\s+DEFINER|GRANT\s+EXECUTE/i);
    expect(sql).toContain("REVOKE ALL ON FUNCTION " + guard + "() FROM PUBLIC");
    expect(sql).toContain("GPT02_CANONICAL_READER_OR_API_ACCESS_DENIED");
    expect(sql).toContain("GPT02_CANONICAL_RUNTIME_PRIVILEGES_TOO_BROAD");
    expect(sql).not.toMatch(/FOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|SHARE)/i);
  });

  it("uses force RLS with narrow column grants and visible consumed history", () => {
    expect(sql).toContain("ALTER TABLE " + table + " ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("ALTER TABLE " + table + " FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("GRANT SELECT, INSERT ON TABLE " + table + " TO aicore_dev_runtime");
    expect(sql).toMatch(/GRANT UPDATE \(state, claim_id, claimed_at, verified_at\)\s+ON TABLE ai_platform\.gpt02_canonical_publication_intents TO aicore_dev_runtime/);
    const select = policy("gpt02_canonical_intent_select");
    expect(select).toContain("FOR SELECT TO aicore_dev_runtime");
    expect(select).not.toMatch(/state|expires_at/);
    expect(policy("gpt02_canonical_intent_insert")).toContain("state = 'AUTHORIZED'");
    const update = policy("gpt02_canonical_intent_transition");
    expect(update).toContain("USING (");
    expect(update).toContain("WITH CHECK (");
    expect(update).toContain("state IN ('AUTHORIZED', 'CLAIMED', 'VERIFIED')");
    expect(update).toContain("state IN ('CLAIMED', 'VERIFIED')");
    expect(sql).not.toMatch(/GRANT\s+(?:ALL|DELETE|TRUNCATE|REFERENCES|TRIGGER)\b/i);
  });

  it("adds only an exact issuance SELECT policy on the shared audit table", () => {
    const audit = policy("gpt02_canonical_issuance_select_20261203");
    for (const fragment of [
      "FOR SELECT TO aicore_dev_runtime",
      "module = 'gpt02_reader_custody'",
      "action = 'issue_worker_custody_attestation'",
      "resource_type = 'ai_agent_service_token'",
      "actor_type = 'internal_user'",
      "status = 'success'",
      "details->>'project' = 'xssrfshdrtdfupgqwfdw'",
      "details->>'scope' = 'GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV'",
      "details->>'delivery' = 'publisher_handoff_requested'",
      "details->'activeProofPublished' = 'false'::jsonb",
    ]) expect(audit).toContain(fragment);
    expect(sql).toContain("GPT02_CANONICAL_AUDIT_PRIVILEGES_UNEXPECTED");
    expect(sql).not.toMatch(/(?:GRANT|REVOKE)[^;]*ON(?: TABLE)? ai_platform\.ai_audit_logs\b/i);
    expect(sql).not.toMatch(/ALTER POLICY|DROP POLICY/i);
  });

  it("extracts the receipt before JSONB key subtraction", () => {
    // PostgreSQL binds '-' more tightly than '->'. Without these parentheses,
    // it tries to subtract from the text key 'receipt' before JSON extraction.
    expect(sql).toContain("((envelope->'receipt') - ARRAY[");
    const ungroupedArithmetic = /->>?\s*'(?:[^']|'')*'\s*(?:-(?!>)|[+*/])/;
    expect(ungroupedArithmetic.test("(envelope->'receipt' - ARRAY['audience'])")).toBe(true);
    expect(sql).not.toMatch(ungroupedArithmetic);
  });

  it("ties the audit FK and envelope to the same immutable credential and Owner", () => {
    for (const fragment of [
      "a.id = NEW.issuance_audit_id",
      "a.resource_id = NEW.credential_id::text",
      "a.actor_id = NEW.owner_id::text",
      "a.details->>'credentialBinding' = NEW.credential_binding",
      "a.details->>'workerAttestationSha256' = NEW.digest",
      "a.details->'notBefore' = NEW.envelope->'receipt'->'notBefore'",
      "a.details->'expiresAt' = NEW.envelope->'receipt'->'expiresAt'",
      "envelope->'receipt'->>'nonce' = nonce",
      "(envelope->'receipt'->>'notBefore')::bigint >= 0",
      "(envelope->'receipt'->>'notBefore')::bigint BETWEEN 1 AND 3600000",
      "((envelope->'receipt') - ARRAY['audience', 'project', 'scope', 'principal', 'service'",

      "GPT02_CANONICAL_ISSUANCE_AUDIT_MISMATCH",
    ]) expect(sql).toContain(fragment);
    expect(sql).not.toMatch(/ALTER\s+ROLE|PASSWORD\s*['=]|CREATE\s+ROLE|SET\s+ROLE/i);
  });
});
