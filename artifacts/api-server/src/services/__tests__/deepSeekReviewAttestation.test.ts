import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deepSeekReviewAttestationPayload, verifyDeepSeekReviewAttestation } from "../deepSeekReviewAttestation.js";

const commandId = "720e4de2-88c0-4b47-b0df-c4be315287c9";
const taskId = "64a66418-4300-4387-8845-341494cc365d";
const sourceSha = "3ac84b190964935f3a284c2d75f6beb863e823e6";
const message = "decision=REVISE\n\nOne bounded advisory finding for test coverage.";
const responseSha256 = createHash("sha256").update(message).digest("hex");
const context = {
  commandId, taskId, externalCommandId: "deepseek-review:" + taskId + ":1", sourceSha,
  promptSha256: "a".repeat(64), responseSha256, reviewDecision: "REVISE",
  conversationUrl: "https://chat.deepseek.com/a/chat/s/test-conversation",
  receivedAt: "2026-12-31T03:30:00.000Z",
};
const metadata = {
  assignedClientId: "openclaw-pc-worker-dev", capability: "deepseek:review",
  devOnly: true, reviewType: "ADVISORY_READ_ONLY", browserProfile: "deepseek-dev",
  noTools: true, noApi: true, sourceSha, taskId,
};
const detailsBase = {
  workerId: "openclaw-pc-worker-dev", reviewer: "DeepSeek Chat", apiUsed: false,
  browserObservedSubmission: true, browserObservedAssistantReply: true,
  promptSha256: context.promptSha256, responseSha256, reviewDecision: "REVISE",
  conversationUrl: context.conversationUrl, receivedAt: context.receivedAt,
};
function signedDetails() {
  const pair = generateKeyPairSync("ed25519");
  const publicKeyDer = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const signature = sign(null, Buffer.from(deepSeekReviewAttestationPayload(context)), pair.privateKey).toString("base64url");
  vi.stubEnv("AI_CORE_DEV_DEEPSEEK_REVIEW_PUBLIC_KEY_DER_B64", publicKeyDer);
  return {
    pair,
    command: { id: commandId, task_id: taskId, external_command_id: context.externalCommandId, metadata_json: metadata },
    details: {
      ...detailsBase,
      reviewerAttestation: {
        keyId: "openclaw-pc-worker-dev-ed25519-v1", workerId: "openclaw-pc-worker-dev",
        algorithm: "Ed25519", ...context, signature,
      },
    },
  };
}
afterEach(() => vi.unstubAllEnvs());

describe("DeepSeek reviewer Ed25519 receipt", () => {
  it("verifies a command, task, source SHA, prompt and response bound signature", () => {
    const fixture = signedDetails();
    expect(verifyDeepSeekReviewAttestation({ ...fixture, message })).toMatchObject({ verified: true, reason: "VERIFIED" });
  });
  it("rejects an altered response even when worker metadata claims the original hash", () => {
    const fixture = signedDetails();
    expect(verifyDeepSeekReviewAttestation({ ...fixture, message: message + " tampered" })).toMatchObject({ verified: false });
  });
  it("rejects a signature replayed against another command", () => {
    const fixture = signedDetails();
    expect(verifyDeepSeekReviewAttestation({
      ...fixture, command: { ...fixture.command, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, message,
    })).toMatchObject({ verified: false, reason: "ATTESTATION_BINDING_MISMATCH" });
  });
  it("rejects a worker-supplied attestation when the public key is not configured", () => {
    const fixture = signedDetails();
    vi.stubEnv("AI_CORE_DEV_DEEPSEEK_REVIEW_PUBLIC_KEY_DER_B64", "");
    expect(verifyDeepSeekReviewAttestation({ ...fixture, message })).toMatchObject({ verified: false, reason: "REVIEWER_PUBLIC_KEY_NOT_CONFIGURED" });
  });
});
