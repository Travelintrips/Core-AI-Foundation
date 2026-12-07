/**
 * CST-DEV Issue #1947. Reuse existing verified Owner identities; do not
 * create another login flow, account, password reset, or reviewer authority.
 * Both cookie and CST Hub bearer paths are mutually exclusive.
 */
import type { OwnerIdentity } from "./engineeringOwnerOtpCore.js";

export interface VerifiedGoogleOwner {
  id: string;
  email: string;
  role: string;
  authSource: string;
  authSupabaseId: string;
  authVerifiedAt: number;
}
export interface EngineeringSessionPorts {
  /** Immutable expected internal Owner user ID pinned by trusted DEV configuration. */
  expectedOwnerId: number;
  verifyInternalCookie: (token: string) => Promise<OwnerIdentity | null>;
  verifyHubGoogleSession: (token: string) => Promise<VerifiedGoogleOwner>;
  verifyHubOwnerLink: (actor: VerifiedGoogleOwner, token: string) => Promise<boolean>;
  findInternalUserByEmail: (email: string) => Promise<OwnerIdentity | null>;
}
export interface ResolvedEngineeringOwner {
  owner: OwnerIdentity;
  sessionToken: string;
  method: "INTERNAL_COOKIE" | "VERIFIED_HUB_GOOGLE_BEARER";
}
function eligible(user: OwnerIdentity | null, expectedOwnerId: number): user is OwnerIdentity {
  return !!user && Number.isSafeInteger(expectedOwnerId) && expectedOwnerId > 0 &&
    user.id === expectedOwnerId && Number.isSafeInteger(user.id) && user.id > 0 &&
    user.role === "owner" && user.accountType === "internal" &&
    user.status === "active" && user.mustChangePassword === false;
}
export async function resolveEngineeringOwnerSession(
  cookie: string | undefined,
  bearer: string | undefined,
  ports: EngineeringSessionPorts,
): Promise<ResolvedEngineeringOwner | null> {
  // Ambiguous credentials MUST fail closed. Never silently prefer one.
  const hasCookie = typeof cookie === "string" && cookie.length > 0;
  const hasBearer = typeof bearer === "string" && bearer.length > 0;
  if (hasCookie === hasBearer || !Number.isSafeInteger(ports.expectedOwnerId) || ports.expectedOwnerId <= 0) return null;
  if (hasCookie) {
    if (!cookie || cookie.length > 8192) return null;
    try {
      const owner = await ports.verifyInternalCookie(cookie);
      return eligible(owner, ports.expectedOwnerId) ? { owner, sessionToken: cookie, method: "INTERNAL_COOKIE" } : null;
    } catch {
      return null;
    }
  }
  if (!bearer || bearer.length < 48 || bearer.length > 4096 || /\s/.test(bearer)) {
    return null;
  }
  try {
    const actor = await ports.verifyHubGoogleSession(bearer);
    if (actor.role !== "super_admin" ||
        actor.authSource !== "supabase_google_identity" ||
        !/^[a-zA-Z0-9-]{36}$/.test(actor.authSupabaseId) ||
        !Number.isSafeInteger(actor.authVerifiedAt) ||
        actor.authVerifiedAt > Date.now() + 30_000 ||
        actor.authVerifiedAt < Date.now() - 300_000 ||
        !await ports.verifyHubOwnerLink(actor, bearer)) {
      return null;
    }
    const owner = await ports.findInternalUserByEmail(actor.email);
    if (!eligible(owner, ports.expectedOwnerId) || owner.email.trim().toLowerCase() !== actor.email.trim().toLowerCase()) {
      return null;
    }
    return { owner, sessionToken: bearer, method: "VERIFIED_HUB_GOOGLE_BEARER" };
  } catch {
    return null;
  }
}
