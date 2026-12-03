import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { Gpt02CanonicalTransaction, Gpt02CanonicalIntent } from "../gpt02CanonicalPublicationService.js";
import { GPT02_CANONICAL_TARGET } from "../gpt02CanonicalPublicationService.js";
import { canonicalFixture } from "./gpt02CanonicalPublicationFixtures.js";
const state = vi.hoisted(() => ({
  queries: [] as unknown[], rows: [] as Record<string, unknown>[], rowCount: 1,
  where: null as unknown, limit: 0, locks: [] as string[], values: null as unknown,
}));
vi.mock("@workspace/db", async () => {
  const { pgSchema, integer, uuid, text, boolean, timestamp, jsonb } = await import("drizzle-orm/pg-core");
  const schema = pgSchema("ai_platform");
  const internalUsersTable = schema.table("internal_users", { id: integer(), role: text(), status: text(), accountType: text(), mustChangePassword: boolean() });
  const aiAgentServiceTokensTable = schema.table("ai_agent_service_tokens", {
    id: uuid(), name: text(), tokenHash: text(), scopes: text().array(), isActive: boolean(), expiresAt: timestamp(),
  });
  const aiAuditLogsTable = schema.table("ai_audit_logs", {
    id: integer(), module: text(), action: text(), resourceType: text(), resourceId: text(),
    actorType: text(), actorId: text(), status: text(), details: jsonb(),
  });
  const raw = {
    execute: async (query: unknown) => { state.queries.push(query); return { rows: state.rows, rowCount: state.rowCount }; },
    select: () => ({ from: () => ({ where: (where: unknown) => {
      state.where = where;
      return { limit: (limit: number) => {
        state.limit = limit;
        return Object.assign(Promise.resolve(state.rows), { for: async (lock: string) => { state.locks.push(lock); return state.rows; } });
      } };
    } }) }),
    insert: () => ({ values: (value: unknown) => {
      state.values = value; return { execute: async () => ({ rowCount: state.rowCount }) };
    } }),
  };
  return { db: { transaction: async (op: (tx: typeof raw) => unknown) => op(raw) }, internalUsersTable, aiAgentServiceTokensTable, aiAuditLogsTable };
});
import { canonicalPublicationTransaction } from "../gpt02CanonicalPublicationRepository.js";
const query = (value: unknown) => new PgDialect().sqlToQuery(value as SQL);
const run = <T>(op: (tx: Gpt02CanonicalTransaction) => Promise<T>) => canonicalPublicationTransaction(op);
function fixtureIntent(): Gpt02CanonicalIntent {
  const f = canonicalFixture();
  return { ...GPT02_CANONICAL_TARGET, id: "22222222-2222-4222-8222-222222222222", environment: "development",
    ownerId: f.ownerId, credentialId: f.credentialId, credentialBinding: f.credentialBinding,
    nonce: f.nonce, digest: f.digest, envelope: f.envelope, issuanceAuditId: 501,
    ackVerifiedAt: f.acknowledgement.ackVerifiedAt, authorizedAt: f.now, expiresAt: f.now + 30_000,
    state: "AUTHORIZED", claimId: null, claimedAt: null, verifiedAt: null };
}
function databaseRow(intent: Gpt02CanonicalIntent) {
  return { id: intent.id, version: intent.version, scope: intent.scope, environment: intent.environment,
    project_id: intent.projectId, principal: intent.principal, canonical_path: intent.canonicalPath,
    owner_id: intent.ownerId, credential_id: intent.credentialId, credential_binding: intent.credentialBinding,
    nonce: intent.nonce, digest: intent.digest, envelope: intent.envelope, issuance_audit_id: intent.issuanceAuditId,
    ack_verified_at: String(intent.ackVerifiedAt), authorized_at: String(intent.authorizedAt), expires_at: String(intent.expiresAt),
    state: intent.state, claim_id: null, claimed_at: null, verified_at: null };
}
beforeEach(() => Object.assign(state, { queries: [], rows: [], rowCount: 1, where: null, limit: 0, locks: [], values: null }));
describe("canonical publication DB contract without a database connection", () => {
  it("parses int8 timestamps exactly and refuses unsafe integer loss", async () => {
    const intent = fixtureIntent(); state.rows = [databaseRow(intent)];
    expect(await run(tx => tx.readIntent(intent.id, true))).toEqual(intent);
    const first = query(state.queries[0]);
    expect(first.sql).toContain("ai_platform.gpt02_canonical_publication_intents");
    expect(first.sql).toContain("FOR UPDATE"); expect(first.params).toEqual([intent.id]);
    state.rows[0]!.expires_at = "9007199254740992";
    await expect(run(tx => tx.readIntent(intent.id, false))).rejects.toMatchObject({ code: "CANONICAL_INTENT_UNAVAILABLE" });
  });
  it("parameterizes caller-shaped strings rather than interpolating SQL", async () => {
    const hostile = "'; synthetic invalid identifier --";
    await run(tx => tx.readIntent(hostile, false));
    const q = query(state.queries[0]); expect(q.sql).not.toContain(hostile);
    expect(q.params).toEqual([hostile]); expect(q.sql).toContain("FOR SHARE");
  });
  it("scopes pending retrieval to current credential+binding and live AUTHORIZED only, with ambiguity bound", async () => {
    const intent = fixtureIntent(), now = intent.authorizedAt;
    state.rows = [databaseRow(intent)];
    expect(await run(tx => tx.readAuthorizedIntentsForWorker({ credentialId: intent.credentialId,
      credentialBinding: intent.credentialBinding }, now))).toEqual([intent]);
    const q = query(state.queries[0]);
    expect(q.sql).toContain("credential_id ="); expect(q.sql).toContain("credential_binding =");
    expect(q.sql).toContain("state = 'AUTHORIZED' AND expires_at >");
    expect(q.sql).toContain("LIMIT 2 FOR SHARE");
    expect(q.sql).not.toMatch(/UPDATE |INSERT |DELETE /);
    expect(q.params).toEqual([intent.credentialId, intent.credentialBinding, now]);
  });
  it("uses permanent credential+nonce uniqueness and never upserts an old intent", async () => {
    const intent = fixtureIntent();
    expect(await run(tx => tx.insertIntent(intent))).toBe(true);
    const q = query(state.queries[0]);
    expect(q.sql).toMatch(/ON CONFLICT \(credential_id, nonce\) DO NOTHING/);
    expect(q.sql).not.toMatch(/DO UPDATE|RETURNING/);
    expect(q.params).toContain("development"); expect(q.params).toContain(intent.nonce);
    state.rowCount = 0; expect(await run(tx => tx.insertIntent(intent))).toBe(false);
  });
  it("atomically claims only AUTHORIZED state and verifies only its exact claim ID", async () => {
    const claimId = "33333333-3333-4333-8333-333333333333", intent = fixtureIntent();
    expect(await run(tx => tx.claimIntent(intent.id, claimId, intent.authorizedAt))).toBe(true);
    let q = query(state.queries[0]);
    expect(q.sql).toContain("state = 'AUTHORIZED' AND claim_id IS NULL");
    expect(q.sql).toContain("expires_at >"); expect(q.params).toContain(claimId);
    state.rowCount = 0;
    expect(await run(tx => tx.verifyIntent(intent.id, claimId, intent.authorizedAt + 1))).toBe(false);
    q = query(state.queries[1]);
    expect(q.sql).toContain("state = 'CLAIMED' AND claim_id =");
    expect(q.params).toContain(claimId); expect(q.sql).not.toMatch(/RETURNING|AUTHORIZED.*VERIFIED/);
  });
  it("requires exactly one immutable issuance row matching Owner, generation, proof and both time fields", async () => {
    const f = canonicalFixture(), input = { ownerId: f.ownerId, credentialId: f.credentialId,
      expectedCredentialBinding: f.credentialBinding, ...f.acknowledgement };
    state.rows = [{ id: 501 }];
    expect(await run(tx => tx.readIssuanceAuditId(input))).toBe(501);
    const q = query(state.where);
    for (const key of ["audience", "project", "scope", "principal", "service", "delivery", "activeProofPublished",
      "credentialBinding", "workerAttestationSha256", "attestorPublicKeySha256", "notBefore", "expiresAt"]) expect(q.sql).toContain(key);
    for (const value of [String(f.ownerId), f.credentialId, f.credentialBinding, f.digest,
      f.acknowledgement.attestorPublicKeySha256, JSON.stringify(f.envelope.receipt.notBefore), JSON.stringify(f.envelope.receipt.expiresAt)]) {
      expect(q.params).toContain(value);
    }
    expect(state.limit).toBe(2);
    state.rows = [{ id: 501 }, { id: 502 }]; expect(await run(tx => tx.readIssuanceAuditId(input))).toBeNull();
    state.rows = []; expect(await run(tx => tx.readIssuanceAuditId(input))).toBeNull();
  });
  it("retains shared locks for current Owner and credential generation", async () => {
    await run(async tx => { await tx.readOwnerForShare(7); await tx.readCredentialForShare(fixtureIntent().credentialId); });
    expect(state.locks).toEqual(["share", "share"]);
  });
  it("requires committed audit row count without RETURNING or a broader SELECT grant", async () => {
    const intent = fixtureIntent();
    await run(tx => tx.insertAudit({ action: "authorize_canonical_worker_publication", intent }));
    expect(state.values).toMatchObject({ actorId: "7", actorType: "internal_user", details: {
      state: "AUTHORIZED", action: "PUBLISH_CANONICAL_WORKER_ATTESTATION",
      readerE2eVerified: false, signingPermitted: false, dispatchPermitted: false,
    } });
    state.rowCount = 0;
    await expect(run(tx => tx.insertAudit({ action: "authorize_canonical_worker_publication", intent })))
      .rejects.toMatchObject({ code: "CANONICAL_AUDIT_UNAVAILABLE" });
  });
});
