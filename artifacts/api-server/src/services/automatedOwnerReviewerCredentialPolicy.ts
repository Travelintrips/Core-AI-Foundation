import { createHash } from "node:crypto";

export const AUTOMATED_OWNER_REVIEWER_CLIENT_ID = "cst-owner-reviewer" as const;
export const AUTOMATED_OWNER_REVIEWER_TOKEN_SCOPES = ["agent:presence", "agent:work"] as const;
export const AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const OPENCLAW_MODEL_SERVICE_CLIENT_ID = "cst-openclaw-model" as const;
export const OPENCLAW_MODEL_SERVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface AutomatedOwnerReviewerCredentialRequest {
  name: string;
  scopes: string[];
}

export function validateAutomatedOwnerReviewerCredentialRequest(
  input: unknown,
): { valid: true; name: typeof AUTOMATED_OWNER_REVIEWER_CLIENT_ID; scopes: ["agent:presence", "agent:work"] } |
   { valid: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, reason: "INVALID_REQUEST" };
  }
  const candidate = input as Record<string, unknown>;
  if (Object.keys(candidate).length !== 2 ||
      candidate.name !== AUTOMATED_OWNER_REVIEWER_CLIENT_ID ||
      !Array.isArray(candidate.scopes) ||
      candidate.scopes.length !== AUTOMATED_OWNER_REVIEWER_TOKEN_SCOPES.length ||
      candidate.scopes.some((scope, index) => scope !== AUTOMATED_OWNER_REVIEWER_TOKEN_SCOPES[index])) {
    return { valid: false, reason: "REVIEWER_CREDENTIAL_SCOPE_INVALID" };
  }
  return {
    valid: true,
    name: AUTOMATED_OWNER_REVIEWER_CLIENT_ID,
    scopes: ["agent:presence", "agent:work"],
  };
}

const OWNER_REVIEWER_RENEWAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const OWNER_REVIEWER_MAX_DELEGATION_MS = 90 * 24 * 60 * 60 * 1000;

function renewalPolicyEnabled(env: NodeJS.ProcessEnv): boolean {
  return env["APP_ENV"] === "development" &&
    env["CST_AUTOMATED_OWNER_REVIEW_ENABLED"] === "true" &&
    env["CST_AUTOMATED_OWNER_REVIEW_CREDENTIAL_RENEWAL_ENABLED"] === "true";
}

/** Called only by the existing authenticated Owner issuer, never by a worker. */
export function ownerReviewerRenewalDelegation(now: number, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!renewalPolicyEnabled(env)) return {};
  return {
    renewalAuthorizedAt: new Date(now).toISOString(),
    renewalAuthorizedUntil: new Date(now + OWNER_REVIEWER_MAX_DELEGATION_MS).toISOString(),
  };
}

/** Renew the existing credential only; no new token, privilege or delegation. */
export function ownerReviewerRenewalExpiry(input: {
  principal: string;
  scopes: unknown;
  expiresAt: Date | null;
  metadata: unknown;
  now: number;
}, env: NodeJS.ProcessEnv = process.env): Date | null {
  if (!renewalPolicyEnabled(env) ||
      !validateAutomatedOwnerReviewerCredentialRequest({ name: input.principal, scopes: input.scopes }).valid ||
      !(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime()) ||
      input.expiresAt.getTime() <= input.now ||
      input.expiresAt.getTime() - input.now > OWNER_REVIEWER_RENEWAL_WINDOW_MS ||
      !input.metadata || typeof input.metadata !== "object" || Array.isArray(input.metadata)) return null;
  const metadata = input.metadata as Record<string, unknown>;
  if (metadata.source !== "workspace-admin" || metadata.principal !== AUTOMATED_OWNER_REVIEWER_CLIENT_ID ||
      metadata.purpose !== "automated-owner-pr-review" || metadata.policyVersion !== "1" ||
      typeof metadata.renewalAuthorizedAt !== "string" || typeof metadata.renewalAuthorizedUntil !== "string") return null;
  const issued = Date.parse(metadata.renewalAuthorizedAt);
  const ceiling = Date.parse(metadata.renewalAuthorizedUntil);
  if (!Number.isFinite(issued) || !Number.isFinite(ceiling) ||
      issued > input.now || ceiling !== issued + OWNER_REVIEWER_MAX_DELEGATION_MS) return null;
  const next = Math.min(input.now + AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS, ceiling);
  return next > input.expiresAt.getTime() ? new Date(next) : null;
}

export function automatedOwnerReviewerCredentialExpiry(now = Date.now()): Date {
  return new Date(now + AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS);
}

/**
 * The authenticated service-token principal must match the requested reviewer
 * client ID in both directions. A general OpenClaw worker token cannot claim
 * reviewer work, and the reviewer token cannot act as another worker.
 */
