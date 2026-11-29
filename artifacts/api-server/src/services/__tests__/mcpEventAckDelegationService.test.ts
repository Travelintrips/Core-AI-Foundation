import { describe, expect, it } from "vitest";
import {
  isValidMcpAckDelegationChannelPair,
  validateMcpAckDelegationRequest,
} from "../mcpEventAckDelegationService.js";

const base = {
  responseIds: [
    "19a5f595-6a33-4fa0-a598-ae3fccb667d5",
    "ca371626-7345-4f50-883a-d789237a60df",
    "85ababa3-9ece-4d6d-8644-229d8b4eb95c",
  ],
  delegateChannel: "ai-engine-oauth:" + "a".repeat(64),
  approvedByUserId: 2,
  requestHost: "dev.cstlogistic.co.id",
  reason: "Owner-approved historical GPT02 ACK",
};

describe("historical MCP ACK delegation request guard", () => {
  it("accepts at most three exact response IDs on DEV", () => {
    expect(validateMcpAckDelegationRequest(base)).toBe(true);
  });

  it("rejects a non-DEV host", () => {
    expect(validateMcpAckDelegationRequest({ ...base, requestHost: "aicore.cstlogistic.co.id" })).toBe(false);
  });

  it("rejects duplicate, malformed, or more than three response IDs", () => {
    expect(validateMcpAckDelegationRequest({ ...base, responseIds: [base.responseIds[0], base.responseIds[0]] })).toBe(false);
    expect(validateMcpAckDelegationRequest({ ...base, responseIds: ["not-a-uuid"] })).toBe(false);
    expect(validateMcpAckDelegationRequest({ ...base, responseIds: [...base.responseIds, "057d9f3c-f74c-4c4c-ab51-fa43a65dea69"] })).toBe(false);
  });

  it("requires distinct, correctly shaped source and delegate channels", () => {
    const source = "ai-engine-oauth:" + "b".repeat(64);
    expect(isValidMcpAckDelegationChannelPair(source, base.delegateChannel)).toBe(true);
    expect(isValidMcpAckDelegationChannelPair(source, source)).toBe(false);
    expect(isValidMcpAckDelegationChannelPair("wrong-channel", base.delegateChannel)).toBe(false);
  });
});
