/**
 * Issue #1947 CST-DEV: UNMOUNTED, TEST-ONLY Owner browser intent challenge.
 *
 * A bounded, in-memory challenge can exercise the security contract without
 * creating an approval, DB write, audit receipt, reviewer attestation or lease.
 * NEVER treat this module as a production-ready, multi-replica nonce store.
 * NO router imports this file. No owner action or privilege is granted here.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  evaluateEngineeringOwnerDraftPreflight,
  type PreflightInput,
  type PreflightVerifierPorts,
} from "./engineeringReviewOwnerDraftPreflight.js";

export const DRAFT_REVIEW_INTENT = "ACKNOWLEDGE_DRAFT_REVIEW_ONLY" as const;
const TTL_MS = 90_000;
const MAX_PENDING = 32;
const NONCE = /^[0-9a-f]{48}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface DraftOwnerChallengePorts extends PreflightVerifierPorts {
  /** A real adapter must verify session-bound CSRF, not trust a body boolean. */
  verifySessionCsrf(input: Readonly<{
    sessionToken: string;
    csrfToken: string;
    origin: string;
  }>): Promise<boolean>;
}

export interface DraftOwnerChallengeInput {
  /** All preflight.server and preflight.review fields must be server-owned. */
  preflight: PreflightInput;
  csrfToken: string | undefined;
}

export interface DraftOwnerChallengeConfirmation extends DraftOwnerChallengeInput {
  challenge: string;
  intent: string;
}

export type DraftOwnerChallengeCode =
  | "DRAFT_PREFLIGHT_NOT_ELIGIBLE"
  | "DRAFT_CSRF_NOT_VERIFIED"
  | "DRAFT_TIME_INVALID"
  | "DRAFT_CHALLENGE_CAPACITY_REACHED"
  | "DRAFT_CHALLENGE_ISSUED"
  | "DRAFT_CHALLENGE_INVALID"
  | "DRAFT_CHALLENGE_EXPIRED_OR_REPLAYED"
  | "DRAFT_INTENT_INVALID"
  | "DRAFT_CHALLENGE_BINDING_MISMATCH"
  | "DRAFT_OWNER_INTENT_CAPTURED";

export interface DraftOwnerChallengeResult {
  code: DraftOwnerChallengeCode;
  state: "BLOCKED" | "TEST_ONLY";
  challenge?: string;
  expiresAtMs?: number;
  ownerIntentCaptured: boolean;
  ownerApprovalRecorded: false;
  implementationAuthorized: false;
  mergePermitted: false;
  dispatchPermitted: false;
  releaseDecision: "NO_GO";
}

