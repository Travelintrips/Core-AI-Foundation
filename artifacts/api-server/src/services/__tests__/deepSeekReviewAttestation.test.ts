import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEEPSEEK_REVIEW_ATTESTATION_KEY_ID, DEEPSEEK_REVIEW_WORKER_ID, DEEPSEEK_PCHP_WORKER_ID, DEEPSEEK_PCHP_ATTESTATION_KEY_ID, isDeepSeekReviewBinding, verifyDeepSeekReviewAttestation } from "../deepSeekReviewAttestation.js";

const commandId = "11111111-1111-4111-8111-111111111111";
const taskId = "22222222-2222-4222-8222-222222222222";
const externalCommandId = `deepseek-review:${taskId}:1`;
const sourceSha = "a".repeat(40);
const promptSha256 = "b".repeat(64);
const message = "decision=PASS\nfindings=NONE";
const responseSha256 = createHash("sha256").update(message, "utf8").digest("hex");
const promptMarker = "CST_DEEPSEEK_REVIEW_1234567890ABCDEF";
const keyPair = generateKeyPairSync("ed25519");
const publicKeyDerBase64 = keyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const commandMetadata = {
  assignedClientId: DEEPSEEK_REVIEW_WORKER_ID,
  capability: "deepseek:review",
  devOnly: true,
  reviewType: "ADVISORY_READ_ONLY",
  browserProfile: "deepseek-dev",
  noTools: true,
  noApi: true,
  headSha: sourceSha,
  expectedPromptSha256: promptSha256,
  promptMarker,
};
const receivedAt = "2026-12-31T03:00:00.000Z";
const conversationUrl = "https://chat.deepseek.com/a/chat/review-session";
const attestation = {
  keyId: DEEPSEEK_REVIEW_ATTESTATION_KEY_ID,
  workerId: DEEPSEEK_REVIEW_WORKER_ID,
  browserProfile: "deepseek-dev",
  algorithm: "Ed25519",
  commandId,
  taskId,
  externalCommandId,
  sourceSha,
  promptSha256,
  responseSha256,
  reviewDecision: "PASS",
  conversationUrl,
  receivedAt,
};
const payload = [
  "CST_DEEPSEEK_REVIEW_ATTESTATION_V2",
  "keyId=" + attestation.keyId,
  "workerId=" + attestation.workerId,
  "browserProfile=" + attestation.browserProfile,
  "commandId=" + attestation.commandId.toLowerCase(),
  "taskId=" + attestation.taskId.toLowerCase(),
  "externalCommandId=" + attestation.externalCommandId,
  "sourceSha=" + attestation.sourceSha.toLowerCase(),
  "promptSha256=" + attestation.promptSha256.toLowerCase(),
  "responseSha256=" + attestation.responseSha256.toLowerCase(),
  "reviewDecision=" + attestation.reviewDecision,
  "conversationUrl=" + attestation.conversationUrl,
  "receivedAt=" + attestation.receivedAt,
].join("\n");
const signedAttestation = {
  ...attestation,
  signature: sign(null, Buffer.from(payload, "utf8"), keyPair.privateKey).toString("base64url"),
};
const responseDetails = {
  reviewerAttestation: signedAttestation,
  workerId: DEEPSEEK_REVIEW_WORKER_ID,
  capability: "deepseek:review",
  reviewType: "ADVISORY_READ_ONLY",
  browserProfile: "deepseek-dev",
  apiUsed: false,
  searchUsed: false,
  browserObservedSubmission: true,
  browserObservedAssistantReply: true,
  reviewDecision: "PASS",
  sourceSha,
  promptSha256,
  responseSha256,
  promptMarker,
  conversationUrl,
};

function verify(overrides: Record<string, unknown> = {}) {
  return verifyDeepSeekReviewAttestation({
    attestation: signedAttestation,
    commandId,
    taskId,
    externalCommandId,
    message,
    commandMetadata,
    responseDetails,
    publicKeyDerBase64,
    ...overrides,
  });
}

