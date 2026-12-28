import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { deriveDevAssistantChallenge, devAssistantAttestationPayload, DEV_DELL_ASSISTANT_ATTESTATION_KEY_ID, DEV_PCHP_ASSISTANT_ATTESTATION_KEY_ID, type DevAssistantAttestation } from "../devAssistantAttestation.js";
import { DEV_WAKE_DELL_WORKER, DEV_WAKE_PC2_WORKER, DEV_WAKE_PCHP_WORKER, devWakeBindingFingerprint, type DevWakeBinding } from "../devChatGptWakeBindingService.js";
import { devWakeAttestationExpected, verifyDevWakeCommandReceipt, j04ReceiptAssistantContext, verifyJ04ConversationAssistantReceipt } from "../devChatGptWakeEvidenceService.js";

const tuple = { version: 1, accountAlias: "GPT02", ownerChannel: "ai-engine-oauth:" + "d".repeat(64),
  targetConversationId: "22222222-2222-4222-8222-222222222222", workerId: DEV_WAKE_DELL_WORKER,
  browserProfile: "travelincars-dev" } as const;
const wakeBinding: DevWakeBinding = { ...tuple, bindingFingerprint: devWakeBindingFingerprint(tuple) };
const expected = { ownerChannel: tuple.ownerChannel, targetConversationId: tuple.targetConversationId,
  workerId: tuple.workerId, eventId: "b".repeat(64), bindingFingerprint: wakeBinding.bindingFingerprint, browserProfile: tuple.browserProfile };
const metadata = { assignedClientId: tuple.workerId, conversationId: tuple.ownerChannel, targetConversationId: tuple.targetConversationId,
  eventId: expected.eventId, assistantAttestationChallenge: deriveDevAssistantChallenge(expected),
  capability: "chatgpt:wake", explicitWorkerTarget: true, devOnly: true, wakeBinding };
const notBefore = "2026-10-20T10:00:00.000Z";
const receivedAt = "2026-10-20T10:00:30.000Z";

function proof() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const unsigned: Omit<DevAssistantAttestation, "signature"> = { version: 2, algorithm: "Ed25519",
    keyId: DEV_DELL_ASSISTANT_ATTESTATION_KEY_ID, workerId: tuple.workerId, conversationId: tuple.targetConversationId,
    eventId: expected.eventId, challenge: deriveDevAssistantChallenge(expected),
    assistantMessageId: "44444444-4444-4444-8444-444444444444", assistantResponseHash: "c".repeat(64),
    observedAt: "2026-10-20T10:00:20.000Z", bindingFingerprint: wakeBinding.bindingFingerprint, browserProfile: tuple.browserProfile };
  const attestation = { ...unsigned, signature: sign(null, Buffer.from(devAssistantAttestationPayload(unsigned)), privateKey).toString("base64") };
  return { metadata, notBefore, receivedAt, publicKeyDerBase64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    details: { conversationId: tuple.targetConversationId, eventId: expected.eventId, browserConfirmed: true,
      browserPairingVerified: true, chatgptSubmitted: true, verifiedAssistantReply: true, exitCode: 0, attestation } };
}

describe("profile-bound receipt contract", () => {
  it("matches worker challenge vectors including the checkpoint revision", () => {
    expect(deriveDevAssistantChallenge(expected)).toBe("668e37e7ea50f4a3fdc13b73def177651bb3b8ca12364eeb48b41a1c8e190438");
    expect(deriveDevAssistantChallenge({ ...expected, watchCommandId: "55555555-5555-4555-8555-555555555555",
      jobId: "66666666-6666-4666-8666-666666666666", checkpointRevision: 7 }))
      .toBe("34fbd3af6b9f7c4dc213a8566082e0e5df4fcc8c87f1474877f98d2276e3cc53");
    expect(devWakeAttestationExpected(metadata)).toEqual(expected);
    expect(verifyDevWakeCommandReceipt(proof()).verified).toBe(true);
  });

  it("builds the same bound attestation expectation for PC2 session failover", () => {
    const pc2Tuple = { ...tuple, workerId: DEV_WAKE_PC2_WORKER, browserProfile: "admcst001-dev" } as const;
    const pc2Binding: DevWakeBinding = { ...pc2Tuple, bindingFingerprint: devWakeBindingFingerprint(pc2Tuple) };
    const pc2Expected = {
      ownerChannel: pc2Tuple.ownerChannel,
      targetConversationId: pc2Tuple.targetConversationId,
      workerId: pc2Tuple.workerId,
      eventId: "e".repeat(64),
      bindingFingerprint: pc2Binding.bindingFingerprint,
      browserProfile: pc2Tuple.browserProfile,
    };
    const pc2Metadata = {
      assignedClientId: pc2Tuple.workerId,
      conversationId: pc2Tuple.ownerChannel,
      targetConversationId: pc2Tuple.targetConversationId,
      eventId: pc2Expected.eventId,
      assistantAttestationChallenge: deriveDevAssistantChallenge(pc2Expected),
      capability: "chatgpt:wake",
      explicitWorkerTarget: true,
      devOnly: true,
      wakeBinding: pc2Binding,
    };
    expect(devWakeAttestationExpected(pc2Metadata)).toEqual(pc2Expected);
  });

  it("rejects cross-account/profile replay, stripped binding and signed-field tampering", () => {
    const args = proof();
    for (const changed of [
      { ...metadata, conversationId: "ai-engine-oauth:" + "a".repeat(64) },
      { ...metadata, targetConversationId: "11111111-1111-4111-8111-111111111111" },
      { ...metadata, wakeBinding: undefined },
      { ...metadata, wakeBinding: { ...wakeBinding, browserProfile: "other-dev" } },
      { ...metadata, assistantAttestationChallenge: "f".repeat(64) },
      { ...metadata, devContinuity: {} },
    ]) expect(verifyDevWakeCommandReceipt({ ...args, metadata: changed }).verified).toBe(false);
    for (const changed of [{ version: 1 }, { browserProfile: "other-dev" }, { bindingFingerprint: "f".repeat(64) },
      { assistantResponseHash: "d".repeat(64) }, { workerId: "openclaw-travelintrips-dev" }]) {
      expect(verifyDevWakeCommandReceipt({ ...args, details: { ...args.details,
        attestation: { ...args.details.attestation, ...changed } } }).verified).toBe(false);
    }
  });

  it("requires real signed assistant evidence and matching callback fields", () => {
    const args = proof();
    for (const changed of [{ attestation: undefined }, { conversationId: "wrong" }, { verifiedAssistantReply: false },
      { browserPairingVerified: false }, { exitCode: 1 }]) {
      expect(verifyDevWakeCommandReceipt({ ...args, details: { ...args.details, ...changed } }).verified).toBe(false);
    }
    expect(verifyDevWakeCommandReceipt({ ...args, publicKeyDerBase64: proof().publicKeyDerBase64 }).verified).toBe(false);
    expect(verifyDevWakeCommandReceipt({ ...args, receivedAt: "2026-10-20T11:00:00.000Z" }).verified).toBe(false);
  });
});


