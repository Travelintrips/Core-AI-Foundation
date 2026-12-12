/** OpenAI is OFF for automated gateway calls unless one dedicated,
 * authenticated reviewer service identity is explicitly allowlisted in
 * server-owned configuration. Client headers and model aliases never authorize it.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_GLOBAL = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
const MAX_REVIEWER_ALLOWLIST_SCAN_CHARS = 8192;
const ARCHIVED_REVIEWER_NAME = /^openclaw-pc-worker-413-(?:expired|superseded)-[0-9a-f]{8}$/i;

export const B00106_REVIEWER_NAME = "openclaw-pc-worker-413";
export const B00106_REVIEWER_ISSUER_SOURCE = "owner-b00106-generation-issuance";
export const B00106_REVIEWER_LEGACY_ISSUER_SOURCE = "owner-b00106-one-time-issuance";
export const B00106_REVIEWER_MAX_LEASE_MINUTES = 10;

export function isB00106ReviewerName(value: unknown): boolean {
  return value === B00106_REVIEWER_NAME;
}

export function isB00106ReviewerManagedName(value: unknown): boolean {
  return isB00106ReviewerName(value) ||
    (typeof value === "string" && ARCHIVED_REVIEWER_NAME.test(value));
}

function reviewerAllowlistCandidates(ids: unknown): string[] {
  if (typeof ids !== "string" || !ids) return [];
  // Restriction is deliberately more permissive than approval: recognize UUIDs
  // embedded in malformed/whitespace-separated lists so a broken allowlist
  // cannot turn a reviewer-designated UUID into a routine provider identity.
  return [...new Set((ids.match(UUID_GLOBAL) ?? []).map((value) => value.toLowerCase()))];
}

/** Returns one canonical UUID only. Lists, whitespace and malformed values fail closed. */
export function parseApprovedB00106ReviewerId(ids: unknown): string | null {
  if (typeof ids !== "string" || !ids || ids.length > 64 || ids.trim() !== ids ||
      ids.includes(",") || ids.includes(";") || !UUID.test(ids)) return null;
  return ids.toLowerCase();
}

export interface AuthenticatedService {
  id?: unknown;
  name?: unknown;
  scopes?: unknown;
  createdAt?: unknown;
  expiresAt?: unknown;
}

/** Reserved-name rows and every UUID named by a malformed/ambiguous allowlist
 * are reviewer identities and must never fall through to routine providers.
 */
export function isB00106ReviewerIdentity(
  service: unknown,
  ids: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"],
): boolean {
  if (!service || typeof service !== "object" || Array.isArray(service)) return false;
  const record = service as AuthenticatedService;
  if (isB00106ReviewerManagedName(record.name)) return true;
  // An unbounded server setting is unusable; fail closed for model identities
  // rather than silently treating an unscannable reviewer UUID as routine.
  if (typeof ids === "string" && ids.length > MAX_REVIEWER_ALLOWLIST_SCAN_CHARS) return true;
  return typeof record.id === "string" &&
    reviewerAllowlistCandidates(ids).includes(record.id.toLowerCase());
}

// Approval is only for the exact, generation-scoped reviewer principal.
// The service UUID is authenticated from the token DB, never accepted from client headers.
export function allowOpenAiForAuthenticatedService(
  service: unknown,
  mode: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"],
  ids: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"],
  nowMs: number = Date.now(),
  appEnv: unknown = process.env["APP_ENV"],
): boolean {
  if (appEnv !== "development" || mode !== "dedicated-service" ||
      !service || typeof service !== "object" || Array.isArray(service) ||
      !Number.isSafeInteger(nowMs) || nowMs <= 0) return false;

  const approvedId = parseApprovedB00106ReviewerId(ids);
  if (!approvedId) return false;

  const record = service as AuthenticatedService;
  if (typeof record.id !== "string" || !UUID.test(record.id) ||
      record.id.toLowerCase() !== approvedId ||
      !isB00106ReviewerName(record.name) ||
      !Array.isArray(record.scopes) ||
      record.scopes.length !== 1 || record.scopes[0] !== "model:chat" ||
      !(record.createdAt instanceof Date) || !(record.expiresAt instanceof Date)) return false;

  const createdAtMs = record.createdAt.getTime();
  const expiresAtMs = record.expiresAt.getTime();
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(expiresAtMs) ||
      createdAtMs > nowMs || expiresAtMs <= nowMs ||
      expiresAtMs <= createdAtMs ||
      expiresAtMs - createdAtMs > B00106_REVIEWER_MAX_LEASE_MINUTES * 60_000) return false;

  return true;
}
