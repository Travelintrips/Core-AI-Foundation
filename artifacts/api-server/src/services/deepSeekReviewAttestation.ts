import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";

export const DEEPSEEK_REVIEW_ATTESTATION_KEY_ID = "openclaw-pc-worker-dev-ed25519-v1";
export const DEEPSEEK_REVIEW_WORKER_ID = "openclaw-pc-worker-dev";
const DEEPSEEK_REVIEW_PUBLIC_KEY_DER_B64 = "MCowBQYDK2VwAyEAqZjZzfRIJ+UWs1NicNBs2Fcxo21Ixw4mG82sqdoJXfk=";
export const DEEPSEEK_PCHP_WORKER_ID = "openclaw-pchp-dev";
export const DEEPSEEK_PCHP_ATTESTATION_KEY_ID = "openclaw-pchp-dev-ed25519-v1";
const DEEPSEEK_PCHP_PUBLIC_KEY_DER_B64 = "MCowBQYDK2VwAyEAcTc6Q+E6r4Y1hTU3le/iyEUEOgsQUOrcuKCx68zPFjA=";

export function isDeepSeekReviewWorkerId(value: unknown): value is string {
  return value === DEEPSEEK_REVIEW_WORKER_ID || value === DEEPSEEK_PCHP_WORKER_ID;
}

export function isDeepSeekReviewBinding(workerId: unknown, profile: unknown): boolean {
  return (workerId === DEEPSEEK_REVIEW_WORKER_ID && (profile === "deepseek-dev" || profile === "deepseek-vps-dev")) ||
    (workerId === DEEPSEEK_PCHP_WORKER_ID && profile === "deepseek-vps-dev");
}

export function configuredDeepSeekOneShotWorkerId(): string | null {
  const configured = process.env["AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID"]?.trim();
  if (!configured) return DEEPSEEK_REVIEW_WORKER_ID;
  return isDeepSeekReviewWorkerId(configured) ? configured : null;
}

const SHA256 = /^[a-f0-9]{64}$/i;
const SHA40 = /^[a-f0-9]{40}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export interface DeepSeekReviewAttestation {
  keyId: string;
  workerId: string;
  browserProfile: string;
  algorithm: string;
  commandId: string;
  taskId: string;
  externalCommandId: string;
  sourceSha: string;
  promptSha256: string;
  responseSha256: string;
  reviewDecision: "PASS" | "REVISE";
  conversationUrl: string;
  receivedAt: string;
  signature: string;
}

export function verifyDeepSeekReviewAttestation(input: {
  attestation: unknown;
  commandId: string;
  taskId: string | null;
  externalCommandId: string | null;
  message: string;
  commandMetadata: Record<string, unknown>;
  responseDetails: Record<string, unknown>;
  publicKeyDerBase64?: string;
}): boolean {
  try {
    if (!isRecord(input.attestation)) return false;
    const attestation = input.attestation as unknown as DeepSeekReviewAttestation;
    const metadata = input.commandMetadata;
    const details = input.responseDetails;
    const sourceSha = String(metadata["sourceSha"] || metadata["headSha"] || "").toLowerCase();
    const expectedPromptSha = String(metadata["expectedPromptSha256"] || "").toLowerCase();
    const expectedMarker = metadata["promptMarker"];
    const browserProfile = metadata["browserProfile"];
    const assignedWorker = metadata["assignedClientId"];
    if (!isDeepSeekReviewBinding(assignedWorker, browserProfile)) return false;
    const pchp = assignedWorker === DEEPSEEK_PCHP_WORKER_ID;
    const expectedKeyId = pchp ? DEEPSEEK_PCHP_ATTESTATION_KEY_ID : DEEPSEEK_REVIEW_ATTESTATION_KEY_ID;
    const expectedPublicKey = pchp ? DEEPSEEK_PCHP_PUBLIC_KEY_DER_B64 : DEEPSEEK_REVIEW_PUBLIC_KEY_DER_B64;
    const conversation = new URL(attestation.conversationUrl);
    const receivedAt = Date.parse(attestation.receivedAt);

    if (attestation.keyId !== expectedKeyId ||
        attestation.workerId !== assignedWorker ||
        attestation.browserProfile !== browserProfile ||
        attestation.algorithm !== "Ed25519" ||
        attestation.commandId !== input.commandId ||
        !input.taskId || attestation.taskId !== input.taskId ||
        !input.externalCommandId || attestation.externalCommandId !== input.externalCommandId ||
        !SHA40.test(sourceSha) || !SHA40.test(attestation.sourceSha) ||
        attestation.sourceSha.toLowerCase() !== sourceSha ||
        !SHA256.test(expectedPromptSha) || !SHA256.test(attestation.promptSha256) ||
        attestation.promptSha256.toLowerCase() !== expectedPromptSha ||
        !SHA256.test(attestation.responseSha256) ||
        attestation.responseSha256.toLowerCase() !== createHash("sha256").update(input.message, "utf8").digest("hex") ||
        !["PASS", "REVISE"].includes(attestation.reviewDecision) ||
        details["reviewDecision"] !== attestation.reviewDecision ||
        details["sourceSha"] !== attestation.sourceSha ||
        details["promptSha256"] !== attestation.promptSha256 ||
        details["responseSha256"] !== attestation.responseSha256 ||
        details["promptMarker"] !== expectedMarker ||
        details["workerId"] !== assignedWorker ||
        details["capability"] !== "deepseek:review" ||
        details["reviewType"] !== "ADVISORY_READ_ONLY" ||
        details["apiUsed"] !== false || details["searchUsed"] !== false ||
        details["browserObservedSubmission"] !== true ||
        details["browserObservedAssistantReply"] !== true ||
        details["conversationUrl"] !== attestation.conversationUrl ||
        details["browserProfile"] !== browserProfile ||
        conversation.protocol !== "https:" || conversation.hostname !== "chat.deepseek.com" ||
        !conversation.pathname.startsWith("/a/chat/") ||
        !Number.isFinite(receivedAt) ||
        typeof attestation.signature !== "string" || attestation.signature.length < 80) {
      return false;
    }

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
    const signature = Buffer.from(attestation.signature, "base64url");
    if (signature.length !== 64) return false;
    const publicKey = createPublicKey({
      key: Buffer.from(input.publicKeyDerBase64 || expectedPublicKey, "base64"),
      format: "der",
      type: "spki",
    });
    return verifySignature(null, Buffer.from(payload, "utf8"), publicKey, signature);
  } catch {
    return false;
  }
}