/** This scope-specific gate never enables the general DEV dispatcher. */
export function isAutomatedOwnerReviewerClaimAllowed(input: {
  authenticatedServiceName: string | undefined;
  requestedClientId: string;
  policyEnabled: boolean;
  environment: string | undefined;
}): boolean {
  return input.policyEnabled && input.environment === "development" &&
    input.authenticatedServiceName === AUTOMATED_OWNER_REVIEWER_CLIENT_ID &&
    input.requestedClientId === AUTOMATED_OWNER_REVIEWER_CLIENT_ID;
}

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

export function validateOpenClawModelServiceCredentialRequest(
  input: unknown,
): { valid: true; name: typeof OPENCLAW_MODEL_SERVICE_CLIENT_ID; scopes: ["model:chat"] } |
   { valid: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, reason: "INVALID_REQUEST" };
  }
  const candidate = input as Record<string, unknown>;
  if (Object.keys(candidate).length !== 2 ||
      candidate.name !== OPENCLAW_MODEL_SERVICE_CLIENT_ID ||
      !Array.isArray(candidate.scopes) ||
      candidate.scopes.length !== 1 ||
      candidate.scopes[0] !== "model:chat") {
    return { valid: false, reason: "OPENCLAW_MODEL_CREDENTIAL_SCOPE_INVALID" };
  }
  return { valid: true, name: OPENCLAW_MODEL_SERVICE_CLIENT_ID, scopes: ["model:chat"] };
}

export function openClawModelServiceCredentialExpiry(now = Date.now()): Date {
  return new Date(now + OPENCLAW_MODEL_SERVICE_TOKEN_TTL_MS);
}


/** Scope names alone are too broad for the two dedicated DEV principals. */
export function isDedicatedAgentServiceRequestAllowed(input: {
  principal: string;
  environment: string | undefined;
  method: string;
  route: string | undefined;
  model?: unknown;
}): boolean {
  if (input.principal !== AUTOMATED_OWNER_REVIEWER_CLIENT_ID &&
      input.principal !== OPENCLAW_MODEL_SERVICE_CLIENT_ID) return true;
  if (input.environment !== "development") return false;
  if (input.principal === AUTOMATED_OWNER_REVIEWER_CLIENT_ID) {
    return input.method === "POST" && [
      "/ai/agent-runtime/presence/:clientId/heartbeat",
      "/ai/agent-runtime/work/claim",
      "/ai/agent-runtime/work/:commandId/renew",
      "/ai/agent-runtime/work/:commandId/owner-review-step",
      "/ai/agent-runtime/work/:commandId/result",
    ].includes(input.route ?? "");
  }
  if (input.method === "GET") {
    return ["/ai/agent-runtime/health", "/ai/agent-runtime/v1/models"].includes(input.route ?? "");
  }
  return input.method === "POST" &&
    input.route === "/ai/agent-runtime/v1/chat/completions" &&
    typeof input.model === "string" &&
    ["ai-core-agent-chat", "openai/ai-core-agent-chat", "ai-core/ai-core-agent-chat"]
      .includes(input.model.trim().toLowerCase());
}

/** Bind the browser worker's transport report to the exact leased command and raw JSON.
 * These fields are worker-provided transport evidence, not an independent browser attestation.
 */
export function validateOwnerReviewerBrowserEvidence(input: {
  commandId: string;
  externalCommandId: string;
  reviewGrantId: unknown;
  message: string;
  details: unknown;
}): boolean {
  if (!input.details || typeof input.details !== "object" || Array.isArray(input.details)) return false;
  const d = input.details as Record<string, unknown>;
  return d["runtime"] === "deepseek-chat-browser-cdp" &&
    d["workerId"] === AUTOMATED_OWNER_REVIEWER_CLIENT_ID &&
    d["capability"] === "review:pr" && d["reviewType"] === "AUTOMATED_OWNER_REVIEW" &&
    d["browserProfile"] === "deepseek-dev" &&
    d["commandId"] === input.commandId && d["externalCommandId"] === input.externalCommandId &&
    typeof input.reviewGrantId === "string" && d["reviewGrantId"] === input.reviewGrantId &&
    d["taskId"] === null && d["conversationMode"] === "ONE_TAB_MANY_CONVERSATIONS" &&
    typeof d["browserTargetId"] === "string" && d["browserTargetId"].length > 0 &&
    d["browserObservedSubmission"] === true && d["browserObservedAssistantReply"] === true &&
    d["apiUsed"] === false && d["searchUsed"] === false &&
    d["responseChars"] === input.message.length &&
    d["responseSha256"] === createHash("sha256").update(input.message, "utf8").digest("hex");
}
