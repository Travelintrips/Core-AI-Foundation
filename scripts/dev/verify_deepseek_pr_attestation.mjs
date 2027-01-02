import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";

export const DEEPSEEK_REVIEW_KEY_ID = "openclaw-pc-worker-dev-ed25519-v1";
export const DEEPSEEK_REVIEW_WORKER_ID = "openclaw-pc-worker-dev";
export const DEEPSEEK_REVIEW_PUBLIC_KEY_DER_B64 = "MCowBQYDK2VwAyEAqZjZzfRIJ+UWs1NicNBs2Fcxo21Ixw4mG82sqdoJXfk=";
export const DEEPSEEK_REVIEW_PUBLIC_KEY_SHA256 = "cc4e442c6fdf880b0eeacc8bf252833cbcb339f31ac664f9c960f0d67ae3058d";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SHA40 = /^[a-f0-9]{40}$/i;
const HEX64 = /^[a-f0-9]{64}$/i;
const URL_RE = /^https:\/\/chat\.deepseek\.com\/a\/chat\/(?:s\/)?[A-Za-z0-9-]{1,64}$/;
const REQUIRED_ATTESTATION_KEYS = [
  "algorithm", "commandId", "conversationUrl", "externalCommandId", "keyId",
  "promptSha256", "receivedAt", "responseSha256", "reviewDecision", "signature",
  "sourceSha", "taskId", "workerId",
].sort();

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function buildDeepSeekAttestationPayload(a) {
  return [
    "CST_DEEPSEEK_REVIEW_ATTESTATION_V1",
    "keyId=" + a.keyId,
    "workerId=" + a.workerId,
    "commandId=" + a.commandId.toLowerCase(),
    "taskId=" + a.taskId.toLowerCase(),
    "externalCommandId=" + a.externalCommandId,
    "sourceSha=" + a.sourceSha.toLowerCase(),
    "promptSha256=" + a.promptSha256.toLowerCase(),
    "responseSha256=" + a.responseSha256.toLowerCase(),
    "reviewDecision=" + a.reviewDecision,
    "conversationUrl=" + a.conversationUrl,
    "receivedAt=" + a.receivedAt,
  ].join("\n");
}

function validPath(path) {
  return typeof path === "string" && path.length > 0 && path.length <= 512 &&
    !path.startsWith("/") && !path.includes("\\") && !path.includes("\0") &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}

