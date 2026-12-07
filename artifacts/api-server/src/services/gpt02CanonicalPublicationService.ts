import { gpt02CustodyCredentialBinding, type VerifiedGpt02CustodyWorker } from "./gpt02ReaderCustodyAttestation.js";
import type { Gpt02WorkerCustodyEnvelope, Gpt02WorkerCustodyOwnerRow, Gpt02WorkerCustodyCredentialRow } from "./gpt02ReaderCustodyWorkerIssuer.js";

export const GPT02_CANONICAL_TARGET = Object.freeze({
  version: 1,
  scope: "GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV",
  projectId: "xssrfshdrtdfupgqwfdw",
  principal: "openclaw-vps-main",
  canonicalPath: "/run/credentials/gpt02-reader-custody/worker-attestation.json",
} as const);
export const GPT02_CANONICAL_ACTION = "PUBLISH_CANONICAL_WORKER_ATTESTATION" as const;
export const GPT02_CANONICAL_TTL_MS = 60_000;
export const GPT02_CANONICAL_DENIED_CAPABILITIES = Object.freeze({
  readerE2eVerified: false, signingPermitted: false, dispatchPermitted: false,
} as const);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;

export type Gpt02CanonicalErrorCode =
  | "CANONICAL_PUBLICATION_DISABLED" | "CANONICAL_DEV_ENVIRONMENT_REQUIRED"
  | "CANONICAL_DEV_DATABASE_UNVERIFIED" | "CANONICAL_INVALID_REQUEST"
  | "CANONICAL_OWNER_REQUIRED" | "CANONICAL_CREDENTIAL_UNAVAILABLE"
  | "CANONICAL_CREDENTIAL_CHANGED" | "CANONICAL_ACK_NOT_READY"
  | "CANONICAL_PROVENANCE_REQUIRED" | "CANONICAL_INTENT_ALREADY_USED"
  | "CANONICAL_INTENT_UNAVAILABLE" | "CANONICAL_INTENT_EXPIRED" | "CANONICAL_INTENT_AMBIGUOUS"
  | "CANONICAL_CLAIM_MISMATCH" | "CANONICAL_READBACK_NOT_VERIFIED"
  | "CANONICAL_AUDIT_UNAVAILABLE" | "CANONICAL_PUBLICATION_UNAVAILABLE";
export class Gpt02CanonicalPublicationError extends Error {
  constructor(readonly code: Gpt02CanonicalErrorCode) { super(code); }
}
export type Gpt02CanonicalOwnerInput = Readonly<{
  ownerId: number; credentialId: string; expectedCredentialBinding: string;
}>;
export type Gpt02CanonicalWorker = Readonly<{ credentialId: string; credentialBinding: string }>;
export type Gpt02CanonicalAcknowledgement = Readonly<{
  proof: VerifiedGpt02CustodyWorker; envelope: Gpt02WorkerCustodyEnvelope;
  ackVerifiedAt: number; attestorPublicKeySha256: string;
}>;
export type Gpt02CanonicalIntent = Readonly<typeof GPT02_CANONICAL_TARGET & {
  id: string; environment: "development"; ownerId: number; credentialId: string;
  credentialBinding: string; nonce: string; digest: string;
  envelope: Gpt02WorkerCustodyEnvelope; issuanceAuditId: number;
  ackVerifiedAt: number; authorizedAt: number; expiresAt: number;
  state: "AUTHORIZED" | "CLAIMED" | "VERIFIED";
  claimId: string | null; claimedAt: number | null; verifiedAt: number | null;
}>;
export type Gpt02CanonicalClaimPacket = Readonly<typeof GPT02_CANONICAL_TARGET &
  typeof GPT02_CANONICAL_DENIED_CAPABILITIES & {
    state: "CLAIMED"; intentId: string; claimId: string; credentialId: string;
    credentialBinding: string; nonce: string; digest: string; ackVerifiedAt: number;
    authorizedAt: number; claimedAt: number; expiresAt: number; envelope: Gpt02WorkerCustodyEnvelope;
  }>;
