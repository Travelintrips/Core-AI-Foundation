import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../b00106ReviewerModelBudget.js", () => ({
  B00106_REVIEWER_SOURCE_COMMIT: "700ee8ecb121c56dc830cf0d8552277b1a3f4aa5",
  B00106_REVIEWER_SOURCE_BUNDLE_SHA256: "3788683299d5a9d037b69170d225e0a87a283c3e7b0f7a7a8dd27594c674a963",
  consumeB00106ReviewerModelRequest: vi.fn(async () => true),
}));

// No real API, SMTP, DB queries or network model requests. Fetch is fail-closed
// and is replaced only by explicitly enumerated synthetic Response fixtures.
const { mockGetProviderApiKey } = vi.hoisted(() => ({
  mockGetProviderApiKey: vi.fn(),
}));

vi.mock("../../services/aiSecretService.js", () => ({
  getProviderApiKey: mockGetProviderApiKey,
}));
vi.mock("../../middleware/agentServiceAuth.js", () => ({
  requireAgentServiceScope: () => (_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
    res.locals["aiAgentService"] = { id: "11111111-1111-4111-8111-111111111111", name: "openclaw-pc-worker-413", scopes: ["model:chat"], createdAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 9 * 60_000) };
    next();
  },
}));
vi.mock("../../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

async function app() {
  const { default: router } = await import("../agent-runtime.js");
  const server = express();
  server.use(express.json());
  server.use(router);
  return server;
}

const url = "/ai/agent-runtime/v1/chat/completions";
const sample = (stream: boolean = false) => ({
  model: "ai-core-agent",
  messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_SENTINEL" }],
  stream,
});
const success = (withUsage = true) =>
  new Response(JSON.stringify({
    id: "chatcmpl-canary",
    choices: [{ message: { role: "assistant", content: "SYNTHETIC_OUTPUT_SECRET" } }],
    ...(withUsage ? { usage: { prompt_tokens: 1234, completion_tokens: 7, total_tokens: 1241 } } : {}),
  }), { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_synthetic_01" } });

function auditRows(calls: unknown[][]) {
  return calls
    .filter(c => c[1] === "[agent-runtime] upstream usage audit")
    .map(c => c[0] as Record<string, any>);
}

describe("isolated HTTP usage telemetry canary", () => {
  beforeEach(() => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = "11111111-1111-4111-8111-111111111111";
    vi.restoreAllMocks();
    vi.clearAllMocks();
    mockGetProviderApiKey.mockImplementation((provider: string) => provider === "openai" ? "synthetic-test-key-not-real" : null);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("UNMOCKED_NETWORK_BLOCKED"); }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("records actual upstream usage, opaque request IDs and never logs user or provider response text", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetchMock);
    const response = await request(await app()).post(url)
      .set("x-ai-core-job-id", "B001-06").send(sample());
    expect(response.status).toBe(200);
    expect(response.body.usage).toEqual({ prompt_tokens: 1234, completion_tokens: 7, total_tokens: 1241 });
    expect(response.headers["x-ai-core-gateway-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { logger } = await import("../../lib/logger.js");
    const rows = auditRows(vi.mocked(logger.info).mock.calls);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      gatewayRequestId: response.headers["x-ai-core-gateway-request-id"],
      upstreamRequestId: "req_synthetic_01",
      provider: "openai", model: "gpt-4o",
      attempt: 1, status: 200, service: "openclaw-pc-worker-413",
      clientJobClaim: "B001-06", clientJobVerified: false,
      usageReported: true,
      usage: { promptTokens: 1234, completionTokens: 7, totalTokens: 1241 },
    });
    const log = JSON.stringify(rows);
    expect(log).not.toContain("SYNTHETIC_PRIVATE_SENTINEL");
    expect(log).not.toContain("SYNTHETIC_OUTPUT_SECRET");
    expect(log).not.toContain("synthetic-test-key-not-real");
  });

  it("preserves unknown usage as null and rejects spoofed job claims", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(success(false)));
    const response = await request(await app()).post(url)
      .set("x-ai-core-job-id", "attacker value").send(sample());
    expect(response.status).toBe(200);
    const { logger } = await import("../../lib/logger.js");
    expect(auditRows(vi.mocked(logger.info).mock.calls)).toEqual([
      expect.objectContaining({
        clientJobClaim: null, clientJobVerified: false, usageReported: false,
        usage: { promptTokens: null, completionTokens: null, totalTokens: null },
      }),
    ]);
  });

  it("accounts each fallback attempt without inventing tokens for rejected requests", async () => {
    mockGetProviderApiKey.mockImplementation((provider: string) =>
      ["openai", "gemini"].includes(provider) ? "synthetic-test-key-not-real" : null);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "rate_limit" } }), {
        status: 429, headers: { "x-request-id": "req_rejected_01" },
      }))
      .mockResolvedValueOnce(success(true));
    vi.stubGlobal("fetch", fetchMock);
    const response = await request(await app()).post(url).send(sample());
    expect(response.status).toBe(200);
    expect(response.headers["x-ai-core-provider"]).toBe("gemini");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const { logger } = await import("../../lib/logger.js");
    const rows = auditRows(vi.mocked(logger.info).mock.calls);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      provider: "openai", attempt: 1, status: 429, usageReported: false,
      usage: { promptTokens: null, completionTokens: null, totalTokens: null },
    });
    expect(rows[1]).toMatchObject({ provider: "gemini", attempt: 2, status: 200, usageReported: true });
    expect(rows[0].gatewayRequestId).toBe(rows[1].gatewayRequestId);
  });

  it("forwards streaming output while reporting token usage as unknown", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { "content-type": "text/event-stream" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await request(await app()).post(url).send(sample(true));
    expect(response.status).toBe(200);
    expect(response.text).toContain("[DONE]");
    const { logger } = await import("../../lib/logger.js");
    const rows = auditRows(vi.mocked(logger.info).mock.calls);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ streaming: true, usageReported: false,
      usage: { promptTokens: null, completionTokens: null, totalTokens: null } });
  });

  it("blocks any unexpected upstream network operation", async () => {
    const response = await request(await app()).post(url).send(sample());
    expect(response.status).toBe(503);
    const { logger } = await import("../../lib/logger.js");
    expect(vi.mocked(logger.error)).toHaveBeenCalled();
  });
});
