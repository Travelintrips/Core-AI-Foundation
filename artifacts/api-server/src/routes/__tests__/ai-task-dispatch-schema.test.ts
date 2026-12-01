import { describe, expect, it } from "vitest";
import { aiTaskDispatchExternalCommandIdSchema as schema } from "../ai-task-dispatch-schema.js";

const batchId = "batch:cca69bba-0582-474b-aec8-1c478afbf09e:job:B001-01";

describe("AI Task dispatch external command identity", () => {
  it("accepts a real Batch 001 job identity", () => {
    expect(schema.safeParse(batchId).success).toBe(true);
  });
  it("retains existing AI Task dispatch identities", () => {
    expect(schema.safeParse("ai-task:dev:123").success).toBe(true);
  });
  it("rejects malformed or extended batch identities", () => {
    for (const value of ["batch:invalid:job:B001-01", batchId + ":duplicate", "batch:cca69bba-0582-474b-aec8-1c478afbf09e:job:B001-01;DROP"]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
  });
  it("accepts canonical Batch 001 identities for timeline readback", () => {
    expect(schema.safeParse("batch:cca69bba-0582-474b-aec8-1c478afbf09e:job:B001-02").success).toBe(true);
  });
  it("rejects an empty identity", () => {
    expect(schema.safeParse("").success).toBe(false);
  });
});