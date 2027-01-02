import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import {
  buildDeepSeekAttestationPayload,
  verifyDeepSeekChatPacket,
} from "./verify_deepseek_pr_attestation.mjs";

const SHA = "a".repeat(40);
const FILES = ["artifacts/api-server/src/routes/agent-runtime.ts", "artifacts/api-server/src/routes/__tests__/agent-runtime.test.ts"];
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicDerB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");

function makeChunk(paths = FILES, overrides = {}) {
  const taskId = "11111111-2222-4333-8444-555555555555";
  const commandId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const scope = { sourceSha: SHA, reviewedPaths: paths };
  const prompt = "Read-only review for exact PR source.\nCST_DEEPSEEK_PR_REVIEW_SCOPE_V1\n" +
    JSON.stringify(scope) + "\nReview each path and report findings.";
  const response = "DECISION: PASS\nNo blocking findings in the reviewed source.";
  const a = {
    keyId: "openclaw-pc-worker-dev-ed25519-v1",
    workerId: "openclaw-pc-worker-dev",
    algorithm: "Ed25519",
    commandId,
    taskId,
    externalCommandId: "deepseek-review:" + taskId + ":1",
    sourceSha: SHA,
    promptSha256: createHash("sha256").update(prompt).digest("hex"),
    responseSha256: createHash("sha256").update(response).digest("hex"),
    reviewDecision: "PASS",
    conversationUrl: "https://chat.deepseek.com/a/chat/s/12345678-1234-4234-8234-123456789abc",
    receivedAt: "2026-12-31T03:00:00.000Z",
    ...overrides,
  };
  a.signature = sign(null, Buffer.from(buildDeepSeekAttestationPayload(a)), privateKey).toString("base64url");
  return { attestation: a, prompt, response };
}

function packet(chunks) {
  return { evidenceType: "DEEPSEEK_CHAT_ED25519_SOURCE_ONLY_V1", reviews: chunks };
}

test("accepts cryptographically valid signed DeepSeek coverage of exact current PR paths", () => {
  const result = verifyDeepSeekChatPacket(packet([makeChunk()]), SHA, FILES, publicDerB64);
  assert.equal(result.decision, "PASS_DEEPSEEK_CHAT_ED25519_SOURCE_ONLY");
  assert.equal(result.reviewerSignatureVerified, true);
  assert.equal(result.reviewedPathCount, FILES.length);
});

test("rejects a changed response after signing", () => {
  const chunk = makeChunk();
  chunk.response += " edited";
  assert.throws(() => verifyDeepSeekChatPacket(packet([chunk]), SHA, FILES, publicDerB64), /CONTENT_HASH_MISMATCH/);
});

test("rejects an attestation signed by a different key", () => {
  const chunk = makeChunk();
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  assert.throws(() => verifyDeepSeekChatPacket(packet([chunk]), SHA, FILES, other), /SIGNATURE_INVALID/);
});

test("rejects a stale source SHA", () => {
  const chunk = makeChunk();
  assert.throws(() => verifyDeepSeekChatPacket(packet([chunk]), "b".repeat(40), FILES, publicDerB64), /FIELDS_INVALID/);
});

test("rejects incomplete changed-file coverage", () => {
  const chunk = makeChunk([FILES[0]]);
  assert.throws(() => verifyDeepSeekChatPacket(packet([chunk]), SHA, FILES, publicDerB64), /COVERAGE_MISMATCH/);
});

test("rejects duplicate file coverage across signed review chunks", () => {
  const a = makeChunk([FILES[0]]);
  const b = makeChunk([FILES[0], FILES[1]], { commandId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff", externalCommandId: "deepseek-review:11111111-2222-4333-8444-555555555555:2" });
  b.attestation.signature = sign(null, Buffer.from(buildDeepSeekAttestationPayload(b.attestation)), privateKey).toString("base64url");
  assert.throws(() => verifyDeepSeekChatPacket(packet([a, b]), SHA, FILES, publicDerB64), /PATH_DUPLICATED/);
});

test("rejects non-PASS reviewer decisions even when signed", () => {
  const chunk = makeChunk();
  chunk.response = "DECISION: REVISE\nFix required.";
  chunk.attestation.responseSha256 = createHash("sha256").update(chunk.response).digest("hex");
  chunk.attestation.reviewDecision = "REVISE";
  chunk.attestation.signature = sign(null, Buffer.from(buildDeepSeekAttestationPayload(chunk.attestation)), privateKey).toString("base64url");
  assert.throws(() => verifyDeepSeekChatPacket(packet([chunk]), SHA, FILES, publicDerB64), /NOT_PASS/);
});
