import { createHash, createPublicKey, randomUUID, timingSafeEqual, verify } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { TARGET, verifyEnvelope } from "./gpt02-worker-proof-publisher.mjs";

export const CANONICAL_PATH = "/run/credentials/gpt02-reader-custody/worker-attestation.json";
export const CANONICAL_STATE_DIR = "/var/lib/gpt02-canonical-worker-publisher-dev";
export const CANONICAL_SCOPE = "GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV";
const BROKER = "https://dev.cstlogistic.co.id/api/gpt02-reader-custody/canonical-publication";
const PROJECT = "xssrfshdrtdfupgqwfdw";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const MAX_BYTES = 16384;
const ROOT = Object.freeze({ uid: 0, gid: 0, allowStickyAncestor: false });
const CLAIM_KEYS = ["version", "state", "scope", "projectId", "principal", "intentId", "claimId", "credentialId", "credentialBinding", "nonce", "digest", "ackVerifiedAt", "authorizedAt", "claimedAt", "expiresAt", "canonicalPath", "envelope", "readerE2eVerified", "signingPermitted", "dispatchPermitted"];
const SAFE_FAILURES = new Set(["CANONICAL_TRUST_UNAVAILABLE", "CANONICAL_WORKER_IDENTITY_REQUIRED", "CANONICAL_AUTHORITY_UNAVAILABLE",
  "CANONICAL_CLAIM_INVALID", "CANONICAL_DIRECTORY_UNSAFE", "CANONICAL_DIRECTORY_CHANGED", "CANONICAL_FILE_UNSAFE",
  "CANONICAL_FILE_CHANGED", "CANONICAL_BACKUP_MISMATCH", "CANONICAL_STATE_CHANGED", "CANONICAL_WATERMARK_UNSAFE",
  "CANONICAL_PRIOR_PROOF_UNSAFE", "CANONICAL_INDEPENDENT_READBACK_REQUIRED", "CANONICAL_PUBLICATION_DISABLED",
  "CANONICAL_REQUEST_INVALID", "CANONICAL_PRIOR_OUTCOME_UNRESOLVED", "CANONICAL_REPLAY_REJECTED", "CANONICAL_ROLLBACK_REJECTED",
  "CANONICAL_CLAIM_CHANGED", "CANONICAL_TARGET_CHANGED", "CANONICAL_LOCAL_READBACK_MISMATCH", "CANONICAL_OPERATION_CHANGED",
  "CANONICAL_RUNTIME_OPTIONS_INVALID", "CANONICAL_TEST_INJECTION_DISABLED"]);

