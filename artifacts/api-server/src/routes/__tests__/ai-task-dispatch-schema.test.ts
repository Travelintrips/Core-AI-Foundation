import { describe, expect, it } from "vitest";
import { aiTaskDispatchExternalCommandIdSchema as schema } from "../ai-task-dispatch-schema.js";

describe("AI Task canonical external command identity", () => {
  it("accepts Batch 001 dispatch and timeline identities", () => {
    expect(schema.safeParse("batch:cca69bba-0582-474b-aec8-1c478afbf09e:job:B001-02").success).toBe(true);
  });
  it("retains legacy AI Task identities", () => {
    expect(schema.safeParse("ai-task:dev:123").success).toBe(true);
  });
  it("rejects malformed and extended identities", () => {
    expect(schema.safeParse("batch:invalid:job:B001-02").success).toBe(false);
    expect(schema.safeParse("batch:cca69bba-0582-474b-aec8-1c478afbf09e:job:B001-02:extra").success).toBe(false);
  });
});
