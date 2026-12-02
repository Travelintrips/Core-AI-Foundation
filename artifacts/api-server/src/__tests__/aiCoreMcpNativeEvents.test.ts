import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const eventMocks = vi.hoisted(() => ({
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
}));

vi.mock("../services/aiCoreMcpOAuthService.js", () => ({ oauthIssuer: () => "https://example.test", oauthResource: () => "https://example.test/api", verifyMcpAccessToken: vi.fn() }));
vi.mock("../services/openClawPcLeaderService.js", () => ({}));
vi.mock("../services/externalAgentRegistryService.js", () => ({}));
vi.mock("../services/devContinuityWatchService.js", () => ({ registerDevContinuityWatch: vi.fn(), updateDevContinuityWatch: vi.fn(), getDevContinuityWatchStatus: vi.fn() }));
vi.mock("../services/aiModelService.js", () => ({ getModelConfig: vi.fn(), getModelById: vi.fn(), listModels: vi.fn() }));
vi.mock("../services/codingBridgeSubscriptionDiagnostics.js", () => ({ readCodingBridgeSubscriptionHealth: vi.fn().mockResolvedValue({ renewalRequired: false }) }));
vi.mock("../services/localCodingControlBridgeService.js", () => ({ subscribeCodingBridgeConversation: vi.fn(), unsubscribeCodingBridgeConversation: vi.fn(), listPendingCodingBridgeResponsesForConversation: vi.fn(), acknowledgeCodingBridgeResponseForConversation: vi.fn(), getVerifiedMcpHandshakeEvidenceForConversation: vi.fn() }));
vi.mock("../services/aiCoreChatLearningService.js", () => ({ recordChatLearningEvent: vi.fn() }));
vi.mock("../services/handshakeSopSettingsService.js", () => ({ readHandshakeSopSettings: vi.fn().mockResolvedValue({ operationalSop: {} }) }));
vi.mock("../services/aiAuditService.js", () => ({
  logAudit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../services/aiCoreMcpEventWebhookService.js", () => ({
  AI_CORE_TERMINAL_EVENT_NAME: "ai_core.task.terminal",
  McpCallbackEndpointError: class McpCallbackEndpointError extends Error {
    constructor(readonly reason: string, message: string) {
      super(message);
    }
  },
  subscribeAiCoreMcpEvent: eventMocks.subscribe,
  unsubscribeAiCoreMcpEvent: eventMocks.unsubscribe,
}));

import router from "../routes/ai-core-mcp.js";
import { logAudit } from "../services/aiAuditService.js";

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use("/api", router);
  return instance;
}

