import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  record: vi.fn(),
  subscribe: vi.fn(),
  list: vi.fn(),
  ack: vi.fn(),
  unsubscribe: vi.fn(),
  handshakeEvidence: vi.fn(),
  wakeConfig: vi.fn(),
  learning: vi.fn(),
}));
vi.mock("../services/devContinuityWatchService.js", () => ({ registerDevContinuityWatch: vi.fn(), updateDevContinuityWatch: vi.fn(), getDevContinuityWatchStatus: vi.fn() }));
vi.mock("../services/aiCoreMcpEventWebhookService.js", () => ({ AI_CORE_TERMINAL_EVENT_NAME: "ai_core.task.terminal", McpCallbackEndpointError: class extends Error {}, subscribeAiCoreMcpEvent: vi.fn(), unsubscribeAiCoreMcpEvent: vi.fn() }));
vi.mock("../services/externalAgentRegistryService.js", () => ({}));
vi.mock("../services/openClawPcLeaderService.js", () => ({}));
vi.mock("../services/aiAuditService.js", () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../services/aiModelService.js", () => ({ getModelConfig: vi.fn(), getModelById: vi.fn(), listModels: vi.fn() }));
vi.mock("../services/codingBridgeSubscriptionDiagnostics.js", () => ({ readCodingBridgeSubscriptionHealth: vi.fn().mockResolvedValue({ renewalRequired: false }) }));
vi.mock("../services/handshakeSopSettingsService.js", () => ({ readHandshakeSopSettings: vi.fn().mockResolvedValue({ operationalSop: {} }) }));
vi.mock("../services/aiCoreMcpResultEventService.js", () => ({ recordAiCoreMcpTerminalResult: mocks.record }));
vi.mock("../services/aiCoreChatLearningService.js", () => ({ recordChatLearningEvent: mocks.learning }));
vi.mock("../services/devChatGptWakeBindingService.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/devChatGptWakeBindingService.js")>(),
  loadDevWakeRuntimeConfig: mocks.wakeConfig,
}));
vi.mock("../services/aiCoreMcpOAuthService.js", () => ({
  oauthIssuer: () => "https://example.test", oauthResource: () => "https://example.test/api", verifyMcpAccessToken: vi.fn(),
}));
vi.mock("../services/aiCoreWhatsappChatService.js", () => ({ resolveAiCoreInternalBaseUrl: () => process.env["TEST_AI_CORE_INTERNAL_BASE_URL"] || "http://localhost:8080/api" }));
vi.mock("../services/localCodingControlBridgeService.js", () => ({
  acknowledgeCodingBridgeResponseForConversation: mocks.ack,
  listPendingCodingBridgeResponsesForConversation: mocks.list,
  subscribeCodingBridgeConversation: mocks.subscribe,
  unsubscribeCodingBridgeConversation: mocks.unsubscribe,
  getVerifiedMcpHandshakeEvidenceForConversation: mocks.handshakeEvidence,
}));
import router from "../routes/ai-core-mcp.js";

