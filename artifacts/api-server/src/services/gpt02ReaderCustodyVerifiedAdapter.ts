import {
  ProtectedRuntimeFileError as CustodyFileError,
  readProtectedRuntimeFile,
  inspectProtectedRuntimeFile,
} from "./gpt02ProtectedRuntimeFile.js";
import { assertDevelopmentDatabaseIsolation, pool } from "@workspace/db";
import {
  verifyGpt02CustodyWorkerAttestation,
  verifyGpt02DbaCustodyReceipt,
  GPT02_WORKER_ATTESTATION_TARGET,
  type VerifiedGpt02CustodyWorker,
} from "./gpt02ReaderCustodyAttestation.js";

const PRINCIPAL = "openclaw-vps-main";
const PROJECT = "xssrfshdrtdfupgqwfdw";
export const GPT02_CUSTODY_FILES = Object.freeze({
  worker: "/run/credentials/gpt02-reader-custody/worker-attestation.json",
  handoffWorker: "/var/lib/gpt02-worker-proof-public-dev/worker-attestation.json",
  dba: "/run/credentials/gpt02-reader-custody/issuer-receipt.json",
  reader: "/run/credentials/gpt02-owner-ledger-reader/reader.json",
});
const MAX_RECEIPT_BYTES = 8_192;
const MAX_READER_BYTES = 4_096;

export type CustodyVerification = Readonly<{ verified: boolean; reason?: string }>;
export type CustodyReceiptVerification = CustodyVerification & Readonly<{ receiptId: string | null }>;
export type CustodyAttestationRequest = Readonly<{
  state: "AWAITING_AUTHORIZED_WORKER_ATTESTOR";
  unsignedRequest: typeof GPT02_WORKER_ATTESTATION_TARGET & { credentialId: string; credentialBinding: string };
  authorizationGranted: false;
  issuerAttestationVerified: false;
  credentialIssuedByBroker: false;
  signingPermitted: false;
  dispatchPermitted: false;
}>;

/** Retain the configured adapter's existing public error contract. */
export { ProtectedRuntimeFileError as CustodyFileError } from "./gpt02ProtectedRuntimeFile.js";

/** Only non-secret, signed evidence is read. The reader credential is inspected
 * through descriptor metadata only; this module never reads its contents. */
export async function readProtectedGpt02CustodyDocument(kind: "worker" | "handoffWorker" | "dba"): Promise<unknown> {
  const bytes = await readProtectedRuntimeFile(GPT02_CUSTODY_FILES[kind], {
    maxBytes: MAX_RECEIPT_BYTES, forbiddenPermissionBits: 0o077,
  });
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new CustodyFileError("INVALID"); }
}

export async function inspectProtectedGpt02ReaderMount(): Promise<void> {
  await inspectProtectedRuntimeFile(GPT02_CUSTODY_FILES.reader, {
    maxBytes: MAX_READER_BYTES, forbiddenPermissionBits: 0o077,
  });
}

export interface Gpt02CustodyRuntimeDeps {
  environment: () => NodeJS.ProcessEnv;
  verifyDatabaseIsolation: () => void;
  readDocument: (kind: "worker" | "handoffWorker" | "dba") => Promise<unknown>;
  inspectReaderMount: () => Promise<void>;
  now: () => number;
}

function verifyRuntimeDatabaseIsolation(): void {
  // Validate the configured pool, not a request field or a claimed project name.
  assertDevelopmentDatabaseIsolation(pool.options.connectionString ?? "", {
    APP_ENV: "development", SUPABASE_URL_DEV: `https://${PROJECT}.supabase.co`,
  });
}

/** Dependency injection is for isolated tests; the mounted factory below uses
 * the fixed filesystem and the real pool. No caller can select paths or keys. */
