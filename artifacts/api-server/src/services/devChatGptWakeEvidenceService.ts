import { createHash } from "node:crypto";
import { deriveDevAssistantChallenge, verifyDevAssistantAttestation, devAssistantPublicKeyForWorker, type DevAttestationWorker } from "./devAssistantAttestation.js";
import { commandMatchesDevWakeTarget, readDevWakeBinding, type DevWakeTarget, resolveConfiguredDevWakeTarget, type DevWakeRuntimeConfig } from "./devChatGptWakeBindingService.js";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Build expectations only from the persisted, claimed command, never the callback. */
export function devWakeAttestationExpected(metadata: unknown): Parameters<typeof verifyDevAssistantAttestation>[0]["expected"] | null {
  if (!record(metadata)) return null;
  const worker = metadata["assignedClientId"];
  if (worker !== "openclaw-travelintrips-dev" && worker !== "openclaw-dell-chatgpt-wake-dev" &&
      worker !== "openclaw-pchp-dev" && worker !== "openclaw-pc-worker-2" && worker !== "openclaw-vmsc-chatgpt-wake-dev") return null;
  const ownerChannel = metadata["conversationId"];
  const targetConversationId = metadata["targetConversationId"];
  const eventId = metadata["eventId"];
  if (typeof ownerChannel !== "string" || typeof targetConversationId !== "string" || typeof eventId !== "string") return null;
  const wakeBinding = readDevWakeBinding(metadata["wakeBinding"]);
  if (metadata["wakeBinding"] !== undefined && !wakeBinding) return null;
  const target: DevWakeTarget = { ownerChannel, targetConversationId, workerId: worker, ...(wakeBinding ? { wakeBinding } : {}) };
  if (!commandMatchesDevWakeTarget(metadata, target) ||
      (wakeBinding && (wakeBinding.ownerChannel !== ownerChannel || wakeBinding.targetConversationId !== targetConversationId || wakeBinding.workerId !== worker))) return null;
  const continuity = metadata["devContinuity"];
  if (continuity !== undefined && !record(continuity)) return null;
  // The worker hashes the top-level context. Callback, retry and restore must
  // reject a second, divergent representation before trusting either one.
  if (record(continuity)) {
    if (metadata["watchCommandId"] === undefined || metadata["jobId"] === undefined || metadata["checkpointRevision"] === undefined ||
        continuity["ownerChannel"] !== ownerChannel || continuity["eventId"] !== eventId ||
        continuity["parentWatchCommandId"] !== metadata["watchCommandId"] ||
        continuity["jobId"] !== metadata["jobId"] ||
        continuity["checkpointRevision"] !== metadata["checkpointRevision"] ||
        continuity["assistantAttestationChallenge"] !== metadata["assistantAttestationChallenge"]) return null;
  } else if (["watchCommandId", "jobId", "checkpointRevision"].some(key => metadata[key] !== undefined)) return null;
  const expected = {
    ownerChannel, targetConversationId, eventId, workerId: worker as DevAttestationWorker,
    ...(record(continuity) ? { watchCommandId: continuity["parentWatchCommandId"] as string,
      jobId: continuity["jobId"] as string, checkpointRevision: continuity["checkpointRevision"] as number } : {}),
    ...(wakeBinding ? { bindingFingerprint: wakeBinding.bindingFingerprint, browserProfile: wakeBinding.browserProfile } : {}),
  };
  try {
    return deriveDevAssistantChallenge(expected) === metadata["assistantAttestationChallenge"] ? expected : null;
  } catch { return null; }
}

export function verifyDevWakeCommandReceipt(input: {
  metadata: unknown;
  details: Record<string, unknown>;
  notBefore: string;
  receivedAt: string;
  publicKeyDerBase64?: string;
}): ReturnType<typeof verifyDevAssistantAttestation> {
  const expected = devWakeAttestationExpected(input.metadata);
  if (!expected) return { verified: false, reason: "ATTESTATION_COMMAND_BINDING_INVALID" };
  if (input.details["conversationId"] !== expected.targetConversationId || input.details["eventId"] !== expected.eventId ||
      input.details["browserConfirmed"] !== true || input.details["browserPairingVerified"] !== true ||
      input.details["chatgptSubmitted"] !== true || input.details["verifiedAssistantReply"] !== true || input.details["exitCode"] !== 0) {
    return { verified: false, reason: "ATTESTATION_BROWSER_RECEIPT_INVALID" };
  }
  return verifyDevAssistantAttestation({ ...input, expected });
}

