// Explicit owner-bound DEV receipt delivery. No dispatch, no browser activation,
// no generic bridge command and no read-side state mutation.
import { runJ04ConversationTransport } from "../../../../deploy/ai-workers/j04-receipt-transport.mjs";
import { loadDevWakeRuntimeConfig, resolveConfiguredDevWakeTarget } from "./devChatGptWakeBindingService.js";
import { getVerifiedMcpHandshakeEvidenceForConversation } from "./localCodingControlBridgeService.js";
import { j04ReceiptAssistantContext, verifyJ04ConversationAssistantReceipt } from "./devChatGptWakeEvidenceService.js";

export async function handleJ04ReceiptConversation(input: {
  host: string; ownerChannel: string; commandId: string; operation: "offer" | "ack";
  responseId?: string; attestation?: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  const { host, ownerChannel, commandId, operation, responseId } = input;
  return runJ04ConversationTransport({
    env: process.env, host, ownerChannel, commandId, operation, responseId,
    verifyPairing: async (binding) => {
      const config = await loadDevWakeRuntimeConfig(host);
      if (config.bindingConfigInvalid || !config.enabled) return null;
      const target = resolveConfiguredDevWakeTarget(config, { ownerChannel, targetConversationId: binding.conversationId });
      if (target?.workerId !== binding.workerId || !target.wakeBinding) return null;
      // Revalidated prior signed evidence establishes only the live pairing;
      // the current receipt uses a separate, new Ed25519 observation.
      const proof = await getVerifiedMcpHandshakeEvidenceForConversation(ownerChannel, { requestHost: host });
      if (!proof || proof.ownerChannel !== ownerChannel || proof.targetConversationId !== binding.conversationId ||
          proof.workerId !== binding.workerId || proof.browserWakeVerified !== true || proof.conversationAckVerified !== true ||
          proof.wakeBinding?.bindingFingerprint !== target.wakeBinding.bindingFingerprint ||
          proof.wakeBinding?.browserProfile !== target.wakeBinding.browserProfile) return null;
      return { environment: "DEV", active: true, ownerChannel, conversationId: binding.conversationId,
        workerId: binding.workerId, trustedIssuerVerified: true, browserOwnershipVerified: true, chatSessionIdVerified: true };
    },
    verifyReceiver: async (binding, stored) => verifyJ04ConversationAssistantReceipt({
      offer: { ...binding, ...stored }, config: await loadDevWakeRuntimeConfig(host),
      authenticatedOwnerChannel: ownerChannel, details: { attestation: input.attestation },
    }),
    formatOffer: async (binding, stored) => {
      const context = j04ReceiptAssistantContext({ ...binding, ...stored }, await loadDevWakeRuntimeConfig(host));
      return context ? { eventId: context.expected.eventId, challenge: context.challenge,
        expectedAssistantResponse: context.expectedText, targetConversationId: binding.conversationId,
        expiresAt: binding.expiresAt } : null;
    },
  });
}
