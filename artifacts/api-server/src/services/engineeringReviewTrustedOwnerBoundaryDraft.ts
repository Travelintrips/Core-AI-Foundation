/**
 * CST-DEV #1947 — UNMOUNTED TEST-ONLY trust-boundary composition.
 *
 * NOT an HTTP route. No app router imports this. Never registers credentials,
 * creates approval, changes DB grants, signs decisions, dispatches, or deploys.
 *
 * A future authorized HTTP adapter must extract sessionCookie from the
 * existing httpOnly internal_session cookie; it MUST NOT accept it, server
 * policy, owner ID, project, reviewer verdict or hashes from request body.
 */
import {
  createEngineeringOwnerSessionVerifierDraft,
  type EngineeringOwnerSessionDraftOptions,
} from "./engineeringReviewOwnerSessionVerifierDraft.js";
import {
  ENGINEERING_REVIEW_DRAFT_SCOPE,
  type PreflightInput,
  type TechnicalReviewEvidence,
} from "./engineeringReviewOwnerDraftPreflight.js";
import {
  createOwnerAtomicIntentDraft,
  OWNER_ATOMIC_DRAFT_INTENT,
  type AtomicDraftResult,
  type AtomicIntentDraftInput,
  type OwnerAtomicDraftStorePort,
} from "./engineeringReviewOwnerAtomicIntentDraft.js";

type TrustedServer = PreflightInput["server"];

export type TrustedReviewDraftConfig = Readonly<{
  reviewId: string;
  server: Readonly<TrustedServer>;
  devProjectId: string | undefined;
}>;

/** At request time, these providers MUST be server-owned and authenticated. */
export type TrustedOwnerDraftProviders = Readonly<{
  getServerSessionSecret: EngineeringOwnerSessionDraftOptions["getServerSessionSecret"];
  loadFreshInternalUser: EngineeringOwnerSessionDraftOptions["loadFreshInternalUser"];
  loadVerifiedTechnicalReview: () => Promise<TechnicalReviewEvidence | null>;
  verifyIndependentTechnicalReview: (
    evidence: TechnicalReviewEvidence,
  ) => Promise<boolean>;
  verifySessionCsrf: (input: {
    sessionToken: string;
    csrfToken: string;
    origin: string;
  }) => Promise<boolean>;
  store: OwnerAtomicDraftStorePort;
}>;

/** Values provided by the authenticated server HTTP adapter, NOT JSON body. */
export type TrustedOwnerDraftBrowserContext = Readonly<{
  method: string;
  origin: string | undefined;
  sessionCookie: string | undefined;
  csrfToken: string | undefined;
}>;

export type TrustedOwnerDraftConsume = TrustedOwnerDraftBrowserContext & Readonly<{
  /** The *only* browser-body values in a future authorized HTTP handler. */
  nonce: string;
  intent: string;
}>;

function noGo(): AtomicDraftResult {
  return {
    code: "NOT_ELIGIBLE",
    state: "BLOCKED",
    ownerIntentCaptured: false,
    ownerApprovalRecorded: false,
    implementationAuthorized: false,
    mergePermitted: false,
    dispatchPermitted: false,
    releaseDecision: "NO_GO",
  };
}

/** Reject all unrecognized request fields rather than silently dropping them. */
function exactContextKeys(value: object, confirmation: boolean): boolean {
  const expected = confirmation
    ? "csrfToken,intent,method,nonce,origin,sessionCookie"
    : "csrfToken,method,origin,sessionCookie";
  return Object.keys(value).sort().join(",") === expected;
}

/**
 * Trusted policy is snapshotted once. The technical review is fetched on
 * EVERY operation so a changed/revoked/revised review cannot be reused.
 * This is still NOT a signed attestation or an Owner decision operation.
 */
export function createTrustedOwnerIntentBoundaryDraft(
  config: TrustedReviewDraftConfig,
  deps: TrustedOwnerDraftProviders,
) {
  const server = Object.freeze({ ...config.server });
  const reviewId = config.reviewId;
  const verifier = createEngineeringOwnerSessionVerifierDraft({
    nodeEnv: server.nodeEnv,
    appEnv: server.appEnv,
    devProjectId: config.devProjectId,
    expectedOwnerId: server.expectedOwnerId,
    getServerSessionSecret: deps.getServerSessionSecret,
    loadFreshInternalUser: deps.loadFreshInternalUser,
  });

  const transaction = createOwnerAtomicIntentDraft(deps.store, {
    ...verifier,
    verifyIndependentTechnicalReview: deps.verifyIndependentTechnicalReview,
    verifySessionCsrf: deps.verifySessionCsrf,
  });

  async function input(context: TrustedOwnerDraftBrowserContext):
    Promise<AtomicIntentDraftInput | null> {
    if (context.method !== "POST") return null;
    // NEVER source trusted review/Owner metadata from a user request.
    let verifiedReview: TechnicalReviewEvidence | null;
    try {
      verifiedReview = await deps.loadVerifiedTechnicalReview();
    } catch {
      return null;
    }
    if (!verifiedReview) return null;
    const review = Object.freeze({
      reviewerAgent: verifiedReview.reviewerAgent,
      executorAgent: verifiedReview.executorAgent,
      recommendation: verifiedReview.recommendation,
      sourceSha: verifiedReview.sourceSha,
      designSha256: verifiedReview.designSha256,
      evidenceDigest: verifiedReview.evidenceDigest,
    });
    const preflight: PreflightInput = {
      server,
      review,
      request: {
        method: context.method,
        origin: context.origin,
        sessionCookie: context.sessionCookie,
        scope: ENGINEERING_REVIEW_DRAFT_SCOPE,
      },
    };
    return { reviewId, preflight, csrfToken: context.csrfToken };
  }

  async function issue(context: TrustedOwnerDraftBrowserContext):
    Promise<AtomicDraftResult> {
    if (!context || typeof context !== "object" ||
        Array.isArray(context) || !exactContextKeys(context, false)) {
      return noGo();
    }
    const args = await input(context);
    return args ? transaction.issue(args) : noGo();
  }

  async function consume(context: TrustedOwnerDraftConsume):
    Promise<AtomicDraftResult> {
    if (!context || typeof context !== "object" ||
        Array.isArray(context) || !exactContextKeys(context, true) ||
        context.intent !== OWNER_ATOMIC_DRAFT_INTENT ||
        typeof context.nonce !== "string") {
      return noGo();
    }
    const args = await input(context);
    return args ? transaction.consume({
      ...args,
      nonce: context.nonce,
      intent: context.intent,
    }) : noGo();
  }

  return { issue, consume };
}