// Existing Ed25519 verifier, specialized for a receipt already offered by the
// isolated J04 ledger. Neither OAuth authentication nor old wake evidence
// alone is proof of this receipt's delivery. All context except the signed
// assistant observation comes from trusted server-side custody.
export type J04ConversationOffer = {
  commandId: string; callbackId: string; resultId: string; responseId: string;
  ownerChannel: string; conversationId: string; offeredAt: number; expiresAt: number;
};
const j04Uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const j04Digest = /^[a-f0-9]{64}$/;
export function j04ReceiptAssistantContext(offer: J04ConversationOffer, config: DevWakeRuntimeConfig, now = Date.now()) {
  if (!config.enabled || config.bindingConfigInvalid ||
      ![offer.commandId, offer.callbackId, offer.responseId, offer.conversationId].every(x => typeof x === "string" && j04Uuid.test(x)) ||
      !j04Digest.test(offer.resultId) || !/^ai-engine-oauth:[a-f0-9]{64}$/.test(offer.ownerChannel) ||
      !Number.isSafeInteger(offer.offeredAt) || !Number.isSafeInteger(offer.expiresAt) ||
      offer.offeredAt > now || offer.expiresAt <= now || offer.expiresAt <= offer.offeredAt) return null;
  const target = resolveConfiguredDevWakeTarget(config, {
    ownerChannel: offer.ownerChannel, targetConversationId: offer.conversationId,
  });
  if (!target?.wakeBinding || target.workerId !== "openclaw-pchp-dev" ||
      target.wakeBinding.workerId !== target.workerId || target.wakeBinding.ownerChannel !== offer.ownerChannel ||
      target.wakeBinding.targetConversationId !== offer.conversationId) return null;
  const eventId = createHash("sha256").update(JSON.stringify([
    "J04_RECEIPT_CONVERSATION_V1", offer.ownerChannel, offer.conversationId,
    offer.commandId, offer.callbackId, offer.resultId, offer.responseId, offer.offeredAt, offer.expiresAt,
  ])).digest("hex");
  const expected = { ownerChannel: offer.ownerChannel, targetConversationId: offer.conversationId,
    eventId, workerId: "openclaw-pchp-dev" as const,
    bindingFingerprint: target.wakeBinding.bindingFingerprint,
    browserProfile: target.wakeBinding.browserProfile };
  const challenge = deriveDevAssistantChallenge(expected);
  // Deterministic response contract: the trusted native observer must actually
  // see this final assistant message in the selected conversation, then sign its
  // exact UTF-8 hash using the existing PCHP Ed25519 v2 protocol.
  const expectedText = "J04_RECEIPT_ACK commandId=" + offer.commandId +
    " callbackId=" + offer.callbackId + " resultId=" + offer.resultId +
    " responseId=" + offer.responseId + " [AI_CORE_ATTEST_ACK:" + challenge + "]";
  return { expected, challenge, expectedText };
}

export function verifyJ04ConversationAssistantReceipt(input: {
  offer: J04ConversationOffer;
  config: DevWakeRuntimeConfig;
  authenticatedOwnerChannel: string | null;
  details: Record<string, unknown>;
  now?: number;
}) {
  const now = input.now ?? Date.now();
  const offer = input.offer;
  // Channel must be derived by the server from the current authenticated OAuth
  // request; never use caller-supplied owner/channel or worker service identity.
  if (input.authenticatedOwnerChannel !== offer.ownerChannel) return null;
  const context = j04ReceiptAssistantContext(offer, input.config, now);
  if (!context) return null;
  const proof = input.details["attestation"];
  if (!record(proof) || typeof proof["observedAt"] !== "string") return null;
  const observedAt = Date.parse(proof["observedAt"]);
  // Existing generic verifier tolerates clock skew; receipt ACK must be
  // strictly after the persisted offer and before expiry, with no future proof.
  if (!Number.isFinite(observedAt) || observedAt < offer.offeredAt || observedAt > now ||
      observedAt >= offer.expiresAt || proof["assistantResponseHash"] !==
        createHash("sha256").update(context.expectedText, "utf8").digest("hex")) return null;
  try {
    const verified = verifyDevAssistantAttestation({
      details: input.details, expected: context.expected,
      notBefore: new Date(offer.offeredAt).toISOString(), receivedAt: new Date(now).toISOString(),
      publicKeyDerBase64: devAssistantPublicKeyForWorker("openclaw-pchp-dev"),
    });
    if (!verified.verified) return null;
    return { source: "chatgpt-conversation-callback" as const, receiverAuthenticated: true,
      attestationVerified: true, ownerChannel: offer.ownerChannel, conversationId: offer.conversationId,
      commandId: offer.commandId, callbackId: offer.callbackId, resultId: offer.resultId,
      responseId: offer.responseId, signatureFingerprint: verified.evidence.signatureFingerprint,
      signedObservation: { ...verified.evidence, signature: proof["signature"] } };
  } catch { return null; }
}