describe("AI Core native MCP events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AI_CORE_CHAT_CONNECTOR_KEY", "test-connector-key");
    eventMocks.subscribe.mockResolvedValue({
      id: "sub_test",
      refreshBefore: "2026-10-06T00:00:00.000Z",
    });
    eventMocks.unsubscribe.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function post(body: unknown) {
    return request(app())
      .post("/api/ai/core-chat/mcp")
      .set("Authorization", "Bearer test-connector-key")
      .send(body);
  }

  it("lists the terminal lifecycle event with webhook delivery", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "events/list",
      params: {},
    });

    expect(response.status).toBe(200);
    expect(response.body.result.events).toHaveLength(1);
    expect(response.body.result.events[0]).toMatchObject({
      name: "ai_core.task.terminal",
      delivery: ["webhook"],
    });
    expect(response.body.result.events[0].payloadSchema.properties.event_type.enum)
      .toEqual(["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"]);
  });

  it("creates a native webhook subscription without persisting the bearer token as identity", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 2,
      method: "events/subscribe",
      params: {
        name: "ai_core.task.terminal",
        arguments: {
          repository: "Travelintrips/Core-AI-Foundation",
          eventTypes: ["COMPLETED", "FAILED"],
        },
        delivery: {
          mode: "webhook",
          url: "https://receiver.example.test/mcp-events/callback",
          secret: "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        },
        cursor: null,
        ttlMs: 3600000,
      },
    });

    expect(response.status).toBe(200);
    expect(response.body.result).toEqual({
      id: "sub_test",
      refreshBefore: "2026-10-06T00:00:00.000Z",
      cursor: null,
      truncated: false,
    });
    expect(eventMocks.subscribe).toHaveBeenCalledWith(expect.objectContaining({
      eventName: "ai_core.task.terminal",
      callbackUrl: "https://receiver.example.test/mcp-events/callback",
      arguments: {
        repository: "Travelintrips/Core-AI-Foundation",
        eventTypes: ["COMPLETED", "FAILED"],
      },
      ttlMs: 3600000,
      principalId: expect.stringMatching(/^legacy:[a-f0-9]{40}$/),
    }));
    expect(JSON.stringify(eventMocks.subscribe.mock.calls[0])).not.toContain(
      "test-connector-key",
    );
  });

  it("unsubscribes idempotently using the same event identity", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 3,
      method: "events/unsubscribe",
      params: {
        name: "ai_core.task.terminal",
        arguments: { taskId: "52902096-a053-49fe-868b-1c6a90cf22d0" },
        delivery: {
          mode: "webhook",
          url: "https://receiver.example.test/mcp-events/callback",
        },
      },
    });

    expect(response.status).toBe(200);
    expect(response.body.result).toEqual({});
    expect(eventMocks.unsubscribe).toHaveBeenCalledWith(expect.objectContaining({
      eventName: "ai_core.task.terminal",
      arguments: { taskId: "52902096-a053-49fe-868b-1c6a90cf22d0" },
      callbackUrl: "https://receiver.example.test/mcp-events/callback",
    }));
  });

  it.each(["events/subscribe", "events/unsubscribe"])("accepts and discards MCP envelope extensions for %s", async (method) => {
    const response = await post({
      jsonrpc: "2.0", id: 7, method,
      params: {
        name: "ai_core.task.terminal",
        arguments: { eventTypes: ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"] },
        delivery: {
          mode: "webhook", url: "https://receiver.example.test/mcp-events/callback",
          ...(method === "events/subscribe" ? { secret: "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } : {}),
        },
        _meta: { "client/requestId": "private-client-metadata" },
        clientExtension: "private-envelope-extension",
      },
    });
    expect(response.status).toBe(200);
    expect(response.body.error).toBeUndefined();
    const service = method === "events/subscribe" ? eventMocks.subscribe : eventMocks.unsubscribe;
    expect(service).toHaveBeenCalledOnce();
    const captured = JSON.stringify([service.mock.calls, vi.mocked(logAudit).mock.calls]);
    expect(captured).not.toContain("private-client-metadata");
    expect(captured).not.toContain("private-envelope-extension");
  });

  it.each(["arguments", "delivery"])("still rejects unexpected fields inside %s", async (field) => {
    const params = {
      name: "ai_core.task.terminal",
      arguments: { eventTypes: ["COMPLETED"] },
      delivery: { mode: "webhook", url: "https://receiver.example.test/mcp-events/callback", secret: "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      _meta: { "client/requestId": "example" },
    };
    Object.assign(params[field as "arguments" | "delivery"], { unexpected: true });
    const response = await post({ jsonrpc: "2.0", id: 8, method: "events/subscribe", params });
    expect(response.body.error.code).toBe(-32602);
    expect(eventMocks.subscribe).not.toHaveBeenCalled();
  });

  it("audits arrival and invalid params without callback or signing secrets", async () => {
    const response = await post({
      jsonrpc: "2.0", id: 5, method: "events/subscribe",
      params: {
        name: "ai_core.task.terminal",
        arguments: { eventTypes: ["UNKNOWN"] },
        delivery: { mode: "webhook", url: "https://receiver.example.test/private-callback", secret: "whsec_PRIVATE" },
      },
    });
    expect(response.body.error.code).toBe(-32602);
    expect(eventMocks.subscribe).not.toHaveBeenCalled();
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "native_event_request_received",
    }));
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "native_event_request_failed",
      details: expect.objectContaining({ reason: "invalid_params", issues: [{ path: ["arguments", "eventTypes", 0], code: "invalid_enum_value" }] }),
    }));
    const audit = JSON.stringify(vi.mocked(logAudit).mock.calls);
    expect(audit).not.toContain("whsec_PRIVATE");
    expect(audit).not.toContain("private-callback");
    expect(audit).not.toContain("test-connector-key");
  });

  it("audits internal failures without storing raw error details", async () => {
    eventMocks.subscribe.mockRejectedValueOnce(new Error("private-callback whsec_PRIVATE"));
    const response = await post({
      jsonrpc: "2.0", id: 6, method: "events/subscribe",
      params: { name: "ai_core.task.terminal", delivery: { mode: "webhook", url: "https://receiver.example.test/private-callback", secret: "whsec_PRIVATE" } },
    });
    expect(response.body.error.code).toBe(-32603);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "native_event_request_failed", details: { method: "events/subscribe", reason: "internal_error" },
    }));
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain("whsec_PRIVATE");
  });

  it("allows plugin scans to discover the static event catalog before OAuth", async () => {
    const response = await request(app())
      .post("/api/ai/core-chat/mcp")
      .send({ jsonrpc: "2.0", id: 4, method: "events/list", params: {} });

    expect(response.status).toBe(200);
    expect(response.body.result.events[0].name).toBe("ai_core.task.terminal");
    expect(response.body.result.events[0].delivery).toEqual(["webhook"]);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(eventMocks.subscribe).not.toHaveBeenCalled();
  });

  it.each(["events/subscribe", "events/unsubscribe"])("requires ai_core.events authentication for %s", async (method) => {
    const response = await request(app())
      .post("/api/ai/core-chat/mcp")
      .send({ jsonrpc: "2.0", id: 4, method, params: {} });

    expect(response.status).toBe(401);
    expect(response.headers["www-authenticate"]).toContain("ai_core.events");
  });
});
