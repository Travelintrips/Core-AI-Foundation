import { describe, expect, it, vi } from "vitest";
vi.mock("@workspace/db", () => ({
  pool: { options: { connectionString: "synthetic-only" } },
  assertDevelopmentDatabaseIsolation: vi.fn(),
}));
vi.mock("../gpt02CanonicalPublicationRepository.js", () => ({ canonicalPublicationTransaction: vi.fn() }));
import { createGpt02CanonicalPublicationRuntime } from "../gpt02CanonicalPublicationRuntime.js";
import { canonicalFixture } from "./gpt02CanonicalPublicationFixtures.js";

function harness() {
  const fixture = canonicalFixture();
  const state = { env: { ...fixture.environment } as NodeJS.ProcessEnv, now: fixture.now,
    mailbox: structuredClone(fixture.mailbox) as unknown, publisher: structuredClone(fixture.envelope) as unknown,
    canonical: structuredClone(fixture.envelope) as unknown };
  const deps = {
    environment: () => state.env, now: () => state.now, verifyDatabaseIsolation: vi.fn(),
    readMailbox: vi.fn(async () => state.mailbox),
    readDocument: vi.fn(async (kind: "worker" | "handoffWorker") => kind === "worker" ? state.canonical : state.publisher),
  };
  const runtime = createGpt02CanonicalPublicationRuntime(deps);
  const owner = { ownerId: fixture.ownerId, credentialId: fixture.credentialId,
    expectedCredentialBinding: fixture.credentialBinding, now: fixture.now };
  const worker = { credentialId: fixture.credentialId, credentialBinding: fixture.credentialBinding, now: fixture.now };
  return { fixture, state, deps, runtime, owner, worker };
}
describe("canonical publication protected public-proof verification", () => {
  it("verifies the real synthetic signature and independently matches protected Owner ACK + publisher proof", async () => {
    const h = harness();
    expect(await h.runtime.readAcknowledgement(h.owner)).toEqual(h.fixture.acknowledgement);
    expect(h.deps.readMailbox).toHaveBeenCalledOnce();
    expect(h.deps.readDocument).toHaveBeenCalledExactlyOnceWith("handoffWorker");
  });
  it.each(["owner", "signature", "digest", "pending", "readbackLost", "future", "stale"])("rejects mismatched %s evidence", async kind => {
    const h = harness(), state = structuredClone(h.fixture.mailbox);
    if (kind === "owner") state.pending.ownerId++;
    if (kind === "signature") state.pending.envelope = { ...state.pending.envelope, signature: "invalid" };
    if (kind === "digest") state.pending.digest = "f".repeat(64);
    if (kind === "pending") state.reservation = { synthetic: true } as unknown as null;
    if (kind === "readbackLost") state.readbackLost = true;
    if (kind === "future") state.verifiedAt = h.state.now + 1;
    if (kind === "stale") state.verifiedAt = h.state.now - 60_001;
    h.state.mailbox = state;
    await expect(h.runtime.readAcknowledgement(h.owner)).rejects.toMatchObject({ code: "CANONICAL_ACK_NOT_READY" });
  });
  it("rejects pilot tampering even if the persisted envelope remains valid", async () => {
    const h = harness(); h.state.publisher = { ...h.fixture.envelope, signature: "invalid" };
    await expect(h.runtime.readAcknowledgement(h.owner)).rejects.toMatchObject({ code: "CANONICAL_ACK_NOT_READY" });
  });
  it.each(["APP_ENV", "NODE_ENV"] as const)("rejects production %s before reads", async name => {
    const h = harness(); h.state.env[name] = "production";
    await expect(h.runtime.readAcknowledgement(h.owner)).rejects.toMatchObject({ code: "CANONICAL_DEV_ENVIRONMENT_REQUIRED" });
    expect(h.deps.readDocument).not.toHaveBeenCalled(); expect(h.deps.readMailbox).not.toHaveBeenCalled();
    expect(h.deps.verifyDatabaseIsolation).not.toHaveBeenCalled();
  });
  it("is disabled by default and checks actual pool isolation before any file", async () => {
    const h = harness(); delete h.state.env.GPT02_DEV_CANONICAL_PUBLICATION_ENABLED;
    await expect(h.runtime.readAcknowledgement(h.owner)).rejects.toMatchObject({ code: "CANONICAL_PUBLICATION_DISABLED" });
    expect(h.deps.verifyDatabaseIsolation).not.toHaveBeenCalled(); expect(h.deps.readDocument).not.toHaveBeenCalled();
    h.state.env.GPT02_DEV_CANONICAL_PUBLICATION_ENABLED = "true";
    h.deps.verifyDatabaseIsolation.mockImplementation(() => { throw new Error("synthetic foreign DB"); });
    await expect(h.runtime.readAcknowledgement(h.owner)).rejects.toMatchObject({ code: "CANONICAL_DEV_DATABASE_UNVERIFIED" });
    expect(h.deps.readDocument).not.toHaveBeenCalled(); expect(h.deps.readMailbox).not.toHaveBeenCalled();
  });
  it.each(["missing", "corrupt", "same-domain", "handoff-off"])("requires both independent public-key pins: %s", async kind => {
    const h = harness();
    if (kind === "missing") delete h.state.env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256;
    if (kind === "corrupt") h.state.env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256 = "f".repeat(64);
    if (kind === "same-domain") {
      h.state.env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64 = h.state.env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64;
      h.state.env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256 = h.state.env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256;
    }
    if (kind === "handoff-off") h.state.env.GPT02_DEV_CUSTODY_HANDOFF_ENABLED = "false";
    await expect(h.runtime.readAcknowledgement(h.owner)).rejects.toMatchObject({ code: "CANONICAL_ACK_NOT_READY" });
    expect(h.deps.readDocument).not.toHaveBeenCalled();
  });
  it("reads canonical protected evidence independently and never falls back to pilot", async () => {
    const h = harness();
    expect(await h.runtime.readCanonical(h.worker)).toEqual({ proof: h.fixture.acknowledgement.proof, envelope: h.fixture.envelope });
    expect(h.deps.readDocument).toHaveBeenCalledExactlyOnceWith("worker");
    expect(h.deps.readMailbox).not.toHaveBeenCalled();
    h.state.canonical = null;
    expect(await h.runtime.readCanonical(h.worker)).toBeNull();
    expect(h.deps.readDocument.mock.calls.every(call => call[0] === "worker")).toBe(true);
  });
  it("rejects stale, forged, or credential-mismatched canonical bytes", async () => {
    const h = harness();
    expect(await h.runtime.readCanonical({ ...h.worker, credentialBinding: "f".repeat(64) })).toBeNull();
    h.state.canonical = { ...h.fixture.envelope, signature: "invalid" };
    expect(await h.runtime.readCanonical(h.worker)).toBeNull();
    h.state.canonical = h.fixture.envelope; h.state.now = h.fixture.envelope.receipt.expiresAt;
    expect(await h.runtime.readCanonical(h.worker)).toBeNull();
  });
  it("contains filesystem error text and cannot read credentials/private keys", async () => {
    const h = harness(); h.deps.readDocument.mockRejectedValue(new Error("synthetic confidential file path"));
    await expect(h.runtime.readAcknowledgement(h.owner)).rejects.toThrow(/^CANONICAL_ACK_NOT_READY$/);
    expect(await h.runtime.readCanonical(h.worker)).toBeNull();
    expect(h.deps.readDocument.mock.calls.map(x => x[0])).toEqual(["handoffWorker", "worker"]);
  });
});