export type Gpt02CanonicalAudit = Readonly<{
  action: "authorize_canonical_worker_publication" | "claim_canonical_worker_publication" | "verify_canonical_worker_publication";
  intent: Gpt02CanonicalIntent;
}>;
export interface Gpt02CanonicalTransaction {
  readOwnerForShare(id: number): Promise<Gpt02WorkerCustodyOwnerRow | null>;
  readCredentialForShare(id: string): Promise<Gpt02WorkerCustodyCredentialRow | null>;
  readIssuanceAuditId(input: Gpt02CanonicalOwnerInput & Gpt02CanonicalAcknowledgement): Promise<number | null>;
  hasIntentForNonce(credentialId: string, nonce: string): Promise<boolean>;
  readIntent(id: string, forUpdate: boolean): Promise<Gpt02CanonicalIntent | null>;
  readAuthorizedIntentsForWorker(worker: Gpt02CanonicalWorker, now: number): Promise<readonly Gpt02CanonicalIntent[]>;
  insertIntent(intent: Gpt02CanonicalIntent): Promise<boolean>;
  claimIntent(id: string, claimId: string, claimedAt: number): Promise<boolean>;
  verifyIntent(id: string, claimId: string, verifiedAt: number): Promise<boolean>;
  insertAudit(audit: Gpt02CanonicalAudit): Promise<void>;
}
export interface Gpt02CanonicalPublicationDeps {
  verifyRuntimeIsolation(): void;
  now(): number;
  randomId(): string;
  transaction<T>(operation: (tx: Gpt02CanonicalTransaction) => Promise<T>): Promise<T>;
  readAcknowledgement(input: Gpt02CanonicalOwnerInput & { now: number }): Promise<Gpt02CanonicalAcknowledgement>;
  readCanonical(input: Gpt02CanonicalWorker & { now: number }): Promise<{
    proof: VerifiedGpt02CustodyWorker; envelope: Gpt02WorkerCustodyEnvelope;
  } | null>;
}
function reject(code: Gpt02CanonicalErrorCode): never { throw new Gpt02CanonicalPublicationError(code); }
function millis(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function validOwner(input: Gpt02CanonicalOwnerInput): void {
  if (!Number.isSafeInteger(input.ownerId) || input.ownerId < 1 ||
      !UUID.test(input.credentialId) || !SHA.test(input.expectedCredentialBinding)) reject("CANONICAL_INVALID_REQUEST");
}
function validNonce(nonce: string): boolean {
  return NONCE.test(nonce) && Buffer.from(nonce, "base64url").length === 32 &&
    Buffer.from(nonce, "base64url").toString("base64url") === nonce;
}
function sameEnvelope(left: Gpt02WorkerCustodyEnvelope, right: Gpt02WorkerCustodyEnvelope): boolean {
  if (!left || !left.receipt || Object.keys(left).length !== 2 ||
      left.signature !== right.signature || Object.keys(left.receipt).length !== Object.keys(right.receipt).length) return false;
  return Object.entries(right.receipt).every(([key, value]) =>
    (left.receipt as unknown as Record<string, unknown>)[key] === value);
}
function packet(intent: Gpt02CanonicalIntent): Gpt02CanonicalClaimPacket {
  if (!intent.claimId || intent.claimedAt === null) reject("CANONICAL_CLAIM_MISMATCH");
  return Object.freeze({
    ...GPT02_CANONICAL_TARGET, state: "CLAIMED", intentId: intent.id,
    claimId: intent.claimId, credentialId: intent.credentialId, credentialBinding: intent.credentialBinding,
    nonce: intent.nonce, digest: intent.digest, ackVerifiedAt: intent.ackVerifiedAt,
    authorizedAt: intent.authorizedAt, claimedAt: intent.claimedAt, expiresAt: intent.expiresAt,
    envelope: intent.envelope, ...GPT02_CANONICAL_DENIED_CAPABILITIES,
  });
}

/** No signing, password/role changes, filesystem writes, or activation. Owner
 * authority is captured by a purpose-specific DB transaction; the installed
 * worker can consume it exactly once. A missing response never reopens a claim. */
export function createGpt02CanonicalPublicationService(deps: Gpt02CanonicalPublicationDeps) {
  function clock(): number {
    const now = deps.now();
    if (!millis(now)) reject("CANONICAL_PUBLICATION_UNAVAILABLE");
    return now;
  }
  function live(expiresAt: number): void {
    if (!millis(expiresAt) || clock() >= expiresAt) reject("CANONICAL_INTENT_EXPIRED");
  }
  async function bounded<T>(operation: () => Promise<T>): Promise<T> {
    try { deps.verifyRuntimeIsolation(); return await operation(); }
    catch (error) {
      if (error instanceof Gpt02CanonicalPublicationError) throw error;
      reject("CANONICAL_PUBLICATION_UNAVAILABLE");
    }
  }
  async function currentCredential(tx: Gpt02CanonicalTransaction, worker: Gpt02CanonicalWorker): Promise<number> {
    if (!UUID.test(worker.credentialId) || !SHA.test(worker.credentialBinding)) reject("CANONICAL_INVALID_REQUEST");
    const credential = await tx.readCredentialForShare(worker.credentialId);
    const credentialExpiresAt = credential?.expiresAt === null ? Number.MAX_SAFE_INTEGER
      : credential?.expiresAt instanceof Date ? credential.expiresAt.getTime() : NaN;
    if (!credential || credential.id !== worker.credentialId || credential.name !== "openclaw-vps-dev-consumer" ||
        !credential.isActive || !Array.isArray(credential.scopes) ||
        !(credential.scopes.includes("agent:presence") || credential.scopes.includes("*")) ||
        !SHA.test(credential.tokenHash) || !millis(credentialExpiresAt) || credentialExpiresAt <= clock()) {
      reject("CANONICAL_CREDENTIAL_UNAVAILABLE");
    }
    if (gpt02CustodyCredentialBinding(credential.tokenHash) !== worker.credentialBinding) reject("CANONICAL_CREDENTIAL_CHANGED");
    return credentialExpiresAt;
  }
  async function authority(tx: Gpt02CanonicalTransaction, input: Gpt02CanonicalOwnerInput) {
    validOwner(input);
    const owner = await tx.readOwnerForShare(input.ownerId);
    if (!owner || owner.id !== input.ownerId || owner.role !== "owner" || owner.status !== "active" ||
        owner.accountType !== "internal" || owner.mustChangePassword !== false) reject("CANONICAL_OWNER_REQUIRED");
    const credentialExpiresAt = await currentCredential(tx, { credentialId: input.credentialId, credentialBinding: input.expectedCredentialBinding });
    const acknowledged = await deps.readAcknowledgement({ ...input, now: clock() });
    const { proof, ackVerifiedAt } = acknowledged;
    const now = clock();
    if (!millis(ackVerifiedAt) || ackVerifiedAt > now || now - ackVerifiedAt >= GPT02_CANONICAL_TTL_MS ||
        !proof || proof.credentialId !== input.credentialId || proof.credentialBinding !== input.expectedCredentialBinding ||
        !validNonce(proof.nonce) || !SHA.test(proof.digest) || !SHA.test(acknowledged.attestorPublicKeySha256) ||
        !millis(proof.notBefore) || !millis(proof.expiresAt) || proof.notBefore > now || proof.expiresAt <= now ||
        proof.expiresAt - proof.notBefore > 3_600_000) reject("CANONICAL_ACK_NOT_READY");
    const issuanceAuditId = await tx.readIssuanceAuditId({ ...input, ...acknowledged });
    if (!Number.isSafeInteger(issuanceAuditId) || (issuanceAuditId ?? 0) < 1) reject("CANONICAL_PROVENANCE_REQUIRED");
    const expiresAt = Math.min(now + GPT02_CANONICAL_TTL_MS, ackVerifiedAt + GPT02_CANONICAL_TTL_MS,
      proof.expiresAt, credentialExpiresAt);
    live(expiresAt);
    return { ...acknowledged, issuanceAuditId: issuanceAuditId as number, expiresAt };
  }
  function validateIntent(intent: Gpt02CanonicalIntent, worker: Gpt02CanonicalWorker): void {
    if (!UUID.test(intent.id) || !Number.isSafeInteger(intent.ownerId) || intent.ownerId < 1 ||
        !UUID.test(worker.credentialId) || !SHA.test(worker.credentialBinding) ||
        intent.environment !== "development" ||
        Object.entries(GPT02_CANONICAL_TARGET).some(([key, value]) =>
          (intent as unknown as Record<string, unknown>)[key] !== value)) reject("CANONICAL_INTENT_UNAVAILABLE");
    if (intent.credentialId !== worker.credentialId || intent.credentialBinding !== worker.credentialBinding) {
      reject("CANONICAL_CREDENTIAL_CHANGED");
    }
    if (!millis(intent.authorizedAt) || !millis(intent.ackVerifiedAt) || !millis(intent.expiresAt) ||
        intent.authorizedAt > clock() || intent.ackVerifiedAt > intent.authorizedAt ||
        intent.authorizedAt - intent.ackVerifiedAt >= GPT02_CANONICAL_TTL_MS ||
        intent.expiresAt <= intent.authorizedAt || intent.expiresAt - intent.authorizedAt > GPT02_CANONICAL_TTL_MS ||
        intent.expiresAt > intent.ackVerifiedAt + GPT02_CANONICAL_TTL_MS) reject("CANONICAL_INTENT_UNAVAILABLE");
    live(intent.expiresAt);
  }
  async function current(tx: Gpt02CanonicalTransaction, intent: Gpt02CanonicalIntent, worker: Gpt02CanonicalWorker) {
    validateIntent(intent, worker);
    const proof = await authority(tx, {
      ownerId: intent.ownerId, credentialId: worker.credentialId, expectedCredentialBinding: worker.credentialBinding,
    });
    if (intent.nonce !== proof.proof.nonce || intent.digest !== proof.proof.digest ||
        intent.ackVerifiedAt > proof.ackVerifiedAt || intent.issuanceAuditId !== proof.issuanceAuditId ||
        intent.expiresAt > proof.expiresAt || !sameEnvelope(intent.envelope, proof.envelope)) reject("CANONICAL_ACK_NOT_READY");
    // A broker poll may refresh the ACK for the identical signed proof. Keep
    // the original authorization ACK/expiry; a refresh never renews this intent.
    live(intent.expiresAt);
    return proof;
  }
  async function loadClaim(tx: Gpt02CanonicalTransaction, worker: Gpt02CanonicalWorker, intentId: string,
    claimId: string, forUpdate: boolean, allowVerified: boolean) {
    if (!UUID.test(intentId) || !UUID.test(claimId)) reject("CANONICAL_INVALID_REQUEST");
    const intent = await tx.readIntent(intentId, forUpdate);
    if (!intent) reject("CANONICAL_INTENT_UNAVAILABLE");
    if (intent.claimId !== claimId || !millis(intent.claimedAt) || intent.claimedAt < intent.authorizedAt ||
        intent.claimedAt >= intent.expiresAt || intent.claimedAt > clock() ||
        !(intent.state === "CLAIMED" || (allowVerified && intent.state === "VERIFIED"))) reject("CANONICAL_CLAIM_MISMATCH");
    await current(tx, intent, worker);
    return intent;
  }
  return {
    verifyRuntimeIsolation: deps.verifyRuntimeIsolation,
    // Retrieval is not a claim. Expose only the public identity of one still-
    // authorized intent for this authenticated credential generation. Never
    // choose a winner among multiple live candidates or create a work command.
    pending(worker: Gpt02CanonicalWorker) {
      return bounded(async () => {
        const result = await deps.transaction(async tx => {
          if (!UUID.test(worker.credentialId) || !SHA.test(worker.credentialBinding)) reject("CANONICAL_INVALID_REQUEST");
          const candidates = await tx.readAuthorizedIntentsForWorker(worker, clock());
          if (candidates.length !== 1) {
            await currentCredential(tx, worker);
            if (candidates.length > 1) reject("CANONICAL_INTENT_AMBIGUOUS");
            return null;
          }
          const intent = candidates[0]!;
          if (intent.state !== "AUTHORIZED") reject("CANONICAL_INTENT_UNAVAILABLE");
          await current(tx, intent, worker);
          return { expiresAt: intent.expiresAt, pending: Object.freeze({ intentId: intent.id, nonce: intent.nonce, digest: intent.digest }) };
        });
        if (!result) return null;
        live(result.expiresAt);
        return result.pending;
      });
    },
    ready(input: Gpt02CanonicalOwnerInput) {
      return bounded(async () => {
        const result = await deps.transaction(async tx => {
          const proof = await authority(tx, input);
          if (await tx.hasIntentForNonce(input.credentialId, proof.proof.nonce)) reject("CANONICAL_INTENT_ALREADY_USED");
          return Object.freeze({
            state: "READY" as const, nonce: proof.proof.nonce, digest: proof.proof.digest,
            ackVerifiedAt: proof.ackVerifiedAt, expiresAt: proof.expiresAt, ...GPT02_CANONICAL_DENIED_CAPABILITIES,
          });
        });
        live(result.expiresAt); return result;
      });
    },
    authorize(input: Gpt02CanonicalOwnerInput & { nonce: string; digest: string; action: typeof GPT02_CANONICAL_ACTION }) {
      return bounded(async () => {
        if (input.action !== GPT02_CANONICAL_ACTION || !validNonce(input.nonce) || !SHA.test(input.digest)) {
          reject("CANONICAL_INVALID_REQUEST");
        }
        const result = await deps.transaction(async tx => {
          const proof = await authority(tx, input);
          if (proof.proof.nonce !== input.nonce || proof.proof.digest !== input.digest) reject("CANONICAL_ACK_NOT_READY");
          const authorizedAt = clock();
          live(proof.expiresAt);
          const intent: Gpt02CanonicalIntent = {
            ...GPT02_CANONICAL_TARGET, id: deps.randomId(), environment: "development",
            ownerId: input.ownerId, credentialId: input.credentialId, credentialBinding: input.expectedCredentialBinding,
            nonce: proof.proof.nonce, digest: proof.proof.digest, envelope: proof.envelope,
            issuanceAuditId: proof.issuanceAuditId, ackVerifiedAt: proof.ackVerifiedAt,
            authorizedAt, expiresAt: proof.expiresAt, state: "AUTHORIZED", claimId: null, claimedAt: null, verifiedAt: null,
          };
          if (!UUID.test(intent.id)) reject("CANONICAL_PUBLICATION_UNAVAILABLE");
          if (!await tx.insertIntent(intent)) reject("CANONICAL_INTENT_ALREADY_USED");
          await tx.insertAudit({ action: "authorize_canonical_worker_publication", intent });
          await current(tx, intent, { credentialId: intent.credentialId, credentialBinding: intent.credentialBinding });
          return Object.freeze({ state: "AUTHORIZED" as const, intentId: intent.id,
            expiresAt: intent.expiresAt, ...GPT02_CANONICAL_DENIED_CAPABILITIES });
        });
        live(result.expiresAt); return result;
      });
    },
    claim(worker: Gpt02CanonicalWorker, input: { intentId: string; nonce: string; digest: string }) {
      return bounded(async () => {
        if (!UUID.test(input.intentId) || !validNonce(input.nonce) || !SHA.test(input.digest)) reject("CANONICAL_INVALID_REQUEST");
        const result = await deps.transaction(async tx => {
          const intent = await tx.readIntent(input.intentId, true);
          if (!intent) reject("CANONICAL_INTENT_UNAVAILABLE");
          if (intent.state !== "AUTHORIZED") reject("CANONICAL_INTENT_ALREADY_USED");
          if (intent.nonce !== input.nonce || intent.digest !== input.digest) reject("CANONICAL_CLAIM_MISMATCH");
          await current(tx, intent, worker);
          const claimId = deps.randomId(), claimedAt = clock();
          if (!UUID.test(claimId)) reject("CANONICAL_PUBLICATION_UNAVAILABLE");
          live(intent.expiresAt);
          if (!await tx.claimIntent(intent.id, claimId, claimedAt)) reject("CANONICAL_INTENT_ALREADY_USED");
          const claimed: Gpt02CanonicalIntent = { ...intent, state: "CLAIMED", claimId, claimedAt };
          await tx.insertAudit({ action: "claim_canonical_worker_publication", intent: claimed });
          await current(tx, claimed, worker);
          return packet(claimed);
        });
        live(result.expiresAt); return result;
      });
    },
    checkClaim(worker: Gpt02CanonicalWorker, input: { intentId: string; claimId: string }) {
      return bounded(async () => {
        const result = await deps.transaction(async tx =>
          packet(await loadClaim(tx, worker, input.intentId, input.claimId, false, false)));
        live(result.expiresAt); return result;
      });
    },
    /** Authenticated, non-authorizing projection of exactly one previously
     * VERIFIED canonical publication. No worker-supplied DB row, no new claim,
     * no signing, credential changes or promotion to Owner Ledger E2E.
     *
     * This is valid only while the original <=60s authorization remains
     * current, its Owner/credential/ACK remain good, and an independent read
     * still verifies the exact published worker envelope.
     */
    verifiedSource(worker: Gpt02CanonicalWorker, input: { intentId: string; claimId: string }) {
      return bounded(async () => {
        if (!UUID.test(input.intentId) || !UUID.test(input.claimId)) reject("CANONICAL_INVALID_REQUEST");
        const { expiresAt, nativeRow } = await deps.transaction(async tx => {
          const intent = await tx.readIntent(input.intentId, false);
          if (!intent || intent.state !== "VERIFIED" || intent.claimId !== input.claimId ||
              !millis(intent.claimedAt) || !millis(intent.verifiedAt) ||
              intent.claimedAt < intent.authorizedAt || intent.claimedAt > intent.verifiedAt ||
              intent.verifiedAt >= intent.expiresAt || intent.verifiedAt > clock()) {
            reject("CANONICAL_CLAIM_MISMATCH");
          }
          await current(tx, intent, worker);
          const canonical = await deps.readCanonical({ ...worker, now: clock() });
          if (!canonical || canonical.proof.nonce !== intent.nonce || canonical.proof.digest !== intent.digest ||
              canonical.proof.credentialId !== intent.credentialId ||
              canonical.proof.credentialBinding !== intent.credentialBinding ||
              !sameEnvelope(intent.envelope, canonical.envelope)) {
            reject("CANONICAL_READBACK_NOT_VERIFIED");
          }
          // Recheck authority and expiry AFTER the independently verified file
          // read, while the exact DB row is still held FOR SHARE in this tx.
          await current(tx, intent, worker);
          return {
            expiresAt: intent.expiresAt,
            nativeRow: Object.freeze({
              id: intent.id, version: intent.version, scope: intent.scope,
              environment: intent.environment, project_id: intent.projectId,
              principal: intent.principal, canonical_path: intent.canonicalPath,
              owner_id: intent.ownerId, credential_id: intent.credentialId,
              credential_binding: intent.credentialBinding,
              nonce: intent.nonce, digest: intent.digest,
              envelope: intent.envelope, issuance_audit_id: intent.issuanceAuditId,
              ack_verified_at: intent.ackVerifiedAt,
              authorized_at: intent.authorizedAt, expires_at: intent.expiresAt,
              state: intent.state, claim_id: intent.claimId,
              claimed_at: intent.claimedAt, verified_at: intent.verifiedAt,
            }),
          };
        });
        live(expiresAt);
        return Object.freeze({
          state: "CANONICAL_VERIFIED_SOURCE_READBACK" as const,
          intent: nativeRow,
          ...GPT02_CANONICAL_DENIED_CAPABILITIES,
        });
      });
    },
    readback(worker: Gpt02CanonicalWorker, input: { intentId: string; claimId: string }) {
      return bounded(async () => {
        const { reply, expiresAt } = await deps.transaction(async tx => {
          const intent = await loadClaim(tx, worker, input.intentId, input.claimId, true, true);
          const canonical = await deps.readCanonical({ ...worker, now: clock() });
          if (!canonical || canonical.proof.nonce !== intent.nonce || canonical.proof.digest !== intent.digest ||
              canonical.proof.credentialId !== intent.credentialId || canonical.proof.credentialBinding !== intent.credentialBinding ||
              !sameEnvelope(intent.envelope, canonical.envelope)) reject("CANONICAL_READBACK_NOT_VERIFIED");
          // A file read is independent evidence; it never substitutes for current
          // Owner/credential authority or the still-fresh acknowledged lineage.
          await current(tx, intent, worker);
          const verifiedAt = intent.state === "VERIFIED" ? intent.verifiedAt : clock();
          if (!millis(verifiedAt) || verifiedAt < (intent.claimedAt ?? 0) || verifiedAt >= intent.expiresAt) {
            reject("CANONICAL_READBACK_NOT_VERIFIED");
          }
          if (intent.state !== "VERIFIED") {
            if (!await tx.verifyIntent(intent.id, input.claimId, verifiedAt)) reject("CANONICAL_CLAIM_MISMATCH");
            await tx.insertAudit({ action: "verify_canonical_worker_publication", intent: { ...intent, state: "VERIFIED", verifiedAt } });
          }
          live(intent.expiresAt);
          return { expiresAt: intent.expiresAt, reply: Object.freeze({ state: "CANONICAL_READBACK_VERIFIED" as const, intentId: intent.id,
            claimId: input.claimId, verifiedAt, ...GPT02_CANONICAL_DENIED_CAPABILITIES }) };
        });
        live(expiresAt); return reply;
      });
    },
  };
}
export type Gpt02CanonicalPublicationService = ReturnType<typeof createGpt02CanonicalPublicationService>;