describe("MCP command two-way routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AI_CORE_CHAT_CONNECTOR_KEY", "test-connector-key");
    mocks.record.mockResolvedValue(undefined);
    mocks.learning.mockResolvedValue(undefined);
    mocks.handshakeEvidence.mockResolvedValue(null);
    mocks.wakeConfig.mockResolvedValue({ enabled:false,bindingConfigInvalid:false,legacyTargets:[],bindings:[] });
    mocks.subscribe.mockResolvedValue({
      clientId: "chatgpt:conversation-a",
      leaseExpiresAt: new Date("2026-10-07T16:00:00.000Z"),
    });
    mocks.list.mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ kind: "answer", reply: "OK" }), { status: 200 })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  function callTool(name: string, args: Record<string, unknown>) {
    const app = express(); app.use(express.json()); app.use("/api", router);
    return request(app).post("/api/ai/core-chat/mcp").set("Authorization", "Bearer test-connector-key")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  }
  function send(message: string, confirmed = true) {
    return callTool("send_ai_core_command", { message, conversationId: "conversation-a", confirmed });
  }
  it("routes read-only queries through ask mode and strips an execution-looking prefix", async () => {
    const response = await callTool("query_ai_core", {
      message: "@cek status worker",
      conversationId: "conversation-a",
      repository: "Travelintrips/Core-AI-Foundation",
    });
    expect(response.body.result.isError).toBeFalsy();
    const init = vi.mocked(fetch).mock.calls[0][1];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      mode: "ask",
      source: "text",
      message: "cek status worker",
      conversationId: "conversation-a",
    });
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("provides a correlatable server handshake receipt without claiming ChatGPT session or event ACK", async () => {
    const response = await callTool("handshake_ai_core", {});
    const body = response.body.result.structuredContent;
    expect(response.body.result.isError).toBeFalsy();
    expect(body.authenticated).toBe(true);
    expect(body.handshakeId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.handshakeAck).toEqual({
      received: true, handshakeId: body.handshakeId, source: "ai_core_mcp_server",
    });
    expect(body.chatSessionId).toBeNull();
    expect(body.chatSessionIdVerified).toBe(false);
    expect(body.conversationAckVerified).toBe(false);
  });

  it("surfaces owner-bound durable E2E evidence in OAuth handshake without trusting an unverified session", async () => {
    const { verifyMcpAccessToken } = await import("../services/aiCoreMcpOAuthService.js");
    vi.mocked(verifyMcpAccessToken).mockResolvedValue({
      user: { id: "user-verified" },
      scopes: new Set(["ai_core.progress"]),
      clientId: "chatgpt-client-verified",
    } as never);
    mocks.handshakeEvidence.mockResolvedValueOnce({
      commandId: "11111111-1111-4111-8111-111111111111",
      responseId: "22222222-2222-4222-8222-222222222222",
      ownerChannel: "server-derived",
      targetConversationId: "6ad4e0a7-9964-83ec-81a6-9db5eb8457ae",
      workerId: "openclaw-dell-chatgpt-wake-dev",
      eventId: "a".repeat(64),
      acknowledgedAt: "2026-10-20T00:00:00.000Z",
      browserWakeVerified: true,
      conversationAckVerified: true,
    });
    const app = express(); app.use(express.json()); app.use("/api", router);
    const response = await request(app).post("/api/ai/core-chat/mcp")
      .set("Authorization", "Bearer oauth-unit-token")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "handshake_ai_core", arguments: {} } });
    const body = response.body.result.structuredContent;
    expect(body).toMatchObject({
      chatSessionId: "6ad4e0a7-9964-83ec-81a6-9db5eb8457ae",
      chatSessionIdVerified: true,
      conversationAckVerified: true,
      browserWakeVerified: true,
      conversationBindingStatus: "VERIFIED_DURABLE_E2E_ATTESTATION",
      verifiedWorkerId: "openclaw-dell-chatgpt-wake-dev",
    });
    expect(mocks.handshakeEvidence).toHaveBeenCalledWith(expect.stringMatching(/^ai-engine-oauth:[a-f0-9]{64}$/), { requestHost: "127.0.0.1" });
  });

  it("answers MCP discovery from the live tool registry without falling through to chat or database routing", async () => {
    const response = await callTool("query_ai_core", {
      message: "cek discovery MCP AI Core yang aktif saat ini. Sebutkan jumlah tool dan nama semua tool yang terhubung",
      conversationId: "conversation-a",
    });

    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).toMatchObject({
      kind: "answer",
      route: "MCP_DISCOVERY",
      toolCount: 11,
      source: "LIVE_MCP_TOOL_REGISTRY",
      tools: [
        "query_ai_core",
        "send_ai_core_command",
        "get_ai_core_task_progress",
        "get_external_agent_command_progress",
        "subscribe_ai_core_events",
        "read_ai_core_events",
        "authorize_historical_ack_delegation",
        "ack_ai_core_event",
        "unsubscribe_ai_core_events",
        "handshake_ai_core",
        "get_profile",
      ],
      events: ["ai_core.task.terminal"],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("advertises checkpoint opt-in through MCP tool schema without changing terminal defaults", async () => {
    const app = express(); app.use(express.json()); app.use("/api", router);
    const discovery = await request(app).post("/api/ai/core-chat/mcp")
      .set("Authorization", "Bearer test-connector-key")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const sub = discovery.body.result.tools.find((tool: { name: string }) =>
      tool.name === "subscribe_ai_core_events");
    expect(sub.inputSchema.properties.eventTypes.items.enum).toContain("CHECKPOINT");
    expect(sub.inputSchema.properties.eventTypes.maxItems).toBe(6);
    expect(sub.inputSchema.properties.eventTypes.default).not.toContain("CHECKPOINT");
    const types = ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED", "CHECKPOINT"];
    const accepted = await callTool("subscribe_ai_core_events", {
      conversationId: "conversation-a", eventTypes: types,
    });
    expect(accepted.body.result.isError).toBeFalsy();
    expect(mocks.subscribe).toHaveBeenCalledWith(expect.objectContaining({ eventTypes: types }));
  });

  it("does not report a verified conversation from an unverified subscription", async () => {
    const response = await callTool("subscribe_ai_core_events", { conversationId: "conversation-a" });
    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).toMatchObject({
      subscribed: true,
      conversationId: "conversation-a",
      chatSessionIdVerified: false,
      conversationAckVerified: false,
      bindingStatus: "UNVERIFIED_CLIENT_SUPPLIED_CONVERSATION_ID",
    });
  });

  it("does not silently create a subscription when reading events", async () => {
    mocks.list.mockResolvedValueOnce([]);
    const response = await callTool("read_ai_core_events", { conversationId: "conversation-a" });
    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).toMatchObject({
      conversationId: "conversation-a",
      events: [],
    });
    expect(mocks.subscribe).not.toHaveBeenCalled();
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "conversation-a",
    }));
  });

  it("refuses event ACK without a matching conversation and passes scoped IDs to storage", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const missing = await callTool("ack_ai_core_event", { responseId: id });
    expect(missing.body.result.isError).toBe(true);
    expect(mocks.ack).not.toHaveBeenCalled();

    mocks.ack.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const mismatch = await callTool("ack_ai_core_event", {
      responseId: id, conversationId: "other-conversation",
    });
    expect(mismatch.body.result.structuredContent.acknowledged).toBe(false);
    const acknowledged = await callTool("ack_ai_core_event", {
      responseId: id, conversationId: "conversation-a",
    });
    expect(acknowledged.body.result.structuredContent.acknowledged).toBe(true);
    expect(mocks.ack).toHaveBeenLastCalledWith({
      responseId: id, conversationId: "conversation-a",
    });
  });

  it("auto-confirms safe # PC actions and forwards them to the OpenClaw route", async () => {
    const response = await send("# ketik cek", false);
    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).toMatchObject({ reply: "OK" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const init = vi.mocked(fetch).mock.calls[0][1];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      mode: "auto",
      message: "@ # ketik cek",
    });
    expect(mocks.learning).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        kind: "direct_openclaw_pc_command",
        status: "auto_confirmed_safe_pc_action",
      }),
    }));
  });

  it("keeps sensitive # PC actions behind the confirmation gate", async () => {
    const response = await send("# hapus file Downloads/data.csv", false);
    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).toMatchObject({
      kind: "intent_confirmation",
      route: "INTENT_CONFIRMATION",
      requiresConfirmation: true,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation before coding via MCP", async () => {
    const response = await send("Perbaiki kode login dan update repository", false);
    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).toMatchObject({
      kind: "intent_confirmation",
      route: "INTENT_CONFIRMATION",
      requiresConfirmation: true,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts a confirmed coding instruction into the authenticated command lane", async () => {
    const response = await send("Perbaiki kode login dan update repository", true);
    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).not.toMatchObject({
      route: "POLICY_DENIED",
    });
    expect(response.body.result.structuredContent).toMatchObject({kind: "answer"});
  });

  it("returns an intent summary without executing until explicitly confirmed", async () => {
    const response = await send("Deploy aplikasi", false);
    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).toMatchObject({
      kind: "intent_confirmation",
      route: "INTENT_CONFIRMATION",
      requiresConfirmation: true,
      understoodIntent: "Deploy aplikasi",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.subscribe).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.learning).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ status: "awaiting_confirmation" }),
    }));
  });

  it("accepts confirmed plain commands, auto-subscribes terminal events, and persists the user instruction", async () => {
    const response = await send("Uji koneksi MCP");
    expect(response.body.result.isError).toBeFalsy();

    expect(mocks.subscribe).toHaveBeenCalledWith({
      conversationId: "conversation-a",
      eventTypes: ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"],
      leaseSeconds: 86_400,
    });
    expect(mocks.subscribe.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fetch).mock.invocationCallOrder[0]!,
    );

    const init = vi.mocked(fetch).mock.calls[0][1];
    const forwardedBody = JSON.parse(String(init?.body));
    expect(forwardedBody).toMatchObject({
      mode: "auto",
      message: "@ Uji koneksi MCP",
      conversationId: "conversation-a",
    });
    expect(forwardedBody).not.toHaveProperty("confirmed");

    expect(response.body.result.structuredContent).toMatchObject({
      kind: "answer",
      reply: "OK",
      eventSubscription: {
        subscribed: true,
        conversationId: "conversation-a",
        eventTypes: ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"],
        clientId: "chatgpt:conversation-a",
      },
    });

    expect(mocks.record).toHaveBeenCalledWith({
      conversationId: "conversation-a",
      instruction: "Uji koneksi MCP",
      payload: expect.objectContaining({
        kind: "answer",
        reply: "OK",
        eventSubscription: expect.objectContaining({
          subscribed: true,
          conversationId: "conversation-a",
        }),
      }),
    });
  });
  it("keeps a leading @ backward compatible without duplicating the gate", async () => {
    const response = await send("@ Uji koneksi MCP");
    expect(response.body.result.isError).toBeFalsy();
    const init = vi.mocked(fetch).mock.calls[0][1];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      mode: "auto",
      message: "@ Uji koneksi MCP",
    });
  });
  it("keeps command execution available when automatic subscription cannot be created", async () => {
    mocks.subscribe.mockRejectedValueOnce(new Error("presence database unavailable"));

    const response = await send("ping");

    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent).toMatchObject({
      reply: "OK",
      eventSubscription: {
        subscribed: false,
        conversationId: "conversation-a",
        error: "presence database unavailable",
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reads events without renewing or creating a subscription", async () => {
    const response = await callTool("read_ai_core_events", {
      conversationId: "conversation-a",
      limit: 25,
    });

    expect(response.body.result.isError).toBeFalsy();
    expect(mocks.subscribe).not.toHaveBeenCalled();
    expect(mocks.list).toHaveBeenCalledWith({
      conversationId: "conversation-a",
      limit: 25,
      lifecycleOnly: true,
    });
  });

  it("includes checkpoints only when the exact-owner subscription opted in", async () => {
    const { readCodingBridgeSubscriptionHealth } = await import("../services/codingBridgeSubscriptionDiagnostics.js");
    vi.mocked(readCodingBridgeSubscriptionHealth).mockResolvedValueOnce({
      state: "ACTIVE", renewalRequired: false, expiresAt: "2026-11-08T00:00:00.000Z",
      pendingCount: 0, wantsSignedCheckpoints: true,
    } as never);
    const response = await callTool("read_ai_core_events", { conversationId: "conversation-a", limit: 25 });
    expect(response.body.result.isError).toBeFalsy();
    expect(mocks.list).toHaveBeenCalledWith({
      conversationId: "conversation-a", limit: 25,
      lifecycleOnly: true, includeSignedCheckpoints: true,
    });
    expect(mocks.subscribe).not.toHaveBeenCalled();
  });

  it("returns autonomous blocker responses as BLOCKED lifecycle events", async () => {
    mocks.list.mockResolvedValueOnce([
      {
        id: "response-1",
        commandId: "command-1",
        taskId: "task-1",
        kind: "BLOCKER",
        message: "Active file reservation conflict detected.",
        checkpoint: { source: "autonomous-repair-loop" },
        metadata: {},
        createdAt: new Date("2026-10-06T16:00:00.000Z"),
      },
    ]);

    const response = await callTool("read_ai_core_events", {
      conversationId: "conversation-a",
      limit: 25,
    });

    expect(response.body.result.isError).toBeFalsy();
    expect(response.body.result.structuredContent.events).toEqual([
      expect.objectContaining({
        kind: "BLOCKER",
        eventType: "BLOCKED",
        message: "Active file reservation conflict detected.",
      }),
    ]);
  });

  it("preserves a completed reply if event persistence fails", async () => {
    mocks.record.mockRejectedValue(new Error("database unavailable"));
    const response = await send("ping");
    expect(response.body.result.structuredContent).toMatchObject({ reply: "OK", eventDeliveryError: expect.any(String) });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("isolates OAuth event subscriptions and reads to a server-derived user/client channel", async () => {
    const { verifyMcpAccessToken } = await import("../services/aiCoreMcpOAuthService.js");
    vi.mocked(verifyMcpAccessToken).mockResolvedValue({
      user: { id: "user-1" }, scopes: new Set(["ai_core.events"]), clientId: "chatgpt-client-1",
    } as never);
    const invoke = (name: string, args: Record<string, unknown>) => {
      const app = express(); app.use(express.json()); app.use("/api", router);
      return request(app).post("/api/ai/core-chat/mcp").set("Authorization", "Bearer oauth-unit-token")
        .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    };
    const subscribed = await invoke("subscribe_ai_core_events", { conversationId: "client-injected" });
    const channel = subscribed.body.result.structuredContent.conversationId;
    expect(channel).toMatch(/^ai-engine-oauth:[a-f0-9]{64}$/);
    expect(channel).not.toBe("client-injected");
    expect(subscribed.body.result.structuredContent.bindingStatus).toBe("OAUTH_PRINCIPAL_CLIENT_CHANNEL");
    expect(subscribed.body.result.structuredContent.chatSessionIdVerified).toBe(false);
    expect(subscribed.body.result.structuredContent).toMatchObject({
      requestedConversationId: "client-injected",
      conversationIdAccepted: false,
      browserPairingVerified: false,
    });
    expect(mocks.subscribe).toHaveBeenCalledWith(expect.objectContaining({ conversationId: channel }));
    // OAuth command auto-subscription and job forwarding must use the SAME server channel.
    vi.mocked(verifyMcpAccessToken).mockResolvedValue({
      user: { id: "user-1" }, scopes: new Set(["ai_core.events", "ai_core.command"]), clientId: "chatgpt-client-1",
    } as never);
    await invoke("send_ai_core_command", { conversationId: "arbitrary-input", message: "Uji koneksi MCP", confirmed: true });
    expect(mocks.subscribe).toHaveBeenCalledWith(expect.objectContaining({ conversationId: channel }));
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body))).toMatchObject({ conversationId: channel });
    await invoke("read_ai_core_events", { conversationId: "other-user-channel" });
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ conversationId: channel }));
    const responseId = "11111111-1111-4111-8111-111111111111";
    await invoke("ack_ai_core_event", { conversationId: "other-user-channel", responseId });
    expect(mocks.ack).toHaveBeenCalledWith({ conversationId: channel, responseId });
    vi.mocked(verifyMcpAccessToken).mockResolvedValue({
      user: { id: "user-2" }, scopes: new Set(["ai_core.events"]), clientId: "chatgpt-client-1",
    } as never);
    const other = await invoke("subscribe_ai_core_events", { conversationId: "client-injected" });
    expect(other.body.result.structuredContent.conversationId).not.toBe(channel);
    mocks.list.mockClear();
    mocks.ack.mockClear();
    await invoke("read_ai_core_events", { conversationId: channel });
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: other.body.result.structuredContent.conversationId,
    }));
    expect(mocks.list).not.toHaveBeenCalledWith(expect.objectContaining({ conversationId: channel }));
    await invoke("ack_ai_core_event", { conversationId: channel, responseId });
    expect(mocks.ack).toHaveBeenCalledWith({
      conversationId: other.body.result.structuredContent.conversationId, responseId,
    });
    expect(mocks.ack).not.toHaveBeenCalledWith({ conversationId: channel, responseId });
  });

  it("keeps a legacy Final ACK bound to its original OAuth user and client", async () => {
    const { createHash } = await import("node:crypto");
    const { verifyMcpAccessToken } = await import("../services/aiCoreMcpOAuthService.js");
    const responseId = "11111111-1111-4111-8111-111111111111";
    const standardClient = "https://chatgpt.com/oauth/client.json";
    const codexClient = "https://chatgpt.com/oauth/codex/client.json";
    const channelFor = (userId: number, clientId: string) =>
      "ai-engine-oauth:" + createHash("sha256")
        .update(JSON.stringify(["https://example.test", userId, clientId]))
        .digest("hex");
    const legacyChannel = channelFor(5, standardClient);
    const primaryChannel = channelFor(2, standardClient);
    const primaryCodexChannel = channelFor(2, codexClient);
    expect(legacyChannel).not.toBe(primaryChannel);
    expect(legacyChannel).not.toBe(primaryCodexChannel);

    // Stub storage with the same exact-channel boundary enforced by the bridge.
    // This is synthetic: no live user, token, response or database is used.
    mocks.ack.mockImplementation(async (input: { conversationId: string; responseId: string }) =>
      input.conversationId === legacyChannel && input.responseId === responseId);
    const invoke = (name: string, args: Record<string, unknown>) => {
      const app = express(); app.use(express.json()); app.use("/api", router);
      return request(app).post("/api/ai/core-chat/mcp")
        .set("Authorization", "Bearer oauth-unit-token")
        .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    };
    const authenticate = (userId: number, clientId: string, scopes = ["ai_core.events"]) =>
      vi.mocked(verifyMcpAccessToken).mockResolvedValue({
        user: { id: userId }, clientId, scopes: new Set(scopes),
      } as never);

    authenticate(2, standardClient);
    const primary = await invoke("ack_ai_core_event", { conversationId: legacyChannel, responseId });
    expect(primary.body.result.structuredContent.acknowledged).toBe(false);
    expect(mocks.ack).toHaveBeenLastCalledWith({ conversationId: primaryChannel, responseId });
    await invoke("read_ai_core_events", { conversationId: legacyChannel, limit: 100 });
    expect(mocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: primaryChannel }));

    authenticate(2, codexClient);
    const codex = await invoke("ack_ai_core_event", { conversationId: legacyChannel, responseId });
    expect(codex.body.result.structuredContent.acknowledged).toBe(false);
    expect(mocks.ack).toHaveBeenLastCalledWith({ conversationId: primaryCodexChannel, responseId });

    authenticate(5, standardClient, ["ai_core.progress"]);
    const before = mocks.ack.mock.calls.length;
    const noScope = await invoke("ack_ai_core_event", { conversationId: legacyChannel, responseId });
    expect(noScope.status).toBe(401);
    expect(mocks.ack).toHaveBeenCalledTimes(before);

    authenticate(5, standardClient);
    const legacy = await invoke("ack_ai_core_event", { conversationId: primaryChannel, responseId });
    expect(legacy.body.result.structuredContent.acknowledged).toBe(true);
    expect(mocks.ack).toHaveBeenLastCalledWith({ conversationId: legacyChannel, responseId });
    // Do not retain the synthetic storage callback for unrelated regression cases.
    mocks.ack.mockReset();
  });

  it("limits the DEV relay service token to explicitly named bounded read-only worker jobs", async () => {
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("AI_CORE_DEV_RELAY_KEY", "scoped-dev-relay-".padEnd(64, "x"));
    const instance = express();
    instance.use(express.json());
    instance.use("/api", router);
    const sendRelay = (message: string) => request(instance)
      .post("/api/ai/core-chat/mcp")
      .set("Authorization", "Bearer " + process.env["AI_CORE_DEV_RELAY_KEY"])
      .send({ jsonrpc: "2.0", id: 91, method: "tools/call",
        params: { name: "send_ai_core_command", arguments: { message, confirmed: true,
          conversationId: "ai-engine-oauth:relay-principal-only" } } });
    const blocked = await sendRelay("Delegasikan ke openclaw-travelintrips-dev lalu hapus file");
    expect(blocked.body.result.structuredContent).toMatchObject({
      blocked: true, reason: "SCOPED_DEV_RELAY_DENIED", dispatched: false,
    });
    expect(fetch).not.toHaveBeenCalled();
    const passed = await sendRelay("Delegasikan ke openclaw-travelintrips-dev; jalankan hostname pada pc travelintrips");
    expect(passed.status).toBe(200);
    expect(passed.body.result.isError).toBeFalsy();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body))).toMatchObject({
      mode: "auto", conversationId: "ai-engine-oauth:relay-principal-only",
    });
    const profile = await request(instance).post("/api/ai/core-chat/mcp")
      .set("Authorization", "Bearer " + process.env["AI_CORE_DEV_RELAY_KEY"])
      .send({ jsonrpc: "2.0", id: 92, method: "tools/call",
        params: { name: "get_profile", arguments: {} } });
    expect(profile.status).toBe(401);
  });

  it("never passes a named DEV worker request to PROD when scoped relay is unconfigured", async () => {
    vi.stubEnv("TEST_AI_CORE_INTERNAL_BASE_URL", "http://ai-core-prod-api:3000");
    const instance = express();
    instance.use(express.json());
    instance.use("/api", router);
    const response = await request(instance).post("/api/ai/core-chat/mcp")
      .set("Authorization", "Bearer test-connector-key")
      .send({ jsonrpc: "2.0", id: 93, method: "tools/call",
        params: { name: "send_ai_core_command",
          arguments: { message: "Delegasikan ke openclaw-travelintrips-dev; jalankan hostname pada pc travelintrips",
            confirmed: true, conversationId: "test-session" } } });
    expect(response.body.result.structuredContent).toMatchObject({
      blocked: true, dispatched: false, reason: "DEV_TARGET_REQUIRES_SCOPED_DELEGATION",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("routes an OAuth-authenticated named DEV task through the scoped relay without PROD fallback", async () => {
    const { verifyMcpAccessToken } = await import("../services/aiCoreMcpOAuthService.js");
    vi.stubEnv("TEST_AI_CORE_INTERNAL_BASE_URL", "http://ai-core-prod-api:3000");
    vi.stubEnv("AI_CORE_DEV_RELAY_KEY", "scoped-dev-relay-".padEnd(64, "x"));
    vi.stubEnv("AI_CORE_DEV_RELAY_URL", "https://dev-aicore.cstlogistic.co.id/api/ai/core-chat/mcp");
    vi.stubEnv("AI_CORE_DEV_RELAY_ALLOWED_USER_IDS", "user-2");
    vi.mocked(verifyMcpAccessToken).mockResolvedValue({
      user: { id: "user-2" }, scopes: new Set(["ai_core.command", "ai_core.progress", "ai_core.events"]),
      clientId: "chatgpt-v2-client",
    } as never);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const sent = JSON.parse(String(init.body));
      const name = sent.params.name;
      const answer = name === "send_ai_core_command"
        ? { commandId: "d4ae8e4e-7788-4bfc-82ec-606acd0e1bf2",
            status: "RECEIVED", clientId: "openclaw-travelintrips-dev" }
        : name === "read_ai_core_events"
          ? { events: [{ id: "61b611e4-3fe1-4df6-a7fd-40678b5d50cd", commandId: "d4ae8e4e-7788-4bfc-82ec-606acd0e1bf2", kind: "COMPLETED" }] }
          : { acknowledged: true, responseId: sent.params.arguments.responseId };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: sent.id,
        result: { content: [], structuredContent: answer, isError: false } }), { status: 200 });
    }));
    const app = express(); app.use(express.json()); app.use("/api", router);
    const invoke = (name: string, args: Record<string, unknown>) => request(app)
      .post("/api/ai/core-chat/mcp").set("Authorization", "Bearer oauth-v2-test-token")
      .send({ jsonrpc: "2.0", id: 71, method: "tools/call", params: { name, arguments: args } });
    const sent = await invoke("send_ai_core_command", {
      message: "Delegasikan KHUSUS ke openclaw-travelintrips-dev; jalankan hostname pada pc travelintrips",
      confirmed: true, conversationId: "forged-channel",
    });
    expect(sent.body.result.structuredContent).toMatchObject({
      clientId: "openclaw-travelintrips-dev", status: "RECEIVED",
    });
    const firstCall = vi.mocked(fetch).mock.calls[0]!;
    expect(firstCall[0]).toBe("https://dev-aicore.cstlogistic.co.id/api/ai/core-chat/mcp");
    expect(firstCall[1]?.headers).toMatchObject({
      Authorization: "Bearer " + process.env["AI_CORE_DEV_RELAY_KEY"],
    });
    const outbound = JSON.parse(String(firstCall[1]?.body));
    const channel = outbound.params.arguments.conversationId;
    expect(channel).toMatch(/^ai-engine-oauth:[0-9a-f]{64}$/);
    expect(channel).not.toBe("forged-channel");
    await invoke("read_ai_core_events", { conversationId: "forged-channel", limit: 20 });
    const read = JSON.parse(String(vi.mocked(fetch).mock.calls[1]?.[1]?.body));
    expect(read.params.arguments.conversationId).toBe(channel);
    await invoke("ack_ai_core_event", {
      conversationId: "forged-channel",
      responseId: "61b611e4-3fe1-4df6-a7fd-40678b5d50cd",
    });
    const ack = JSON.parse(String(vi.mocked(fetch).mock.calls[2]?.[1]?.body));
    expect(ack.params.arguments.conversationId).toBe(channel);
    expect(ack.params.name).toBe("ack_ai_core_event");
  });

  it("fails closed when a valid OAuth principal lacks explicit DEV environment authorization", async () => {
    const { verifyMcpAccessToken } = await import("../services/aiCoreMcpOAuthService.js");
    vi.stubEnv("TEST_AI_CORE_INTERNAL_BASE_URL", "http://ai-core-prod-api:3000");
    vi.stubEnv("AI_CORE_DEV_RELAY_KEY", "scoped-dev-relay-".padEnd(64, "x"));
    vi.stubEnv("AI_CORE_DEV_RELAY_URL", "https://dev-aicore.cstlogistic.co.id/api/ai/core-chat/mcp");
    vi.stubEnv("AI_CORE_DEV_RELAY_ALLOWED_USER_IDS", "allowed-admin-id");
    vi.mocked(verifyMcpAccessToken).mockResolvedValue({
      user: { id: "not-authorized" }, scopes: new Set(["ai_core.command"]),
      clientId: "chatgpt-v2-client",
    } as never);
    const app = express(); app.use(express.json()); app.use("/api", router);
    const response = await request(app).post("/api/ai/core-chat/mcp")
      .set("Authorization", "Bearer oauth-other-user")
      .send({ jsonrpc: "2.0", id: 72, method: "tools/call",
        params: { name: "send_ai_core_command", arguments: {
          message: "Delegasikan ke openclaw-travelintrips-dev; jalankan hostname pada pc travelintrips",
          confirmed: true, conversationId: "attempted-forged-conversation" } } });
    expect(response.body.result.structuredContent).toMatchObject({
      blocked: true, dispatched: false, reason: "DEV_TARGET_REQUIRES_SCOPED_DELEGATION",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("routes explicit receipt-only offer and signed ACK through direct owner OAuth without creating bridge work", async () => {
    // All keys, native bytes, OAuth identity, owner pairing and custody rows are
    // synthetic QA fixtures. Actual route, custody, ledger and crypto run here.
    const { createHash, generateKeyPairSync, sign, randomUUID } = await import("node:crypto");
    const { mkdtempSync, writeFileSync, copyFileSync, readFileSync, chmodSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
    const { DatabaseSync } = await import("node:sqlite");
    const { verifyMcpAccessToken } = await import("../services/aiCoreMcpOAuthService.js");
    const { devWakeBindingFingerprint } = await import("../services/devChatGptWakeBindingService.js");
    const { devAssistantAttestationPayload, DEV_PCHP_ASSISTANT_ATTESTATION_KEY_ID } = await import("../services/devAssistantAttestation.js");
    const dir = mkdtempSync(join(tmpdir(), "j04-mcp-qa-"));
    try {
      const user = { id: "qa-owner", status: "active", accountType: "internal", role: "owner" };
      const clientId = "qa-oauth-client";
      const ownerChannel = "ai-engine-oauth:" + createHash("sha256").update(JSON.stringify(["https://example.test", user.id, clientId])).digest("hex");
      const conversationId = randomUUID(), commandId = randomUUID(), callbackId = randomUUID(), responseId = randomUUID();
      const sessionId = randomUUID(), executionRunId = randomUUID(), ackRunId = randomUUID();
      const model={provider:"j04-local",model:"qwen3:4b"},text="J04_FINAL_ACK hostname=pchp exitCode=0";
      const bytes=Buffer.from(JSON.stringify({runId:ackRunId,status:"ok",summary:"completed",result:{meta:{
        agentMeta:{...model,sessionId,terminalReceipt:{runId:ackRunId,sessionId,requested:model,
          effective:{...model,responseModel:"qwen3:4b"},rerouted:false,successfulToolNames:[],terminalDisposition:"visible"}},
        aborted:false,replayInvalid:false,executionTrace:{fallbackUsed:false},terminalReply:{disposition:"visible",text},
        finalAssistantVisibleText:text}}}));
      const resultId=createHash("sha256").update(bytes).digest("hex");
      const path=(n:string)=>join(dir,n);
      const sourceLedger=path("original.sqlite"), deliveryLedger=path("working.sqlite");
      const db=new DatabaseSync(sourceLedger);chmodSync(sourceLedger,0o600);
      db.exec("CREATE TABLE dev_callback_receipts (command_id TEXT PRIMARY KEY,callback_id TEXT NOT NULL,result_id TEXT NOT NULL,created_at INTEGER NOT NULL)");
      db.prepare("INSERT INTO dev_callback_receipts VALUES (?,?,?,?)").run(commandId,callbackId,resultId,Date.now()-1000);db.close();
      copyFileSync(sourceLedger,deliveryLedger);chmodSync(deliveryLedger,0o600);
      const sourceLedgerSha256=createHash("sha256").update(readFileSync(sourceLedger)).digest("hex");
      writeFileSync(path("native.json"),bytes,{mode:0o600});
      writeFileSync(path("source.json"),JSON.stringify({purpose:"J04_RECEIPT_ONLY_V1",kind:"J04_NATIVE_ACK",environment:"DEV",state:"DISPATCHED",
        workerId:"openclaw-pchp-dev",serviceId:randomUUID(),commandId,nonce:randomUUID(),jobId:"qa-only",expiresAt:Date.now()-1,
        nativeEvidence:{sessionId,executionRunId,ackRunId,sha256:resultId},receiptPath:path("native.json")}),{mode:0o600});
      const delivery={purpose:"J04_RECEIPT_CONVERSATION_V1",environment:"DEV",workerId:"openclaw-pchp-dev",ownerChannel,
        conversationId,commandId,callbackId,responseId,resultId,sourceLedgerSha256,expiresAt:Date.now()+120000};
      const saveDelivery=()=>writeFileSync(path("delivery.json"),JSON.stringify(delivery),{mode:0o600});
      saveDelivery();
      for(const [k,v] of Object.entries({APP_ENV:"development",AI_CORE_J04_CONVERSATION_ENABLED:"false",
        AI_CORE_J04_RECEIPT_BINDING_PATH:path("source.json"),AI_CORE_J04_RECEIPT_LEDGER_PATH:sourceLedger,
        AI_CORE_J04_CONVERSATION_BINDING_PATH:path("delivery.json"),AI_CORE_J04_CONVERSATION_LEDGER_PATH:deliveryLedger,
        AI_CORE_DEV_RELAY_KEY:"qa-relay-token-only"})) vi.stubEnv(k,v);
      const tuple={version:1 as const,accountAlias:"GPT02",ownerChannel,targetConversationId:conversationId,
        workerId:"openclaw-pchp-dev" as const,browserProfile:"openclaw"};
      const wakeBinding={...tuple,bindingFingerprint:devWakeBindingFingerprint(tuple)};
      const config={enabled:true,bindingConfigInvalid:false,legacyTargets:[],bindings:[wakeBinding]};
      mocks.wakeConfig.mockResolvedValue(config);
      mocks.handshakeEvidence.mockResolvedValue({ownerChannel,targetConversationId:conversationId,workerId:tuple.workerId,
        browserWakeVerified:true,conversationAckVerified:true,wakeBinding});
      vi.mocked(verifyMcpAccessToken).mockResolvedValue({user,clientId,scopes:new Set(["ai_core.events"])} as never);
      const invoke=(name:string,args:Record<string,unknown>,token="qa-oauth-token",host="dev.cstlogistic.co.id")=>{
        const app=express();app.use(express.json());app.use("/api",router);
        return request(app).post("/api/ai/core-chat/mcp").set("Authorization","Bearer "+token).set("Host",host)
          .send({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});
      };
      const offerArgs={conversationId:"untrusted-client-channel",j04ReceiptCommandId:commandId};
      const result=(x:any)=>x.body.result.structuredContent;
      expect(result(await invoke("subscribe_ai_core_events",offerArgs)).reason).toBe("j04_conversation_disabled");
      vi.stubEnv("AI_CORE_J04_CONVERSATION_ENABLED","true");
      expect(result(await invoke("subscribe_ai_core_events",offerArgs,"test-connector-key")).reason).toBe("J04_DIRECT_OWNER_OAUTH_REQUIRED");
      expect(result(await invoke("subscribe_ai_core_events",offerArgs,"qa-relay-token-only")).reason).toBe("J04_DIRECT_OWNER_OAUTH_REQUIRED");
      expect(result(await invoke("subscribe_ai_core_events",offerArgs,"qa-oauth-token","cstlogistic.co.id")).reason).toBe("j04_conversation_disabled");
      vi.mocked(verifyMcpAccessToken).mockResolvedValue({user:{...user,id:"other-owner"},clientId,scopes:new Set(["ai_core.events"])} as never);
      expect(result(await invoke("subscribe_ai_core_events",offerArgs)).reason).toBe("j04_delivery_binding_required");
      vi.mocked(verifyMcpAccessToken).mockResolvedValue({user,clientId,scopes:new Set(["ai_core.events"])} as never);
      mocks.wakeConfig.mockResolvedValue({...config,bindings:[]});
      expect(result(await invoke("subscribe_ai_core_events",offerArgs)).offered).toBe(false);
      mocks.wakeConfig.mockResolvedValue(config);
      const offered=result(await invoke("subscribe_ai_core_events",offerArgs));
      expect(offered).toMatchObject({offered:true,commandId,callbackId,resultId,responseId,conversationAckVerified:false});
      const {privateKey,publicKey}=generateKeyPairSync("ed25519");
      vi.stubEnv("AI_CORE_DEV_PCHP_ASSISTANT_ATTESTATION_PUBLIC_KEY_DER_B64",publicKey.export({format:"der",type:"spki"}).toString("base64"));
      const unsigned={version:2 as const,algorithm:"Ed25519" as const,keyId:DEV_PCHP_ASSISTANT_ATTESTATION_KEY_ID,
        workerId:tuple.workerId,conversationId,eventId:offered.eventId,challenge:offered.challenge,assistantMessageId:randomUUID(),
        assistantResponseHash:createHash("sha256").update(offered.expectedAssistantResponse).digest("hex"),
        observedAt:new Date().toISOString(),bindingFingerprint:wakeBinding.bindingFingerprint,browserProfile:tuple.browserProfile};
      const attestation={...unsigned,signature:sign(null,Buffer.from(devAssistantAttestationPayload(unsigned)),privateKey).toString("base64")};
      const ackArgs={conversationId:"untrusted-client-channel",j04ReceiptCommandId:commandId,responseId,j04Attestation:attestation};
      expect(result(await invoke("ack_ai_core_event",{...ackArgs,responseId:randomUUID()})).reason).toBe("j04_response_binding_mismatch");
      expect(result(await invoke("ack_ai_core_event",{...ackArgs,j04Attestation:{...attestation,signature:Buffer.alloc(64).toString("base64")}})).acknowledged).toBe(false);
      const ack=result(await invoke("ack_ai_core_event",ackArgs));
      expect(ack).toMatchObject({acknowledged:true,conversationAckVerified:true,historicalDispatchVerified:false,e2eCode:"UNKNOWN_UNVERIFIED"});
      expect(result(await invoke("ack_ai_core_event",ackArgs)).acknowledged).toBe(false);
      expect(mocks.subscribe).not.toHaveBeenCalled();expect(mocks.ack).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
      expect(createHash("sha256").update(readFileSync(sourceLedger)).digest("hex")).toBe(sourceLedgerSha256);
      const readback=new DatabaseSync(deliveryLedger,{readOnly:true});
      try {
        expect(readback.prepare("SELECT count(*) AS n FROM j04_conversation_receipts WHERE acked_at IS NOT NULL").get()?.n).toBe(1);
        const saved=readback.prepare("SELECT signed_observation,signature_fingerprint FROM j04_conversation_receipts WHERE response_id=?").get(responseId);
        expect(JSON.parse(String(saved?.signed_observation))).toMatchObject({signature:attestation.signature,challenge:offered.challenge});
        expect(saved?.signature_fingerprint).toBe(createHash("sha256").update(Buffer.from(attestation.signature,"base64")).digest("hex"));
      }
      finally {readback.close();}
    } finally {rmSync(dir,{recursive:true,force:true});}
  });

});
