import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  verifySession: vi.fn(),
  getPairingByCode: vi.fn(),
  approve: vi.fn(),
}));
vi.mock("../../services/internalAuthService.js", () => ({
  SESSION_COOKIE_NAME: "test-oauth-session",
  verifySessionToken: mocks.verifySession,
  getInternalUserById: mocks.user,
}));
vi.mock("../ai-core-mcp-oauth-login.js", async () => {
  const { Router } = await import("express");
  return {
    createAiCoreMcpOAuthLoginRouter: () => Router(),
    OAUTH_LOGIN_SCRIPT_PATH: "/api/ai/core-chat/oauth/login-client.js",
  };
});
vi.mock("../../services/aiCoreMcpOAuthService.js", () => ({
  AI_CORE_MCP_SCOPES: ["ai_core.command", "ai_core.progress", "ai_core.events", "profile", "offline_access"],
  normalizeScopes: (s: string) => s.split(/\s+/).filter(Boolean),
  oauthIssuer: () => "https://dev.example.test",
  oauthResource: () => "https://dev.example.test/api/ai/core-chat/mcp",
  isAllowedChatGptClient: () => true,
  isAllowedChatGptRedirect: () => true,
  exchangeAuthorizationCode: vi.fn(),
  issueAuthorizationCode: vi.fn(),
  issueDynamicClientId: vi.fn(),
  refreshAccessToken: vi.fn(),
}));
vi.mock("../../services/aiCoreMcpPairingService.js", () => ({
  approveMcpOauthPairing: mocks.approve,
  getMcpOauthPairingByCode: mocks.getPairingByCode,
  createMcpOauthPairing: vi.fn(),
  getMcpOauthPairing: vi.fn(),
}));
import router from "../ai-core-mcp-oauth.js";

function appWithSignedSession() {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => { req.cookies = { "test-oauth-session": "signed-session" }; next(); });
  app.use(router);
  return app;
}

function pairing(clientId = "https://chatgpt.com/oauth/client.json", scope = "ai_core.events offline_access") {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    code: "12345678", status: "pending",
    clientId, scope, approvedUserId: null,
    expiresAt: new Date("2099-01-01T00:00:00Z"),
  };
}

describe("MCP pairing approval signed identity and exact client/scope preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifySession.mockReturnValue({ sub: 2 });
    mocks.user.mockResolvedValue({ id: 2, email: "admcst001@gmail.com", status: "active", accountType: "internal" });
    mocks.getPairingByCode.mockResolvedValue(pairing());
    mocks.approve.mockResolvedValue(true);
  });

  it("identifies client type and scopes on the direct authorization page without exposing dynamic client ID", async () => {
    const params = {
      response_type: "code", client_id: "aicore_dcr_private.jwt.sig",
      redirect_uri: "https://chatgpt.com/oauth/callback", code_challenge: "challenge",
      code_challenge_method: "S256", scope: "ai_core.events offline_access",
      resource: "https://dev.example.test/api/ai/core-chat/mcp",
    };
    const response = await request(appWithSignedSession()).get("/api/ai/core-chat/oauth/authorize").query(params);
    expect(response.status).toBe(200);
    expect(response.text).toContain("Client OAuth dinamis");
    expect(response.text).toContain("ai_core.events");
    // Protocol requires the client ID in a hidden authorization field, never in visible copy.
    expect(response.text).toContain('name="client_id" value="aicore_dcr_private.jwt.sig"');
    const visible = response.text.replace(/<input type="hidden"[^>]*>/g, "");
    expect(visible).not.toContain(params.client_id);
  });

  it.each(["", "foo", "123", "123456789"])("does not render an approval form for invalid GET code %s", async (code) => {
    const response = await request(appWithSignedSession()).get("/api/ai/core-chat/oauth/pair/approve").query({ code });
    expect(response.status).toBe(400);
    expect(response.text).not.toContain("Approve & Hubungkan");
    expect(mocks.getPairingByCode).not.toHaveBeenCalled();
  });

  it("does not disclose pairing client or scopes without a signed-in session", async () => {
    mocks.verifySession.mockReturnValueOnce(null);
    const response = await request(appWithSignedSession()).get("/api/ai/core-chat/oauth/pair/approve?code=12345678");
    expect(response.status).toBe(401);
    expect(response.text).not.toContain("ChatGPT standar");
    expect(mocks.getPairingByCode).not.toHaveBeenCalled();
  });

  it("does not render an approval form for expired or missing pairing", async () => {
    mocks.getPairingByCode.mockResolvedValueOnce(null);
    const response = await request(appWithSignedSession()).get("/api/ai/core-chat/oauth/pair/approve?code=12345678");
    expect(response.status).toBe(410);
    expect(response.text).not.toContain("Approve & Hubungkan");
  });

  it("shows the signed-in account, exact client kind and requested event scope", async () => {
    const response = await request(appWithSignedSession()).get("/api/ai/core-chat/oauth/pair/approve?code=12345678");
    expect(response.status).toBe(200);
    expect(response.text).toContain("admcst001@gmail.com");
    expect(response.text).toContain("ChatGPT standar");
    expect(response.text).toContain("ai_core.events");
    expect(response.text).toContain("Approve & Hubungkan");
    expect(mocks.getPairingByCode).toHaveBeenCalledWith("12345678");
  });

  it("warns if a dynamic OAuth pairing has no ai_core.events, without revealing the raw client token", async () => {
    const dynamicClient = "aicore_dcr_sensitive.jwt.signature";
    mocks.getPairingByCode.mockResolvedValueOnce(pairing(dynamicClient, "ai_core.progress offline_access"));
    const response = await request(appWithSignedSession()).get("/api/ai/core-chat/oauth/pair/approve?code=12345678");
    expect(response.status).toBe(200);
    expect(response.text).toContain("Client OAuth dinamis");
    expect(response.text).toContain("Scope ai_core.events tidak diminta");
    expect(response.text).not.toContain(dynamicClient);
    expect(response.text).not.toContain("sensitive.jwt.signature");
  });

  it.each(["", "12", "123456789", "notacode"])("blocks POST approval without a valid exact code: %s", async (code) => {
    const response = await request(appWithSignedSession()).post("/api/ai/core-chat/oauth/pair/approve").type("form").send({ code });
    expect(response.status).toBe(400);
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("approves only the explicit challenge for the signed-in user", async () => {
    const response = await request(appWithSignedSession()).post("/api/ai/core-chat/oauth/pair/approve").type("form").send({ code: "12345678" });
    expect(response.status).toBe(200);
    expect(mocks.approve).toHaveBeenCalledExactlyOnceWith("12345678", 2);
  });

  it("rejects approval when there is no signed-in session", async () => {
    mocks.verifySession.mockReturnValueOnce(null);
    const response = await request(appWithSignedSession()).post("/api/ai/core-chat/oauth/pair/approve").type("form").send({ code: "12345678" });
    expect(response.status).toBe(401);
    expect(mocks.approve).not.toHaveBeenCalled();
  });
});
