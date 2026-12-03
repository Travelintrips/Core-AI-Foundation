import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TARGET } from "./gpt02-worker-proof-publisher.mjs";
import { CANONICAL_PATH, CANONICAL_SCOPE, canonicalPublicationTrust, createCanonicalPublicationTransport,
  createCanonicalWorkerPublisher as createRuntimePublisher, createCanonicalWorkerPublisherForTest as createCanonicalWorkerPublisher, verifyCanonicalClaim } from "./gpt02-canonical-worker-publisher.mjs";

// Ephemeral fixture keys never leave this test process or enter a live path.
// No TLS certificate, installed token, production credential, or database used.
const worker = generateKeyPairSync("ed25519"), issuer = generateKeyPairSync("ed25519");
const NOW = 1800000000000;
const credentialId = "02d5f2f3-4f05-4ae9-95b5-45cb7d80d95d";
const intentId = "bb6df955-6ee3-47aa-80da-7c11258d0f85";
const claimId = "cc7c4ca2-7d11-4db6-a08b-30d8097a1d27";
const binding = "a".repeat(64);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const nonce = n => Buffer.alloc(32, n).toString("base64url");
const env = { APP_ENV: "development", NODE_ENV: "development", GPT02_DEV_CANONICAL_PUBLICATION_ENABLED: "true" };
for (const [name, pair] of [["ATTESTOR", worker], ["ISSUER", issuer]]) {
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  env[`GPT02_DEV_CUSTODY_${name}_PUBLIC_KEY_SPKI_B64`] = der.toString("base64");
  env[`GPT02_DEV_CUSTODY_${name}_PUBLIC_KEY_SPKI_SHA256`] = hash(der);
}
function envelope(overrides = {}, legacy = false) {
  const receipt = { ...TARGET, credentialId, credentialBinding: binding, issuer: "CST_DEV_AGENT_CREDENTIAL_ADMIN",
    ...(!legacy ? { nonce: nonce(7) } : {}), notBefore: NOW - 1000, expiresAt: NOW + 120000, ...overrides };
  return { receipt, signature: sign(null, Buffer.from(JSON.stringify(receipt)), worker.privateKey).toString("base64url") };
}
function claim(proof = envelope()) {
  return { version: 1, state: "CLAIMED", scope: CANONICAL_SCOPE, projectId: TARGET.project, principal: TARGET.principal,
    intentId, claimId, credentialId, credentialBinding: binding, nonce: proof.receipt.nonce, digest: hash(JSON.stringify(proof.receipt)),
    ackVerifiedAt: NOW - 700, authorizedAt: NOW - 500, claimedAt: NOW - 100, expiresAt: NOW + 30000,
    canonicalPath: CANONICAL_PATH, envelope: proof, readerE2eVerified: false, signingPermitted: false, dispatchPermitted: false };
}
async function fixture({ prior = true, legacy = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "gpt02-canonical-fixture-"));
  const custody = join(root, "custody"), stateDirectory = join(root, "state"), canonicalPath = join(custody, "worker-attestation.json");
  await mkdir(custody, { mode: 0o700 }); await mkdir(stateDirectory, { mode: 0o700 });
  if (prior) {
    const doc = envelope({ ...(!legacy ? { nonce: nonce(2) } : {}), notBefore: NOW - 10000, expiresAt: NOW - 1000 }, legacy);
    await writeFile(canonicalPath, JSON.stringify(doc) + "\n", { mode: 0o600 });
  }
  const before = prior ? await readFile(canonicalPath) : null;
  const state = { packet: claim(), now: NOW, calls: [], check: null, readback: null, claim: null };
  const authority = {
    async claim(input) { state.calls.push("claim"); return state.claim ? state.claim(input) : structuredClone(state.packet); },
    async verify(packet) { state.calls.push("verify"); return state.check ? state.check(packet) : structuredClone(state.packet); },
    async readback(packet) { state.calls.push("readback"); if (state.readback) return state.readback(packet);
      return { state: "CANONICAL_READBACK_VERIFIED", intentId: packet.intentId, claimId: packet.claimId, verifiedAt: state.now,
        readerE2eVerified: false, signingPermitted: false, dispatchPermitted: false }; },
  };
  const options = { authority, key: worker.publicKey, env, now: () => state.now, canonicalPath, stateDirectory,
    owner: { uid: process.getuid(), gid: process.getgid(), allowStickyAncestor: true } };
  const input = () => ({ intentId: state.packet.intentId, nonce: state.packet.nonce, digest: state.packet.digest });
  return { root, custody, stateDirectory, canonicalPath, before, state, options, input,
    publish: () => createCanonicalWorkerPublisher(options).publish(input()), close: () => rm(root, { recursive: true, force: true }) };
}

