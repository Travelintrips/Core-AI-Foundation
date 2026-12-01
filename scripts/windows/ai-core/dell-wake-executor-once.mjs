import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createRequire } from "node:module";
import { gpt02DevProofMode, gpt02PassiveProofGate } from "./gpt02-dev-proof-mode.mjs";
export { gpt02DevProofMode } from "./gpt02-dev-proof-mode.mjs";
const requireStage = createRequire(import.meta.url);
const { auditMetadata } = requireStage("./gpt02-rate-metadata-audit-stage.cjs");
const { evaluateFiles: evaluateLegacy429Quarantine } = requireStage("./gpt02-legacy429-quarantine-validator.cjs");
const { evaluateRecovery } = requireStage("./gpt02-dev-recovery-policy.cjs");
const { evaluateFiles: evaluatePassiveSubmitRate } = requireStage("./gpt02-passive-submit-rate-gate.cjs");
const { check: supervisedOneShotGate } = requireStage("./gpt02-supervised-one-shot-gate.cjs");
const { verifyDellBoundSignature } = requireStage("./gpt02-ed25519-attestation-gate-stage.cjs");

const DELL_WORKER_ID = "openclaw-dell-chatgpt-wake-dev";
const TRAVELINTRIPS_WORKER_ID = "openclaw-travelintrips-dev";
const PC2_WORKER_ID = "openclaw-pc-worker-2";
const VMSC_WORKER_ID = "openclaw-vmsc-chatgpt-wake-dev";
const SUPPORTED_WORKERS = new Set([DELL_WORKER_ID, TRAVELINTRIPS_WORKER_ID, PC2_WORKER_ID, VMSC_WORKER_ID]);
export const workerId = process.env.AI_CORE_DEV_WAKE_WORKER_ID?.trim() || DELL_WORKER_ID;
if (!SUPPORTED_WORKERS.has(workerId)) throw new Error("Unsupported bound DEV wake worker");
const keyId = workerId === DELL_WORKER_ID
  ? "openclaw-dell-chatgpt-wake-dev-ed25519-v1"
  : workerId === PC2_WORKER_ID
    ? "openclaw-pc-worker-2-ed25519-v1"
    : workerId === VMSC_WORKER_ID
      ? "openclaw-vmsc-chatgpt-wake-dev-ed25519-v1"
      : "openclaw-travelintrips-dev-ed25519-v1";
const allowlistFileName = process.env.AI_CORE_DEV_WAKE_ALLOWLIST_FILE?.trim() ||
  (workerId === DELL_WORKER_ID ? "dell-chatgpt-wake-allowlist.json"
    : workerId === PC2_WORKER_ID ? "pc2-chatgpt-wake-allowlist.json"
    : workerId === VMSC_WORKER_ID ? "vmsc-chatgpt-wake-allowlist.json"
    : "chatgpt-wake-dev-allowlist.json");
const privateKeyFileName = process.env.AI_CORE_DEV_WAKE_PRIVATE_KEY_FILE?.trim() ||
  (workerId === DELL_WORKER_ID ? "dell-chatgpt-wake-attestation-ed25519.pem"
    : workerId === PC2_WORKER_ID ? "pc2-chatgpt-wake-attestation-ed25519.pem"
    : workerId === VMSC_WORKER_ID ? "vmsc-chatgpt-wake-attestation-ed25519.pem"
    : "dev-assistant-attestation-ed25519.pem");
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const OWNER = /^ai-engine-oauth:[a-f0-9]{64}$/;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ALIAS = /^GPT[0-9]{2,4}$/;

// Matched to the native transport's 1950s phase envelope plus 30s for
// initialization, signing and receipt teardown. Renewals never extend this.
export const BOUND_HELPER_MAX_RUN_MS = 1_980_000;
export const BOUND_LEASE_SECONDS = 300;
export const BOUND_LEASE_MARGIN_MS = 25_000;
export const BOUND_RENEW_INTERVAL_MS = 60_000;
const BOUND_RENEW_RETRY_MS = 5_000;
const BOUND_CHILD_EXIT_GRACE_MS = 5_000;
const BOUND_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const GPT02_LOCAL_CACHE_ADAPTER_SHA256 = "d7258da2acc5c7650056da1049463667cabd91f86b5a2d907ec1d112de57aeec";
function gpt02LocalCacheReadbackVerified(root) {
  try {
    const adapter = path.join(root, "gpt02-local-cache-readback.js");
    const transport = path.join(root, "dev_chatgpt_native_transport.py");
    if (!fs.existsSync(adapter) || !fs.existsSync(transport)) return false;
    const adapterHash = createHash("sha256").update(fs.readFileSync(adapter)).digest("hex");
    if (adapterHash !== GPT02_LOCAL_CACHE_ADAPTER_SHA256) return false;
    const source = fs.readFileSync(transport, "utf8");
    return source.includes('AI_CORE_GPT02_LOCAL_CACHE_READBACK_DEV') &&
      source.includes(GPT02_LOCAL_CACHE_ADAPTER_SHA256) &&
      source.includes('source": "GPT02_LOCAL_INDEXEDDB_CACHE"');
  } catch {
    return false;
  }
}

const LOCAL_CACHE_READBACK_HASHES = Object.freeze({
  "dev_chatgpt_native_transport.py": "17d0a6e00c966d6ad391779205826a91f989ec426fc073519ac60bf9bfb72b95",
  "gpt02-local-cache-readback.js": "d7258da2acc5c7650056da1049463667cabd91f86b5a2d907ec1d112de57aeec"
});
function localCacheReadbackArchitectureVerified(root) {
  try {
    return Object.entries(LOCAL_CACHE_READBACK_HASHES).every(([name, expected]) => {
      const file = path.join(root, name);
      return fs.existsSync(file) &&
        createHash("sha256").update(fs.readFileSync(file)).digest("hex") === expected;
    });
  } catch { return false; }
}

