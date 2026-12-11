import {
  ISSUE1968_REVIEWER_NAME,
  ISSUE1968_REVIEW_TARGET_REPO,
  ISSUE1968_REVIEW_TARGET_PR,
  ISSUE1968_REVIEW_TARGET_SHA,
  ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
  ISSUE1968_REVIEWER_MAX_LEASE_MINUTES,
} from "./issue1968ReviewerContract.js";
export { ISSUE1968_REVIEWER_NAME, ISSUE1968_REVIEW_TARGET_REPO, ISSUE1968_REVIEW_TARGET_PR, ISSUE1968_REVIEW_TARGET_SHA, ISSUE1968_REVIEW_TARGET_PATCH_SHA256, ISSUE1968_REVIEWER_MAX_LEASE_MINUTES } from "./issue1968ReviewerContract.js";

/** OpenAI is OFF for automated gateway calls unless a dedicated authenticated
 * service identity is explicitly allowlisted in server-owned configuration.
 * HTTP headers, model aliases and client job labels are NEVER authorization.
 * This policy does not assert that a job is manual: dedicated credential custody
 * and an independent Owner release gate remain prerequisites for live activation.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Binds each Issue #1968 model call to the exact review target and the
 * currently authenticated credential generation. Client metadata is not
 * authorization by itself: every field must match the server-pinned contract
 * and the generation stored on the authenticated token row.
 */
export function allowIssue1968ReviewerRequestContext(
  requestContext: unknown,
  authenticatedService: unknown,
  expectedPatchSha256: string = ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
): boolean {
  if (!requestContext || typeof requestContext !== "object" || Array.isArray(requestContext) ||
      !authenticatedService || typeof authenticatedService !== "object" || Array.isArray(authenticatedService)) return false;
  const context = requestContext as Record<string, unknown>;
  const service = authenticatedService as AuthenticatedService;
  if (service.name !== ISSUE1968_REVIEWER_NAME) return false;
  const metadata = service.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const credentialMetadata = metadata as Record<string, unknown>;
  if (credentialMetadata["reviewTargetPatchSha256"] !== expectedPatchSha256) return false;
  const expectedKeys = [
    "issue", "purpose", "reviewerAgent", "executorAgent",
    "reviewTargetRepo", "reviewTargetPr", "reviewTargetSha", "reviewTargetPatchSha256", "generationId",
  ].sort();
  if (Object.keys(context).sort().join("|") !== expectedKeys.join("|")) return false;
  return context["issue"] === 1968 &&
    context["purpose"] === "source-only-review" &&
    context["reviewerAgent"] === "cst-engineering-reviewer" &&
    context["executorAgent"] === "gpt02-dev" &&
    context["reviewTargetRepo"] === ISSUE1968_REVIEW_TARGET_REPO &&
    context["reviewTargetPr"] === ISSUE1968_REVIEW_TARGET_PR &&
    context["reviewTargetSha"] === ISSUE1968_REVIEW_TARGET_SHA &&
    context["reviewTargetPatchSha256"] === expectedPatchSha256 &&
    typeof context["generationId"] === "string" &&
    UUID.test(context["generationId"]) &&
    context["generationId"] === credentialMetadata["generationId"];
}

export function canManageIssue1968Reviewer(role: unknown): boolean {
  return role === "owner";
}

export const B00106_REVIEWER_NAME = "openclaw-pc-worker-413";
export const B00106_REVIEWER_MAX_LEASE_MINUTES = 15;

export interface AuthenticatedService {
  id?: unknown;
  name?: unknown;
  scopes?: unknown;
  createdAt?: unknown;
  expiresAt?: unknown;
  metadata?: unknown;
}