interface PendingChallenge {
  nonceHash: string;
  sessionHash: string;
  bindingHash: string;
  ownerId: number;
  expiresAtMs: number;
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fixedHashEqual(a: string, b: string): boolean {
  if (!SHA256.test(a) || !SHA256.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function blocked(code: DraftOwnerChallengeCode): DraftOwnerChallengeResult {
  return {
    code,
    state: "BLOCKED",
    ownerIntentCaptured: false,
    ownerApprovalRecorded: false,
    implementationAuthorized: false,
    mergePermitted: false,
    dispatchPermitted: false,
    releaseDecision: "NO_GO",
  };
}

/** Fixed-order, versioned fingerprint; not an approval signature. */
function contextFingerprint(input: DraftOwnerChallengeInput): string {
  const p = input.preflight;
  return hash(JSON.stringify({
    protocol: "CST_DEV_1947_UNMOUNTED_DRAFT_INTENT_V1",
    ownerId: p.server.expectedOwnerId,
    scope: p.request.scope,
    method: p.request.method,
    origin: p.request.origin,
    sourceSha: p.server.expectedSourceSha,
    designSha256: p.server.expectedDesignSha256,
    reviewer: p.review.reviewerAgent,
    executor: p.review.executorAgent,
    technicalRecommendation: p.review.recommendation,
    evidenceDigest: p.review.evidenceDigest,
  }));
}

async function passesBrowserChecks(
  input: DraftOwnerChallengeInput,
  ports: DraftOwnerChallengePorts,
  nowMs: number,
): Promise<boolean> {
  const preflight = await evaluateEngineeringOwnerDraftPreflight(
    input.preflight, ports, nowMs,
  );
  if (preflight.code !== "DRAFT_PREFLIGHT_ELIGIBLE") return false;
  const token = input.preflight.request.sessionCookie;
  const origin = input.preflight.request.origin;
  if (!token || !origin || !input.csrfToken) return false;
  try {
    return await ports.verifySessionCsrf({
      sessionToken: token,
      csrfToken: input.csrfToken,
      origin,
    }) === true;
  } catch {
    return false;
  }
}

/**
 * Instantiate only for synthetic, single-process QA. State is never persisted.
 * A real approval protocol needs a separately authorized, durable nonce ledger,
 * trusted CSRF/session adapter, Owner action, and atomic audit transaction.
 */
export function createEngineeringOwnerDraftChallengeStore() {
  const pending = new Map<string, PendingChallenge>();

  function prune(nowMs: number): void {
    for (const [key, entry] of pending) {
      if (entry.expiresAtMs <= nowMs) pending.delete(key);
    }
  }

  async function issue(
    input: DraftOwnerChallengeInput,
    ports: DraftOwnerChallengePorts,
    nowMs = Date.now(),
  ): Promise<DraftOwnerChallengeResult> {
    if (!Number.isFinite(nowMs)) return blocked("DRAFT_TIME_INVALID");
    const preflight = await evaluateEngineeringOwnerDraftPreflight(
      input.preflight, ports, nowMs,
    );
    if (preflight.code !== "DRAFT_PREFLIGHT_ELIGIBLE") {
      return blocked("DRAFT_PREFLIGHT_NOT_ELIGIBLE");
    }
    const token = input.preflight.request.sessionCookie;
    const origin = input.preflight.request.origin;
    if (!token || !origin || !input.csrfToken) {
      return blocked("DRAFT_CSRF_NOT_VERIFIED");
    }
    try {
      if (await ports.verifySessionCsrf({
        sessionToken: token,
        csrfToken: input.csrfToken,
        origin,
      }) !== true) return blocked("DRAFT_CSRF_NOT_VERIFIED");
    } catch {
      return blocked("DRAFT_CSRF_NOT_VERIFIED");
    }

    prune(nowMs);
    const ownerId = input.preflight.server.expectedOwnerId;
    const bindingHash = contextFingerprint(input);

    // A newer challenge invalidates any older challenge for the same Owner
    // and review context. Cross-Owner challenges are not affected.
    for (const [key, entry] of pending) {
      if (entry.ownerId === ownerId &&
          fixedHashEqual(entry.bindingHash, bindingHash)) {
        pending.delete(key);
      }
    }
    if (pending.size >= MAX_PENDING) {
      return blocked("DRAFT_CHALLENGE_CAPACITY_REACHED");
    }

    const challenge = randomBytes(24).toString("hex");
    const key = hash(challenge);
    const expiresAtMs = nowMs + TTL_MS;
    pending.set(key, {
      nonceHash: key,
      sessionHash: hash(token),
      bindingHash,
      ownerId,
      expiresAtMs,
    });
    return {
      code: "DRAFT_CHALLENGE_ISSUED",
      state: "TEST_ONLY",
      challenge,
      expiresAtMs,
      ownerIntentCaptured: false,
      ownerApprovalRecorded: false,
      implementationAuthorized: false,
      mergePermitted: false,
      dispatchPermitted: false,
      releaseDecision: "NO_GO",
    };
  }

  async function consume(
    input: DraftOwnerChallengeConfirmation,
    ports: DraftOwnerChallengePorts,
    nowMs = Date.now(),
  ): Promise<DraftOwnerChallengeResult> {
    if (!Number.isFinite(nowMs)) return blocked("DRAFT_TIME_INVALID");
    // This must be revalidated on every confirmation, including a fresh
    // database lookup of the internal Owner's role and account status.
    if (!await passesBrowserChecks(input, ports, nowMs)) {
      return blocked("DRAFT_PREFLIGHT_NOT_ELIGIBLE");
    }
    if (!NONCE.test(input.challenge)) {
      return blocked("DRAFT_CHALLENGE_INVALID");
    }
    const key = hash(input.challenge);
    const entry = pending.get(key);
    // Synchronously consume before any comparison to prevent a successful
    // replay in a single JS process, even if the caller's context is wrong.
    if (entry) pending.delete(key);
    if (!entry || entry.expiresAtMs <= nowMs) {
      return blocked("DRAFT_CHALLENGE_EXPIRED_OR_REPLAYED");
    }
    if (input.intent !== DRAFT_REVIEW_INTENT) {
      return blocked("DRAFT_INTENT_INVALID");
    }
    const token = input.preflight.request.sessionCookie;
    if (!token ||
        entry.ownerId !== input.preflight.server.expectedOwnerId ||
        !fixedHashEqual(entry.nonceHash, key) ||
        !fixedHashEqual(entry.sessionHash, hash(token)) ||
        !fixedHashEqual(entry.bindingHash, contextFingerprint(input))) {
      return blocked("DRAFT_CHALLENGE_BINDING_MISMATCH");
    }

    return {
      code: "DRAFT_OWNER_INTENT_CAPTURED",
      state: "TEST_ONLY",
      ownerIntentCaptured: true,
      ownerApprovalRecorded: false,
      implementationAuthorized: false,
      mergePermitted: false,
      dispatchPermitted: false,
      releaseDecision: "NO_GO",
    };
  }

  return { issue, consume };
}
