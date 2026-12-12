export interface B00106ReviewerStatusReadback {
  state: string;
  id: string | null;
  name: string;
  generationId: string | null;
  canReissue: boolean;
  canRevoke: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const GENERATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REVIEWER_NAME = "openclaw-pc-worker-413";
const FINALIZED_STATES = new Set(["revoked", "exhausted", "stale", "expired"]);
const KNOWN_STATES = new Set([
  "approval_not_configured",
  "approved_principal_not_provisioned",
  "invalid",
  "target_unavailable",
  "active",
  "stale",
  "expired",
  "exhausted",
  "revoked",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse the raw API response without turning missing/malformed eligibility
 * flags into negative evidence. Missing identities remain invalid sentinels;
 * only explicit null denotes the supported legacy generation.
 */
export function parseB00106ReviewerStatusReadback(value: unknown): B00106ReviewerStatusReadback | null {
  if (!isRecord(value) || typeof value["state"] !== "string" ||
      !KNOWN_STATES.has(value["state"]) || value["name"] !== REVIEWER_NAME ||
      typeof value["canReissue"] !== "boolean" || typeof value["canRevoke"] !== "boolean") {
    return null;
  }

  const state = value["state"];
  if (Object.prototype.hasOwnProperty.call(value, "id") &&
      value["id"] !== null && typeof value["id"] !== "string") return null;
  if (Object.prototype.hasOwnProperty.call(value, "generationId") &&
      value["generationId"] !== null && typeof value["generationId"] !== "string") return null;
  const id = typeof value["id"] === "string" ? value["id"] : null;
  const generationId = value["generationId"] === null
    ? null
    : typeof value["generationId"] === "string" ? value["generationId"] : "";
  const canReissue = value["canReissue"];
  const canRevoke = value["canRevoke"];

  if (canReissue && canRevoke) return null;
  if (state === "approval_not_configured") {
    if (id !== null || generationId !== "" || canReissue || canRevoke) return null;
  } else if (state === "approved_principal_not_provisioned") {
    if (id === null || !UUID.test(id) || generationId !== "" || canReissue || canRevoke) return null;
  } else if (id === null || !UUID.test(id) || generationId === "" ||
      (generationId !== null && !GENERATION_UUID.test(generationId)) ||
      (generationId === null && state === "stale") ||
      ((state === "invalid" || state === "target_unavailable" || state === "active") && canReissue) ||
      (state === "stale" && (!canReissue || canRevoke))) {
    return null;
  }

  return {
    state,
    id,
    name: REVIEWER_NAME,
    generationId: generationId === "" ? "" : generationId,
    canReissue,
    canRevoke,
  };
}

/** Only a fully validated finalized generation may expose a reissue action. */
export function canReissueB00106ReviewerCredential(
  status: B00106ReviewerStatusReadback | null,
): boolean {
  return !!status &&
    status.name === REVIEWER_NAME &&
    typeof status.id === "string" && UUID.test(status.id) &&
    (status.generationId === null || GENERATION_UUID.test(status.generationId)) &&
    !(status.generationId === null && status.state === "stale") &&
    FINALIZED_STATES.has(status.state) &&
    status.canReissue === true && status.canRevoke === false;
}

/** Only a validated non-finalized principal may expose a revoke action. */
export function canRevokeB00106ReviewerCredential(
  status: B00106ReviewerStatusReadback | null,
): boolean {
  return !!status &&
    KNOWN_STATES.has(status.state) &&
    status.name === REVIEWER_NAME &&
    typeof status.id === "string" && UUID.test(status.id) &&
    (status.generationId === null || GENERATION_UUID.test(status.generationId)) &&
    !(status.generationId === null && status.state === "stale") &&
    status.canRevoke === true && status.canReissue === false;
}

/**
 * The API's eligibility flags are the authoritative finalization readback.
 * Accept only documented finalized states and canonical exact identities;
 * unknown or malformed states must never produce an affirmative notice.
 */
export function confirmsFinalizedB00106ReviewerGeneration(
  status: B00106ReviewerStatusReadback | null,
  expectedId: string,
  expectedGenerationId: string | null,
): boolean {
  return !!status && UUID.test(expectedId) &&
    (expectedGenerationId === null || GENERATION_UUID.test(expectedGenerationId)) &&
    canReissueB00106ReviewerCredential(status) &&
    status.id === expectedId && status.generationId === expectedGenerationId;
}
