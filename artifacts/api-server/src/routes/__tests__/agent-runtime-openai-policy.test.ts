import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { allowOpenAiForAuthenticatedService } from "../agentRuntimeOpenAiPolicy.js";

// This suite exercises the existing HTTP gateway with synthetic identities and
// stubbed provider responses. Any unexpected database operation must fail.
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  return {
    ...schema,
    db: new Proxy({}, {
      get(_target, key) {
        if (key === "then") return undefined;
        throw new Error("ISOLATED_TEST_DB_ACCESS_DENIED");
      },
    }),
  };
});

const APPROVED = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const service = (id: string = APPROVED, scopes: string[] = ["model:chat"]) => ({ id, scopes });

describe("OpenAI default-off policy contract", () => {
  it("denies by default even for a service holding model:chat", () => {
    expect(allowOpenAiForAuthenticatedService(service(), undefined, undefined)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "", APPROVED)).toBe(false);
  });
  it("requires exact dedicated-service mode and exact authenticated UUID", () => {
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED)).toBe(true);
    expect(allowOpenAiForAuthenticatedService(service(OTHER), "dedicated-service", APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "true", APPROVED)).toBe(false);
  });
  it("fails closed without scoped authenticated identity", () => {
    expect(allowOpenAiForAuthenticatedService({ id: APPROVED }, "dedicated-service", APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(APPROVED, ["agent:work"]), "dedicated-service", APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(null, "dedicated-service", APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService({ id: APPROVED, scopes: "model:chat" }, "dedicated-service", APPROVED)).toBe(false);
  });
  it("rejects corrupt and duplicated service allowlists", () => {
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED + ",bad-id")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED + "," + APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", " ")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED + ";anything")).toBe(false);
  });
});

const { mockService, mockGetProviderApiKey } = vi.hoisted(() => ({
  mockService: { current: { id: "22222222-2222-4222-8222-222222222222", name: "routine-automated", scopes: ["model:chat"] } },
  mockGetProviderApiKey: vi.fn(),
}));
vi.mock("../../services/aiSecretService.js", () => ({
  getProviderApiKey: mockGetProviderApiKey,
}));
vi.mock("../../middleware/agentServiceAuth.js", () => ({
  requireAgentServiceScope: () =>
    (_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
      res.locals["aiAgentService"] = mockService.current;
      next();
    },
}));
vi.mock("../../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
async function app() {
  const { default: router } = await import("../agent-runtime.js");
  const a = express();
  a.use(express.json());
  a.use(router);
  return a;
}
const endpoint = "/ai/agent-runtime/v1/chat/completions";
const body = { model: "ai-core-agent", messages: [{ role: "user", content: "SYNTHETIC_UNTRUSTED_PROMPT" }], stream: false };
const upstreamResponse = () => new Response(JSON.stringify({
  choices: [{ message: { role: "assistant", content: "ok" } }],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
}), { status: 200, headers: { "content-type": "application/json" } });

describe("OpenAI default-off HTTP enforcement with synthetic service identity", () => {
  beforeAll(async () => {
    // Windows cold imports can take longer than an individual HTTP test.
    await app();
  }, 15000);
  beforeEach(() => {
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"];
    mockService.current = { id: OTHER, name: "routine-automated", scopes: ["model:chat"] };
    mockGetProviderApiKey.mockImplementation((provider: string) => provider === "openai" ? "synthetic-key" : null);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("UNEXPECTED_UPSTREAM_NETWORK"); }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"];
  });

  it("keeps the reserved SC915 review identity unavailable even under a general allowlist", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = { id: APPROVED, name: "openclaw-sportcenter915-reviewer-dev", scopes: ["model:chat"] };
    mockGetProviderApiKey.mockClear();
    mockGetProviderApiKey.mockReturnValue("synthetic-key");
    const response = await request(await app()).get("/ai/agent-runtime/health");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({status: "degraded", providers: [], upstreamAuthorized: false});
    expect(mockGetProviderApiKey).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("denies reserved SC915 model traffic without any provider lookup or dispatch", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = { id: APPROVED, name: "openclaw-sportcenter915-reviewer-dev", scopes: ["model:chat"] };
    mockGetProviderApiKey.mockClear();
    mockGetProviderApiKey.mockReturnValue("synthetic-key");
    const response = await request(await app()).post(endpoint).send(body);
    expect(response.status).toBe(403);
    expect(response.body.error.type).toBe("provider_not_authorized");
    expect(mockGetProviderApiKey).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("health is degraded when the only configured provider is not authorized", async () => {
    const response = await request(await app()).get("/ai/agent-runtime/health");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: "degraded",
      providers: [],
      upstreamConfigured: true,
      upstreamAuthorized: false,
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("health is ok only for an allowlisted authenticated service", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = { id: APPROVED, name: "dedicated-review", scopes: ["model:chat"] };
    const response = await request(await app()).get("/ai/agent-runtime/health");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: "ok",
      upstreamConfigured: true,
      upstreamAuthorized: true,
    });
    expect(response.body.providers).toEqual([
      expect.objectContaining({ provider: "openai", model: "gpt-4o" }),
    ]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("health reports non-OpenAI upstreams as available without OpenAI authorization", async () => {
    mockGetProviderApiKey.mockImplementation((provider: string) =>
      ["openai", "gemini"].includes(provider) ? "synthetic-key" : null);
    const response = await request(await app()).get("/ai/agent-runtime/health");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: "ok", upstreamAuthorized: true });
    expect(response.body.providers).toEqual([
      expect.objectContaining({ provider: "gemini" }),
    ]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("denies routine request even with valid model:chat credential and OpenAI key", async () => {
    const res = await request(await app()).post(endpoint)
      .set("x-ai-core-job-id", "difficult-coding")
      .set("x-ai-core-manual-approval", "true")
      .send(body);
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe("provider_not_authorized");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects forged client request even if another service identity is allowed", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    const res = await request(await app()).post(endpoint)
      .set("x-ai-agent-service-id", APPROVED)
      .set("x-ai-core-job-id", "hard-new-task")
      .send(body);
    expect(res.status).toBe(403);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("allows a separately configured, verified service identity without client override", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = { id: APPROVED, name: "dedicated-review", scopes: ["model:chat"] };
    const spy = vi.fn().mockResolvedValueOnce(upstreamResponse());
    vi.stubGlobal("fetch", spy);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(200);
    expect(res.headers["x-ai-core-provider"]).toBe("openai");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("can use a separately configured non-OpenAI provider without authorizing OpenAI", async () => {
    mockGetProviderApiKey.mockImplementation((provider: string) =>
      ["openai", "gemini"].includes(provider) ? "synthetic-key" : null);
    const spy = vi.fn().mockResolvedValueOnce(upstreamResponse());
    vi.stubGlobal("fetch", spy);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(200);
    expect(res.headers["x-ai-core-provider"]).toBe("gemini");
    expect(String(spy.mock.calls[0]?.[0])).not.toContain("api.openai.com");
  });
});