const PASSIVE_CAPTURE_HASHES = Object.freeze({
  "dev_chatgpt_native_transport.py": "17d0a6e00c966d6ad391779205826a91f989ec426fc073519ac60bf9bfb72b95",
  "gpt02-cdp-submit-passive-stage.js": "8c559ece7f024d4bfab226ea34703d5eee89714c77cf24c3efd1bd36700f6797",
  "gpt02_submit_stream_reader.py": "aa5d36512eabb5f5d2e4469cd33ca8681e3b6577e65a78374c1938c4d0726da2",
  "gpt02-passive-submit-rate-gate.cjs": "aa252197049767e38a8e07462419c9f88de2f4cfdc367d25f979c2c91ca3cfad",
  "gpt02_passive_submit_rate_gate.py": "ead7bdd9a7ae882ae0d39a84c125303890141b63840c1bdd1033cb15df2fe127"
});
function passiveCaptureArchitectureVerified(root) {
  try {
    return Object.entries(PASSIVE_CAPTURE_HASHES).every(([name, expected]) => {
      const file = path.join(root, name);
      return fs.existsSync(file) &&
        createHash("sha256").update(fs.readFileSync(file)).digest("hex") === expected;
    });
  } catch { return false; }
}
// A passive stream must never inherit the local-cache rate-limit exception.
// Default remains local cache. Passive needs an explicit DEV-only opt-in and
// its *own* pinned architecture plus rate check before any worker claim.
// DEV DELL only: old GET-capture incidents stay on the old circuit.
export function nativeCapturePreclaimGate(root, id = workerId) {
  if (id !== DELL_WORKER_ID) return { allowed: true, reason: "OTHER_WORKER" };
  const mode = gpt02DevProofMode();
  if (mode === null) return { allowed: false, reason: "DEV_PROOF_MODE_INVALID" };
  if (mode === "passive") {
    return gpt02PassiveProofGate(passiveCaptureArchitectureVerified(root),
      () => evaluatePassiveSubmitRate(root));
  }
  if (gpt02LocalCacheReadbackVerified(root))
    return { allowed: true, reason: "LOCAL_CACHE_READBACK_VERIFIED" };
  try {
    if (localCacheReadbackArchitectureVerified(root)) {
      return { allowed: true, reason: "LOCAL_CACHE_READBACK_GATE_CLEAR" };
    }
    if (passiveCaptureArchitectureVerified(root)) {
      const passive = evaluatePassiveSubmitRate(root);
      return passive.allowed === true
        ? { allowed: true, reason: "PASSIVE_SUBMIT_CAPTURE_GATE_CLEAR" }
        : { allowed: false, reason: "PASSIVE_SUBMIT_" + String(passive.reason || "RATE_GATE_BLOCKED") };
    }
    const file = path.join(root, "native-response-metadata.jsonl");
    if (!fs.existsSync(file)) return { allowed: false, reason: "NATIVE_CAPTURE_RATE_LOG_MISSING" };
    const raw = fs.readFileSync(file, "utf8");
    // Exclude only verified, aged historic rows for rate calculations.
    // Source log is never modified. Invalid evidence retains strict blocking.
    const probeRowsPre = evaluateProbeRows(root);
    const legacy = evaluateLegacy429Quarantine(root, Date.now(), probeRowsPre.valid === true ? probeRowsPre.excludedRows : []);
    // Staged historical quarantine is evidence only, not permission to resume execution.
    const recovery = evaluateRecovery(root);
    if (!recovery.authorized) return { allowed: false, reason: 'NATIVE_RECOVERY_'+recovery.reason };
    const lines = raw.trim().split("\n");
    const effectiveLines = legacy.valid && legacy.reason === "LEGACY_QUARANTINE_AGED_CONDITIONALLY"
      ? lines.filter((_, i) => !legacy.excludedRows.includes(i + 1)) : lines;
    // Shared strict parser still protects new 429, malformed data and cooldown.
    const checked = auditMetadata(effectiveLines.join("\n") + "\n");
    if (!checked.allowed) return { allowed: false, reason:
      checked.reason === "AUDIT_REPEAT_429" ? "NATIVE_CAPTURE_429_REPEAT_REMEDIATION_REQUIRED" :
      checked.reason === "AUDIT_429_COOLDOWN" ? "NATIVE_CAPTURE_429_COOLDOWN" :
      "NATIVE_CAPTURE_RATE_LOG_UNVERIFIED" };
    if (!effectiveLines.length || !effectiveLines[0].trim()) throw Error("EMPTY_CAPTURE_LOG");
    const records = effectiveLines.map(line => JSON.parse(line));
    // A 429 without a verifiable timestamp cannot safely age out of the circuit.
    // Preserve historical logs; fail closed instead of treating unknown-age 429 as old.
    if (records.some(row => record(row) && row.responseStatus === 429 &&
      (typeof row.capturedAtUtc !== "string" ||
       !Number.isFinite(Date.parse(row.capturedAtUtc))))) {
      return { allowed: false, reason: "NATIVE_CAPTURE_RATE_LOG_UNVERIFIED" };
    }
    // Two genuine recent 429 responses indicate repeated server-side throttling.
    // Do not claim another GPT02 job merely because the one-hour cooldown expired.
    const recent429 = records.filter(row => {
      if (!record(row) || row.responseStatus !== 429 || typeof row.capturedAtUtc !== "string") return false;
      const stamp = Date.parse(row.capturedAtUtc);
      const age = Date.now() - stamp;
      return Number.isFinite(age) && age >= 0 && age < 86_400_000;
    });
    if (recent429.length >= 2)
      return { allowed: false, reason: "NATIVE_CAPTURE_429_REPEAT_REMEDIATION_REQUIRED" };
    const last = records.slice(-3);
    if (last.length === 3 && last.every(row => record(row) && row.responseStatus === 429 && typeof row.capturedAtUtc === "string" && Number.isFinite(Date.parse(row.capturedAtUtc)) && Date.now() - Date.parse(row.capturedAtUtc) < 86_400_000))
      return { allowed: false, reason: "NATIVE_CAPTURE_429_CIRCUIT_OPEN" };
    const latest = [...records].reverse().find(row => row.responseStatus === 429);
    if (latest) {
      if (typeof latest.capturedAtUtc !== "string") throw Error("CAPTURE_TIMESTAMP_MISSING");
      const stamp = Date.parse(latest.capturedAtUtc);
      if (!Number.isFinite(stamp)) throw Error("CAPTURE_TIMESTAMP_INVALID");
      const retry = latest.retryAfterSeconds;
      const retryValid = typeof retry === "number" && Number.isFinite(retry) && retry >= 0;
      const cooldownMs = retryValid ? Math.min(3_600_000, Math.max(1_000, (retry + 5) * 1_000)) : 3_600_000;
      if (Date.now() - stamp < cooldownMs) return { allowed: false, reason: "NATIVE_CAPTURE_429_COOLDOWN" };
    }
    return { allowed: true, reason: "CAPTURE_GATE_CLEAR" };
  } catch {
    return { allowed: false, reason: "NATIVE_CAPTURE_RATE_LOG_UNVERIFIED" };
  }
}

function matches(pattern, value) {
  // JavaScript's $ anchor can precede a final newline; bindings must be exact.
  return typeof value === "string" && value === value.trim() && pattern.test(value);
}

export function bindingFingerprint(binding) {
  return createHash("sha256").update([
    "dev-chatgpt-account-binding/v2", binding.accountAlias, binding.ownerChannel,
    binding.targetConversationId,
  ].join("|")).digest("hex");
}

function validBinding(value) {
  return record(value) && value.version === 1 &&
    matches(ALIAS, value.accountAlias) && matches(OWNER, value.ownerChannel) &&
    matches(UUID, value.targetConversationId) && SUPPORTED_WORKERS.has(value.workerId) && matches(PROFILE, value.browserProfile) &&
    (value.bindingFingerprint === undefined || value.bindingFingerprint === bindingFingerprint(value));
}

