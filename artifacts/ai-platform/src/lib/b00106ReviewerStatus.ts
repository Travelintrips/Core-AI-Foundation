export interface B00106ReviewerStatusReadback {
  state: string;
  id: string | null;
  generationId: string | null;
  canReissue: boolean;
  canRevoke: boolean;
}

/**
 * The API's eligibility flags are the authoritative finalization readback.
 * Legacy finalized rows can retain the "expired" label, while finalized rows
 * with a different target can be "stale". Both are safe only when the exact
 * UUID/generation matches and the API permits reissue but not revocation.
 */
export function confirmsFinalizedB00106ReviewerGeneration(
  status: B00106ReviewerStatusReadback | null,
  expectedId: string,
  expectedGenerationId: string | null,
): boolean {
  return !!status &&
    status.id === expectedId &&
    status.generationId === expectedGenerationId &&
    status.canReissue === true &&
    status.canRevoke === false &&
    status.state !== "active" &&
    status.state !== "invalid" &&
    status.state !== "target_unavailable" &&
    status.state !== "approval_not_configured" &&
    status.state !== "approved_principal_not_provisioned";
}
