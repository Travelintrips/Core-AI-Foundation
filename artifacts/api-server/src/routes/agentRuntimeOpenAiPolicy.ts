/** OpenAI is OFF for automated gateway calls unless one dedicated,
 * authenticated reviewer service identity is explicitly allowlisted in
 * server-owned configuration. Client headers and model aliases never authorize it.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_SHA = /^[0-9a-f]{40}$/;
const CANONICAL_SHA256 = /^[0-9a-f]{64}$/;
const MAX_REVIEWER_ALLOWLIST_SCAN_CHARS = 8192;
export const B00106_REVIEWER_LEGACY_SOURCE_COMMIT =
  "700ee8ecb121c56dc830cf0d8552277b1a3f4aa5";
export const B00106_REVIEWER_LEGACY_SOURCE_BUNDLE_SHA256 =
  "3788683299d5a9d037b69170d225e0a87a283c3e7b0f7a7a8dd27594c674a963";

export type B00106ReviewerTargetManifest = {
  candidateSha: string;
  sourceBundleSha256: string;
};

export function getB00106ReviewerTargetManifest(): B00106ReviewerTargetManifest | null {
  const candidateSha = process.env["B00106_REVIEWER_CANDIDATE_SHA"];
  const sourceBundleSha256 = process.env["B00106_REVIEWER_SOURCE_BUNDLE_SHA256"];
  if (typeof candidateSha !== "string" || !CANONICAL_SHA.test(candidateSha) ||
      typeof sourceBundleSha256 !== "string" || !CANONICAL_SHA256.test(sourceBundleSha256)) {
    return null;
  }
  return { candidateSha, sourceBundleSha256 };
}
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

/** Returns one lowercase canonical UUID only. Lists, uppercase, whitespace and malformed values fail closed. */
export function parseApprovedB00106ReviewerId(ids: unknown): string | null {
  if (typeof ids !== "string" || !ids || ids.length !== 36 ||
      !CANONICAL_UUID.test(ids)) return null;
  return ids;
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
  // An unbounded server setting is unusable; fail closed for all model
  // identities rather than silently treating an unscannable UUID as routine.
  if (typeof ids === "string" && ids.length > MAX_REVIEWER_ALLOWLIST_SCAN_CHARS) return true;
  // Do not extract UUIDs with a global regex: a malformed value can contain
  // multiple candidates, and regex matches can skip a candidate embedded in
  // a prior match. Restrict the authenticated row by direct substring instead.
  return typeof ids === "string" && typeof record.id === "string" &&
    UUID.test(record.id) &&
    ids.toLowerCase().includes(record.id.toLowerCase());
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


/** A single routine OpenClaw DEV coordinator may use the configured OpenAI upstream.
 * This grant is separate from the B001-06 reviewer lease and UJI-10 one-time grants.
 * The identity comes only from the authenticated service-token row, never request headers.
 */
export const OPENCLAW_ROUTINE_DEV_SERVICE_NAME = "openclaw-pc-worker-99";
export const OPENCLAW_ROUTINE_DEV_SERVICE_ID = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
export function allowOpenAiForRoutineDevService(
  service: unknown,
  mode: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"],
  id: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"],
  appEnv: unknown = process.env["APP_ENV"],
): boolean {
  if (appEnv !== "development" || mode !== "single-service" ||
      id !== OPENCLAW_ROUTINE_DEV_SERVICE_ID ||
      !service || typeof service !== "object" || Array.isArray(service)) return false;
  const record = service as AuthenticatedService;
  if (record.id !== id || record.name !== OPENCLAW_ROUTINE_DEV_SERVICE_NAME ||
      !Array.isArray(record.scopes) || record.scopes.length !== 1 ||
      record.scopes[0] !== "model:chat") return false;
  if (isB00106ReviewerIdentity(record)) return false;
  return true;
}