/** Validate the whole registry before selecting a tuple, including disabled entries. */
export function localBindings(config) {
  if (!record(config) || config.enabled !== true ||
      (config.bindings !== undefined && !Array.isArray(config.bindings))) {
    throw new Error("DEV wake pairing disabled or malformed");
  }
  const entries = [];
  const singularLegacy = Object.hasOwn(config, "legacyBinding");
  const pluralLegacy = Object.hasOwn(config, "legacyBindings");
  if (singularLegacy && pluralLegacy) throw new Error("Ambiguous GPT01 legacy registry");
  const legacyEntries = singularLegacy ? [config.legacyBinding] : (pluralLegacy ? config.legacyBindings : []);
  if (!Array.isArray(legacyEntries) || (pluralLegacy && legacyEntries.length === 0)) {
    throw new Error("Explicit GPT01 legacy pairing required");
  }
  for (const legacy of legacyEntries) {
    if (!validBinding(legacy) || typeof legacy.enabled !== "boolean" ||
        legacy.accountAlias !== "GPT01" || legacy.browserProfile !== "openclaw" ||
        !Array.isArray(config.allowedConversationIds) ||
        config.allowedConversationIds.length !== 1 ||
        config.allowedConversationIds[0] !== legacy.targetConversationId) {
      throw new Error("Explicit GPT01 legacy pairing required");
    }
    entries.push({ ...legacy, legacy: true });
  }
  for (const value of config.bindings || []) {
    if (!validBinding(value) || typeof value.enabled !== "boolean" || value.accountAlias === "GPT01") {
      throw new Error("Invalid additional DEV wake binding");
    }
    entries.push({ ...value, legacy: false });
  }
  const legacyRows = entries.filter(entry => entry.legacy);
  if (new Set(legacyRows.map(entry => entry.ownerChannel)).size !== legacyRows.length) {
    throw new Error("Conflicting DEV wake bindings");
  }
  const additional = entries.filter(entry => !entry.legacy);
  const byAlias = new Map();
  const ownerToAlias = new Map();
  const targetToAlias = new Map();
  const sessionKeys = new Set();
  for (const entry of additional) {
    if (legacyRows.some(legacy => entry.ownerChannel === legacy.ownerChannel ||
        entry.targetConversationId === legacy.targetConversationId)) {
      throw new Error("Conflicting DEV wake bindings with GPT01");
    }
    if (entry.browserProfile.toLowerCase() === "openclaw") {
      throw new Error("Additional binding cannot use legacy profile");
    }
    // An account may own multiple independently paired conversations. Keep ownership stable.
    const previous = byAlias.get(entry.accountAlias);
    if (previous !== undefined && previous !== entry.ownerChannel) throw new Error("Account identity conflict");
    byAlias.set(entry.accountAlias, entry.ownerChannel);

    const ownerAlias = ownerToAlias.get(entry.ownerChannel);
    const targetAlias = targetToAlias.get(entry.targetConversationId);
    // One exact conversation may belong to only one session binding.
    if ((ownerAlias !== undefined && ownerAlias !== entry.accountAlias) ||
        targetAlias !== undefined) {
      throw new Error("Conflicting DEV wake bindings");
    }
    ownerToAlias.set(entry.ownerChannel, entry.accountAlias);
    targetToAlias.set(entry.targetConversationId, entry.accountAlias);

    const sessionKey = entry.workerId + "|" + entry.browserProfile.toLowerCase();
    if (sessionKeys.has(sessionKey)) throw new Error("Duplicate DEV wake session");
    sessionKeys.add(sessionKey);
  }
  return entries;
}

export function assistantChallenge(metadata, fingerprint) {
  const watch = metadata.watchCommandId;
  const job = metadata.jobId;
  const revision = metadata.checkpointRevision;
  const hasWatch = watch !== undefined || job !== undefined || revision !== undefined;
  if (!matches(OWNER, metadata.conversationId) || !matches(UUID, metadata.targetConversationId) ||
      !matches(DIGEST, metadata.eventId) || (hasWatch &&
        (typeof watch !== "string" || !matches(UUID, watch.toLowerCase()) || typeof job !== "string" || !matches(UUID, job.toLowerCase()) ||
         !Number.isSafeInteger(revision) || revision < 1))) {
    throw new Error("Invalid DEV wake challenge context");
  }
  const fields = [
    "dev-chatgpt-assistant-attestation/v" + (fingerprint ? "2" : "1"),
    metadata.conversationId, metadata.targetConversationId, metadata.eventId,
    watch?.toLowerCase() ?? "", job?.toLowerCase() ?? "", revision === undefined ? "" : String(revision),
  ];
  if (fingerprint) fields.push(fingerprint);
  return createHash("sha256").update(fields.join("|")).digest("hex");
}

/** Called before starting Python or touching Chrome. No implicit legacy fallback. */
export function resolveWorkBinding(work, config) {
  const instruction = String(work.instruction || "").trim();
  const match = /^DEV_CHATGPT_WAKE_V([12]) conversation=([0-9a-f-]{36}) event=([a-f0-9]{64}) challenge=([a-f0-9]{64})(?: task=([A-Za-z0-9_-]{1,4096}))?$/i.exec(instruction);
  if (work.commandType !== "EXTERNAL_AGENT_WORK" || !match || !UUID.test(match[2].toLowerCase()) ||
      (match[1] === "1") !== (match[5] === undefined)) {
    throw new Error("Dedicated DELL worker rejects non-wake job");
  }
  const conversationId = match[2].toLowerCase();
  const eventId = match[3].toLowerCase();
  const challenge = match[4].toLowerCase();
  const metadata = work.metadata;
  if (!record(metadata) || metadata.assignedClientId !== workerId ||
      metadata.targetConversationId !== conversationId || metadata.eventId !== eventId ||
      metadata.assistantAttestationChallenge !== challenge || metadata.capability !== "chatgpt:wake" ||
      metadata.explicitWorkerTarget !== true || metadata.devOnly !== true ||
      metadata.source !== "authorized-dev-browser-wake" || !matches(OWNER, metadata.conversationId)) {
    throw new Error("Wake binding mismatch");
  }
  const entries = localBindings(config);
  const bound = Object.hasOwn(metadata, "wakeBinding");
  let selected;
  let wakeBinding;
  if (bound) {
    wakeBinding = metadata.wakeBinding;
    if (!validBinding(wakeBinding) || !matches(DIGEST, wakeBinding.bindingFingerprint) ||
        wakeBinding.accountAlias === "GPT01" || wakeBinding.workerId !== workerId ||
        wakeBinding.ownerChannel !== metadata.conversationId ||
        wakeBinding.targetConversationId !== conversationId) {
      throw new Error("Invalid command wake binding");
    }
    selected = entries.find(entry => !entry.legacy && entry.enabled &&
      ["accountAlias", "ownerChannel", "targetConversationId", "workerId", "browserProfile"]
        .every(field => entry[field] === wakeBinding[field]));
  } else {
    selected = entries.find(entry => entry.legacy && entry.enabled && entry.workerId === workerId &&
      entry.ownerChannel === metadata.conversationId && entry.targetConversationId === conversationId);
  }
  if (!selected) throw new Error("Exact local DEV wake binding not enabled");
  if (assistantChallenge(metadata, wakeBinding?.bindingFingerprint) !== challenge) {
    throw new Error("Wake challenge does not match binding");
  }
  return { instruction, conversationId, eventId, challenge, metadata,
    browserProfile: selected.browserProfile, wakeBinding,
    attestationVersion: bound ? 2 : 1 };
}