export function createGpt02ReaderCustodyRuntime(overrides: Partial<Gpt02CustodyRuntimeDeps> = {}) {
  const deps: Gpt02CustodyRuntimeDeps = {
    environment: () => process.env,
    verifyDatabaseIsolation: verifyRuntimeDatabaseIsolation,
    readDocument: readProtectedGpt02CustodyDocument,
    inspectReaderMount: inspectProtectedGpt02ReaderMount,
    now: Date.now,
    ...overrides,
  };

  function context(): NodeJS.ProcessEnv {
    const env = deps.environment();
    if (env.APP_ENV !== "development" || env.NODE_ENV === "production") throw new Error("CUSTODY_DEV_ENVIRONMENT_REQUIRED");
    try { deps.verifyDatabaseIsolation(); }
    catch { throw new Error("CUSTODY_DEV_DATABASE_UNVERIFIED"); }
    return env;
  }

  async function worker(serviceId: string, principal: string, binding?: string, handoffOnly = false): Promise<{
    status: CustodyVerification; proof: VerifiedGpt02CustodyWorker | null; env?: NodeJS.ProcessEnv;
  }> {
    let env: NodeJS.ProcessEnv;
    try { env = context(); }
    catch (error) {
      const reason = error instanceof Error && error.message === "CUSTODY_DEV_ENVIRONMENT_REQUIRED"
        ? error.message : "CUSTODY_DEV_DATABASE_UNVERIFIED";
      return { status: { verified: false, reason }, proof: null };
    }
    if (principal !== PRINCIPAL || !binding) return { status: { verified: false, reason: "CUSTODY_WORKER_TOKEN_NOT_BOUND" }, proof: null };
    if (!env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64 || !env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256) {
      return { status: { verified: false, reason: "CUSTODY_ATTESTOR_NOT_CONFIGURED" }, proof: null };
    }
    // The isolated pilot can acknowledge public evidence, never confer
    // legacy reader/DBA authority or fall back to another proof location.
    if (handoffOnly && (env.NODE_ENV !== "development" ||
        env.GPT02_DEV_CUSTODY_HANDOFF_ENABLED !== "true")) {
      return { status: { verified: false, reason: "CUSTODY_HANDOFF_DISABLED" }, proof: null };
    }
    let document: unknown;
    try { document = await deps.readDocument(handoffOnly ? "handoffWorker" : "worker"); }
    catch (error) {
      return { status: { verified: false, reason: error instanceof CustodyFileError && error.code === "MISSING"
        ? "CUSTODY_ATTESTATION_NOT_INSTALLED" : "CUSTODY_ATTESTATION_FILE_REJECTED" }, proof: null };
    }
    const proof = verifyGpt02CustodyWorkerAttestation({
      document, trustedIssuerPublicDerB64: env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64,
      trustedIssuerSha256: env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256,
      authenticatedCredentialId: serviceId, authenticatedCredentialBinding: binding, now: deps.now(),
    });
    return { status: { verified: !!proof, ...(proof ? {} : { reason: "CUSTODY_ATTESTATION_REJECTED" }) }, proof, env };
  }

  return {
    verifyRuntimeIsolation(): void { context(); },
    async prepareAttestationRequest(serviceId: string, principal: string, binding?: string): Promise<CustodyAttestationRequest> {
      context();
      if (principal !== PRINCIPAL || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(serviceId) ||
          !binding || !/^[a-f0-9]{64}$/.test(binding)) throw new Error("CUSTODY_WORKER_TOKEN_NOT_BOUND");
      // Bootstrap information for the authorized attestor. This is neither a
      // canonical-identity attestation nor a registration/grant/DBA request.
      return {
        state: "AWAITING_AUTHORIZED_WORKER_ATTESTOR",
        unsignedRequest: { ...GPT02_WORKER_ATTESTATION_TARGET, credentialId: serviceId, credentialBinding: binding },
        authorizationGranted: false, issuerAttestationVerified: false,
        credentialIssuedByBroker: false, signingPermitted: false, dispatchPermitted: false,
      };
    },
    async readVerifiedWorkerProof(serviceId: string, principal: string, binding?: string): Promise<VerifiedGpt02CustodyWorker | null> {
      return (await worker(serviceId, principal, binding, true)).proof;
    },
    async verifyWorkerAttestation(serviceId: string, principal: string, binding?: string): Promise<CustodyVerification> {
      return (await worker(serviceId, principal, binding)).status;
    },
    async readDbaCustodyReceipt(serviceId: string, principal: string, binding?: string): Promise<CustodyReceiptVerification> {
      // Re-read every request, including after authorization. Removal/expiry or
      // token rotation cannot leave a cached grant behind.
      const current = await worker(serviceId, principal, binding);
      if (!current.proof || !current.env) return { ...current.status, receiptId: null };
      const env = current.env;
      if (!env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64 || !env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256) {
        return { verified: false, receiptId: null, reason: "CUSTODY_DBA_ATTESTOR_NOT_CONFIGURED" };
      }
      if (env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256 === env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256) {
        return { verified: false, receiptId: null, reason: "CUSTODY_ISSUER_DOMAINS_NOT_SEPARATE" };
      }
      let document: unknown;
      try { document = await deps.readDocument("dba"); }
      catch (error) {
        return { verified: false, receiptId: null, reason: error instanceof CustodyFileError && error.code === "MISSING"
          ? "CUSTODY_DBA_RECEIPT_NOT_INSTALLED" : "CUSTODY_DBA_RECEIPT_FILE_REJECTED" };
      }
      const receipt = verifyGpt02DbaCustodyReceipt({
        document, trustedIssuerPublicDerB64: env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64,
        trustedIssuerSha256: env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256, verifiedWorker: current.proof, now: deps.now(),
      });
      if (!receipt.verified) return { ...receipt, reason: "CUSTODY_DBA_RECEIPT_REJECTED" };
      try { await deps.inspectReaderMount(); }
      catch (error) {
        return { verified: false, receiptId: null, reason: error instanceof CustodyFileError && error.code === "MISSING"
          ? "CUSTODY_READER_CREDENTIAL_NOT_MOUNTED" : "CUSTODY_READER_CREDENTIAL_FILE_REJECTED" };
      }
      // Filesystem IO may cross the validity boundary. Make the final decision
      // against the current clock after the last asynchronous prerequisite.
      const finalReceipt = verifyGpt02DbaCustodyReceipt({
        document, trustedIssuerPublicDerB64: env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64,
        trustedIssuerSha256: env.GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256, verifiedWorker: current.proof, now: deps.now(),
      });
      return finalReceipt.verified ? finalReceipt : { ...finalReceipt, reason: "CUSTODY_DBA_RECEIPT_REJECTED" };
    },
  };
}

/** Canonical factory retained from PR #1813; one adapter and no V1 fallback. */
export function createConfiguredGpt02ReaderCustodyAdapter() {
  return createGpt02ReaderCustodyRuntime();
}
