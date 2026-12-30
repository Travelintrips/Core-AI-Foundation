import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AUTOMATED_OWNER_REVIEWER_CLIENT_ID,
  AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS,
  automatedOwnerReviewerCredentialExpiry,
  validateAutomatedOwnerReviewerCredentialRequest,
  isAutomatedOwnerReviewerIdentityAllowed,
  isAutomatedOwnerReviewerClaimAllowed,
  validateOwnerReviewerBrowserEvidence,
  isDedicatedAgentServiceRequestAllowed,
  OPENCLAW_MODEL_SERVICE_CLIENT_ID,
  validateOpenClawModelServiceCredentialRequest,
  openClawModelServiceCredentialExpiry,
} from "../automatedOwnerReviewerCredentialPolicy.js";

describe("Automated Owner Reviewer credential policy", () => {
  it("accepts only the dedicated reviewer principal with presence and work scopes", () => {
    expect(validateAutomatedOwnerReviewerCredentialRequest({
      name: AUTOMATED_OWNER_REVIEWER_CLIENT_ID,
      scopes: ["agent:presence", "agent:work"],
    })).toEqual({ valid: true, name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work"] });
  });

  it("rejects PC worker identity, broad scopes, wildcard, and extra fields", () => {
    for (const input of [
      { name: "openclaw-pc-worker-2", scopes: ["agent:work"] },
      { name: "cst-owner-reviewer", scopes: ["*"] },
      { name: "cst-owner-reviewer", scopes: ["agent:work"] },
      { name: "cst-owner-reviewer", scopes: ["agent:presence"] },
      { name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work", "model:chat"] },
      { name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work", "admin"] },
      { name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work"], expiresAt: null },
      null,
    ]) {
      expect(validateAutomatedOwnerReviewerCredentialRequest(input).valid).toBe(false);
    }
  });

  it("expires the dedicated least-privilege reviewer service token after 30 days", () => {
    const now = 1_800_000_000_000;
    expect(automatedOwnerReviewerCredentialExpiry(now).getTime() - now)
      .toBe(AUTOMATED_OWNER_REVIEWER_TOKEN_TTL_MS);
  });
});

describe("Automated Owner Reviewer service identity binding", () => {
  it("rejects a generic worker token claiming reviewer work", () => {
    expect(isAutomatedOwnerReviewerIdentityAllowed("openclaw-pc-worker-2", "cst-owner-reviewer")).toBe(false);
    expect(isAutomatedOwnerReviewerIdentityAllowed("openclaw-vps-main", "cst-owner-reviewer")).toBe(false);
  });

  it("allows only the dedicated reviewer token to claim reviewer work", () => {
    expect(isAutomatedOwnerReviewerIdentityAllowed("cst-owner-reviewer", "cst-owner-reviewer")).toBe(true);
  });

  it("prevents reviewer token from claiming any other agent identity", () => {
    expect(isAutomatedOwnerReviewerIdentityAllowed("cst-owner-reviewer", "openclaw-vps-main")).toBe(false);
    expect(isAutomatedOwnerReviewerIdentityAllowed("cst-owner-reviewer", "openclaw-pc-worker")).toBe(false);
  });
});

describe("OpenClaw model service credential policy", () => {
  it("accepts only model:chat for the dedicated model service principal", () => {
    expect(validateOpenClawModelServiceCredentialRequest({
      name: OPENCLAW_MODEL_SERVICE_CLIENT_ID,
      scopes: ["model:chat"],
    })).toEqual({ valid: true, name: "cst-openclaw-model", scopes: ["model:chat"] });
  });

  it("rejects worker scopes and broad model credential grants", () => {
    expect(validateOpenClawModelServiceCredentialRequest({
      name: "cst-openclaw-model",
      scopes: ["agent:work", "model:chat"],
    }).valid).toBe(false);
    expect(validateOpenClawModelServiceCredentialRequest({
      name: "cst-openclaw-model",
      scopes: ["*"],
    }).valid).toBe(false);
  });

  it("bounds the model service token to 30 days", () => {
    const now = 1_800_000_000_000;
    expect(openClawModelServiceCredentialExpiry(now).getTime() - now)
      .toBe(30 * 24 * 60 * 60 * 1000);
  });
});

describe("dedicated DEV principal endpoint boundaries", () => {
  const reviewer = { principal: "cst-owner-reviewer", environment: "development", method: "POST" };
  const model = { principal: "cst-openclaw-model", environment: "development", method: "POST",
    route: "/ai/agent-runtime/v1/chat/completions" };
  it("permits only the reviewer heartbeat and lease lifecycle", () => {
    for (const route of ["/ai/agent-runtime/presence/:clientId/heartbeat",
      "/ai/agent-runtime/work/claim", "/ai/agent-runtime/work/:commandId/renew",
      "/ai/agent-runtime/work/:commandId/owner-review-step", "/ai/agent-runtime/work/:commandId/result"]) {
      expect(isDedicatedAgentServiceRequestAllowed({ ...reviewer, route })).toBe(true);
    }
    for (const route of ["/ai/agent-runtime/monitor/events", "/ai/agent-runtime/registry",
      "/ai/agent-runtime/v1/chat/completions", undefined]) {
      expect(isDedicatedAgentServiceRequestAllowed({ ...reviewer, route })).toBe(false);
    }
  });
  it("restricts the dedicated model token to no-tools chat and DEV", () => {
    expect(isDedicatedAgentServiceRequestAllowed({ ...model, model: "ai-core-agent-chat" })).toBe(true);
    expect(isDedicatedAgentServiceRequestAllowed({ ...model, model: "ai-core-agent" })).toBe(false);
    expect(isDedicatedAgentServiceRequestAllowed({ ...model, environment: "production", model: "ai-core-agent-chat" })).toBe(false);
    expect(isDedicatedAgentServiceRequestAllowed({ ...reviewer, environment: "production", route: "/ai/agent-runtime/work/claim" })).toBe(false);
    expect(isDedicatedAgentServiceRequestAllowed({ ...model, method: "GET", route: "/ai/agent-runtime/health" })).toBe(true);
  });
  it("does not modify the existing worker principal policy", () => {
    expect(isDedicatedAgentServiceRequestAllowed({ ...reviewer, principal: "openclaw-vps-main", route: "/ai/agent-runtime/monitor/events" })).toBe(true);
  });
});

describe("scoped Owner review claim when general DEV dispatch is disabled", () => {
  const valid = { authenticatedServiceName: "cst-owner-reviewer",
    requestedClientId: "cst-owner-reviewer", environment: "development", policyEnabled: true };
  it("permits only the separately activated DEV reviewer principal", () => {
    expect(isAutomatedOwnerReviewerClaimAllowed(valid)).toBe(true);
    for (const changed of [
      { policyEnabled: false }, { environment: "production" },
      { environment: undefined }, { authenticatedServiceName: "openclaw-pc-worker-dev" },
      { requestedClientId: "openclaw-pc-worker-dev" }, { authenticatedServiceName: undefined },
    ]) {
      expect(isAutomatedOwnerReviewerClaimAllowed({ ...valid, ...changed })).toBe(false);
    }
  });
});

describe("Owner reviewer browser callback evidence", () => {
  const message = '{"verdict":"REVISE"}';
  const commandId = "11111111-1111-4111-8111-111111111111";
  const reviewGrantId = "22222222-2222-4222-8222-222222222222";
  const externalCommandId = "owner-review-" + reviewGrantId;
  const details = {
    runtime: "deepseek-chat-browser-cdp", workerId: "cst-owner-reviewer",
    capability: "review:pr", reviewType: "AUTOMATED_OWNER_REVIEW", browserProfile: "deepseek-dev",
    commandId, externalCommandId, reviewGrantId, taskId: null, conversationMode: "ONE_TAB_MANY_CONVERSATIONS",
    browserTargetId: "existing-tab", browserObservedSubmission: true, browserObservedAssistantReply: true,
    apiUsed: false, searchUsed: false, responseChars: message.length,
    responseSha256: createHash("sha256").update(message).digest("hex"),
  };
  const input = { commandId, externalCommandId, reviewGrantId, message, details };
  it("binds the browser transport report to the exact command and raw semantic JSON", () => {
    expect(validateOwnerReviewerBrowserEvidence(input)).toBe(true);
    expect(validateOwnerReviewerBrowserEvidence({ ...input, message: message + " " })).toBe(false);
    expect(validateOwnerReviewerBrowserEvidence({ ...input, reviewGrantId: "other" })).toBe(false);
    for (const changed of [{ apiUsed: true }, { searchUsed: true }, { commandId: "other" },
      { browserObservedAssistantReply: false }, { browserTargetId: null }, { workerId: "openclaw-pc-worker-dev" }]) {
      expect(validateOwnerReviewerBrowserEvidence({ ...input, details: { ...details, ...changed } })).toBe(false);
    }
  });
});