test("preserves original signature and backup; independent publication receipt never claims Reader E2E", async () => {
  const f = await fixture(); try {
    const result = await f.publish();
    assert.equal(result.state, "CANONICAL_PUBLICATION_VERIFIED");
    assert.equal(result.canonicalReadbackVerified, true); assert.equal(result.readerE2eVerified, false);
    assert.equal(result.dbaReceiptPublished, false); assert.equal(result.signingPermitted, false); assert.equal(result.dispatchPermitted, false);
    assert.deepEqual(JSON.parse(await readFile(f.canonicalPath)), f.state.packet.envelope);
    assert.deepEqual(await readFile(join(f.stateDirectory, "backup-" + hash(f.before) + ".json")), f.before);
    assert.deepEqual(f.state.calls, ["claim", "verify", "readback"]);
    assert.ok(!(await readdir(f.stateDirectory)).includes("operation.json"));
  } finally { await f.close(); }
});
test("new authenticated nonce may migrate authentic expired legacy proof while preserving historical bytes", async () => {
  const f = await fixture({ legacy: true }); try {
    assert.equal(JSON.parse(f.before).receipt.nonce, undefined);
    await f.publish();
    assert.deepEqual(await readFile(join(f.stateDirectory, "backup-" + hash(f.before) + ".json")), f.before);
  } finally { await f.close(); }
});
test("active or corrupted legacy predecessors are never overwritten", async () => {
  for (const prior of [envelope({ expiresAt: NOW + 1000 }, true), { ...envelope({ expiresAt: NOW - 1 }, true), signature: "A".repeat(86) }]) {
    const f = await fixture(); try {
      const bytes = Buffer.from(JSON.stringify(prior)); await writeFile(f.canonicalPath, bytes, { mode: 0o600 });
      await assert.rejects(f.publish(), /CANONICAL_PRIOR_PROOF_UNSAFE/);
      assert.deepEqual(await readFile(f.canonicalPath), bytes); assert.deepEqual(f.state.calls, []);
    } finally { await f.close(); }
  }
});
test("durable nonce consumption rejects restart replay before another claim", async () => {
  const f = await fixture(); try {
    await f.publish(); const bytes = await readFile(f.canonicalPath); f.state.calls = [];
    await assert.rejects(f.publish(), /CANONICAL_REPLAY_REJECTED/);
    assert.deepEqual(await readFile(f.canonicalPath), bytes); assert.deepEqual(f.state.calls, []);
  } finally { await f.close(); }
});
test("wrong authority, scope, identity, path or extra privileges cannot produce a canonical file", async () => {
  const changes = [p => p.scope = "GPT02_RELOCK_CST_DEV", p => p.projectId = "other-project", p => p.principal = "other-worker",
    p => p.canonicalPath = "/tmp/worker-attestation.json", p => p.dispatchPermitted = true, p => p.approved = true,
    p => p.credentialBinding = "b".repeat(64), p => p.envelope.signature = "A".repeat(86), p => p.claimId = "invalid"];
  for (const change of changes) {
    const f = await fixture(); try {
      change(f.state.packet); await assert.rejects(f.publish(), /CANONICAL_CLAIM_INVALID/);
      assert.deepEqual(await readFile(f.canonicalPath), f.before); assert.deepEqual(await readdir(f.stateDirectory), []);
    } finally { await f.close(); }
  }
});
test("stale ACK, expired or overlong authority, and future clock are rejected", () => {
  const original = claim(), input = { intentId, nonce: original.nonce, digest: original.digest };
  for (const edits of [{ ackVerifiedAt: NOW - 61000 }, { expiresAt: NOW }, { expiresAt: NOW + 61000 }, { claimedAt: NOW + 1 }, { authorizedAt: NOW - 800 }]) {
    assert.throws(() => verifyCanonicalClaim({ ...original, ...edits }, input, worker.publicKey, NOW), /CANONICAL_CLAIM_INVALID/);
  }
});
test("revocation at final authorization preserves the old proof and leaves uncertainty fenced", async () => {
  const f = await fixture(); try {
    f.state.check = () => { throw new Error("PRIVATE_DATABASE_ERROR"); };
    await assert.rejects(f.publish(), { message: "CANONICAL_PUBLICATION_UNAVAILABLE" });
    assert.deepEqual(await readFile(f.canonicalPath), f.before);
    assert.ok((await readdir(f.stateDirectory)).includes("operation.json"));
    f.state.calls = []; await assert.rejects(f.publish(), /CANONICAL_PRIOR_OUTCOME_UNRESOLVED/);
    assert.deepEqual(f.state.calls, []);
  } finally { await f.close(); }
});
test("lost independent readback never retries or releases the consumed claim", async () => {
  const f = await fixture(); try {
    f.state.readback = () => { throw new Error("RESPONSE_WITH_PRIVATE_DETAIL"); };
    await assert.rejects(f.publish(), { message: "CANONICAL_PUBLICATION_UNAVAILABLE" });
    assert.deepEqual(JSON.parse(await readFile(f.canonicalPath)), f.state.packet.envelope);
    assert.ok((await readdir(f.stateDirectory)).includes("operation.json"));
    assert.deepEqual(f.state.calls, ["claim", "verify", "readback"]);
  } finally { await f.close(); }
});
test("caller success flags cannot replace an independent bound readback receipt", async () => {
  const f = await fixture(); try {
    f.state.readback = () => ({ state: "CANONICAL_READBACK_VERIFIED", intentId, claimId, verifiedAt: NOW,
      readerE2eVerified: true, signingPermitted: false, dispatchPermitted: false });
    await assert.rejects(f.publish(), /CANONICAL_INDEPENDENT_READBACK_REQUIRED/);
    assert.ok((await readdir(f.stateDirectory)).includes("operation.json"));
  } finally { await f.close(); }
});
test("symlinked target and hard-linked proof are rejected before authority consumption", async () => {
  for (const kind of ["symlink", "hardlink"]) {
    const f = await fixture(); try {
      const sentinel = join(f.root, "sentinel"); await writeFile(sentinel, f.before, { mode: 0o600 }); await unlink(f.canonicalPath);
      if (kind === "symlink") await symlink(sentinel, f.canonicalPath); else await link(sentinel, f.canonicalPath);
      await assert.rejects(f.publish()); assert.deepEqual(await readFile(sentinel), f.before); assert.deepEqual(f.state.calls, []);
    } finally { await f.close(); }
  }
});
test("unsafe state directory or missing provisioning is never repaired implicitly", async () => {
  const f = await fixture(); try {
    await chmod(f.stateDirectory, 0o777); await assert.rejects(f.publish(), /CANONICAL_DIRECTORY_UNSAFE/);
    await chmod(f.stateDirectory, 0o700); await rm(f.stateDirectory, { recursive: true }); await assert.rejects(f.publish());
    assert.deepEqual(f.state.calls, []); assert.deepEqual(await readFile(f.canonicalPath), f.before);
  } finally { await f.close(); }
});
test("expiry or target change during final reauthorization prevents rename", async () => {
  for (const change of ["expiry", "target"]) {
    const f = await fixture(); try {
      const replacement = Buffer.from(JSON.stringify(envelope({ nonce: nonce(10) })));
      f.state.check = async () => { if (change === "expiry") f.state.now = f.state.packet.expiresAt;
        else await writeFile(f.canonicalPath, replacement, { mode: 0o600 }); return structuredClone(f.state.packet); };
      await assert.rejects(f.publish(), change === "expiry" ? /CANONICAL_CLAIM_INVALID/ : /CANONICAL_TARGET_CHANGED/);
      assert.deepEqual(await readFile(f.canonicalPath), change === "expiry" ? f.before : replacement);
      assert.deepEqual(f.state.calls, ["claim", "verify"]);
    } finally { await f.close(); }
  }
});
test("watermark rejects an older different nonce even if the canonical path disappears", async () => {
  const f = await fixture(); try {
    await f.publish(); await unlink(f.canonicalPath);
    f.state.packet = claim(envelope({ nonce: nonce(8), notBefore: NOW - 2000 }));
    await assert.rejects(f.publish(), /CANONICAL_ROLLBACK_REJECTED/);
    await assert.rejects(readFile(f.canonicalPath));
  } finally { await f.close(); }
});
test("parallel publishers cannot both publish under a single consumed nonce", async () => {
  const f = await fixture(); try {
    const outcomes = await Promise.allSettled([f.publish(), f.publish()]);
    assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
    assert.equal(f.state.calls.filter(x => x === "readback").length, 1);
    assert.deepEqual(JSON.parse(await readFile(f.canonicalPath)), f.state.packet.envelope);
  } finally { await f.close(); }
});
test("feature remains disabled outside explicit DEV with all guards unchanged", async () => {
  const f = await fixture(); try {
    for (const bad of [{ ...env, GPT02_DEV_CANONICAL_PUBLICATION_ENABLED: "false" }, { ...env, APP_ENV: "production" }, { ...env, NODE_ENV: "production" }]) {
      await assert.rejects(createCanonicalWorkerPublisher({ ...f.options, env: bad }).publish(f.input()), /CANONICAL_PUBLICATION_DISABLED/);
    }
    assert.deepEqual(f.state.calls, []); assert.deepEqual(await readFile(f.canonicalPath), f.before);
  } finally { await f.close(); }
});
test("both complete Ed25519 public pins are required and must be distinct", () => {
  assert.equal(canonicalPublicationTrust(env).asymmetricKeyType, "ed25519");
  for (const change of [{ GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64: undefined },
    { GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256: "f".repeat(64) },
    { GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64: env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64,
      GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256: env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256 }]) {
    assert.throws(() => canonicalPublicationTrust({ ...env, ...change }), /CANONICAL_TRUST_UNAVAILABLE/);
  }
});
test("production factory rejects path, key or authority injection and enforces both pins itself", () => {
  const authorization = "Bearer " + "x".repeat(64);
  for (const option of [{ key: worker.publicKey }, { authority: {} }, { canonicalPath: "/tmp/worker-attestation.json" }, { owner: {} }, { now: () => NOW }]) {
    assert.throws(() => createRuntimePublisher({ env, authorization, ...option }), /CANONICAL_RUNTIME_OPTIONS_INVALID/);
  }
  assert.throws(() => createRuntimePublisher({ env: { ...env, GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64: undefined }, authorization }), /CANONICAL_TRUST_UNAVAILABLE/);
  assert.throws(() => createRuntimePublisher({ env, authorization: "unbound" }), /CANONICAL_WORKER_IDENTITY_REQUIRED/);
});
test("transport is fixed-origin, redirect-rejecting and one attempt with bounded error output", async () => {
  let calls = 0;
  const client = createCanonicalPublicationTransport({ authorization: "Bearer " + "x".repeat(64), fetchImpl: async (url, options) => {
    calls++; assert.equal(url, "https://dev.cstlogistic.co.id/api/gpt02-reader-custody/canonical-publication/claim");
    assert.equal(options.redirect, "error"); assert.equal(options.method, "POST");
    throw new Error("SECRET_MUST_NOT_ESCAPE");
  } });
  await assert.rejects(client.claim({ intentId }), { message: "CANONICAL_AUTHORITY_UNAVAILABLE" }); assert.equal(calls, 1);
});
test("transport rejects oversized, non-JSON, cached, or non-200 responses", async () => {
  for (const response of [new Response(JSON.stringify({ x: "x".repeat(17000) }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    new Response("{}", { headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } }),
    new Response("{}", { headers: { "Content-Type": "application/json" } }), new Response(null, { status: 204 })]) {
    const client = createCanonicalPublicationTransport({ authorization: "Bearer " + "x".repeat(64), fetchImpl: async () => response });
    await assert.rejects(client.claim({ intentId }), /CANONICAL_AUTHORITY_UNAVAILABLE/);
  }
});
