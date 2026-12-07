/**
 * Issue #1947 CST-DEV — UNMOUNTED, TEST-ONLY durable-transaction contract.
 *
 * The implementing database transaction is intentionally NOT provided here.
 * This module accepts only a trusted atomic store port and verifier callbacks.
 * It neither connects to Postgres, writes tables, records an Owner approval,
 * imports an application route, nor grants any operational authority.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  evaluateEngineeringOwnerDraftPreflight,
  type PreflightInput,
  type PreflightVerifierPorts,
} from "./engineeringReviewOwnerDraftPreflight.js";

export const OWNER_ATOMIC_DRAFT_INTENT = "ACKNOWLEDGE_DRAFT_REVIEW_ONLY" as const;
const DRAFT_NONCE = /^[0-9a-f]{48}$/;
const REVIEW_ID = /^issue1947-[a-z0-9][a-z0-9-]{2,60}$/;
const TTL_MS = 90_000;

export interface AtomicIntentDraftInput {
  /** Server-created review ID, not supplied by an HTTP request body. */
  reviewId: string;
  /** Preflight.server and .review must be server-authored, not request inputs. */
  preflight: PreflightInput;
  csrfToken: string | undefined;
}

export interface AtomicIntentDraftConfirm extends AtomicIntentDraftInput {
  nonce: string;
  intent: string;
}

export interface AtomicIssueRow {
  reviewId: string;
  ownerId: number;
  nonceSha256: string;
  sessionSha256: string;
  bindingSha256: string;
  expiresAtMs: number;
}

export interface AtomicConsumeRow extends Omit<AtomicIssueRow, "expiresAtMs"> {
  /** Server time for DB expiry check. Not a nonce expiry supplied by caller. */
  attemptedAtMs: number;
  intent: typeof OWNER_ATOMIC_DRAFT_INTENT;
}

export interface OwnerAtomicDraftStorePort {
  /**
   * This MUST be one database transaction with unique nonce/review scope.
   * An issue invalidates a preceding outstanding challenge for this review
   * and owner, atomically with inserting the new challenge.
   * Must return ISSUE_STORED only after durable commit success.
   */
  issueReplacingPrevious(row: AtomicIssueRow): Promise<"ISSUE_STORED" | "DENIED">;

  /**
   * Must be ONE SQL transaction: conditionally consume exactly one unexpired
   * PENDING nonce bound to same owner/session/context, then append ONE intent
   * audit row and COMMIT. On audit INSERT failure, ROLLBACK nonce consumption.
   * Incomplete/uncertain commits require a readback, never blind retries.
   * Must remain unique across replicas and service restart.
   */
  consumeAndAppendIntentOnce(row: AtomicConsumeRow): Promise<
    "INTENT_CAPTURED" | "EXPIRED_OR_REPLAYED" | "BINDING_MISMATCH"
  >;
}

export interface OwnerAtomicDraftVerifierPorts extends PreflightVerifierPorts {
  verifySessionCsrf(input: {
    sessionToken: string;
    csrfToken: string;
    origin: string;
  }): Promise<boolean>;
}

export type AtomicDraftResultCode =
  | "NOT_ELIGIBLE"
  | "CSRF_INVALID"
  | "REVIEW_SCOPE_INVALID"
  | "STORE_UNAVAILABLE"
  | "DRAFT_NONCE_ISSUED"
  | "NONCE_INVALID"
  | "INTENT_INVALID"
  | "NONCE_EXPIRED_OR_REPLAYED"
  | "NONCE_BINDING_MISMATCH"
  | "DRAFT_INTENT_CAPTURED";

export interface AtomicDraftResult {
  code: AtomicDraftResultCode;
  state: "BLOCKED" | "TEST_ONLY";
  nonce?: string;
  expiresAtMs?: number;
  ownerIntentCaptured: boolean;
  ownerApprovalRecorded: false;
  implementationAuthorized: false;
  mergePermitted: false;
  dispatchPermitted: false;
  releaseDecision: "NO_GO";
}

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}
function result(
  code: AtomicDraftResultCode,
  additional: Partial<Pick<AtomicDraftResult, "nonce" | "expiresAtMs">> = {},
): AtomicDraftResult {
  return {
    code,
    state: code === "DRAFT_NONCE_ISSUED" || code === "DRAFT_INTENT_CAPTURED" ? "TEST_ONLY" : "BLOCKED",
    ownerIntentCaptured: code === "DRAFT_INTENT_CAPTURED",
    ownerApprovalRecorded: false,
    implementationAuthorized: false,
    mergePermitted: false,
    dispatchPermitted: false,
    releaseDecision: "NO_GO",
    ...additional,
  };
}

