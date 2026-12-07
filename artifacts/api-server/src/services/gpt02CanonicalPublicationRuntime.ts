import { createHash, createPublicKey, randomUUID, timingSafeEqual } from "node:crypto";
import { assertDevelopmentDatabaseIsolation, pool } from "@workspace/db";
import { createCustodyHandoffFileStore } from "./gpt02CustodyHandoffFileStore.js";
import { verifyGpt02AcknowledgedPublisherLineage } from "./gpt02CustodyHandoffLineage.js";
import { readProtectedGpt02CustodyDocument } from "./gpt02ReaderCustodyVerifiedAdapter.js";
import { verifyGpt02CustodyWorkerAttestation } from "./gpt02ReaderCustodyAttestation.js";
import type { Gpt02WorkerCustodyEnvelope } from "./gpt02ReaderCustodyWorkerIssuer.js";
import {
  createGpt02CanonicalPublicationService, Gpt02CanonicalPublicationError,
  GPT02_CANONICAL_TARGET, type Gpt02CanonicalOwnerInput, type Gpt02CanonicalWorker,
} from "./gpt02CanonicalPublicationService.js";
import { canonicalPublicationTransaction } from "./gpt02CanonicalPublicationRepository.js";

export interface Gpt02CanonicalRuntimeDeps {
  environment(): NodeJS.ProcessEnv;
  verifyDatabaseIsolation(): void;
  now(): number;
  readMailbox(): unknown | Promise<unknown>;
  readDocument(kind: "worker" | "handoffWorker"): Promise<unknown>;
}
function publicPin(key: unknown, fingerprint: unknown): { key: string; fingerprint: string } {
  try {
    if (typeof key !== "string" || key.length < 1 || key.length > 1024 || key.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(key) || typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error();
    const der = Buffer.from(key, "base64");
    if (der.toString("base64") !== key ||
        !timingSafeEqual(createHash("sha256").update(der).digest(), Buffer.from(fingerprint, "hex"))) throw new Error();
    const parsed = createPublicKey({ key: der, type: "spki", format: "der" });
    const canonical = parsed.export({ type: "spki", format: "der" });
    if (parsed.asymmetricKeyType !== "ed25519" || canonical.length !== der.length || !timingSafeEqual(canonical, der)) throw new Error();
    return { key, fingerprint };
  } catch { throw new Gpt02CanonicalPublicationError("CANONICAL_ACK_NOT_READY"); }
}
/** Fixed protected public-proof reads only. In particular, load() below does
 * not call the mailbox's auto-expiry/status methods and never invokes save().
 * No runtime reader credential, private key, or caller-selected path is read. */
export function createGpt02CanonicalPublicationRuntime(overrides: Partial<Gpt02CanonicalRuntimeDeps> = {}) {
  const deps: Gpt02CanonicalRuntimeDeps = {
    environment: () => process.env, now: Date.now,
    verifyDatabaseIsolation: () => assertDevelopmentDatabaseIsolation(pool.options.connectionString ?? "", {
      APP_ENV: "development", SUPABASE_URL_DEV: "https://" + GPT02_CANONICAL_TARGET.projectId + ".supabase.co",
    }),
    readMailbox: () => createCustodyHandoffFileStore().load(),
    readDocument: readProtectedGpt02CustodyDocument,
    ...overrides,
  };
  function context() {
    const env = deps.environment();
    if (env.GPT02_DEV_CANONICAL_PUBLICATION_ENABLED !== "true") {
      throw new Gpt02CanonicalPublicationError("CANONICAL_PUBLICATION_DISABLED");
    }
    if (env.APP_ENV !== "development" || env.NODE_ENV !== "development") {
      throw new Gpt02CanonicalPublicationError("CANONICAL_DEV_ENVIRONMENT_REQUIRED");
    }
    try { deps.verifyDatabaseIsolation(); }
    catch { throw new Gpt02CanonicalPublicationError("CANONICAL_DEV_DATABASE_UNVERIFIED"); }
    return env;
  }
  function trust() {
    const env = context();
    if (env.GPT02_DEV_CUSTODY_HANDOFF_ENABLED !== "true") throw new Gpt02CanonicalPublicationError("CANONICAL_ACK_NOT_READY");
    const attestor = publicPin(env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64, env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256);
    const issuer = publicPin(env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64, env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256);
    if (attestor.fingerprint === issuer.fingerprint) throw new Gpt02CanonicalPublicationError("CANONICAL_ACK_NOT_READY");
    return { trustedIssuerPublicDerB64: attestor.key, trustedIssuerSha256: attestor.fingerprint };
  }
  return {
    verifyRuntimeIsolation(): void { context(); },
    async readAcknowledgement(input: Gpt02CanonicalOwnerInput & { now: number }) {
      const pins = trust();
      let mailbox: unknown, publisherDocument: unknown;
      try { [mailbox, publisherDocument] = await Promise.all([deps.readMailbox(), deps.readDocument("handoffWorker")]); }
      catch { throw new Gpt02CanonicalPublicationError("CANONICAL_ACK_NOT_READY"); }
      const proof = verifyGpt02AcknowledgedPublisherLineage({
        publisherDocument, mailbox,
        authenticatedCredentialId: input.credentialId, authenticatedCredentialBinding: input.expectedCredentialBinding,
        ...pins, now: deps.now(),
      });
      // The lineage verifier strictly validates the complete persisted shape.
      const state = mailbox as { pending?: { ownerId?: unknown; envelope?: unknown }; verifiedAt?: unknown } | null;
      if (!proof || state?.pending?.ownerId !== input.ownerId || typeof state.verifiedAt !== "number") {
        throw new Gpt02CanonicalPublicationError("CANONICAL_ACK_NOT_READY");
      }
      return {
        proof, envelope: state.pending.envelope as Gpt02WorkerCustodyEnvelope,
        ackVerifiedAt: state.verifiedAt, attestorPublicKeySha256: pins.trustedIssuerSha256,
      };
    },
    async readCanonical(input: Gpt02CanonicalWorker & { now: number }) {
      const pins = trust();
      let document: unknown;
      try { document = await deps.readDocument("worker"); }
      catch { return null; }
      const proof = verifyGpt02CustodyWorkerAttestation({
        document, authenticatedCredentialId: input.credentialId,
        authenticatedCredentialBinding: input.credentialBinding, ...pins, now: deps.now(),
      });
      if (!proof || proof.expiresAt - proof.notBefore > 3_600_000 ||
          Buffer.from(proof.nonce, "base64url").length !== 32 ||
          Buffer.from(proof.nonce, "base64url").toString("base64url") !== proof.nonce) return null;
      return { proof, envelope: document as Gpt02WorkerCustodyEnvelope };
    },
  };
}
export function createDefaultGpt02CanonicalPublicationService() {
  const runtime = createGpt02CanonicalPublicationRuntime();
  return createGpt02CanonicalPublicationService({
    ...runtime, now: Date.now, randomId: randomUUID, transaction: canonicalPublicationTransaction,
  });
}
