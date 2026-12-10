/**
 * Source-only DEV credential admission for a distinct read-only reviewer.
 * This does not authorize any provider or dispatch work. Existing gateway
 * UUID allowlisting and release gates remain independently required.
 */
export const REVIEWER_CREDENTIAL_NAME = "openclaw-cst-engineering-reviewer-dev";
export const REVIEWER_CREDENTIAL_TTL_MS = 10 * 60 * 1000;

type Environment = Record<string, string | undefined>;

export function mayManageReviewerCredential(
  role: unknown,
  env: Environment = process.env,
): boolean {
  return role === "owner" &&
    (env["APP_ENV"] === "dev" || env["APP_ENV"] === "development");
}

export function mayIssueReviewerCredential(
  role: unknown,
  scopes: readonly string[],
  env: Environment = process.env,
): boolean {
  return mayManageReviewerCredential(role, env) &&
    env["AI_AGENT_RUNTIME_REVIEWER_CREDENTIALS_ENABLED"] === "true" &&
    scopes.length === 1 && scopes[0] === "model:chat";
}

export function reviewerCredentialExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + REVIEWER_CREDENTIAL_TTL_MS);
}