/** Read-only precondition for a future GPT02 continuation. This is not a
 * queue receipt, feature enablement, checkpoint verification, or wake authority.
 * The caller must derive expected identities from a trusted signed checkpoint
 * and exact command/response receipt, never from untrusted request metadata. */
export function readPersistedGpt02DeepSeekReviewBinding(input: {
  state: unknown;
  expected: {
    commandId: string; responseId: string; taskId: string; externalCommandId: string;
    sourceSha: string; workerId: string; browserProfile: string;
  };
}): Parameters<typeof verifyDeepSeekReviewAttestation>[0] | null {
  const { state, expected } = input;
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  if (!uuid.test(expected.commandId) || !uuid.test(expected.responseId) ||
      !uuid.test(expected.taskId) || !SHA40.test(expected.sourceSha) ||
      !isDeepSeekReviewBinding(expected.workerId, expected.browserProfile) ||
      !isRecord(state) || state["callbackProcessingState"] !== "COMPLETED" ||
      !isRecord(state["command"]) || !isRecord(state["latestResponse"])) return null;
  const command = state["command"];
  const response = state["latestResponse"];
  const metadata = command["metadataJson"];
  const details = response["metadataJson"];
  if (!isRecord(metadata) || !isRecord(details) || !isRecord(response["checkpointJson"]) ||
      command["id"] !== expected.commandId || command["taskId"] !== expected.taskId ||
      command["externalCommandId"] !== expected.externalCommandId ||
      command["source"] !== "ai-core-chat" || command["commandType"] !== "EXTERNAL_AGENT_WORK" ||
      command["status"] !== "COMPLETED" || metadata["workflow"] !== "GPT02_PARTIAL_CONTINUATION_V1" ||
      metadata["assignedClientId"] !== expected.workerId || metadata["completedBy"] !== expected.workerId ||
      metadata["browserProfile"] !== expected.browserProfile ||
      metadata["sourceSha"] !== expected.sourceSha ||
      metadata["capability"] !== "deepseek:review" || metadata["reviewType"] !== "ADVISORY_READ_ONLY" ||
      metadata["devOnly"] !== true || metadata["noTools"] !== true || metadata["noApi"] !== true ||
      response["id"] !== expected.responseId || response["commandId"] !== expected.commandId ||
      response["taskId"] !== expected.taskId || response["kind"] !== "COMPLETED" ||
      response["checkpointJson"]["clientId"] !== expected.workerId ||
      response["checkpointJson"]["status"] !== "COMPLETED" ||
      details["reviewAttestationVerified"] !== true || typeof response["message"] !== "string") return null;
  const decision = /^decision=(PASS|REVISE)$/i.exec(response["message"].split(/\r?\n/, 1)[0]?.trim() || "")?.[1]?.toUpperCase();
  if (!decision || details["reviewDecision"] !== decision) return null;
  // Structural binding only: this does not verify the cryptographic signature.
  return {
    attestation: details["reviewerAttestation"], commandId: expected.commandId,
    taskId: expected.taskId, externalCommandId: expected.externalCommandId,
    message: response["message"], commandMetadata: metadata, responseDetails: details,
  };
}

/** Production verification always uses the worker's pinned key. */
export function verifyPersistedGpt02DeepSeekReview(input: Parameters<typeof readPersistedGpt02DeepSeekReviewBinding>[0]): boolean {
  const bound = readPersistedGpt02DeepSeekReviewBinding(input);
  return bound !== null && verifyDeepSeekReviewAttestation(bound);
}
