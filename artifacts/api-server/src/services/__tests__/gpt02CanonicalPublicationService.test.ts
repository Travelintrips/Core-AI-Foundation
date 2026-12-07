import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createGpt02CanonicalPublicationService, Gpt02CanonicalPublicationError, GPT02_CANONICAL_ACTION,
  type Gpt02CanonicalPublicationDeps, type Gpt02CanonicalTransaction, type Gpt02CanonicalIntent,
  type Gpt02CanonicalAudit,
} from "../gpt02CanonicalPublicationService.js";
import { canonicalFixture } from "./gpt02CanonicalPublicationFixtures.js";
import { gpt02CustodyCredentialBinding } from "../gpt02ReaderCustodyAttestation.js";

function harness() {
  const fixture = canonicalFixture();
  const state = {
    now: fixture.now,
    owner: { id: fixture.ownerId, role: "owner", status: "active", accountType: "internal", mustChangePassword: false },
    credential: { id: fixture.credentialId, name: "openclaw-vps-dev-consumer", tokenHash: fixture.tokenHash,
      scopes: ["agent:presence"], isActive: true, expiresAt: null as Date | null },
    acknowledgement: structuredClone(fixture.acknowledgement),
    canonical: null as null | { proof: typeof fixture.acknowledgement.proof; envelope: typeof fixture.envelope },
    auditId: 501 as number | null, auditFailure: false, loseClaimResponse: false, expireReadbackCommit: false, expirePendingCommit: false,
  };
  const intents = new Map<string, Gpt02CanonicalIntent>(), audits: Gpt02CanonicalAudit[] = [];
  let serial: Promise<unknown> = Promise.resolve();
  const tx: Gpt02CanonicalTransaction = {
    readOwnerForShare: vi.fn(async () => ({ ...state.owner })),
    readCredentialForShare: vi.fn(async () => ({ ...state.credential })),
    readIssuanceAuditId: vi.fn(async () => state.auditId),
    hasIntentForNonce: vi.fn(async (id, nonce) => [...intents.values()].some(x => x.credentialId === id && x.nonce === nonce)),
    readIntent: vi.fn(async id => intents.get(id) ?? null),
    readAuthorizedIntentsForWorker: vi.fn(async (worker, now) => [...intents.values()]
      .filter(x => x.credentialId === worker.credentialId && x.credentialBinding === worker.credentialBinding &&
        x.state === "AUTHORIZED" && x.expiresAt > now)
      .sort((a, b) => a.authorizedAt - b.authorizedAt || a.id.localeCompare(b.id)).slice(0, 2)),
    insertIntent: vi.fn(async intent => {
      if ([...intents.values()].some(x => x.credentialId === intent.credentialId && x.nonce === intent.nonce)) return false;
      intents.set(intent.id, structuredClone(intent)); return true;
    }),
    claimIntent: vi.fn(async (id, claimId, claimedAt) => {
      const intent = intents.get(id);
      if (!intent || intent.state !== "AUTHORIZED") return false;
      intents.set(id, { ...intent, state: "CLAIMED", claimId, claimedAt }); return true;
    }),
    verifyIntent: vi.fn(async (id, claimId, verifiedAt) => {
      const intent = intents.get(id);
      if (!intent || intent.state !== "CLAIMED" || intent.claimId !== claimId) return false;
      intents.set(id, { ...intent, state: "VERIFIED", verifiedAt }); return true;
    }),
    insertAudit: vi.fn(async audit => {
      if (state.auditFailure) throw new Gpt02CanonicalPublicationError("CANONICAL_AUDIT_UNAVAILABLE");
      audits.push(structuredClone(audit));
    }),
  };
  const deps: Gpt02CanonicalPublicationDeps = {
    verifyRuntimeIsolation: vi.fn(), now: () => state.now, randomId: randomUUID,
    readAcknowledgement: vi.fn(async () => structuredClone(state.acknowledgement)),
    readCanonical: vi.fn(async () => state.canonical === null ? null : structuredClone(state.canonical)),
    transaction: vi.fn(async <T>(operation: (t: Gpt02CanonicalTransaction) => Promise<T>): Promise<T> => {
      const run = serial.then(async () => {
        const snapshot = structuredClone([...intents.entries()]), auditCount = audits.length;
        let result: T;
        try { result = await operation(tx); }
        catch (error) { intents.clear(); snapshot.forEach(([id, value]) => intents.set(id, value)); audits.length = auditCount; throw error; }
        // Simulate a committed transaction whose response is lost, without
        // incorrectly rolling back the already-consumed intent.
        if (state.loseClaimResponse && (result as { state?: string }).state === "CLAIMED") {
          state.loseClaimResponse = false; throw new Error("synthetic transport loss");
        }
        if (state.expireReadbackCommit && (result as { reply?: { state?: string } }).reply?.state === "CANONICAL_READBACK_VERIFIED") {
          state.now = [...intents.values()][0]!.expiresAt;
        }
        if (state.expirePendingCommit && (result as { pending?: unknown } | null)?.pending) {
          state.now = (result as { expiresAt: number }).expiresAt;
        }
        return result;
      });
      serial = run.catch(() => undefined);
      return run;
    }),
  };
  const service = createGpt02CanonicalPublicationService(deps);
  const owner = { ownerId: fixture.ownerId, credentialId: fixture.credentialId, expectedCredentialBinding: fixture.credentialBinding };
  const worker = { credentialId: fixture.credentialId, credentialBinding: fixture.credentialBinding };
  const authorize = () => service.authorize({ ...owner, nonce: fixture.nonce, digest: fixture.digest, action: GPT02_CANONICAL_ACTION });
  const claim = async () => {
    const intent = await authorize();
    return service.claim(worker, { intentId: intent.intentId, nonce: fixture.nonce, digest: fixture.digest });
  };
  return { fixture, state, intents, audits, tx, deps, service, owner, worker, authorize, claim };
}
const denied = { readerE2eVerified: false, signingPermitted: false, dispatchPermitted: false };

