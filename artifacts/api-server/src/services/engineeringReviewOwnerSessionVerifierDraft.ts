/**
 * Issue #1947 CST-DEV — UNMOUNTED, REVIEW-ONLY strict Owner cookie verifier.
 *
 * This is NOT a new login flow, live route, approval service or credential.
 * It reuses the existing internal_session JWT (HS256, numeric sub) issued by
 * internalAuthService. The current general verifySessionToken only checks
 * numeric sub; a distinct purpose-tagged magic-login/password-reset JWT must
 * NOT be accepted as an engineering Owner browser session.
 *
 * Keep this module unmounted until source/design and authenticated Owner
 * bootstrap have been separately approved. No DB writes or dispatch here.
 */
import jwt from "jsonwebtoken";
import type {
  FreshInternalUser,
  SignedSessionEvidence,
} from "./engineeringReviewOwnerDraftPreflight.js";

const EXPECTED_PROJECT = "xssrfshdrtdfupgqwfdw";
const OWNER_SESSION_MAX_AGE = "20m";
const SESSION_FORMAT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const EXISTING_SESSION_MAX_LIFETIME_SEC = 12 * 60 * 60;

/** This adapter MUST be constructed only from trusted server-side config. */
export interface EngineeringOwnerSessionDraftOptions {
  nodeEnv: string | undefined;
  appEnv: string | undefined;
  devProjectId: string | undefined;
  expectedOwnerId: number;
  getServerSessionSecret(): string | undefined;
  /** Re-read the actual internal_users row, never claims from JWT or body. */
  loadFreshInternalUser(userId: number): Promise<
    (FreshInternalUser & { mustChangePassword?: boolean }) | null
  >;
}

export function createEngineeringOwnerSessionVerifierDraft(
  options: EngineeringOwnerSessionDraftOptions,
) {
  async function loadCurrentInternalUser(id: number): Promise<FreshInternalUser | null> {
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    try {
      return await options.loadFreshInternalUser(id);
    } catch {
      return null;
    }
  }

  async function verifySignedSession(
    token: string,
  ): Promise<SignedSessionEvidence | null> {
    if (options.nodeEnv !== "development" ||
        options.appEnv !== "development" ||
        options.devProjectId !== EXPECTED_PROJECT ||
        !Number.isSafeInteger(options.expectedOwnerId) ||
        options.expectedOwnerId <= 0 ||
        typeof token !== "string" ||
        token.length < 48 || token.length > 4096 ||
        !SESSION_FORMAT.test(token)) {
      return null;
    }

    let secret: string | undefined;
    try {
      secret = options.getServerSessionSecret();
    } catch {
      return null;
    }
    if (typeof secret !== "string" || secret.length < 32) return null;

    let claims: Record<string, unknown>;
    try {
      const decoded = jwt.verify(token, secret, {
        algorithms: ["HS256"],
        maxAge: OWNER_SESSION_MAX_AGE,
        clockTolerance: 0,
      });
      if (typeof decoded !== "object" || decoded === null ||
          Array.isArray(decoded)) return null;
      claims = decoded as unknown as Record<string, unknown>;
    } catch {
      return null;
    }

    // issueSessionToken() signs {sub: numeric user ID} with exactly iat/exp.
    // Reject purpose-tagged password_reset and magic_login JWTs signed with
    // the SAME existing SESSION_SECRET. Also reject forged extra auth claims.
    if (Object.keys(claims).sort().join(",") !== "exp,iat,sub" ||
        !Number.isSafeInteger(claims["sub"]) ||
        !Number.isSafeInteger(claims["iat"]) ||
        !Number.isSafeInteger(claims["exp"]) ||
        claims["sub"] !== options.expectedOwnerId) {
      return null;
    }

    const issuedAtMs = Number(claims["iat"]) * 1000;
    const expiresAtMs = Number(claims["exp"]) * 1000;
    const nowMs = Date.now();
    if (!Number.isSafeInteger(issuedAtMs) ||
        !Number.isSafeInteger(expiresAtMs) ||
        issuedAtMs > nowMs ||
        expiresAtMs <= nowMs ||
        expiresAtMs <= issuedAtMs ||
        expiresAtMs - issuedAtMs > EXISTING_SESSION_MAX_LIFETIME_SEC * 1000) {
      return null;
    }

    const user = await loadCurrentInternalUser(Number(claims["sub"]));
    if (!user ||
        user.id !== options.expectedOwnerId ||
        user.role !== "owner" ||
        user.accountType !== "internal" ||
        user.status !== "active" ||
        (user as FreshInternalUser & {mustChangePassword?: boolean})
          .mustChangePassword === true) {
      return null;
    }

    // A valid verifier result is solely a browser session identity proof;
    // it NEVER creates a consent record, owner approval or permission to run.
    return { subject: user.id, issuedAtMs, expiresAtMs };
  }

  return { verifySignedSession, loadCurrentInternalUser };
}