describe("J04 receipt-specific existing assistant attestation", () => {
  it("accepts a signed exact receipt response and rejects cross-receipt, owner, revoked binding and stale proof", () => {
    // The keys and all identifiers below are exclusively synthetic QA fixtures.
    const pchpTuple = { ...tuple, workerId: DEV_WAKE_PCHP_WORKER, browserProfile: "openclaw" } as const;
    const pchpBinding = { ...pchpTuple, bindingFingerprint: devWakeBindingFingerprint(pchpTuple) };
    const config = { enabled: true, bindingConfigInvalid: false, legacyTargets: [], bindings: [pchpBinding] };
    const now = Date.parse("2026-12-28T10:01:00.000Z");
    const offer = { commandId: "11111111-1111-4111-8111-111111111111", callbackId: "33333333-3333-4333-8333-333333333333",
      responseId: "55555555-5555-4555-8555-555555555555", resultId: "a".repeat(64), ownerChannel: pchpTuple.ownerChannel,
      conversationId: pchpTuple.targetConversationId, offeredAt: now - 30_000, expiresAt: now + 60_000 };
    const ctx = j04ReceiptAssistantContext(offer, config, now)!;
    expect(ctx).not.toBeNull();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const unsigned: Omit<DevAssistantAttestation, "signature"> = { version: 2, algorithm: "Ed25519",
      keyId: DEV_PCHP_ASSISTANT_ATTESTATION_KEY_ID, workerId: pchpTuple.workerId, conversationId: offer.conversationId,
      eventId: ctx.expected.eventId, challenge: ctx.challenge, assistantMessageId: "44444444-4444-4444-8444-444444444444",
      assistantResponseHash: createHash("sha256").update(ctx.expectedText).digest("hex"), observedAt: new Date(now - 1000).toISOString(),
      bindingFingerprint: pchpBinding.bindingFingerprint, browserProfile: pchpTuple.browserProfile };
    const signed = (x: typeof unsigned) => ({ ...x, signature: sign(null, Buffer.from(devAssistantAttestationPayload(x)), privateKey).toString("base64") });
    const args = { offer, config, authenticatedOwnerChannel: offer.ownerChannel, now, details: { attestation: signed(unsigned) } };
    try {
      vi.stubEnv("AI_CORE_DEV_PCHP_ASSISTANT_ATTESTATION_PUBLIC_KEY_DER_B64", publicKey.export({format:"der",type:"spki"}).toString("base64"));
      expect(verifyJ04ConversationAssistantReceipt(args)).toMatchObject({ receiverAuthenticated: true, attestationVerified: true,
        responseId: offer.responseId, resultId: offer.resultId, commandId: offer.commandId, callbackId: offer.callbackId });
      for (const changed of [
        { authenticatedOwnerChannel: null }, { authenticatedOwnerChannel: "ai-engine-oauth:" + "b".repeat(64) },
        { config: { ...config, enabled: false } }, { config: { ...config, bindingConfigInvalid: true } },
        { config: { ...config, bindings: [] } }, { config: { ...config, bindings: [wakeBinding] } },
        { offer: { ...offer, resultId: "f".repeat(64) } },
        { offer: { ...offer, responseId: "66666666-6666-4666-8666-666666666666" } },
        { offer: { ...offer, callbackId: "77777777-7777-4777-8777-777777777777" } },
        { offer: { ...offer, offeredAt: offer.offeredAt + 1 } },
        { now: offer.expiresAt },
        { details: { attestation: { ...signed(unsigned), signature: Buffer.alloc(64).toString("base64") } } },
      ]) expect(verifyJ04ConversationAssistantReceipt({ ...args, ...changed })).toBeNull();
      for (const bad of [
        { assistantResponseHash: "d".repeat(64) }, { observedAt: new Date(offer.offeredAt - 1).toISOString() },
        { observedAt: new Date(now + 1).toISOString() }, { eventId: "b".repeat(64) },
        { browserProfile: "another-profile" }, { keyId: DEV_DELL_ASSISTANT_ATTESTATION_KEY_ID },
      ]) expect(verifyJ04ConversationAssistantReceipt({ ...args, details:{ attestation: signed({...unsigned,...bad}) }})).toBeNull();
      vi.stubEnv("AI_CORE_DEV_PCHP_ASSISTANT_ATTESTATION_PUBLIC_KEY_DER_B64", "");
      expect(verifyJ04ConversationAssistantReceipt(args)).toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });
});