function bindingSha256(input: AtomicIntentDraftInput): string {
  const { server, request, review } = input.preflight;
  return sha256(JSON.stringify({
    protocol: "CST_DEV_ISSUE1947_ATOMIC_INTENT_DRAFT_V1",
    reviewId: input.reviewId,
    ownerId: server.expectedOwnerId,
    scope: request.scope,
    origin: request.origin,
    sourceSha: server.expectedSourceSha,
    designSha256: server.expectedDesignSha256,
    reviewerAgent: review.reviewerAgent,
    executorAgent: review.executorAgent,
    recommendation: review.recommendation,
    technicalEvidenceSha256: review.evidenceDigest,
  }));
}

async function verify(
  input: AtomicIntentDraftInput,
  auth: OwnerAtomicDraftVerifierPorts,
  nowMs: number,
): Promise<boolean> {
  if (!Number.isFinite(nowMs) || !REVIEW_ID.test(input.reviewId)) return false;
  const status = await evaluateEngineeringOwnerDraftPreflight(input.preflight, auth, nowMs);
  if (status.code !== "DRAFT_PREFLIGHT_ELIGIBLE") return false;
  const sessionToken = input.preflight.request.sessionCookie;
  const origin = input.preflight.request.origin;
  if (!sessionToken || !origin || !input.csrfToken) return false;
  try {
    return await auth.verifySessionCsrf({
      sessionToken, csrfToken: input.csrfToken, origin,
    }) === true;
  } catch {
    return false;
  }
}

/**
 * No store implementation is imported; dependency injection is NEVER a
 * client authority boundary. Only server-owned, least-privilege adapters may
 * implement these ports. A positive result is synthetic intent, NOT consent.
 */
export function createOwnerAtomicIntentDraft(
  store: OwnerAtomicDraftStorePort,
  auth: OwnerAtomicDraftVerifierPorts,
) {
  async function issue(
    input: AtomicIntentDraftInput,
    nowMs = Date.now(),
  ): Promise<AtomicDraftResult> {
    if (!REVIEW_ID.test(input.reviewId)) return result("REVIEW_SCOPE_INVALID");
    if (!await verify(input, auth, nowMs)) return result("NOT_ELIGIBLE");

    const session = input.preflight.request.sessionCookie;
    if (!session) return result("NOT_ELIGIBLE");
    const nonce = randomBytes(24).toString("hex");
    const expiresAtMs = nowMs + TTL_MS;
    const row: AtomicIssueRow = {
      reviewId: input.reviewId,
      ownerId: input.preflight.server.expectedOwnerId,
      nonceSha256: sha256(nonce),
      sessionSha256: sha256(session),
      bindingSha256: bindingSha256(input),
      expiresAtMs,
    };
    try {
      if (await store.issueReplacingPrevious(row) !== "ISSUE_STORED") {
        return result("STORE_UNAVAILABLE");
      }
    } catch {
      return result("STORE_UNAVAILABLE");
    }
    return result("DRAFT_NONCE_ISSUED", { nonce, expiresAtMs });
  }

  async function consume(
    input: AtomicIntentDraftConfirm,
    nowMs = Date.now(),
  ): Promise<AtomicDraftResult> {
    if (!REVIEW_ID.test(input.reviewId)) return result("REVIEW_SCOPE_INVALID");
    if (!await verify(input, auth, nowMs)) return result("NOT_ELIGIBLE");
    if (!DRAFT_NONCE.test(input.nonce)) return result("NONCE_INVALID");
    if (input.intent !== OWNER_ATOMIC_DRAFT_INTENT) return result("INTENT_INVALID");
    const session = input.preflight.request.sessionCookie;
    if (!session) return result("NOT_ELIGIBLE");
    const row: AtomicConsumeRow = {
      reviewId: input.reviewId,
      ownerId: input.preflight.server.expectedOwnerId,
      nonceSha256: sha256(input.nonce),
      sessionSha256: sha256(session),
      bindingSha256: bindingSha256(input),
      attemptedAtMs: nowMs, // DB must check stored expires_at > trusted DB time
      intent: OWNER_ATOMIC_DRAFT_INTENT,
    };
    try {
      const state = await store.consumeAndAppendIntentOnce(row);
      if (state === "INTENT_CAPTURED") return result("DRAFT_INTENT_CAPTURED");
      if (state === "BINDING_MISMATCH") return result("NONCE_BINDING_MISMATCH");
      return result("NONCE_EXPIRED_OR_REPLAYED");
    } catch {
      return result("STORE_UNAVAILABLE");
    }
  }
  return { issue, consume };
}
