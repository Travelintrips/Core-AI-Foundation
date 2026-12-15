/**
 * Denial fence for dedicated staging identities. This never authorizes a
 * transition; ordinary transitions remain subject to their existing checks.
 * Do not add the reserved state to the ordinary task status enum.
 */
export const ISSUE238_RESERVED_TASK_STATE = "AWAITING_OWNER_APPROVAL" as const;
export const ISSUE238_RESERVED_TASK_DENIAL = "DEDICATED_OWNER_STAGE_NOT_RUNNABLE";

export function isIssue238ReservedTaskTransition(
  current: unknown,
  proposed: unknown,
): boolean {
  return current === ISSUE238_RESERVED_TASK_STATE || proposed === ISSUE238_RESERVED_TASK_STATE;
}
