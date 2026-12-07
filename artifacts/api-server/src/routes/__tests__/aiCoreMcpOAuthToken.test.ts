import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";

vi.mock("../../services/internalAuthService.js", () => ({
  SESSION_COOKIE_NAME: "test_session",
  verifySessionToken: vi.fn(),
  getInternalUserById: vi.fn(),
}));
vi.mock("../../services/aiCoreMcpPairingService.js", () => ({
  approveMcpOauthPairing: vi.fn(),
  createMcpOauthPairing: vi.fn(),
  getMcpOauthPairing: vi.fn(),
  getMcpOauthPairingByCode: vi.fn(),
}));
vi.mock("@workspace/db", () => ({ pool: { query: vi.fn() } }));

import { pool } from "@workspace/db";
import { getInternalUserById } from "../../services/internalAuthService.js";
import {
  issueAuthorizationCode,
  issueDynamicClientId,
  oauthResource,
} from "../../services/aiCoreMcpOAuthService.js";
import router from "../ai-core-mcp-oauth.js";

const issuer = "https://dev.cstlogistic.co.id";
const testSecret = "test-only-oauth-token-regression-secret-at-least-32-characters";
const redirectUri = "http://127.0.0.1:18789/oauth/provider/callback";
const tokenPath = "/api/ai/core-chat/oauth/token";
const scopes = "profile ai_core.progress ai_core.events offline_access";
const activeUser = { id: 2, status: "active", accountType: "internal" } as NonNullable<Awaited<ReturnType<typeof getInternalUserById>>>;
let clientId: string;
let warn: ReturnType<typeof vi.fn>;
let app: ReturnType<typeof express>;

function refreshToken(claims: Record<string, unknown> = {}, options: jwt.SignOptions = {}, signingSecret = testSecret) {
  return jwt.sign({
    purpose: "mcp_refresh", sub: 2, clientId, scope: scopes, resource: oauthResource(),
    jti: "test-only-refresh-jti", ...claims,
  }, signingSecret, {
    algorithm: "HS256", issuer, audience: oauthResource(), expiresIn: 3600, ...options,
  });
}

function refreshBody(overrides: Record<string, string> = {}) {
  return {
    grant_type: "refresh_token", client_id: clientId, resource: oauthResource(),
    refresh_token: refreshToken(), ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SESSION_SECRET", testSecret);
  vi.stubEnv("AI_CORE_PUBLIC_BASE_URL", issuer);
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("NODE_ENV", "test");
  vi.mocked(getInternalUserById).mockResolvedValue(activeUser);
  vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
  clientId = issueDynamicClientId([redirectUri]);
  warn = vi.fn();
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.log = { warn } as unknown as typeof req.log;
    next();
  });
  app.use(router);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("MCP OAuth token dependency failures", () => {
  it("refreshes a valid grant without changing its user, client, resource or scopes", async () => {
    const response = await request(app).post(tokenPath).send(refreshBody());
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.token_type).toBe("Bearer");
    expect(response.body.expires_in).toBe(3600);
    for (const [field, purpose] of [["access_token", "mcp_access"], ["refresh_token", "mcp_refresh"]]) {
      expect(jwt.verify(response.body[field], testSecret, { issuer, audience: oauthResource() })).toMatchObject({
        purpose, sub: 2, clientId, scope: scopes, resource: oauthResource(),
      });
    }
    expect(getInternalUserById).toHaveBeenCalledWith(2);
    expect(pool.query).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    new Error("Connection terminated due to connection timeout"),
    Object.assign(new Error("database is starting up"), { code: "57P03" }),
    new Error("Failed query: private lookup", { cause: new Error("connection reset") }),
  ])("returns a temporary failure and signs no token when user lookup fails: %s", async (error) => {
    const body = refreshBody();
    vi.mocked(getInternalUserById).mockRejectedValue(error);
    const sign = vi.spyOn(jwt, "sign");
    const response = await request(app).post(tokenPath).send(body);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: "temporarily_unavailable" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["retry-after"]).toBe("5");
    expect(sign).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { code: "MCP_OAUTH_USER_LOOKUP_UNAVAILABLE" },
      "[mcp-oauth] token exchange temporarily unavailable",
    );
    const exposed = JSON.stringify([response.body, warn.mock.calls]);
    expect(exposed).not.toContain(error.message);
    expect(exposed).not.toContain(body.refresh_token);
    expect(exposed).not.toContain(clientId);
    expect(exposed).not.toContain(testSecret);
  });

  it("accepts the same refresh grant after the user lookup recovers", async () => {
    const body = refreshBody();
    vi.mocked(getInternalUserById).mockRejectedValueOnce(new Error("Connection terminated due to connection timeout"));
    expect((await request(app).post(tokenPath).send(body)).status).toBe(503);
    expect((await request(app).post(tokenPath).send(body)).status).toBe(200);
  });

  it("does not consume an authorization code when its user lookup fails", async () => {
    const verifier = "test-only-pkce-verifier-at-least-forty-three-characters";
    const code = issueAuthorizationCode({
      sub: 2, clientId, redirectUri, scope: scopes, resource: oauthResource(),
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const body = {
      grant_type: "authorization_code", client_id: clientId, resource: oauthResource(),
      code, redirect_uri: redirectUri, code_verifier: verifier,
    };
    vi.mocked(getInternalUserById).mockRejectedValueOnce(new Error("Connection terminated due to connection timeout"));
    const sign = vi.spyOn(jwt, "sign");
    const failed = await request(app).post(tokenPath).send(body);
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: "temporarily_unavailable" });
    expect(sign).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
    expect((await request(app).post(tokenPath).send(body)).status).toBe(200);
    const replayed = await request(app).post(tokenPath).send(body);
    expect(replayed.status).toBe(400);
    expect(replayed.body).toEqual({ error: "invalid_grant" });
  });

  it.each([
    ["malformed JWT", () => "not-a-jwt"],
    ["invalid signature", () => refreshToken({}, {}, "different-test-only-signing-secret")],
    ["expired JWT", () => refreshToken({}, { expiresIn: -10 })],
    ["wrong issuer", () => refreshToken({}, { issuer: "https://other.example" })],
    ["wrong audience", () => refreshToken({}, { audience: "https://other.example/mcp" })],
    ["access token used as refresh", () => refreshToken({ purpose: "mcp_access" })],
  ])("preserves invalid_grant for %s before any database lookup", async (_name, token) => {
    const response = await request(app).post(tokenPath).send(refreshBody({ refresh_token: token() }));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "invalid_grant" });
    expect(getInternalUserById).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("preserves invalid_client for another registered OAuth client", async () => {
    const response = await request(app).post(tokenPath).send(refreshBody({
      client_id: issueDynamicClientId([redirectUri]),
    }));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "invalid_client" });
    expect(getInternalUserById).not.toHaveBeenCalled();
  });

  it("preserves invalid_target for the wrong requested resource", async () => {
    const response = await request(app).post(tokenPath).send(refreshBody({ resource: "https://other.example/mcp" }));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "invalid_target" });
    expect(getInternalUserById).not.toHaveBeenCalled();
  });

  it.each([
    ["missing user", null],
    ["inactive user", { ...activeUser, status: "inactive" }],
    ["non-internal user", { ...activeUser, accountType: "external" }],
  ])("preserves invalid_grant for %s", async (_name, user) => {
    vi.mocked(getInternalUserById).mockResolvedValue(user as Awaited<ReturnType<typeof getInternalUserById>>);
    const body = refreshBody();
    const sign = vi.spyOn(jwt, "sign");
    const response = await request(app).post(tokenPath).send(body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "invalid_grant" });
    expect(sign).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
