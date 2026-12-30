export const AUTOMATED_OWNER_REVIEWER_CLIENT_ID = "cst-owner-reviewer" as const;
export const AUTOMATED_OWNER_REVIEWER_TOKEN_SCOPE = "agent:work" as const;
export const AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS = 30 * 60 * 1000;

export interface AutomatedOwnerReviewerCredentialRequest {
  name: string;
  scopes: string[];
}

export function validateAutomatedOwnerReviewerCredentialRequest(
  input: unknown,
): { valid: true; name: typeof AUTOMATED_OWNER_REVIEWER_CLIENT_ID; scopes: ["agent:work"] } |
   { valid: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, reason: "INVALID_REQUEST" };
  }
  const candidate = input as Record<string, unknown>;
  if (Object.keys(candidate).length !== 2 ||
      candidate.name !== AUTOMATED_OWNER_REVIEWER_CLIENT_ID ||
      !Array.isArray(candidate.scopes) ||
      candidate.scopes.length !== 1 ||
      candidate.scopes[0] !== AUTOMATED_OWNER_REVIEWER_TOKEN_SCOPE) {
    return { valid: false, reason: "REVIEWER_CREDENTIAL_SCOPE_INVALID" };
  }
  return {
    valid: true,
    name: AUTOMATED_OWNER_REVIEWER_CLIENT_ID,
    scopes: [AUTOMATED_OWNER_REVIEWER_TOKEN_SCOPE],
  };
}

export function automatedOwnerReviewerCredentialExpiry(now = Date.now()): Date {
  return new Date(now + AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS);
}

/**
 * The authenticated service-token principal must match the requested reviewer
 * client ID in both directions. A general OpenClaw worker token cannot claim
 * reviewer work, and the reviewer token cannot act as another worker.
 */
export function isAutomatedOwnerReviewerIdentityAllowed(
  authenticatedServiceName: string | undefined,
  requestedClientId: string,
): boolean {
  if (requestedClientId === AUTOMATED_OWNER_REVIEWER_CLIENT_ID) {
    return authenticatedServiceName === AUTOMATED_OWNER_REVIEWER_CLIENT_ID;
  }
  if (authenticatedServiceName === AUTOMATED_OWNER_REVIEWER_CLIENT_ID) {
    return false;
  }
  return true;
}