describe("GPT02 purpose-specific canonical publication authority", () => {
  it("READY is read-only and captures the actual fresh persisted ACK", async () => {
    const h = harness();
    expect(await h.service.ready(h.owner)).toEqual({
      state: "READY", nonce: h.fixture.nonce, digest: h.fixture.digest,
      ackVerifiedAt: h.fixture.acknowledgement.ackVerifiedAt,
      expiresAt: h.fixture.acknowledgement.ackVerifiedAt + 60_000, ...denied,
    });
    expect(h.tx.insertIntent).not.toHaveBeenCalled();
    expect(h.tx.insertAudit).not.toHaveBeenCalled();
    expect(h.tx.claimIntent).not.toHaveBeenCalled();
  });
  it("requires the exact action and binds server-observed Owner/proof/ACK with <=60s TTL", async () => {
    const h = harness(), authorized = await h.authorize();
    const stored = h.intents.get(authorized.intentId)!;
    expect(stored).toMatchObject({ ownerId: h.fixture.ownerId, state: "AUTHORIZED", issuanceAuditId: 501,
      ackVerifiedAt: h.fixture.acknowledgement.ackVerifiedAt, nonce: h.fixture.nonce, digest: h.fixture.digest,
      authorizedAt: h.state.now, canonicalPath: "/run/credentials/gpt02-reader-custody/worker-attestation.json" });
    expect(authorized).toMatchObject({ state: "AUTHORIZED", ...denied });
    expect(stored.expiresAt - stored.authorizedAt).toBeLessThanOrEqual(60_000);
    expect(h.audits.map(x => x.action)).toEqual(["authorize_canonical_worker_publication"]);
    await expect(h.service.authorize({ ...h.owner, nonce: h.fixture.nonce, digest: h.fixture.digest,
      action: "RELOCK" as typeof GPT02_CANONICAL_ACTION })).rejects.toMatchObject({ code: "CANONICAL_INVALID_REQUEST" });
  });
  it("never recreates an intent for a credential+nonce, including after expiry", async () => {
    const h = harness();
    await h.authorize();
    await expect(h.authorize()).rejects.toMatchObject({ code: "CANONICAL_INTENT_ALREADY_USED" });
    await expect(h.service.ready(h.owner)).rejects.toMatchObject({ code: "CANONICAL_INTENT_ALREADY_USED" });
    h.state.now += 60_000; h.state.acknowledgement.ackVerifiedAt = h.state.now - 10;
    await expect(h.authorize()).rejects.toMatchObject({ code: "CANONICAL_INTENT_ALREADY_USED" });
    expect(h.intents.size).toBe(1);
  });
  it("cannot authorize a different nonce or digest than the verified public lineage", async () => {
    const h = harness();
    await expect(h.service.authorize({ ...h.owner, nonce: Buffer.alloc(32, 8).toString("base64url"),
      digest: h.fixture.digest, action: GPT02_CANONICAL_ACTION })).rejects.toMatchObject({ code: "CANONICAL_ACK_NOT_READY" });
    expect(h.intents.size).toBe(0);
  });
  it("allows exactly one claim under concurrent requests and preserves the original signature", async () => {
    const h = harness(), intent = await h.authorize();
    const input = { intentId: intent.intentId, nonce: h.fixture.nonce, digest: h.fixture.digest };
    const results = await Promise.allSettled([h.service.claim(h.worker, input), h.service.claim(h.worker, input)]);
    const success = results.filter(x => x.status === "fulfilled");
    expect(success).toHaveLength(1);
    expect(results.filter(x => x.status === "rejected")).toHaveLength(1);
    expect(success[0]).toMatchObject({ value: { state: "CLAIMED", envelope: h.fixture.envelope, ...denied } });
    expect(h.audits.filter(x => x.action === "claim_canonical_worker_publication")).toHaveLength(1);
  });
  it("burns the intent if its committed claim response is lost", async () => {
    const h = harness(), intent = await h.authorize();
    const input = { intentId: intent.intentId, nonce: h.fixture.nonce, digest: h.fixture.digest };
    h.state.loseClaimResponse = true;
    await expect(h.service.claim(h.worker, input)).rejects.toMatchObject({ code: "CANONICAL_PUBLICATION_UNAVAILABLE" });
    expect(h.intents.get(intent.intentId)?.state).toBe("CLAIMED");
    await expect(h.service.claim(h.worker, input)).rejects.toMatchObject({ code: "CANONICAL_INTENT_ALREADY_USED" });
  });
  it.each(["owner", "credential", "binding"] as const)("rechecks current %s on claim", async field => {
    const h = harness(), intent = await h.authorize();
    if (field === "owner") h.state.owner.status = "inactive";
    if (field === "credential") h.state.credential.isActive = false;
    if (field === "binding") h.state.credential.tokenHash = "b".repeat(64);
    await expect(h.service.claim(h.worker, { intentId: intent.intentId, nonce: h.fixture.nonce,
      digest: h.fixture.digest })).rejects.toBeInstanceOf(Gpt02CanonicalPublicationError);
    expect(h.intents.get(intent.intentId)?.state).toBe("AUTHORIZED");
  });
  it("does not let another worker generation consume the intent", async () => {
    const h = harness(), intent = await h.authorize();
    await expect(h.service.claim({ ...h.worker, credentialId: "22222222-2222-4222-8222-222222222222" },
      { intentId: intent.intentId, nonce: h.fixture.nonce, digest: h.fixture.digest }))
      .rejects.toMatchObject({ code: "CANONICAL_CREDENTIAL_CHANGED" });
    expect(h.tx.claimIntent).not.toHaveBeenCalled();
  });
  it("accepts benign ACK refresh for the exact proof without extending its original intent lease", async () => {
    const h = harness(), intent = await h.authorize();
    const originalAck = h.state.acknowledgement.ackVerifiedAt;
    h.state.now += 10; h.state.acknowledgement.ackVerifiedAt = h.state.now;
    const claimed = await h.service.claim(h.worker, { intentId: intent.intentId, nonce: h.fixture.nonce, digest: h.fixture.digest });
    expect(claimed.ackVerifiedAt).toBe(originalAck); expect(claimed.expiresAt).toBe(intent.expiresAt);
    expect(await h.service.checkClaim(h.worker, claimed)).toEqual(claimed);
    expect(h.intents.size).toBe(1); expect(h.audits.filter(x => x.action === "authorize_canonical_worker_publication")).toHaveLength(1);
  });
  it("rejects a regressed ACK even for the same proof", async () => {
    const h = harness(), intent = await h.authorize(); h.state.acknowledgement.ackVerifiedAt--;
    await expect(h.service.claim(h.worker, { intentId: intent.intentId, nonce: h.fixture.nonce,
      digest: h.fixture.digest })).rejects.toMatchObject({ code: "CANONICAL_ACK_NOT_READY" });
  });
  it("rejects stale and future ACKs, and noncanonical nonce encodings", async () => {
    for (const age of [60_000, -1]) {
      const h = harness(); h.state.acknowledgement.ackVerifiedAt = h.state.now - age;
      await expect(h.service.ready(h.owner)).rejects.toMatchObject({ code: "CANONICAL_ACK_NOT_READY" });
    }
    const h = harness(); h.state.acknowledgement.proof.nonce = "A".repeat(42) + "B";
    await expect(h.service.ready(h.owner)).rejects.toMatchObject({ code: "CANONICAL_ACK_NOT_READY" });
  });
  it("requires exactly one issuance audit before authorization and again on claim", async () => {
    const h = harness(); h.state.auditId = null;
    await expect(h.authorize()).rejects.toMatchObject({ code: "CANONICAL_PROVENANCE_REQUIRED" });
    h.state.auditId = 501; const intent = await h.authorize(); h.state.auditId = null;
    await expect(h.service.claim(h.worker, { intentId: intent.intentId, nonce: h.fixture.nonce,
      digest: h.fixture.digest })).rejects.toMatchObject({ code: "CANONICAL_PROVENANCE_REQUIRED" });
    expect(h.tx.claimIntent).not.toHaveBeenCalled();
  });
  it("rolls a transition back if its immutable audit insert fails", async () => {
    const h = harness(), intent = await h.authorize(); h.state.auditFailure = true;
    await expect(h.service.claim(h.worker, { intentId: intent.intentId, nonce: h.fixture.nonce,
      digest: h.fixture.digest })).rejects.toMatchObject({ code: "CANONICAL_AUDIT_UNAVAILABLE" });
    expect(h.intents.get(intent.intentId)?.state).toBe("AUTHORIZED");
  });
  it("checks a claim without changing it before or after a file write", async () => {
    const h = harness(), claim = await h.claim(), count = h.audits.length;
    const id = { intentId: claim.intentId, claimId: claim.claimId };
    expect(await h.service.checkClaim(h.worker, id)).toEqual(claim);
    h.state.canonical = h.fixture.acknowledgement;
    expect(await h.service.checkClaim(h.worker, id)).toEqual(claim);
    expect(h.audits).toHaveLength(count);
    await expect(h.service.checkClaim(h.worker, { ...id, claimId: randomUUID() }))
      .rejects.toMatchObject({ code: "CANONICAL_CLAIM_MISMATCH" });
  });
  it("requires independent canonical evidence and leaves missing/uncertain writes claimed", async () => {
    const h = harness(), claim = await h.claim();
    await expect(h.service.readback(h.worker, claim)).rejects.toMatchObject({ code: "CANONICAL_READBACK_NOT_VERIFIED" });
    expect(h.intents.get(claim.intentId)?.state).toBe("CLAIMED");
    h.state.canonical = structuredClone(h.fixture.acknowledgement);
    h.state.canonical.envelope = { ...h.state.canonical.envelope, signature: "invalid" };
    await expect(h.service.readback(h.worker, claim)).rejects.toMatchObject({ code: "CANONICAL_READBACK_NOT_VERIFIED" });
  });
  it("exposes an exact read-only 21-column native projection after authenticated VERIFIED readback", async () => {
    const h = harness(), claim = await h.claim();
    h.state.canonical = h.fixture.acknowledgement;
    await h.service.readback(h.worker, claim);
    const count = h.audits.length;
    const before = h.intents.get(claim.intentId)!;
    const result = await h.service.verifiedSource(h.worker, claim);
    expect(result).toMatchObject({ state: "CANONICAL_VERIFIED_SOURCE_READBACK", ...denied });
    expect(result.intent).toEqual({
      id: before.id, version: 1, scope: before.scope,
      environment: "development", project_id: before.projectId,
      principal: before.principal, canonical_path: before.canonicalPath,
      owner_id: before.ownerId, credential_id: before.credentialId,
      credential_binding: before.credentialBinding,
      nonce: before.nonce, digest: before.digest, envelope: h.fixture.envelope,
      issuance_audit_id: before.issuanceAuditId,
      ack_verified_at: before.ackVerifiedAt,
      authorized_at: before.authorizedAt, expires_at: before.expiresAt,
      state: "VERIFIED", claim_id: claim.claimId,
      claimed_at: before.claimedAt, verified_at: before.verifiedAt,
    });
    expect(Object.keys(result.intent)).toHaveLength(21);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.intent)).toBe(true);
    expect(h.intents.get(claim.intentId)).toEqual(before);
    expect(h.audits).toHaveLength(count);
    expect(h.tx.readIntent).toHaveBeenLastCalledWith(claim.intentId, false);
    expect(h.deps.readCanonical).toHaveBeenCalledTimes(2);
    expect(h.tx.claimIntent).toHaveBeenCalledOnce();
    expect(h.tx.verifyIntent).toHaveBeenCalledOnce();
  });
  it("never upgrades merely CLAIMED, wrong-claim or other-worker intent to source VERIFIED", async () => {
    const h = harness(), claim = await h.claim();
    h.state.canonical = h.fixture.acknowledgement;
    await expect(h.service.verifiedSource(h.worker, claim)).rejects.toMatchObject({ code: "CANONICAL_CLAIM_MISMATCH" });
    await h.service.readback(h.worker, claim);
    const otherWorker = { credentialId: randomUUID(), credentialBinding: h.worker.credentialBinding };
    await expect(h.service.verifiedSource(otherWorker, claim)).rejects.toMatchObject({ code: "CANONICAL_CREDENTIAL_CHANGED" });
    await expect(h.service.verifiedSource(h.worker, { ...claim, claimId: randomUUID() }))
      .rejects.toMatchObject({ code: "CANONICAL_CLAIM_MISMATCH" });
    await expect(h.service.verifiedSource(h.worker, { ...claim, intentId: "not-a-uuid" }))
      .rejects.toMatchObject({ code: "CANONICAL_INVALID_REQUEST" });
    expect(h.intents.get(claim.intentId)?.state).toBe("VERIFIED");
  });
  it("verified-source read refuses stale public proof, Owner revocation, credential rotation and expiry", async () => {
    for (const reason of ["public-proof", "owner", "credential", "credential-binding", "expired"] as const) {
      const h = harness(), claim = await h.claim();
      h.state.canonical = h.fixture.acknowledgement;
      await h.service.readback(h.worker, claim);
      if (reason === "public-proof") h.state.canonical = null;
      if (reason === "owner") h.state.owner.status = "inactive";
      if (reason === "credential") h.state.credential.isActive = false;
      if (reason === "credential-binding") h.state.credential.tokenHash = "f".repeat(64);
      if (reason === "expired") h.state.now = claim.expiresAt;
      const count = h.audits.length;
      await expect(h.service.verifiedSource(h.worker, claim)).rejects.toBeInstanceOf(Gpt02CanonicalPublicationError);
      expect(h.audits).toHaveLength(count);
      expect(h.intents.get(claim.intentId)?.state).toBe("VERIFIED");
    }
  });
  it("verified-source must recheck Owner after independent file read and refuse ambiguous/invalid clock", async () => {
    const h = harness(), claim = await h.claim();
    h.state.canonical = h.fixture.acknowledgement;
    await h.service.readback(h.worker, claim);
    vi.mocked(h.deps.readCanonical).mockImplementation(async () => {
      h.state.owner.status = "inactive"; return h.fixture.acknowledgement;
    });
    await expect(h.service.verifiedSource(h.worker, claim))
      .rejects.toMatchObject({ code: "CANONICAL_OWNER_REQUIRED" });
    expect(h.intents.get(claim.intentId)?.state).toBe("VERIFIED");
  });
  it("verifies readback idempotently but checks the actual canonical document on every repeat", async () => {
    const h = harness(), claim = await h.claim();
    h.state.canonical = h.fixture.acknowledgement;
    const receipt = await h.service.readback(h.worker, claim);
    expect(receipt).toEqual({ state: "CANONICAL_READBACK_VERIFIED", intentId: claim.intentId, claimId: claim.claimId,
      verifiedAt: h.state.now, ...denied });
    expect(await h.service.readback(h.worker, claim)).toEqual(receipt);
    expect(h.audits.filter(x => x.action === "verify_canonical_worker_publication")).toHaveLength(1);
    expect(h.deps.readCanonical).toHaveBeenCalledTimes(2);
    await expect(h.service.checkClaim(h.worker, claim)).rejects.toMatchObject({ code: "CANONICAL_CLAIM_MISMATCH" });
    h.state.canonical = null;
    await expect(h.service.readback(h.worker, claim)).rejects.toMatchObject({ code: "CANONICAL_READBACK_NOT_VERIFIED" });
    expect(h.intents.get(claim.intentId)?.state).toBe("VERIFIED");
  });
  it("rechecks authority after independent file read and refuses revoked Owners", async () => {
    const h = harness(), claim = await h.claim();
    vi.mocked(h.deps.readCanonical).mockImplementation(async () => {
      h.state.owner.role = "staff"; return h.fixture.acknowledgement;
    });
    await expect(h.service.readback(h.worker, claim)).rejects.toMatchObject({ code: "CANONICAL_OWNER_REQUIRED" });
    expect(h.intents.get(claim.intentId)?.state).toBe("CLAIMED");
  });
  it("refuses expired claims without changing their consumed state", async () => {
    const h = harness(), claim = await h.claim(); h.state.now = claim.expiresAt;
    await expect(h.service.checkClaim(h.worker, claim)).rejects.toMatchObject({ code: "CANONICAL_INTENT_EXPIRED" });
    expect(h.intents.get(claim.intentId)?.state).toBe("CLAIMED");
  });
  it("does not return verification success if commit crosses the immutable intent expiry", async () => {
    const h = harness(), claimed = await h.claim();
    h.state.canonical = h.fixture.acknowledgement; h.state.expireReadbackCommit = true;
    await expect(h.service.readback(h.worker, claimed)).rejects.toMatchObject({ code: "CANONICAL_INTENT_EXPIRED" });
    expect(h.intents.get(claimed.intentId)?.state).toBe("VERIFIED");
    expect(h.audits.filter(x => x.action === "verify_canonical_worker_publication")).toHaveLength(1);
  });
  it("fails closed before any DB/file read when disabled and redacts dependency failures", async () => {
    const h = harness();
    vi.mocked(h.deps.verifyRuntimeIsolation).mockImplementation(() => { throw new Gpt02CanonicalPublicationError("CANONICAL_PUBLICATION_DISABLED"); });
    await expect(h.service.ready(h.owner)).rejects.toMatchObject({ code: "CANONICAL_PUBLICATION_DISABLED" });
    expect(h.deps.transaction).not.toHaveBeenCalled(); expect(h.deps.readAcknowledgement).not.toHaveBeenCalled();
    vi.mocked(h.deps.verifyRuntimeIsolation).mockImplementation(() => undefined);
    vi.mocked(h.tx.readOwnerForShare).mockRejectedValue(new Error("synthetic private connection details"));
    await expect(h.service.ready(h.owner)).rejects.toThrow(/^CANONICAL_PUBLICATION_UNAVAILABLE$/);
  });
});