describe("DeepSeek Chat signed review attestation", () => {
  it("verifies a valid Ed25519 receipt bound to command, task, source, prompt, and response", () => {
    expect(verify()).toBe(true);
  });

  it("rejects profile substitution and legacy unbound signatures", () => {
    const alternate = "deepseek-vps-dev";
    expect(verify({
      attestation: { ...signedAttestation, browserProfile: alternate },
      commandMetadata: { ...commandMetadata, browserProfile: alternate },
      responseDetails: { ...responseDetails, browserProfile: alternate },
    })).toBe(false);
    const legacyPayload = payload.replace("ATTESTATION_V2", "ATTESTATION_V1").replace("browserProfile=deepseek-dev\n", "");
    const legacy = { ...signedAttestation, signature: sign(null, Buffer.from(legacyPayload), keyPair.privateKey).toString("base64url") };
    expect(verify({ attestation: legacy })).toBe(false);
  });

  it("rejects changed response text, source SHA, prompt hash, and command identity", () => {
    expect(verify({ message: message + " changed" })).toBe(false);
    expect(verify({ commandId: "33333333-3333-4333-8333-333333333333" })).toBe(false);
    expect(verify({ externalCommandId: `deepseek-review:${taskId}:2` })).toBe(false);
    expect(verify({ commandMetadata: { ...commandMetadata, headSha: "c".repeat(40) } })).toBe(false);
    expect(verify({ commandMetadata: { ...commandMetadata, expectedPromptSha256: "d".repeat(64) } })).toBe(false);
  });

  it("rejects unverified browser/API provenance, a non-DeepSeek URL, and invalid signatures", () => {
    expect(verify({ responseDetails: { ...responseDetails, apiUsed: true } })).toBe(false);
    expect(verify({ responseDetails: { ...responseDetails, browserObservedAssistantReply: false } })).toBe(false);
    const invalidUrl = { ...signedAttestation, conversationUrl: "https://example.com/a/chat/review" };
    expect(verify({ attestation: invalidUrl })).toBe(false);
    expect(verify({ attestation: { ...signedAttestation, signature: "A".repeat(88) } })).toBe(false);
  });
});

describe("PCHP scoped standby reviewer", () => {
  it("binds the PCHP public identity only to the existing VPS DeepSeek profile", () => {
    expect(isDeepSeekReviewBinding(DEEPSEEK_PCHP_WORKER_ID, "deepseek-vps-dev")).toBe(true);
    expect(isDeepSeekReviewBinding(DEEPSEEK_PCHP_WORKER_ID, "deepseek-dev")).toBe(false);
    expect(isDeepSeekReviewBinding("openclaw-vps-main", "deepseek-vps-dev")).toBe(false);
    expect(isDeepSeekReviewBinding(DEEPSEEK_REVIEW_WORKER_ID, "deepseek-dev")).toBe(true);
    expect(isDeepSeekReviewBinding(DEEPSEEK_REVIEW_WORKER_ID, "deepseek-vps-dev")).toBe(true);
  });
  it("accepts a correct PCHP test signature but rejects cross-worker/profile and wrong public key", () => {
    const pchpKeys = generateKeyPairSync("ed25519");
    const pchpPublic = pchpKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const pchpPayload = payload.replace("keyId=" + DEEPSEEK_REVIEW_ATTESTATION_KEY_ID, "keyId=" + DEEPSEEK_PCHP_ATTESTATION_KEY_ID)
      .replace("workerId=" + DEEPSEEK_REVIEW_WORKER_ID, "workerId=" + DEEPSEEK_PCHP_WORKER_ID)
      .replace("browserProfile=deepseek-dev", "browserProfile=deepseek-vps-dev");
    const pchpAttestation = { ...attestation, keyId: DEEPSEEK_PCHP_ATTESTATION_KEY_ID, workerId: DEEPSEEK_PCHP_WORKER_ID, browserProfile: "deepseek-vps-dev",
      signature: sign(null, Buffer.from(pchpPayload), pchpKeys.privateKey).toString("base64url") };
    const metadata = { ...commandMetadata, assignedClientId: DEEPSEEK_PCHP_WORKER_ID, browserProfile: "deepseek-vps-dev" };
    const details = { ...responseDetails, workerId: DEEPSEEK_PCHP_WORKER_ID, browserProfile: "deepseek-vps-dev" };
    expect(verify({ attestation: pchpAttestation, commandMetadata: metadata, responseDetails: details, publicKeyDerBase64: pchpPublic })).toBe(true);
    expect(verify({ attestation: pchpAttestation, commandMetadata: metadata, responseDetails: details })).toBe(false);
    expect(verify({ attestation: pchpAttestation, commandMetadata: commandMetadata, responseDetails: details, publicKeyDerBase64: pchpPublic })).toBe(false);
    expect(verify({ attestation: pchpAttestation, commandMetadata: { ...metadata, browserProfile: "deepseek-dev" }, responseDetails: { ...details, browserProfile: "deepseek-dev" }, publicKeyDerBase64: pchpPublic })).toBe(false);
  });
});
