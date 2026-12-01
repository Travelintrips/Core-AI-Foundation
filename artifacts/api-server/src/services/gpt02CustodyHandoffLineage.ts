import { verifyGpt02CustodyWorkerAttestation, type VerifiedGpt02CustodyWorker } from "./gpt02ReaderCustodyAttestation.js";

const ACK_MAX_AGE_MS = 60_000;
const WORKER_MAX_VALIDITY_MS = 60 * 60_000;
const SHA = /^[a-f0-9]{64}$/;

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(k => typeof k !== "string" || !keys.includes(k))) return null;
  for (const name of keys) {
    const d = Object.getOwnPropertyDescriptor(value, name);
    if (!d || !("value" in d) || !d.enumerable) return null;
  }
  return value as Record<string, unknown>;
}
function millis(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

type Input = Readonly<{
  publisherDocument: unknown;
  mailbox: unknown;
  authenticatedCredentialId: string;
  authenticatedCredentialBinding: string;
  trustedIssuerPublicDerB64: string | undefined;
  trustedIssuerSha256: string | undefined;
  now: number;
}>;

/**
 * Public-only preparation contract. The recorded runtime ACK does not grant
 * reader access, authenticate a new session or authorize DBA issuance.
 * No files, credentials, signing keys, database or network are accessed here.
 */
export function verifyGpt02AcknowledgedPublisherLineage(input: Input): VerifiedGpt02CustodyWorker | null {
  try {
    if (!millis(input.now)) return null;
    const state = exact(input.mailbox, ["version","reservation","pending","verifiedAt","readbackLost"]);
    if (!state || state.version !== 1 || state.reservation !== null || state.readbackLost !== false ||
        !millis(state.verifiedAt) || state.verifiedAt > input.now || input.now - state.verifiedAt > ACK_MAX_AGE_MS) return null;
    const pending = exact(state.pending, ["ownerId","envelope","digest"]);
    if (!pending || typeof pending.ownerId !== "number" || !Number.isSafeInteger(pending.ownerId) || pending.ownerId <= 0 ||
        typeof pending.digest !== "string" || !SHA.test(pending.digest)) return null;
    const proof = verifyGpt02CustodyWorkerAttestation({ ...input, document: input.publisherDocument });
    const expected = verifyGpt02CustodyWorkerAttestation({ ...input, document: pending.envelope });
    if (!proof || !expected || proof.digest !== pending.digest || proof.digest !== expected.digest ||
        proof.nonce !== expected.nonce || proof.credentialId !== expected.credentialId ||
        proof.credentialBinding !== expected.credentialBinding || proof.notBefore !== expected.notBefore ||
        proof.expiresAt !== expected.expiresAt || proof.expiresAt - proof.notBefore > WORKER_MAX_VALIDITY_MS ||
        state.verifiedAt < proof.notBefore || state.verifiedAt >= proof.expiresAt) return null;
    const decoded = Buffer.from(proof.nonce, "base64url");
    if (decoded.length !== 32 || decoded.toString("base64url") !== proof.nonce) return null;
    const publisher = exact(input.publisherDocument, ["receipt","signature"]);
    const issued = exact(pending.envelope, ["receipt","signature"]);
    if (!publisher || !issued || publisher.signature !== issued.signature) return null;
    return proof;
  } catch { return null; }
}

/** An existing independently verified canonical proof is still required.
 * This function cannot promote a pilot or substitute it for custody evidence.
 */
export function matchesCanonicalGpt02WorkerLineage(
  canonical: VerifiedGpt02CustodyWorker | null,
  acknowledged: VerifiedGpt02CustodyWorker | null,
): boolean {
  return !!canonical && !!acknowledged &&
    canonical.digest === acknowledged.digest && canonical.nonce === acknowledged.nonce &&
    canonical.credentialId === acknowledged.credentialId && canonical.credentialBinding === acknowledged.credentialBinding &&
    canonical.notBefore === acknowledged.notBefore && canonical.expiresAt === acknowledged.expiresAt;
}