// Approval is only for the exact one-use reviewer principal. Service UUID
// is authenticated from the token DB, never accepted from client headers.
export function allowOpenAiForAuthenticatedService(
  service: unknown,
  mode: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"],
  ids: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"],
  nowMs: number = Date.now(),
): boolean {
  if (mode !== "dedicated-service" ||
      !service || typeof service !== "object" || Array.isArray(service) ||
      !Number.isSafeInteger(nowMs) || nowMs <= 0) return false;

  const record = service as AuthenticatedService;
  if (record.name === ISSUE1968_REVIEWER_NAME) {
    const metadata = record.metadata;
    const reviewerId = typeof record.id === "string" ? record.id : "";
    const approvedId = process.env["ISSUE1968_REVIEWER_APPROVED_SERVICE_ID"] ?? "";
    const approvedGenerationId = process.env["ISSUE1968_REVIEWER_APPROVED_GENERATION_ID"] ?? "";
    const createdAt = record.createdAt;
    const expiresAt = record.expiresAt;
    const metadataIssuedAt = metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)["issuedAt"] : undefined;
    const issuedAt = typeof metadataIssuedAt === "string" ? new Date(metadataIssuedAt) : null;
    if (process.env["APP_ENV"] !== "development" ||
        process.env["ISSUE1968_REVIEWER_OPENAI_ENABLED"] !== "true" ||
        process.env["ISSUE1968_REVIEW_TARGET_SHA"] !== ISSUE1968_REVIEW_TARGET_SHA ||
        !UUID.test(reviewerId) || approvedId !== reviewerId ||
        !UUID.test(approvedGenerationId) ||
        approvedGenerationId !== (metadata as Record<string, unknown> | null)?.["generationId"] ||
        !Array.isArray(record.scopes) || record.scopes.length !== 1 ||
        record.scopes[0] !== "model:chat" ||
        !(createdAt instanceof Date) || !(expiresAt instanceof Date) ||
        !Number.isFinite(createdAt.getTime()) || !Number.isFinite(expiresAt.getTime()) ||
        createdAt.getTime() > nowMs || !issuedAt || !Number.isFinite(issuedAt.getTime()) ||
        issuedAt.toISOString() !== metadataIssuedAt || issuedAt.getTime() > nowMs ||
        expiresAt.getTime() <= nowMs || expiresAt.getTime() <= issuedAt.getTime() ||
        expiresAt.getTime() - issuedAt.getTime() > ISSUE1968_REVIEWER_MAX_LEASE_MINUTES * 60_000 ||
        !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
        typeof (metadata as Record<string, unknown>)["generationId"] !== "string" ||
        !UUID.test((metadata as Record<string, unknown>)["generationId"] as string) ||
        (metadata as Record<string, unknown>)["source"] !== "owner-issue1968-one-time-issuance" ||
        (metadata as Record<string, unknown>)["environment"] !== "CST-DEV" ||
        (metadata as Record<string, unknown>)["reviewTargetRepo"] !== ISSUE1968_REVIEW_TARGET_REPO ||
        (metadata as Record<string, unknown>)["reviewTargetPr"] !== ISSUE1968_REVIEW_TARGET_PR ||
        (metadata as Record<string, unknown>)["issue"] !== 1968 ||
        (metadata as Record<string, unknown>)["purpose"] !== "source-only-review" ||
        (metadata as Record<string, unknown>)["reviewerAgent"] !== "cst-engineering-reviewer" ||
        (metadata as Record<string, unknown>)["executorAgent"] !== "gpt02-dev" ||
        (metadata as Record<string, unknown>)["reviewTargetSha"] !== ISSUE1968_REVIEW_TARGET_SHA ||
        (metadata as Record<string, unknown>)["reviewTargetPatchSha256"] !== ISSUE1968_REVIEW_TARGET_PATCH_SHA256) {
      return false;
    }
    return true;
  }
  if (typeof ids !== "string" || !ids || ids.length > 512) return false;
  const serviceId = record.id;
  if (typeof serviceId !== "string" || !UUID.test(serviceId) ||
      record.name !== B00106_REVIEWER_NAME ||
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