describe("installed worker retrieval of already-authorized intents", () => {
  it("returns no work without an Owner intent and does not manufacture authority", async () => {
    const h = harness();
    expect(await h.service.pending(h.worker)).toBeNull();
    expect(h.tx.readCredentialForShare).toHaveBeenCalledOnce();
    expect(h.deps.readAcknowledgement).not.toHaveBeenCalled();
    expect(h.tx.insertIntent).not.toHaveBeenCalled(); expect(h.tx.insertAudit).not.toHaveBeenCalled();
    expect(h.tx.claimIntent).not.toHaveBeenCalled();
  });
  it("returns only the exact public intent identity and leaves repeated GETs unconsumed", async () => {
    const h = harness(), intent = await h.authorize(), auditCount = h.audits.length;
    const expected = { intentId: intent.intentId, nonce: h.fixture.nonce, digest: h.fixture.digest };
    expect(await h.service.pending(h.worker)).toEqual(expected);
    expect(await h.service.pending(h.worker)).toEqual(expected);
    expect(h.intents.get(intent.intentId)?.state).toBe("AUTHORIZED");
    expect(h.audits).toHaveLength(auditCount); expect(h.tx.claimIntent).not.toHaveBeenCalled();
  });
  it("never redelivers a consumed or verified intent", async () => {
    const h = harness(), claimed = await h.claim();
    expect(await h.service.pending(h.worker)).toBeNull();
    h.state.canonical = h.fixture.acknowledgement; await h.service.readback(h.worker, claimed);
    expect(await h.service.pending(h.worker)).toBeNull();
  });
  it("retains expired history without returning it as new work", async () => {
    const h = harness(), intent = await h.authorize(); h.state.now = intent.expiresAt;
    expect(await h.service.pending(h.worker)).toBeNull();
    expect(h.intents.get(intent.intentId)?.state).toBe("AUTHORIZED"); expect(h.intents.size).toBe(1);
  });
  it("fails closed on two live candidates rather than choosing by timestamp", async () => {
    const h = harness(), intent = await h.authorize(), first = h.intents.get(intent.intentId)!;
    const secondId = randomUUID(), secondNonce = Buffer.alloc(32, 8).toString("base64url");
    h.intents.set(secondId, { ...first, id: secondId, nonce: secondNonce, digest: "f".repeat(64),
      envelope: { ...first.envelope, receipt: { ...first.envelope.receipt, nonce: secondNonce } } });
    await expect(h.service.pending(h.worker)).rejects.toMatchObject({ code: "CANONICAL_INTENT_AMBIGUOUS" });
    expect(h.tx.claimIntent).not.toHaveBeenCalled(); expect(h.intents.size).toBe(2);
  });
  it.each(["owner", "generation", "proof", "ack", "audit"] as const)("revalidates current %s before exposing a pending intent", async field => {
    const h = harness(); await h.authorize();
    if (field === "owner") h.state.owner.status = "inactive";
    if (field === "generation") h.state.credential.tokenHash = "b".repeat(64);
    if (field === "proof") h.state.acknowledgement.proof.digest = "f".repeat(64);
    if (field === "ack") h.state.acknowledgement.ackVerifiedAt = h.state.now - 60_000;
    if (field === "audit") h.state.auditId = null;
    await expect(h.service.pending(h.worker)).rejects.toBeInstanceOf(Gpt02CanonicalPublicationError);
    expect(h.tx.claimIntent).not.toHaveBeenCalled(); expect(h.audits).toHaveLength(1);
  });
  it("does not expose an old generation's intent to a new current generation", async () => {
    const h = harness(); await h.authorize(); h.state.credential.tokenHash = "b".repeat(64);
    const current = { ...h.worker, credentialBinding: gpt02CustodyCredentialBinding(h.state.credential.tokenHash) };
    expect(await h.service.pending(current)).toBeNull(); expect(h.tx.claimIntent).not.toHaveBeenCalled();
  });
  it("rejects expiry crossed during GET commit without consuming the intent", async () => {
    const h = harness(), intent = await h.authorize(); h.state.expirePendingCommit = true;
    await expect(h.service.pending(h.worker)).rejects.toMatchObject({ code: "CANONICAL_INTENT_EXPIRED" });
    expect(h.intents.get(intent.intentId)?.state).toBe("AUTHORIZED"); expect(h.audits).toHaveLength(1);
  });
  it("rejects before lookup when disabled and bounds database failures", async () => {
    const h = harness();
    vi.mocked(h.deps.verifyRuntimeIsolation).mockImplementation(() => { throw new Gpt02CanonicalPublicationError("CANONICAL_PUBLICATION_DISABLED"); });
    await expect(h.service.pending(h.worker)).rejects.toMatchObject({ code: "CANONICAL_PUBLICATION_DISABLED" });
    expect(h.tx.readAuthorizedIntentsForWorker).not.toHaveBeenCalled();
    vi.mocked(h.deps.verifyRuntimeIsolation).mockImplementation(() => undefined);
    vi.mocked(h.tx.readAuthorizedIntentsForWorker).mockRejectedValue(new Error("synthetic private SQL detail"));
    await expect(h.service.pending(h.worker)).rejects.toThrow(/^CANONICAL_PUBLICATION_UNAVAILABLE$/);
  });
});