export function verifyDeepSeekChatPacket(packet, expectedSha, expectedPaths, publicKeyDerB64 = DEEPSEEK_REVIEW_PUBLIC_KEY_DER_B64) {
  if (!packet || typeof packet !== "object" || Array.isArray(packet) ||
      Object.keys(packet).sort().join(",") !== "evidenceType,reviews" ||
      packet.evidenceType !== "DEEPSEEK_CHAT_ED25519_SOURCE_ONLY_V1" ||
      !Array.isArray(packet.reviews) || packet.reviews.length < 1 || packet.reviews.length > 32) {
    throw new Error("DEEPSEEK_RECEIPT_SCHEMA_INVALID");
  }
  if (!SHA40.test(expectedSha)) throw new Error("PR_HEAD_SHA_INVALID");
  if (!Array.isArray(expectedPaths) || expectedPaths.length < 1 ||
      expectedPaths.length > 500 || expectedPaths.some(path => !validPath(path)) ||
      new Set(expectedPaths).size !== expectedPaths.length) {
    throw new Error("PR_CHANGED_PATHS_INVALID");
  }

  const publicDer = Buffer.from(publicKeyDerB64, "base64");
  const publicDerSha = createHash("sha256").update(publicDer).digest("hex");
  if (publicDerSha !== DEEPSEEK_REVIEW_PUBLIC_KEY_SHA256 && publicKeyDerB64 === DEEPSEEK_REVIEW_PUBLIC_KEY_DER_B64) {
    throw new Error("DEEPSEEK_TRUSTED_KEY_FINGERPRINT_MISMATCH");
  }
  let publicKey;
  try {
    publicKey = createPublicKey({ key: publicDer, format: "der", type: "spki" });
  } catch {
    throw new Error("DEEPSEEK_TRUSTED_KEY_INVALID");
  }
  if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("DEEPSEEK_TRUSTED_KEY_TYPE_INVALID");

  const covered = new Set();
  const commandIds = new Set();
  for (const item of packet.reviews) {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        Object.keys(item).sort().join(",") !== "attestation,prompt,response" ||
        typeof item.prompt !== "string" || item.prompt.length < 30 || item.prompt.length > 20_000 ||
        typeof item.response !== "string" || item.response.length < 30 || item.response.length > 16_000) {
      throw new Error("DEEPSEEK_REVIEW_CHUNK_SCHEMA_INVALID");
    }
    const a = item.attestation;
    if (!a || typeof a !== "object" || Array.isArray(a) ||
        Object.keys(a).sort().join(",") !== REQUIRED_ATTESTATION_KEYS.join(",") ||
        a.keyId !== DEEPSEEK_REVIEW_KEY_ID ||
        a.workerId !== DEEPSEEK_REVIEW_WORKER_ID ||
        a.algorithm !== "Ed25519" ||
        !UUID.test(a.commandId || "") || !UUID.test(a.taskId || "") ||
        !new RegExp("^deepseek-review:" + a.taskId + ":[1-9][0-9]{0,6}$", "i").test(a.externalCommandId || "") ||
        !SHA40.test(a.sourceSha || "") || a.sourceSha.toLowerCase() !== expectedSha.toLowerCase() ||
        !HEX64.test(a.promptSha256 || "") || !HEX64.test(a.responseSha256 || "") ||
        !URL_RE.test(a.conversationUrl || "") ||
        !Number.isFinite(Date.parse(a.receivedAt || "")) ||
        !["PASS", "REVISE", "RETEST", "BLOCKED", "CONTINUE"].includes(a.reviewDecision)) {
      throw new Error("DEEPSEEK_ATTESTATION_FIELDS_INVALID");
    }
    if (commandIds.has(a.commandId.toLowerCase())) throw new Error("DEEPSEEK_DUPLICATE_COMMAND_ATTESTATION");
    commandIds.add(a.commandId.toLowerCase());
    if (sha256(item.prompt) !== a.promptSha256.toLowerCase() ||
        sha256(item.response) !== a.responseSha256.toLowerCase()) {
      throw new Error("DEEPSEEK_REVIEW_CONTENT_HASH_MISMATCH");
    }
    const scopeMatch = item.prompt.match(/(?:^|\n)CST_DEEPSEEK_PR_REVIEW_SCOPE_V1\n([^\r\n]+)(?:\n|$)/);
    if (!scopeMatch) throw new Error("DEEPSEEK_REVIEW_SCOPE_MISSING");
    let scope;
    try { scope = JSON.parse(scopeMatch[1]); } catch { throw new Error("DEEPSEEK_REVIEW_SCOPE_INVALID"); }
    if (!scope || typeof scope !== "object" || Array.isArray(scope) ||
        Object.keys(scope).sort().join(",") !== "reviewedPaths,sourceSha" ||
        scope.sourceSha !== expectedSha ||
        !Array.isArray(scope.reviewedPaths) || scope.reviewedPaths.length < 1 ||
        scope.reviewedPaths.some(path => !validPath(path)) ||
        new Set(scope.reviewedPaths).size !== scope.reviewedPaths.length) {
      throw new Error("DEEPSEEK_REVIEW_SCOPE_INVALID");
    }
    for (const path of scope.reviewedPaths) {
      if (covered.has(path)) throw new Error("DEEPSEEK_REVIEW_PATH_DUPLICATED");
      covered.add(path);
    }
    const firstLine = item.response.split(/\r?\n/).map(line => line.trim()).find(Boolean) || "";
    const parsedDecision = /^\*{0,2}decision\s*[=:]\s*(PASS|REVISE|RETEST|BLOCKED|CONTINUE)\*{0,2}[.!]?\s*$/i.exec(firstLine)?.[1]?.toUpperCase();
    if (!parsedDecision || parsedDecision !== a.reviewDecision) throw new Error("DEEPSEEK_REVIEW_DECISION_MISMATCH");

    let signature;
    try { signature = Buffer.from(a.signature, "base64url"); } catch { throw new Error("DEEPSEEK_SIGNATURE_ENCODING_INVALID"); }
    if (signature.length !== 64 ||
        !verifySignature(null, Buffer.from(buildDeepSeekAttestationPayload(a), "utf8"), publicKey, signature)) {
      throw new Error("DEEPSEEK_SIGNATURE_INVALID");
    }
  }

  if (covered.size !== expectedPaths.length ||
      expectedPaths.some(path => !covered.has(path))) {
    throw new Error("DEEPSEEK_REVIEW_PATH_COVERAGE_MISMATCH");
  }
  if (packet.reviews.some(item => item.attestation.reviewDecision !== "PASS")) {
    throw new Error("DEEPSEEK_REVIEW_NOT_PASS");
  }
  return {
    decision: "PASS_DEEPSEEK_CHAT_ED25519_SOURCE_ONLY",
    reviewer: "DeepSeek Chat",
    workerId: DEEPSEEK_REVIEW_WORKER_ID,
    reviewedPathCount: covered.size,
    attestationCount: packet.reviews.length,
    reviewerProvenanceVerified: true,
    reviewerSignatureVerified: true,
    reviewerKeyFingerprint: publicDerSha,
  };
}

if (import.meta.url === "file://" + process.argv[1]?.replace(/\\/g, "/")) {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  try {
    const data = JSON.parse(input);
    const result = verifyDeepSeekChatPacket(data.packet, data.headSha, data.files);
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch (error) {
    process.stderr.write(String(error?.message || error).slice(0, 200) + "\n");
    process.exitCode = 2;
  }
}
