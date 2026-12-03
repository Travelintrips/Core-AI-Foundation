import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { gpt02CustodyCredentialBinding, GPT02_WORKER_ATTESTATION_TARGET } from "../gpt02ReaderCustodyAttestation.js";
import type { Gpt02WorkerCustodyEnvelope } from "../gpt02ReaderCustodyWorkerIssuer.js";

// Synthetic ephemeral test keys only. Nothing is read from the runtime, signed
// for a real credential, written to a live proof path, or sent over the network.
export function canonicalFixture(now = 1_800_000_000_000) {
  const attestor = generateKeyPairSync("ed25519"), issuer = generateKeyPairSync("ed25519");
  const publicDer = attestor.publicKey.export({ type: "spki", format: "der" });
  const issuerDer = issuer.publicKey.export({ type: "spki", format: "der" });
  const credentialId = "11111111-1111-4111-8111-111111111111";
  const tokenHash = "a".repeat(64), credentialBinding = gpt02CustodyCredentialBinding(tokenHash);
  const ownerId = 7, nonce = Buffer.alloc(32, 7).toString("base64url");
  const receipt: Gpt02WorkerCustodyEnvelope["receipt"] = {
    ...GPT02_WORKER_ATTESTATION_TARGET, credentialId, credentialBinding,
    issuer: "CST_DEV_AGENT_CREDENTIAL_ADMIN", nonce, notBefore: now - 1_000, expiresAt: now + 120_000,
  };
  const envelope: Gpt02WorkerCustodyEnvelope = {
    receipt, signature: sign(null, Buffer.from(JSON.stringify(receipt)), attestor.privateKey).toString("base64url"),
  };
  const digest = createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
  const attestorPublicKeySha256 = createHash("sha256").update(publicDer).digest("hex");
  const acknowledgement = {
    proof: { credentialId, credentialBinding, nonce, digest, notBefore: receipt.notBefore, expiresAt: receipt.expiresAt },
    envelope, ackVerifiedAt: now - 10, attestorPublicKeySha256,
  };
  const mailbox = { version: 1, reservation: null, pending: { ownerId, envelope, digest },
    verifiedAt: acknowledgement.ackVerifiedAt, readbackLost: false };
  const environment = {
    APP_ENV: "development", NODE_ENV: "development",
    GPT02_DEV_CANONICAL_PUBLICATION_ENABLED: "true", GPT02_DEV_CUSTODY_HANDOFF_ENABLED: "true",
    GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64: publicDer.toString("base64"),
    GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256: attestorPublicKeySha256,
    GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64: issuerDer.toString("base64"),
    GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256: createHash("sha256").update(issuerDer).digest("hex"),
  };
  return { now, ownerId, credentialId, credentialBinding, tokenHash, nonce, digest, envelope,
    acknowledgement, mailbox, environment };
}
