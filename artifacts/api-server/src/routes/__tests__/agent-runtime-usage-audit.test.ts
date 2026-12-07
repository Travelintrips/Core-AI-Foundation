import { describe, expect, it } from "vitest";
import {
  extractAgentRuntimeUsage,
  sanitizeClientJobClaim,
  sanitizeUpstreamRequestId,
} from "../agentRuntimeUsageAudit.js";

describe("agent runtime metadata-only usage audit", () => {
  it("reads actual upstream usage and does not inspect message content", () => {
    expect(extractAgentRuntimeUsage({
      choices: [{ message: { content: "must never be logged" } }],
      usage: { prompt_tokens: 210, completion_tokens: 5, total_tokens: 215 },
    })).toEqual({ promptTokens: 210, completionTokens: 5, totalTokens: 215 });
  });

  it("never invents zero tokens when the response has no usage", () => {
    expect(extractAgentRuntimeUsage({ choices: [] })).toEqual({
      promptTokens: null, completionTokens: null, totalTokens: null,
    });
  });

  it("rejects malformed, negative, fractional and overflow usage", () => {
    expect(extractAgentRuntimeUsage({ usage: {
      prompt_tokens: -1,
      completion_tokens: 0.5,
      total_tokens: Number.MAX_SAFE_INTEGER + 1,
    } })).toEqual({
      promptTokens: null, completionTokens: null, totalTokens: null,
    });
  });

  it("does not accept an injected or unbounded client job hint", () => {
    expect(sanitizeClientJobClaim("B001-06:retry_1")).toBe("B001-06:retry_1");
    expect(sanitizeClientJobClaim("owner\nsecret")).toBeNull();
    expect(sanitizeClientJobClaim("x".repeat(97))).toBeNull();
    expect(sanitizeClientJobClaim({ value: "x" })).toBeNull();
  });

  it("only accepts opaque upstream request identifiers", () => {
    expect(sanitizeUpstreamRequestId("req_Ab-123")).toBe("req_Ab-123");
    expect(sanitizeUpstreamRequestId("req id")).toBeNull();
    expect(sanitizeUpstreamRequestId(null)).toBeNull();
  });
});
