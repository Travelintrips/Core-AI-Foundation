/** OpenAI is OFF for automated gateway calls unless a dedicated authenticated
 * service identity is explicitly allowlisted in server-owned configuration.
 * HTTP headers, model aliases and client job labels are NEVER authorization.
 * This policy does not assert that a job is manual: dedicated credential custody
 * and an independent Owner release gate remain prerequisites for live activation.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const B00106_REVIEWER_NAME = "openclaw-pc-worker-413";
export const B00106_REVIEWER_ISSUER_SOURCE = "owner-b00106-generation-issuance";
export const B00106_REVIEWER_LEGACY_ISSUER_SOURCE = "owner-b00106-one-time-issuance";
export const B00106_REVIEWER_MAX_LEASE_MINUTES = 10;

export function isB00106ReviewerName(value: unknown): boolean {
  // Keep the reserved principal stable: its UUID is already Owner-approved in
  // server configuration. Reissue rotates the hash and generation metadata,
  // never the principal ID or allowlist entry.
  return value === B00106_REVIEWER_NAME;
}

export interface AuthenticatedService {
  id?: unknown;
  name?: unknown;
  scopes?: unknown;
  createdAt?: unknown;
  expiresAt?: unknown;
}

// Approval is only for the exact, generation-scoped reviewer principal.
// The service UUID is authenticated from the token DB, never accepted from client headers.
// Reissued generations rotate the token hash and lease while retaining the same approved service UUID.
export function allowOpenAiForAuthenticatedService(
  service: unknown,
  mode: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"],
  ids: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"],
  nowMs: number = Date.now(),
): boolean {
  if (mode !== "dedicated-service" ||
      typeof ids !== "string" || !ids || ids.length > 512 ||
      !service || typeof service !== "object" || Array.isArray(service) ||
      !Number.isSafeInteger(nowMs) || nowMs <= 0) return false;

  const record = service as AuthenticatedService;
  const serviceId = record.id;
  if (typeof serviceId !== "string" || !UUID.test(serviceId) ||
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

  const parsed = ids.split(",").map(x => x.trim());
  if (!parsed.length || parsed.length > 8 ||
      parsed.some(id => !UUID.test(id)) ||
      new Set(parsed.map(x => x.toLowerCase())).size !== parsed.length) return false;

  return parsed.some(id => id.toLowerCase() === serviceId.toLowerCase());
}