function loadRuntime() {
  const root = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "AI-Core");
  const envFile = process.env.AI_CORE_DEV_WAKE_ENV_FILE?.trim() ||
    (workerId === DELL_WORKER_ID ? path.join(root, "dell-chatgpt-wake-dev.env") : "");
  if (!envFile) throw new Error("AI_CORE_DEV_WAKE_ENV_FILE is required for the Travelintrips bound worker");
  const helper = path.join(root, "dev-chatgpt-wake-once.py");
  const settings = Object.fromEntries(fs.readFileSync(envFile, "utf8").split(/\r?\n/)
    .filter(line => line.trim() && !line.trim().startsWith("#"))
    .map(line => { const n = line.indexOf("="); return [line.slice(0, n), line.slice(n + 1).trim().replace(/^[\"']|[\"']$/g, "")]; }));
  if (settings.AI_CORE_OPENCLAW_CLIENT_ID !== workerId ||
    settings.AI_CORE_BASE_URL?.replace(/\/$/, "") !== "https://dev.cstlogistic.co.id/api" ||
    !settings.AI_CORE_SCOPED_AGENT_TOKEN) throw new Error("Worker config incomplete");
  if (!fs.existsSync(helper)) throw new Error("Wake helper missing");

  const base = settings.AI_CORE_BASE_URL.replace(/\/$/, "");
  const python = settings.AI_CORE_PYTHON?.trim() || (() => {
    const programs = path.join(process.env.LOCALAPPDATA || "", "Programs", "Python");
    if (fs.existsSync(programs)) {
      const candidates = fs.readdirSync(programs, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^Python\d+$/i.test(entry.name))
        .map(entry => path.join(programs, entry.name, "python.exe"))
        .filter(candidate => fs.existsSync(candidate))
        .sort().reverse();
      if (candidates[0]) return candidates[0];
    }
    return "python";
  })();
  return { root, helper, settings, base, python };
}

async function request(runtime, route, payload, options = {}) {
  const { base, settings } = runtime;
  const response = await fetch(base + route, {
    method: "POST",
    headers: { Authorization: "Bearer " + settings.AI_CORE_SCOPED_AGENT_TOKEN, "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
  if (response.status === 204) return null;
  if (!response.ok) {
    const error = new Error("AI Core HTTP " + response.status);
    error.status = response.status;
    throw error;
  }
  return response.json();
}
function helperEnvironment(root, browserProfile) {
  const isolatedGpt02 = browserProfile === "gpt02-dell-dev";
  const proofMode = gpt02DevProofMode();
  if (isolatedGpt02 && proofMode === null) throw Error("DEV_PROOF_MODE_INVALID");
  const passiveProof = isolatedGpt02 && proofMode === "passive";
  const isolatedState = path.join(process.env.LOCALAPPDATA || path.dirname(root), "AI-Core", "gpt02-oauth-isolated");
  return {
    ...process.env,
    AI_CORE_GPT02_CDP_READY_CAPTURE_DEV: "0", // Never inherited by non-GPT02 workers.
    AI_CORE_GPT02_PASSIVE_SUBMIT_CAPTURE_DEV: "0", // Never inherited by non-GPT02 workers.
    AI_CORE_GPT02_LOCAL_CACHE_READBACK_DEV: "0", // Never inherited by non-GPT02 workers.
    ...(isolatedGpt02 ? {
      OPENCLAW_CONFIG_PATH: path.join(process.env.LOCALAPPDATA || path.dirname(root), "AI-Core", "gpt02-openai-native-test.json"),
      OPENCLAW_STATE_DIR: isolatedState,
      AI_CORE_OPENCLAW_NODE: path.join(process.env.LOCALAPPDATA || path.dirname(root), "OpenClaw", "deps", "portable-node", "node.exe"),
      AI_CORE_CDP_NODE: path.join(process.env.ProgramFiles || "C:\Program Files", "nodejs", "node.exe"),
      AI_CORE_OPENCLAW_ENTRY: path.join(root, "openclaw-schema20-staging", "node_modules", "openclaw", "openclaw.mjs"),
      AI_CORE_GPT02_CDP_READY_CAPTURE_DEV: "1", // Opt-in for isolated GPT02 DELL DEV only.
      AI_CORE_GPT02_PASSIVE_SUBMIT_CAPTURE_DEV: passiveProof ? "1" : "0", // Explicit DEV opt-in, guarded before claim.
      AI_CORE_GPT02_LOCAL_CACHE_READBACK_DEV: passiveProof ? "0" : "1", // Cache remains default; never enable both.
      AI_CORE_OPENCLAW_EXPECTED_USER_DATA_DIR: path.join(process.env.LOCALAPPDATA || path.dirname(root), "AI-Core", "gateway-stable3-main", "browser", browserProfile, "user-data"),
    } : {}),
    AI_CORE_DEV_WAKE_WORKER_ID: workerId,
    AI_CORE_DEV_WAKE_KEY_ID: keyId,
    AI_CORE_DEV_WAKE_ALLOWLIST_FILE: allowlistFileName,
    AI_CORE_DEV_WAKE_PRIVATE_KEY_FILE: privateKeyFileName,
    AI_CORE_OPENCLAW_CMD: process.env.AI_CORE_OPENCLAW_CMD?.trim() ||
      path.join(process.env.LOCALAPPDATA || path.dirname(root), "OpenClaw", "deps", "portable-node", "openclaw.cmd"),
    AI_CORE_DEV_WAKE_BROWSER_PROFILE: browserProfile,
  };
}

export function execute(work, runtime) {
  const { root, helper, python } = runtime;
  const readPairings = runtime.readPairings || (() => JSON.parse(fs.readFileSync(path.join(root, allowlistFileName), "utf8")));
  let context;
  try { context = resolveWorkBinding(work, readPairings()); }
  catch (error) {
    return { ok: false, message: String(error.message).slice(0, 160), details: { reason: "binding_mismatch" } };
  }
  const { instruction, conversationId, eventId, challenge, metadata, browserProfile, wakeBinding, attestationVersion } = context;
  const env = helperEnvironment(root, browserProfile);
  const run = (runtime.spawn || spawnSync)(python, [helper], {
    input: JSON.stringify({ instruction, workerId, metadata }),
    encoding: "utf8",
    windowsHide: true,
    // Native bound observation includes one passive capture; preserve GPT01's
    // existing cap. The nominal 60s margin within a 300s claim is reduced by
    // claim-response and preparation overhead; callback acceptance is separate.
    timeout: wakeBinding ? 240_000 : 180_000,
    maxBuffer: 2 * 1024 * 1024,
    env,
  });
  return executionAnswer(context, run, root);
}

export function executionAnswer(context, run, root) {
  const { conversationId, eventId, challenge, browserProfile, wakeBinding, attestationVersion } = context;
  let receipt = null;
  try { receipt = JSON.parse(String(run.stdout || "").trim()); } catch {}
  // GPT02 DELL bound claims must verify the actual Ed25519 signature against
  // the local trusted PUBLIC key. A base64-shaped signature is not proof.
  // Preserve the other workers' pre-existing execution behavior.
  const mustVerifyDellSignature = workerId === DELL_WORKER_ID &&
    (browserProfile === "gpt02-dell-dev" || attestationVersion === 2 || wakeBinding !== undefined);
  // Missing wakeBinding MUST NOT downgrade a GPT02/v2 claim to the legacy
  // format-only verifier. Legacy unbound v1 remains untouched.
  const signedProof = !mustVerifyDellSignature || (Boolean(wakeBinding) &&
    verifyDellBoundSignature(receipt?.attestation, receipt?.assistantResponseText, root, {
      conversationId, eventId, challenge,
      bindingFingerprint: wakeBinding.bindingFingerprint, browserProfile,
    }));
  const verified = signedProof && run.status === 0 && receipt?.ok === true &&
    receipt?.verifiedAssistantReply === true &&
    receipt?.browserConfirmed === true &&
    receipt?.browserPairingVerified === true &&
    receipt?.chatgptSubmitted === true &&
    receipt?.conversationId === conversationId &&
    receipt?.eventId === eventId &&
    receipt?.challenge === challenge &&
    receipt?.browserProfile === browserProfile &&
    receipt?.attestation?.version === attestationVersion &&
    receipt?.attestation?.algorithm === "Ed25519" &&
    matches(UUID, receipt?.attestation?.assistantMessageId) && matches(DIGEST, receipt?.attestation?.assistantResponseHash) &&
    matches(/^[A-Za-z0-9+/]{86}==$/, receipt?.attestation?.signature) &&
    receipt?.attestation?.workerId === workerId && receipt?.attestation?.keyId === keyId &&
    receipt?.attestation?.conversationId === conversationId &&
    receipt?.attestation?.eventId === eventId && receipt?.attestation?.challenge === challenge &&
    (wakeBinding ? (
      receipt?.bindingFingerprint === wakeBinding.bindingFingerprint &&
      receipt?.attestation?.bindingFingerprint === wakeBinding.bindingFingerprint &&
      receipt?.attestation?.browserProfile === browserProfile &&
      typeof receipt?.assistantResponseText === "string" && receipt.assistantResponseText.length > 0 &&
      receipt.assistantResponseText.length <= 4000 &&
      receipt.assistantResponseText === receipt?.attestation?.assistantResponseText &&
      createHash("sha256").update(receipt.assistantResponseText, "utf8").digest("hex") === receipt.attestation.assistantResponseHash
    ) : (receipt?.bindingFingerprint === undefined && receipt?.attestation?.bindingFingerprint === undefined &&
      receipt?.attestation?.browserProfile === undefined));
  const assistantResponseText = verified && typeof receipt?.assistantResponseText === "string"
    ? (wakeBinding ? receipt.assistantResponseText : receipt.assistantResponseText.trim().slice(0, 4000))
    : "";
  return {
    ok: verified,
    message: verified
      ? (assistantResponseText || "ChatGPT assistant reply attested by DELL")
      : String(receipt?.message || run.stderr || run.error?.message || "Browser verification failed").slice(-400),
    details: verified ? {
      mode: "chatgpt-browser-wake-dev",
      runtime: "openclaw-pc",
      workerId,
      verified: true,
      modelInvoked: true,
      chatgptSubmitted: true,
      browserConfirmed: true,
      browserPairingVerified: true,
      verifiedAssistantReply: true,
      conversationId,
      eventId,
      challenge,
      browserProfile,
      ...(wakeBinding ? { wakeBinding, bindingFingerprint: wakeBinding.bindingFingerprint } : {}),
      evidenceFingerprint: receipt.evidenceFingerprint,
      ...(matches(/^[a-f0-9]{32}$/i, receipt.verifiedRawTargetId) ? {verifiedRawTargetId: receipt.verifiedRawTargetId} : {}),
      attestation: receipt.attestation,
      assistantResponseText: assistantResponseText || null,
      exitCode: 0,
      verifiedAt: receipt.attestation?.observedAt,
    } : {
      mode: "chatgpt-browser-wake-dev",
      runtime: "openclaw-pc",
      workerId,
      verified: false,
      modelInvoked: false,
      chatgptSubmitted: false,
      browserConfirmed: false,
      browserPairingVerified: false,
      verifiedAssistantReply: false,
      conversationId,
      eventId,
      challenge,
      browserProfile,
      attestation: null,
      exitCode: run.status ?? 1,
      reason: receipt?.message || "Browser verification failed",
    },
  };
}

/** A local lease may expire irreversibly even if a late server renewal succeeds. */
export class BoundClaimLease {
  constructor(work, runtime) {
    if (!matches(UUID, work.commandId) || !matches(UUID, work.claimToken)) throw new Error("Bound claim identity invalid");
    this.work = work;
    this.runtime = runtime;
    this.http = runtime.request || request;
    this.now = runtime.monotonic || (() => performance.now());
    this.wall = runtime.wallClock || (() => Date.now());
    this.setTimer = runtime.setTimer || setTimeout;
    this.clearTimer = runtime.clearTimer || clearTimeout;
    this.abort = new AbortController();
    this.active = true;
    this.sequence = 0;
    this.expiresAt = 0;
    this.failure = null;
    this.onGrant = null;
    this.onInvalidation = null;
    this.presenceEnabled = false;
    this.presencePending = false;
    this.inactive = new Promise(resolve => { this.resolveInactive = resolve; });
  }

  async start() {
    await this.renew(true);
    if (!this.usable()) throw new Error(this.failure || "Initial bound lease unavailable");
    return this;
  }

  usable() {
    if (this.active && this.expiresAt > 0 && this.now() >= this.expiresAt) this.invalidate("lease_expired");
    return this.active && this.expiresAt > this.now();
  }

  grant() {
    if (!this.usable()) throw new Error("Bound lease unavailable");
    // The helper validates this same-host timestamp's age and subtracts it
    // before starting its own monotonic deadline. Queued grants buy no time.
    return { sequence: this.sequence, issuedAtUtcMs: this.wall(), validForMs: Math.floor(this.expiresAt - this.now()) };
  }

  scheduleRenew(delay) {
    this.clearTimer(this.renewTimer);
    if (this.active) this.renewTimer = this.setTimer(() => { void this.renew(false); }, delay);
  }

  scheduleExpiry() {
    this.clearTimer(this.expiryTimer);
    if (this.active) this.expiryTimer = this.setTimer(() => {
      if (this.usable()) this.scheduleExpiry();
    }, Math.max(0, this.expiresAt - this.now()));
  }

  async renew(initial = false) {
    if (!this.active || this.renewing || (!initial && !this.usable())) return;
    this.renewing = true;
    const startedAt = this.now();
    try {
      const response = await this.http(this.runtime,
        "/ai/agent-runtime/work/" + encodeURIComponent(this.work.commandId) + "/renew",
        { clientId: workerId, claimToken: this.work.claimToken, leaseSeconds: BOUND_LEASE_SECONDS },
        { signal: this.abort.signal });
      // The server's renewal UPDATE does not reject an expired lease itself.
      // Never revive a locally expired or explicitly cancelled execution.
      if (!this.active || (!initial && !this.usable())) return;
      if (!record(response) || response.renewed !== true || Object.keys(response).length !== 1) {
        this.invalidate("lease_renewal_unconfirmed");
        return;
      }
      const expiresAt = startedAt + BOUND_LEASE_SECONDS * 1000 - BOUND_LEASE_MARGIN_MS;
      if (this.now() >= expiresAt) {
        this.invalidate("lease_renewal_too_late");
        return;
      }
      this.expiresAt = expiresAt;
      if (!initial) {
        this.sequence += 1;
        try { this.onGrant?.({ type: "lease", commandId: this.work.commandId, ...this.grant() }); }
        catch { this.invalidate("lease_control_unavailable"); return; }
      }
      this.scheduleExpiry();
      this.scheduleRenew(BOUND_RENEW_INTERVAL_MS);
      // After the helper has exited, its result can still be in flight.
      // Presence remains active, while no further child grant is written.
      if (!initial && !this.onGrant) void this.pulsePresence();
    } catch (error) {
      if (!this.active || (!initial && !this.usable())) return;
      if ([401, 403, 409].includes(error?.status)) this.invalidate("claim_revoked");
      else if (initial) this.invalidate("initial_lease_unavailable");
      else this.scheduleRenew(Math.min(BOUND_RENEW_RETRY_MS, Math.max(0, this.expiresAt - this.now())));
    } finally { this.renewing = false; }
  }

  invalidate(reason) {
    if (!this.active) return;
    this.failure = reason;
    this.stop();
    this.onInvalidation?.(reason);
  }

  async pulsePresence() {
    if (!this.presenceEnabled || !this.usable() || this.presencePending) return;
    this.presencePending = true;
    try {
      await this.http(this.runtime, "/ai/agent-runtime/presence/" + encodeURIComponent(workerId) + "/heartbeat",
        { health: "healthy", version: "dell-wake-executor-3", details: { activeJobs: 1, availableSlots: 0 } },
        { signal: this.abort.signal });
    } catch {
      // Presence's 90s lease is separate. Its success or failure never renews
      // command ownership, delays a grant, or bypasses the expiry watchdog.
    } finally { this.presencePending = false; }
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.clearTimer(this.renewTimer);
    this.clearTimer(this.expiryTimer);
    this.abort.abort();
    this.resolveInactive();
  }

  async wait(delay) {
    if (!this.usable()) return false;
    let timer;
    const elapsed = new Promise(resolve => { timer = this.setTimer(() => resolve(true), delay); });
    const result = await Promise.race([elapsed, this.inactive.then(() => false)]);
    this.clearTimer(timer);
    return result && this.usable();
  }
}

function runBoundChild(context, work, runtime, lease) {
  return new Promise(resolve => {
    const { root, helper, python } = runtime;
    const env = helperEnvironment(root, context.browserProfile);
    delete env.AI_CORE_SCOPED_AGENT_TOKEN;
    const metadata = { ...context.metadata };
    delete metadata.claimToken;
    let child;
    let done = false;
    let childExited = false;
    let cancelled = null;
    let hardTimer;
    let exitTimer;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let chunks = [];
    const startedAt = lease.now();
    const settle = result => {
      if (done) return;
      done = true;
      lease.clearTimer(hardTimer);
      lease.clearTimer(exitTimer);
      lease.onGrant = null;
      lease.onInvalidation = null;
      child?.stdin?.destroy();
      chunks = [];
      resolve(result);
    };
    const cancel = reason => {
      if (done || cancelled) return;
      cancelled = reason;
      chunks = [];
      // stdout/stderr can still drain after exit. Latch a failed output guard
      // even then; never accept a retained JSON prefix after discarding bytes.
      if (childExited) return;
      try {
        child?.stdin?.write(JSON.stringify({ type: "revoke", commandId: work.commandId,
          sequence: lease.sequence + 1 }) + "\n");
      } catch {}
      // Node retains the exact spawned process handle. The bound Python
      // process owns a noninheritable KILL_ON_JOB_CLOSE job before any child
      // launch; its death closes that handle and kills only its descendants.
      // No taskkill, PID tree enumeration, Chrome handle or shared process.
      try { child?.kill(); } catch {}
      child?.stdin?.destroy();
      if (!done) exitTimer = lease.setTimer(() => settle({ status: null, stdout: "", stderr: "",
        error: new Error("Owned helper termination unconfirmed"), cancelReason: reason,
        terminationConfirmed: false }), BOUND_CHILD_EXIT_GRACE_MS);
    };
    try {
      child = (runtime.spawnBound || spawn)(python, [helper, "--bound-lease-v1"], {
        windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"], env,
      });
      lease.onInvalidation = cancel;
      lease.onGrant = frame => {
        if (done || childExited || cancelled) return;
        child.stdin.write(JSON.stringify(frame) + "\n", error => {
          if (error) cancel("lease_control_unavailable");
          else void lease.pulsePresence();
        });
      };
      child.on("error", () => cancel("helper_process_unavailable"));
      child.on("exit", () => {
        childExited = true;
        lease.clearTimer(exitTimer);
        exitTimer = lease.setTimer(() => settle({ status: null, stdout: "", stderr: "",
          error: new Error("Owned helper streams did not close"), terminationConfirmed: false }), BOUND_CHILD_EXIT_GRACE_MS);
      });
      child.on("close", code => {
        let output = "";
        if (!cancelled) {
          try { output = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
          catch { cancelled = "helper_output_encoding_invalid"; }
        }
        settle({ status: code, stdout: output, stderr: "", terminationConfirmed: true,
          ...(cancelled ? { error: new Error(cancelled), cancelReason: cancelled } : {}) });
      });
      child.stdin.on("error", () => cancel("lease_control_unavailable"));
      child.stdout.on("error", () => cancel("helper_output_unavailable"));
      child.stderr.on("error", () => cancel("helper_output_unavailable"));
      child.stdout.on("data", value => {
        if (done || cancelled) return;
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
        stdoutBytes += bytes.length;
        if (stdoutBytes > BOUND_MAX_OUTPUT_BYTES) cancel("helper_output_limit");
        else chunks.push(bytes);
      });
      child.stderr.on("data", value => {
        stderrBytes += Buffer.byteLength(value);
        if (stderrBytes > BOUND_MAX_OUTPUT_BYTES) cancel("helper_output_limit");
      });
      hardTimer = lease.setTimer(() => cancel("helper_deadline_exceeded"),
        Math.max(0, BOUND_HELPER_MAX_RUN_MS - (lease.now() - startedAt)));
      const envelope = { protocol: "ai-core-native-lease/v1", commandId: work.commandId,
        instruction: context.instruction, workerId, metadata, maxRunMs: BOUND_HELPER_MAX_RUN_MS, lease: lease.grant() };
      child.stdin.write(JSON.stringify(envelope) + "\n", error => {
        if (error) cancel("lease_control_unavailable");
        else {
          lease.presenceEnabled = true;
          void lease.pulsePresence();
        }
      });
    } catch {
      if (child) cancel("helper_process_unavailable");
      else settle({ status: null, stdout: "", stderr: "", error: new Error("Bound helper could not start"), terminationConfirmed: true });
    }
  });
}

/** Only a genuinely attested, precisely bound JSON pause may close a step for auto-resume. */
export function statusForBoundAnswer(work, answer) {
  if (!answer?.ok) return "FAILED";
  const meta = record(work?.metadata) ? work.metadata : {};
  if (answer.details?.verifiedAssistantReply !== true ||
      answer.message !== answer.details?.assistantResponseText ||
      typeof meta.correlationId !== "string") return "COMPLETED";
  // Preserve the exact signed native reply for attestation; only unwrap the
  // single literal-DIL wrapper for parsing. Never trust arbitrary HTML/fences.
  const text = answer.message;
  const wrapped = text.startsWith("<escape>{") && text.endsWith("}</escape>") &&
    text.indexOf("<escape>", 8) === -1 &&
    text.indexOf("</escape>") === text.length - 9;
  const jsonText = wrapped ? text.slice(8, -9) : text;
  let paused;
  try { paused = JSON.parse(jsonText); } catch { return "COMPLETED"; }
  const id = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
  if (record(paused) && paused.kind === "SOP_CHECKPOINT" && paused.status === "PAUSED" &&
      paused.commandId === work.commandId && paused.correlationId === meta.correlationId &&
      [paused.jobId, paused.checkpointId, paused.sopVersion, paused.nextStepId]
        .every(value => typeof value === "string" && id.test(value))) return "FAILED";
  return "COMPLETED";
}

function confirmsBoundResult(value, work, answer) {
  const status = statusForBoundAnswer(work, answer);
  const response = value?.response;
  if (!record(value) || value.commandId !== work.commandId || value.status !== status ||
      !record(response) || !matches(UUID, response.id) || response.commandId !== work.commandId ||
      response.kind !== status || response.message !== answer.message.trim() ||
      !record(response.checkpointJson) || response.checkpointJson.status !== status ||
      response.checkpointJson.clientId !== workerId || !record(response.metadataJson)) return false;
  const codes = new Set(["JOB_COMPLETED", "RESULT_VERIFIED", "DELIVERY_SUBMITTED", "DELIVERY_CONFIRMED",
    "CALLBACK_RECEIVED", "E2E_VERIFIED", "FAILED", "UNKNOWN_UNVERIFIED"]);
  if (!["statusCode", "deliveryCode", "e2eCode"].every(key => codes.has(value[key]) &&
      response.checkpointJson[key] === value[key] && response.metadataJson[key] === value[key])) return false;
  // JSON transport drops undefined members; compare every actually submitted
  // detail, including exact bound text/signature, against the committed row.
  const submitted = JSON.parse(JSON.stringify(answer.details));
  return Object.entries(submitted).every(([key, expected]) => isDeepStrictEqual(response.metadataJson[key], expected));
}

async function deliverBoundAnswer(work, runtime, lease, answer) {
  const http = runtime.request || request;
  for (let attempt = 1; attempt <= 8 && lease.usable(); attempt++) {
    try {
      const committed = await http(runtime, "/ai/agent-runtime/work/" + encodeURIComponent(work.commandId) + "/result", {
        clientId: workerId, claimToken: work.claimToken, status: statusForBoundAnswer(work, answer),
        message: answer.message, details: answer.details,
      });
      if (!confirmsBoundResult(committed, work, answer)) {
        lease.invalidate("result_receipt_mismatch");
        return false;
      }
      // A concurrent renew409 can follow this exact transaction's commit.
      // Only its matching durable response resolves that ambiguity.
      // Durable proof only after exact server receipt verification. No response text or credentials.
      const stageRecord = JSON.stringify({stage: "RESULT_DELIVERED", commandId: work.commandId,
        workerId, responseId: committed.response.id, ...(answer.details?.verified === true && /^[a-f0-9]{32}$/i.test(answer.details?.verifiedRawTargetId ?? "") ? {verifiedRawTargetId: answer.details.verifiedRawTargetId} : {}), at: new Date().toISOString()}) + "\n";
      const auditFd = fs.openSync(path.join(runtime.root, "dell-wake-delivery-evidence.jsonl"), "a", 0o600);
      try { fs.writeSync(auditFd, stageRecord); fs.fsyncSync(auditFd); }
      finally { fs.closeSync(auditFd); }
      fs.appendFileSync(path.join(runtime.root, "gpt02-auto-ack-gate-audit.jsonl"), JSON.stringify({commandId:work.commandId,workerMatch:workerId === DELL_WORKER_ID,status:statusForBoundAnswer(work,answer),verified:answer.details?.verified === true,e2e:committed.e2eCode === "E2E_VERIFIED",delivery:committed.deliveryCode === "DELIVERY_CONFIRMED",reply:answer.details?.verifiedAssistantReply === true,pairing:answer.details?.browserPairingVerified === true,at:new Date().toISOString()}) + "\n");
      lease.stop();
      if (workerId === DELL_WORKER_ID && statusForBoundAnswer(work, answer) === "COMPLETED" &&
          answer.details?.verified === true && committed.e2eCode === "E2E_VERIFIED" &&
          committed.deliveryCode === "DELIVERY_CONFIRMED" &&
          answer.details?.verifiedAssistantReply === true && answer.details?.browserPairingVerified === true) {
        try {
          const watcher = path.join(runtime.root, "gpt02-event-driven-ack-once.cjs");
          const output = fs.openSync(path.join(runtime.root, "gpt02-auto-ack-worker.log"), "a", 0o600);
          try {
            const child = spawn(process.execPath, [watcher, work.commandId],
              { detached: true, stdio: ["ignore", output, output], windowsHide: true });
            fs.appendFileSync(path.join(runtime.root, "gpt02-auto-ack-launch-audit.jsonl"), JSON.stringify({commandId:work.commandId,pid:child.pid || null,spawnError:child.pid ? null : "NO_PID",at:new Date().toISOString()}) + "\n", {encoding:"utf8",mode:0o600});
            child.unref();
          } finally { fs.closeSync(output); }
        } catch (error) {
          fs.appendFileSync(path.join(runtime.root, "gpt02-auto-ack-launch-errors.log"),
            JSON.stringify({ commandId: work.commandId, error: String(error?.message || error), at: new Date().toISOString() }) + "\n");
        }
      }
      return true;
    } catch (error) {
      if ([401, 403, 409].includes(error?.status)) {
        lease.invalidate("result_delivery_unconfirmed");
        break;
      }
      if (attempt < 8 && !await lease.wait(Math.min(attempt * 2500, 15_000))) break;
    }
  }
  lease.stop();
  return false;
}

/** Bound jobs keep the exact claim alive through execution and result delivery. */
export async function executeBoundClaim(work, runtime) {
  let context;
  let answer;
  let lease;
  try {
    const readPairings = runtime.readPairings || (() => JSON.parse(fs.readFileSync(path.join(runtime.root,
      "dell-chatgpt-wake-allowlist.json"), "utf8")));
    try {
      context = resolveWorkBinding(work, readPairings());
      if (!context.wakeBinding) throw new Error("Bound worker requires an explicit binding");
    } catch {
      answer = { ok: false, message: "Bound wake binding mismatch", details: { reason: "binding_mismatch" } };
    }
    lease = await new BoundClaimLease(work, runtime).start();
    if (context && !answer) {
      const run = await runBoundChild(context, work, runtime, lease);
      if (!run.terminationConfirmed) {
        lease.stop();
        return { delivered: false, reconciliationRequired: true, reason: "helper_termination_unconfirmed" };
      }
      answer = executionAnswer(context, run, runtime.root);
      if (run.cancelReason) {
        answer.ok = false;
        answer.message = run.cancelReason;
        answer.details.reason = run.cancelReason;
      }
    if (!answer.ok) {
      const reason = String(answer.details?.reason || 'browser_verification_failed')
        .replace(/[^A-Za-z0-9_:\-]/g, '_').slice(0, 100);
      const diagnostic = { commandId: work.commandId, at: new Date().toISOString(),
        exitCode: Number.isInteger(run.status) ? run.status : null,
        reasonCode: reason, terminationConfirmed: run.terminationConfirmed === true,
        cancelReason: typeof run.cancelReason === 'string' ? run.cancelReason.slice(0, 80) : null };
      fs.appendFileSync(path.join(runtime.root, 'dell-wake-failure-diagnostics.jsonl'),
        JSON.stringify(diagnostic) + String.fromCharCode(10), { encoding: 'utf8', mode: 0o600 });
    }

    }
    const delivered = await deliverBoundAnswer(work, runtime, lease, answer);
    return { answer, delivered, reconciliationRequired: !delivered,
      ...(!delivered ? { reason: lease.failure || "result_delivery_unconfirmed" } : {}) };
  } catch (error) {
    const safeType = /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error?.name || "") ? error.name : "UnknownError";
    fs.appendFileSync(path.join(runtime.root, "dell-wake-bound-exceptions.jsonl"), JSON.stringify({ commandId: work.commandId, at: new Date().toISOString(), errorType: safeType, stage: "executeBoundClaim" }) + "\n", { encoding: "utf8", mode: 0o600 });
    lease?.stop();
    return { delivered: false, reconciliationRequired: true, reason: "bound_claim_unavailable" };
  }
}

export function operationalResumeGate(root, id = workerId, now = Date.now()) {
  if (id !== DELL_WORKER_ID) return { allowed: true, reason: "OTHER_WORKER" };
  const mode = gpt02DevProofMode();
  if (mode === null) return { allowed: false, reason: "DEV_PROOF_MODE_INVALID" };
  if (mode === "passive") {
    const gate = nativeCapturePreclaimGate(root, id);
    return gate.allowed === true && gate.reason === "PASSIVE_SUBMIT_CAPTURE_GATE_CLEAR"
      ? { allowed: true, reason: "DEV_PASSIVE_SUBMIT_ARCHITECTURE_CLEAR" }
      : { allowed: false, reason: "DEV_PASSIVE_SUBMIT_" + String(gate.reason || "GATE_BLOCKED") };
  }
  try {
        if (localCacheReadbackArchitectureVerified(root)) {
      const capture = nativeCapturePreclaimGate(root, id);
      if (capture.allowed === true && (capture.reason === "LOCAL_CACHE_READBACK_GATE_CLEAR" || capture.reason === "LOCAL_CACHE_READBACK_VERIFIED")) {
        return { allowed: true, reason: "DEV_LOCAL_CACHE_READBACK_ARCHITECTURE_CLEAR" };
      }
      return { allowed: false, reason: "DEV_LOCAL_CACHE_READBACK_NOT_CLEAR" };
    }
const file = path.join(root, "gpt02-dev-monitor-latest.json");
    const value = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const checkedAt = Date.parse(value.checkedAt);
    if (value.scope !== "DELL_DEV_LOCAL_ONLY" ||
        !Number.isFinite(checkedAt) || !Number.isFinite(now) ||
        now < checkedAt || now - checkedAt > 300000 ||
        value.operationalResumeAuthorized !== true ||
        value.rateLimitCircuitOpen !== false ||
        value.strictRateAuditBlocked !== false ||
        value.preclaimGateClear !== true) {
      return { allowed: false, reason: "DEV_OPERATIONAL_RESUME_NOT_AUTHORIZED" };
    }
    return { allowed: true, reason: "DEV_OPERATIONAL_RESUME_MONITOR_CLEAR" };
  } catch {
    return { allowed: false, reason: "DEV_OPERATIONAL_RESUME_NOT_AUTHORIZED" };
  }
}
export async function runWorker() {
  const runtime = loadRuntime();
  const reconciliationMarker = path.join(runtime.root, 'dell-wake-reconciliation-required.json');
  const auditLog = path.join(runtime.root, 'dell-wake-reconciliation-audit.jsonl');
  function recordIncident(work, reason) {
    const event = {commandId: work.commandId, workerId, reason,
      recordedAt: new Date().toISOString(), status: "RECONCILIATION_REQUIRED"};
    fs.appendFileSync(auditLog, JSON.stringify(event) + "\n", { encoding: "utf8" });
    if (!fs.existsSync(reconciliationMarker)) {
      fs.writeFileSync(reconciliationMarker, JSON.stringify(event, null, 2) + "\n", {flag: "wx"});
    }
  }
  if (fs.existsSync(reconciliationMarker)) {
    console.error('RECONCILIATION_REQUIRED: executor will not claim work until the incident is reviewed');
    return { stop: true, reason: 'RECONCILIATION_REQUIRED' };
  }
  for (let wakeCycle = 0; wakeCycle < 1; wakeCycle++) {
    try {
      const captureGate = nativeCapturePreclaimGate(runtime.root);
      // Only a supervised, UUID-bound, single-use grant may adjudicate the
      // known legacy 429 quarantine. All other preclaim failures remain hard stops.
      const historicalSupervisedTrial = workerId === DELL_WORKER_ID &&
        process.env.AI_CORE_GPT02_SUPERVISED_ONCE === "1" &&
        captureGate.reason === "LEGACY_429_QUARANTINE_NOT_RELEASED";
      if (!captureGate.allowed && !historicalSupervisedTrial) {
        console.log("DEV_NATIVE_PRECLAIM_BLOCKED " + captureGate.reason);
        return { stop: true, reason: captureGate.reason };
      }
      // Target validation always precedes grant consumption and network claims.
      const targetCommandId = process.env.AI_CORE_GPT02_TARGET_COMMAND_ID?.trim() || "";
      if (workerId === DELL_WORKER_ID &&
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetCommandId)) {
        console.log("DEV_TARGETED_CLAIM_BLOCKED TARGET_COMMAND_ID_REQUIRED");
        return { stop: true, reason: "TARGET_COMMAND_ID_REQUIRED" };
      }
      const resumeGate = operationalResumeGate(runtime.root);
      if (!resumeGate.allowed) {
        const supervised = workerId === DELL_WORKER_ID &&
          process.env.AI_CORE_GPT02_SUPERVISED_ONCE === "1"
          ? supervisedOneShotGate(runtime.root, targetCommandId, Date.now(), true)
          : { allowed: false, reason: resumeGate.reason };
        if (!supervised.allowed) {
          console.log("DEV_OPERATIONAL_RESUME_BLOCKED " + supervised.reason);
          return { stop: true, reason: supervised.reason };
        }
        console.log("DEV_GPT02_SUPERVISED_SINGLE_CLAIM " + supervised.reason);
      }
      await request(runtime, "/ai/agent-runtime/presence/" + encodeURIComponent(workerId) + "/heartbeat",
        { health: "healthy", version: "dell-wake-executor-3" });
      const work = await request(runtime, "/ai/agent-runtime/work/claim", {
        clientId: workerId, leaseSeconds: 300,
        ...(workerId === DELL_WORKER_ID ? { targetCommandId } : {})
      });
      if (!work?.commandId || !work?.claimToken) {
        console.log("ON_DEMAND_NO_WORK");
        return { processed: false };
      }
      if (workerId === DELL_WORKER_ID && work.commandId.toLowerCase() !== targetCommandId.toLowerCase()) {
        console.error("DEV_TARGETED_CLAIM_MISMATCH RECONCILIATION_REQUIRED");
        recordIncident(work, "targeted_claim_returned_wrong_command");
        return { stop: true, reason: "TARGETED_CLAIM_MISMATCH" };
      }
      if (work?.commandId && work?.claimToken) {
        if (record(work.metadata) && Object.hasOwn(work.metadata, "wakeBinding")) {
          const outcome = await executeBoundClaim(work, runtime);
          if (outcome.delivered) console.log("reported command " + work.commandId);
          else {
            console.log("UNDELIVERED " + work.commandId + " reconciliation required");
            // Persist incident independently of process lifetime; never replay uncertain input.
            recordIncident(work, outcome.reason || "result_delivery_unconfirmed");
            return { stop: true, reason: 'RESULT_DELIVERY_UNCONFIRMED' };
          }
        } else {
          let answer;
          try { answer = execute(work, runtime); }
          catch (error) { answer = { ok: false, message: "Worker execution failed", details: { errorType: error?.name || "Error" } }; }
          let delivered = false;
          for (let attempt = 1; attempt <= 8; attempt++) {
            try {
              await request(runtime, "/ai/agent-runtime/work/" + encodeURIComponent(work.commandId) + "/result", {
                clientId: workerId,
                claimToken: work.claimToken,
                status: answer.ok ? "COMPLETED" : "FAILED",
                message: answer.message,
                details: answer.details,
              });
              delivered = true;
              break;
            } catch (error) {
              console.log("result delivery attempt " + attempt + " failed: " + (error?.name || "Error"));
              if (attempt < 8) await new Promise(resolve => setTimeout(resolve, Math.min(attempt * 2500, 15_000)));
            }
          }
          if (!delivered) {
  console.log("UNDELIVERED " + work.commandId + " reconciliation required");
  recordIncident(work, "generic_result_delivery_unconfirmed");
  return { stop: true, reason: 'RESULT_DELIVERY_UNCONFIRMED' };
}
          else console.log("reported command " + work.commandId);
        }
      }
      return { processed: true };
    } catch (error) {
      console.log("worker cycle error " + (error?.name || "Error") + " " + String(error?.message || "").slice(0, 100));
      return { stop: true, reason: "WORKER_CYCLE_ERROR" };
    }
    /* One-shot mode: no periodic 5-second polling. */
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runWorker();





