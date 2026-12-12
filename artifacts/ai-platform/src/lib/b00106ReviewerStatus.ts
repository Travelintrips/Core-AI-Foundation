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
  if (!status || !UUID.test(expectedId) ||
      (expectedGenerationId !== null && !GENERATION_UUID.test(expectedGenerationId))) {
    return false;
  }
  if (status.name !== REVIEWER_NAME ||
      typeof status.id !== "string" || !UUID.test(status.id) || status.id !== expectedId ||
      status.generationId !== expectedGenerationId ||
      (status.generationId !== null && !GENERATION_UUID.test(status.generationId)) ||
      !FINALIZED_STATES.has(status.state)) {
    return false;
  }
  // A legacy generation has no generation UUID and cannot be reported as stale.
  if (status.generationId === null && status.state === "stale") return false;
  return status.canReissue === true && status.canRevoke === false;
}