function deny(code) { throw new Error(code); }
function hash(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
function exact(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key) &&
    Object.getOwnPropertyDescriptor(value, key)?.enumerable && "value" in Object.getOwnPropertyDescriptor(value, key));
}
function text(pattern, value) { return typeof value === "string" && pattern.test(value); }
function millis(value) { return Number.isSafeInteger(value) && value >= 0; }
function decode(bytes) { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
function limits(value) { return value.readerE2eVerified === false && value.signingPermitted === false && value.dispatchPermitted === false; }

export function canonicalPublicationTrust(env) {
  try {
    const read = (purpose) => {
      const b64 = env[`GPT02_DEV_CUSTODY_${purpose}_PUBLIC_KEY_SPKI_B64`], pin = env[`GPT02_DEV_CUSTODY_${purpose}_PUBLIC_KEY_SPKI_SHA256`];
      if (typeof b64 !== "string" || b64.length > 1024 || b64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || !text(SHA, pin)) deny("CANONICAL_TRUST_UNAVAILABLE");
      const der = Buffer.from(b64, "base64");
      if (der.toString("base64") !== b64 || hash(der) !== pin) deny("CANONICAL_TRUST_UNAVAILABLE");
      const key = createPublicKey({ key: der, type: "spki", format: "der" });
      if (key.asymmetricKeyType !== "ed25519" || !key.export({ type: "spki", format: "der" }).equals(der)) deny("CANONICAL_TRUST_UNAVAILABLE");
      return { key, pin };
    };
    const worker = read("ATTESTOR"), issuer = read("ISSUER");
    if (worker.pin === issuer.pin) deny("CANONICAL_TRUST_UNAVAILABLE");
    return worker.key;
  } catch { deny("CANONICAL_TRUST_UNAVAILABLE"); }
}

/** No token lookup, credential files, new signing key, or caller-selected URL.
 * The installed worker supplies its existing Authorization value in memory.
 * This transport never retries a mutating request or exposes response errors. */
export function createCanonicalPublicationTransport({ authorization, fetchImpl = fetch }) {
  if (typeof authorization !== "string" || !/^Bearer [A-Za-z0-9_-]{43,256}$/.test(authorization)) deny("CANONICAL_WORKER_IDENTITY_REQUIRED");
  async function request(path, method, body) {
    let response;
    try {
      response = await fetchImpl(BROKER + path, { method, redirect: "error", cache: "no-store",
        headers: { Authorization: authorization, Accept: "application/json", "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000) });
      if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
          !response.headers.get("cache-control")?.split(",").some(x => x.trim().toLowerCase() === "no-store") || !response.body) {
        await response.body?.cancel().catch(() => {});
        deny("CANONICAL_AUTHORITY_UNAVAILABLE");
      }
      const reader = response.body.getReader(), chunks = [];
      let size = 0;
      try {
        for (;;) { const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength; if (size > MAX_BYTES) deny("CANONICAL_AUTHORITY_UNAVAILABLE"); chunks.push(Buffer.from(value)); }
        return decode(Buffer.concat(chunks, size));
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    } catch { deny("CANONICAL_AUTHORITY_UNAVAILABLE"); }
  }
  return {
    claim(input) { return request("/claim", "POST", input); },
    verify(claim) { return request(`/claims/${claim.intentId}/${claim.claimId}`, "GET"); },
    readback(claim) { return request("/readback", "POST", { intentId: claim.intentId, claimId: claim.claimId }); },
  };
}

export function verifyCanonicalClaim(packet, request, key, now) {
  try {
    if (!exact(packet, CLAIM_KEYS) || packet.version !== 1 || packet.state !== "CLAIMED" || packet.scope !== CANONICAL_SCOPE ||
        packet.projectId !== PROJECT || packet.principal !== "openclaw-vps-main" || packet.canonicalPath !== CANONICAL_PATH || !limits(packet) ||
        !text(UUID, packet.intentId) || !text(UUID, packet.claimId) || !text(UUID, packet.credentialId) || !text(SHA, packet.credentialBinding) ||
        packet.intentId !== request.intentId || packet.nonce !== request.nonce || packet.digest !== request.digest ||
        !text(NONCE, packet.nonce) || !text(SHA, packet.digest) || !millis(now) ||
        ![packet.ackVerifiedAt, packet.authorizedAt, packet.claimedAt, packet.expiresAt].every(millis) ||
        packet.ackVerifiedAt > packet.authorizedAt || packet.authorizedAt > packet.claimedAt || packet.claimedAt > now ||
        packet.expiresAt <= now || packet.expiresAt <= packet.authorizedAt || packet.expiresAt - packet.authorizedAt > 60_000 ||
        now - packet.ackVerifiedAt > 60_000) deny("CANONICAL_CLAIM_INVALID");
    const proof = verifyEnvelope(packet.envelope, key, now);
    if (proof.digest !== packet.digest || proof.receipt.nonce !== packet.nonce || proof.receipt.credentialId !== packet.credentialId ||
        proof.receipt.credentialBinding !== packet.credentialBinding || packet.ackVerifiedAt < proof.receipt.notBefore ||
        packet.expiresAt > proof.receipt.expiresAt) deny("CANONICAL_CLAIM_INVALID");
    return Object.freeze({ ...packet, envelope: Object.freeze({ receipt: proof.receipt, signature: proof.signature }) });
  } catch { deny("CANONICAL_CLAIM_INVALID"); }
}

function safeDirectory(s, leaf, owner) {
  if (!s.isDirectory() || s.isSymbolicLink() || (leaf ? s.uid !== owner.uid || s.gid !== owner.gid || (s.mode & 0o777) !== 0o700 :
      (s.uid !== 0 && s.uid !== owner.uid) || ((s.mode & 0o022) && !(owner.allowStickyAncestor && s.uid === 0 && (s.mode & 0o1000))))) deny("CANONICAL_DIRECTORY_UNSAFE");
}
async function withDirectory(path, owner, action) {
  if (!isAbsolute(path) || normalize(path) !== path || path === "/") deny("CANONICAL_DIRECTORY_UNSAFE");
  const handles = [];
  try {
    let current = await open("/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    handles.push(current); safeDirectory(await current.stat(), false, owner);
    const parts = path.slice(1).split("/");
    for (let i = 0; i < parts.length; i++) {
      current = await open(join("/proc/self/fd/" + current.fd, parts[i]), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(current); safeDirectory(await current.stat(), i === parts.length - 1, owner);
    }
    const initial = await current.stat();
    const check = async () => {
      const s = await lstat(path); safeDirectory(s, true, owner);
      if (s.dev !== initial.dev || s.ino !== initial.ino) deny("CANONICAL_DIRECTORY_CHANGED");
      for (let p = dirname(path);;p = dirname(p)) { safeDirectory(await lstat(p), false, owner); if (p === "/") break; }
    };
    await check();
    return await action({ base: "/proc/self/fd/" + current.fd, handle: current, owner, check });
  } finally { for (const handle of handles.reverse()) await handle.close().catch(() => {}); }
}
function safeFile(s, owner) {
  if (!s.isFile() || s.uid !== owner.uid || s.gid !== owner.gid || (s.mode & 0o777) !== 0o600 || s.nlink !== 1 || s.size < 1 || s.size > MAX_BYTES) deny("CANONICAL_FILE_UNSAFE");
}
async function snapshot(dir, name) {
  let handle;
  try { handle = await open(join(dir.base, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if (e?.code === "ENOENT") return null; throw e; }
  try {
    const before = await handle.stat(); safeFile(before, dir.owner);
    const bytes = Buffer.alloc(MAX_BYTES + 1); let total = 0;
    while (total < bytes.length) { const { bytesRead } = await handle.read(bytes, total, bytes.length - total, null); if (!bytesRead) break; total += bytesRead; }
    const after = await handle.stat(); safeFile(after, dir.owner);
    if (total !== before.size || total !== after.size || before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) deny("CANONICAL_FILE_CHANGED");
    return { bytes: bytes.subarray(0, total), stat: after };
  } finally { await handle.close(); }
}
function same(a, b) { return !a || !b ? a === b : a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino && a.stat.mtimeMs === b.stat.mtimeMs && a.stat.ctimeMs === b.stat.ctimeMs && a.bytes.equals(b.bytes); }
async function createFile(dir, name, bytes) {
  if (bytes.length < 1 || bytes.length > MAX_BYTES) deny("CANONICAL_FILE_UNSAFE");
  const handle = await open(join(dir.base, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.chmod(0o600); await handle.writeFile(bytes); await handle.sync(); safeFile(await handle.stat(), dir.owner); }
  finally { await handle.close(); }
  await dir.handle.sync();
}
async function preservedBackup(dir, prior) {
  if (!prior) return;
  const name = "backup-" + hash(prior.bytes) + ".json";
  const existing = await snapshot(dir, name);
  if (existing) { if (!existing.bytes.equals(prior.bytes)) deny("CANONICAL_BACKUP_MISMATCH"); return; }
  await createFile(dir, name, prior.bytes);
  if (!(await snapshot(dir, name))?.bytes.equals(prior.bytes)) deny("CANONICAL_BACKUP_MISMATCH");
}
async function replaceRecordedFile(dir, name, bytes, expected) {
  const temporary = "." + name + "." + randomUUID() + ".tmp";
  let owned = false;
  try {
    await createFile(dir, temporary, bytes); owned = true;
    await dir.check();
    if (!same(await snapshot(dir, name), expected)) deny("CANONICAL_STATE_CHANGED");
    await rename(join(dir.base, temporary), join(dir.base, name)); owned = false;
    await dir.handle.sync();
  } finally { if (owned) await unlink(join(dir.base, temporary)).catch(() => {}); }
}
function watermarkTimestamp(mark, now) {
  if (!mark) return -1;
  try {
    const value = decode(mark.bytes);
    if (!exact(value, ["version", "notBefore", "digest"]) || value.version !== 1 || !millis(value.notBefore) ||
        value.notBefore > now || !text(SHA, value.digest)) deny("CANONICAL_WATERMARK_UNSAFE");
    return value.notBefore;
  } catch { deny("CANONICAL_WATERMARK_UNSAFE"); }
}
function priorTimestamp(prior, key, now) {
  if (!prior) return -1;
  const document = decode(prior.bytes), r = document?.receipt;
  if (!r || !millis(r.notBefore) || !millis(r.expiresAt) || r.notBefore > now) deny("CANONICAL_PRIOR_PROOF_UNSAFE");
  try {
    if (Object.hasOwn(r, "nonce")) return verifyEnvelope(document, key, r.notBefore).receipt.notBefore;
    // Preserve the historical PASS. Only an authentic, already expired
    // nonce-less predecessor can migrate under a fresh one-use Owner intent.
    const keys = [...Object.keys(TARGET), "credentialId", "credentialBinding", "issuer", "notBefore", "expiresAt"];
    if (!exact(document, ["receipt", "signature"]) || !exact(r, keys) || Object.entries(TARGET).some(([k, v]) => r[k] !== v) ||
        r.issuer !== "CST_DEV_AGENT_CREDENTIAL_ADMIN" || !text(UUID, r.credentialId) || !text(SHA, r.credentialBinding) ||
        r.expiresAt > now || r.expiresAt <= r.notBefore || r.expiresAt - r.notBefore > 3600000 ||
        !text(/^[A-Za-z0-9_-]{85}[AQgw]$/, document.signature)) deny("CANONICAL_PRIOR_PROOF_UNSAFE");
    const canonical = { ...TARGET, credentialId: r.credentialId, credentialBinding: r.credentialBinding,
      issuer: r.issuer, notBefore: r.notBefore, expiresAt: r.expiresAt };
    const signature = Buffer.from(document.signature, "base64url");
    if (signature.length !== 64 || signature.toString("base64url") !== document.signature ||
        !verify(null, Buffer.from(JSON.stringify(canonical)), key, signature)) deny("CANONICAL_PRIOR_PROOF_UNSAFE");
    return r.notBefore;
  }
  catch { deny("CANONICAL_PRIOR_PROOF_UNSAFE"); }
}
function checkedReadback(value, claim, now) {
  if (!exact(value, ["state", "intentId", "claimId", "verifiedAt", "readerE2eVerified", "signingPermitted", "dispatchPermitted"]) ||
      value.state !== "CANONICAL_READBACK_VERIFIED" || value.intentId !== claim.intentId || value.claimId !== claim.claimId || !limits(value) ||
      !millis(value.verifiedAt) || value.verifiedAt < claim.claimedAt || value.verifiedAt > now || now - value.verifiedAt > 60_000) deny("CANONICAL_INDEPENDENT_READBACK_REQUIRED");
}

/** Fixed production consumer: the worker supplies its installed identity only.
 * Public pins, canonical destination, state directory and root ownership cannot
 * be substituted by a request or caller-supplied verification/authority object. */
export function createCanonicalWorkerPublisher(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some(k => !["authorization", "env"].includes(k))) deny("CANONICAL_RUNTIME_OPTIONS_INVALID");
  const env = options.env ?? process.env;
  if (env.APP_ENV !== "development" || env.NODE_ENV !== "development" || env.GPT02_DEV_CANONICAL_PUBLICATION_ENABLED !== "true") deny("CANONICAL_PUBLICATION_DISABLED");
  return canonicalWorkerPublisher({ env, authority: createCanonicalPublicationTransport({ authorization: options.authorization }),
    key: canonicalPublicationTrust(env), canonicalPath: CANONICAL_PATH, stateDirectory: CANONICAL_STATE_DIR, owner: ROOT, now: Date.now });
}

/** Explicit isolated fixture entrypoint; unavailable in the DEV runtime. */
export function createCanonicalWorkerPublisherForTest(options) {
  if (process.env.NODE_ENV !== "test") deny("CANONICAL_TEST_INJECTION_DISABLED");
  return canonicalWorkerPublisher(options);
}

function canonicalWorkerPublisher({ authority, key, env = process.env, now = Date.now,
  canonicalPath = CANONICAL_PATH, stateDirectory = CANONICAL_STATE_DIR, owner = ROOT } = {}) {
  function enabled() {
    if (env.APP_ENV !== "development" || env.NODE_ENV !== "development" || env.GPT02_DEV_CANONICAL_PUBLICATION_ENABLED !== "true" ||
        !authority || !key || basename(canonicalPath) !== "worker-attestation.json") deny("CANONICAL_PUBLICATION_DISABLED");
  }
  return {
    async publish(input) {
      enabled();
      if (!exact(input, ["intentId", "nonce", "digest"]) || !text(UUID, input.intentId) || !text(NONCE, input.nonce) || !text(SHA, input.digest)) deny("CANONICAL_REQUEST_INVALID");
      try { return await withDirectory(dirname(canonicalPath), owner, async dir => withDirectory(stateDirectory, owner, async state => {
        // No claim is consumed while an earlier local outcome is unresolved.
        if (await snapshot(state, "operation.json")) deny("CANONICAL_PRIOR_OUTCOME_UNRESOLVED");
        if (await snapshot(state, "nonce-" + input.nonce + ".json")) deny("CANONICAL_REPLAY_REJECTED");
        const prior = await snapshot(dir, basename(canonicalPath));
        const watermark = await snapshot(state, "watermark.json");
        const previous = Math.max(priorTimestamp(prior, key, now()), watermarkTimestamp(watermark, now()));
        const claim = verifyCanonicalClaim(await authority.claim(input), input, key, now());
        if (claim.envelope.receipt.notBefore <= previous) deny("CANONICAL_ROLLBACK_REJECTED");
        const operation = Buffer.from(JSON.stringify({ version: 1, intentId: claim.intentId, claimId: claim.claimId, nonce: claim.nonce, digest: claim.digest }) + "\n");
        // Durable O_EXCL excludes simultaneous writers. Any later uncertainty
        // deliberately leaves this marker for an independently reviewed recovery.
        try { await createFile(state, "operation.json", operation); }
        catch { deny("CANONICAL_PRIOR_OUTCOME_UNRESOLVED"); }
        await createFile(state, "nonce-" + claim.nonce + ".json", operation);
        await preservedBackup(state, prior);
        await replaceRecordedFile(state, "watermark.json", Buffer.from(JSON.stringify({ version: 1,
          notBefore: claim.envelope.receipt.notBefore, digest: claim.digest }) + "\n"), watermark);
        const bytes = Buffer.from(JSON.stringify(claim.envelope) + "\n");
        const temporary = ".worker-attestation." + randomUUID() + ".tmp";
        let ownsTemporary = false;
        try {
          await createFile(dir, temporary, bytes); ownsTemporary = true;
          const refreshed = verifyCanonicalClaim(await authority.verify(claim), input, key, now());
          if (CLAIM_KEYS.some(k => JSON.stringify(refreshed[k]) !== JSON.stringify(claim[k]))) deny("CANONICAL_CLAIM_CHANGED");
          await dir.check(); await state.check();
          if (!same(await snapshot(dir, basename(canonicalPath)), prior)) deny("CANONICAL_TARGET_CHANGED");
          // Recheck time after every awaited preparation operation.
          verifyCanonicalClaim(claim, input, key, now());
          await rename(join(dir.base, temporary), join(dir.base, basename(canonicalPath))); ownsTemporary = false;
          await dir.handle.sync();
          const after = await snapshot(dir, basename(canonicalPath));
          if (!after || after.bytes.length !== bytes.length || !timingSafeEqual(after.bytes, bytes)) deny("CANONICAL_LOCAL_READBACK_MISMATCH");
          const receipt = await authority.readback(claim);
          checkedReadback(receipt, claim, now());
          verifyCanonicalClaim(claim, input, key, now());
          // The immutable server-side audit is required before releasing the
          // local uncertainty marker. This is publication only, not reader E2E.
          await state.check();
          if (!(await snapshot(state, "operation.json"))?.bytes.equals(operation)) deny("CANONICAL_OPERATION_CHANGED");
          await unlink(join(state.base, "operation.json")); await state.handle.sync();
          return { state: "CANONICAL_PUBLICATION_VERIFIED", intentId: claim.intentId, claimId: claim.claimId,
            digest: claim.digest, canonicalReadbackVerified: true, readerE2eVerified: false,
            dbaReceiptPublished: false, signingPermitted: false, dispatchPermitted: false };
        } finally { if (ownsTemporary) await unlink(join(dir.base, temporary)).catch(() => {}); }
      })); } catch (error) {
        let code = "CANONICAL_PUBLICATION_UNAVAILABLE";
        try { if (error instanceof Error && SAFE_FAILURES.has(error.message)) code = error.message; } catch { /* bounded output only */ }
        deny(code);
      }
    },
  };
}
