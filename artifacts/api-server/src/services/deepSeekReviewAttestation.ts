import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";

const KEY_ID = "openclaw-pc-worker-dev-ed25519-v1";
const WORKER_ID = "openclaw-pc-worker-dev";
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
const SHA40 = /^[a-f0-9]{40}$/;

export type DeepSeekReviewAttestationContext = {
  commandId: string;
  taskId: string;
  externalCommandId: string;
  sourceSha: string;
  promptSha256: string;
  responseSha256: string;
  reviewDecision: string;
  conversationUrl: string;
  receivedAt: string;
};

export function deepSeekReviewAttestationPayload(input: DeepSeekReviewAttestationContext): string {
  return [
    "CST_DEEPSEEK_REVIEW_ATTESTATION_V1",
    "keyId=" + KEY_ID,
    "workerId=" + WORKER_ID,
    "commandId=" + input.commandId.toLowerCase(),
    "taskId=" + input.taskId.toLowerCase(),
    "externalCommandId=" + input.externalCommandId,
    "sourceSha=" + input.sourceSha.toLowerCase(),
    "promptSha256=" + input.promptSha256.toLowerCase(),
    "responseSha256=" + input.responseSha256.toLowerCase(),
    "reviewDecision=" + input.reviewDecision,
    "conversationUrl=" + input.conversationUrl,
    "receivedAt=" + input.receivedAt,
  ].join("\n");
}

export function verifyDeepSeekReviewAttestation(input: {
  command: Record<string, unknown>;
  details: Record<string, unknown>;
  message: string;
}): { verified: boolean; reason: string; context?: DeepSeekReviewAttestationContext } {
  try {
    const metadata = input.command["metadata_json"];
    const details = input.details;
    const attestation = details["reviewerAttestation"];
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
        !attestation || typeof attestation !== "object" || Array.isArray(attestation)) {
      return { verified: false, reason: "ATTESTATION_OR_COMMAND_METADATA_MISSING" };
    }
    const meta = metadata as Record<string, unknown>;
    const att = attestation as Record<string, unknown>;
    const commandId = String(input.command["id"] ?? "");
    const taskId = String(input.command["task_id"] ?? "");
    const externalCommandId = String(input.command["external_command_id"] ?? "");
    const sourceSha = String(meta["sourceSha"] ?? "");
    const promptSha256 = String(details["promptSha256"] ?? "");
    const responseSha256 = String(details["responseSha256"] ?? "");
    const reviewDecision = String(details["reviewDecision"] ?? "");
    const conversationUrl = String(details["conversationUrl"] ?? "");
    const receivedAt = String(details["receivedAt"] ?? "");
    const context = { commandId, taskId, externalCommandId, sourceSha, promptSha256, responseSha256,
      reviewDecision, conversationUrl, receivedAt };
    if (meta["assignedClientId"] !== WORKER_ID || meta["capability"] !== "deepseek:review" ||
        meta["reviewType"] !== "ADVISORY_READ_ONLY" || meta["browserProfile"] !== "deepseek-dev" ||
        meta["devOnly"] !== true || meta["noApi"] !== true || meta["noTools"] !== true ||
        att["keyId"] !== KEY_ID || att["workerId"] !== WORKER_ID ||
        att["algorithm"] !== "Ed25519" || att["commandId"] !== commandId ||
        att["taskId"] !== taskId || att["externalCommandId"] !== externalCommandId ||
        att["sourceSha"] !== sourceSha || att["promptSha256"] !== promptSha256 ||
        att["responseSha256"] !== responseSha256 || att["reviewDecision"] !== reviewDecision ||
        att["conversationUrl"] !== conversationUrl || att["receivedAt"] !== receivedAt) {
      return { verified: false, reason: "ATTESTATION_BINDING_MISMATCH" };
    }
    if (!UUID.test(commandId) || !UUID.test(taskId) ||
        externalCommandId !== "deepseek-review:" + taskId + ":1" ||
        !SHA40.test(sourceSha) || !SHA256.test(promptSha256) || !SHA256.test(responseSha256) ||
        createHash("sha256").update(input.message, "utf8").digest("hex") !== responseSha256 ||
        !["PASS", "REVISE", "BLOCKED"].includes(reviewDecision) ||
        !conversationUrl.startsWith("https://chat.deepseek.com/a/chat/") ||
        !Number.isFinite(Date.parse(receivedAt)) ||
        details["browserObservedSubmission"] !== true ||
        details["browserObservedAssistantReply"] !== true ||
        details["apiUsed"] !== false ||
        details["reviewer"] !== "DeepSeek Chat" ||
        details["workerId"] !== WORKER_ID) {
      return { verified: false, reason: "ATTESTATION_CONTEXT_INVALID" };
    }
    const publicKeyDer = process.env["AI_CORE_DEV_DEEPSEEK_REVIEW_PUBLIC_KEY_DER_B64"];
    if (!publicKeyDer) return { verified: false, reason: "REVIEWER_PUBLIC_KEY_NOT_CONFIGURED" };
    const signature = typeof att["signature"] === "string" ? att["signature"] : "";
    if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return { verified: false, reason: "ATTESTATION_SIGNATURE_FORMAT_INVALID" };
    const key = createPublicKey({ key: Buffer.from(publicKeyDer, "base64"), format: "der", type: "spki" });
    const valid = verifySignature(null, Buffer.from(deepSeekReviewAttestationPayload(context), "utf8"),
      key, Buffer.from(signature, "base64url"));
    return valid ? { verified: true, reason: "VERIFIED", context } : { verified: false, reason: "SIGNATURE_INVALID" };
  } catch {
    return { verified: false, reason: "ATTESTATION_VERIFICATION_ERROR" };
  }
}
