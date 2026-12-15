import { describe, expect, it } from "vitest";
import { isIssue238ReservedTaskTransition, ISSUE238_RESERVED_TASK_STATE }
  from "../issue238TaskLifecycleFence.js";

describe("dedicated staging state is excluded from ordinary lifecycle", () => {
  it.each(["PENDING", "ANALYZING", "CODING", "TESTING", "COMMITTING",
    "PR_CREATED", "READY_REVIEW", "BLOCKED", "COMPLETED", "FAILED"])(
    "denies leaving or entering reserved state via ordinary transition to %s", state => {
      expect(isIssue238ReservedTaskTransition(ISSUE238_RESERVED_TASK_STATE, state)).toBe(true);
      expect(isIssue238ReservedTaskTransition(state, ISSUE238_RESERVED_TASK_STATE)).toBe(true);
    });
  it("denies even a same-state ordinary update of a reserved task", () => {
    expect(isIssue238ReservedTaskTransition(ISSUE238_RESERVED_TASK_STATE, ISSUE238_RESERVED_TASK_STATE)).toBe(true);
  });
  it("leaves existing ordinary state transitions to their own checks", () => {
    expect(isIssue238ReservedTaskTransition("PENDING", "ANALYZING")).toBe(false);
    expect(isIssue238ReservedTaskTransition("CODING", "FAILED")).toBe(false);
  });
});
