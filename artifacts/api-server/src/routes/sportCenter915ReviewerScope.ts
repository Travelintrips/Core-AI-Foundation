/** Issue #1986: source-only, fail-closed authorization *contract* for SC PR #915.
 * NOT wired to HTTP routes, credential issuance or the provider dispatcher.
 * An independently reviewed Owner-only issuer/budget gate is required before use.
 */
export const SC915_REVIEWER_NAME = "openclaw-sportcenter915-reviewer-dev";
export const SC915_REVIEWER_AGENT = "cst-engineering-reviewer";
export const SC915_TARGET_REPO = "Travelintrips/Sport-Center-Admin";
export const SC915_TARGET_PR = 915;
export const SC915_TARGET_SHA = "3c0c74f90c3e25fe18e5d0241a14326a2203c16f";
export const SC915_PATCH_SHA256 = "a299f52fe4de79acb6892b54eef5d291510f7268c021c4e4d5f4139ab596de76";
export const SC915_MAX_LEASE_MS = 10 * 60_000;
export const SC915_MAX_CALLS = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type RecordData = Record<string, unknown>;
const object = (x: unknown): x is RecordData => x !== null && typeof x === "object" && !Array.isArray(x);
const date = (x: unknown): x is Date => x instanceof Date && Number.isFinite(x.getTime());

export interface Sc915AuthorizationGate {
  appEnv: unknown;
  approvalMode: unknown;
  issue1986Enabled: unknown;
  approvedServiceId: unknown;
  approvedGenerationId: unknown;
  ownerApprovedTargetSha: unknown;
  ownerApprovedPatchSha256: unknown;
  routineOpenAiEnabled: unknown;
}

/** Only an authenticated server-side credential row may be passed as service.
 * Matching this contract is a NECESSARY, never sufficient, authorization:
 * issuance, atomic budget decrement and independent reviewer receipt remain separate.
 */
export function canPrepareSportCenter915Reviewer(
  service: unknown,
  gate: Sc915AuthorizationGate,
  nowMs: number = Date.now(),
): boolean {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0 || !object(service) || !object(gate)) return false;
  if (gate.appEnv !== "development" || gate.approvalMode !== "dedicated-service" ||
      gate.issue1986Enabled !== true || gate.routineOpenAiEnabled !== false ||
      gate.ownerApprovedTargetSha !== SC915_TARGET_SHA ||
      gate.ownerApprovedPatchSha256 !== SC915_PATCH_SHA256) return false;
  if (service.isActive !== true || service.name !== SC915_REVIEWER_NAME || !Array.isArray(service.scopes) ||
      service.scopes.length !== 1 || service.scopes[0] !== "model:chat" ||
      typeof service.id !== "string" || !UUID.test(service.id) ||
      gate.approvedServiceId !== service.id || !object(service.metadata)) return false;
  const m = service.metadata;
  if (typeof m.generationId !== "string" || !UUID.test(m.generationId) ||
      gate.approvedGenerationId !== m.generationId ||
      m.issue !== 1986 || m.environment !== "CST-DEV" ||
      m.source !== "owner-sc915-one-time-issuance" ||
      m.purpose !== "source-only-review" || m.reviewerAgent !== SC915_REVIEWER_AGENT ||
      m.reviewTargetRepo !== SC915_TARGET_REPO ||
      m.reviewTargetPr !== SC915_TARGET_PR || m.reviewTargetSha !== SC915_TARGET_SHA ||
      m.reviewTargetPatchSha256 !== SC915_PATCH_SHA256) return false;
  if (!date(service.createdAt) || !date(service.expiresAt) ||
      typeof m.issuedAt !== "string") return false;
  const issuedAt = Date.parse(m.issuedAt);
  if (!Number.isFinite(issuedAt) || new Date(issuedAt).toISOString() !== m.issuedAt ||
      issuedAt > nowMs || service.createdAt.getTime() > nowMs ||
      service.expiresAt.getTime() <= nowMs || issuedAt > service.expiresAt.getTime() ||
      service.expiresAt.getTime() - issuedAt > SC915_MAX_LEASE_MS) return false;
  // A server-owned atomic, authenticated budget counter must be authoritative.
  // Do not trust the client's claim about remaining requests.
  return true;
}