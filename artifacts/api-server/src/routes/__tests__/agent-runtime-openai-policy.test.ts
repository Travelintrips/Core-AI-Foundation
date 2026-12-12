import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { allowOpenAiForAuthenticatedService } from "../agentRuntimeOpenAiPolicy.js";
import { readFileSync } from "node:fs";
import { SC915_REVIEWER_NAME, SC915_REVIEWER_AGENT, SC915_TARGET_REPO, SC915_TARGET_PR, SC915_TARGET_SHA, SC915_PATCH_SHA256 } from "../sportCenter915ReviewerScope.js";

// This suite exercises the existing HTTP gateway with synthetic identities and
// stubbed provider responses. Any unexpected database operation must fail.
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  return {
    ...schema,
    db: new Proxy({}, {
      get(_target, key) {
        if (key === "then") return undefined;
        if (key === "select") return mockDbSelect;
        if (key === "update") return mockDbUpdate;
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

const { mockService, mockGetProviderApiKey, mockDbSelect, mockDbUpdate } = vi.hoisted(() => ({
  mockService: { current: { id: "22222222-2222-4222-8222-222222222222", name: "routine-automated", scopes: ["model:chat"] } as { id: string; name: string; scopes: string[]; credentialBinding?: string } },
  mockGetProviderApiKey: vi.fn(),
  mockDbSelect: vi.fn(() => { throw new Error("ISOLATED_TEST_DB_ACCESS_DENIED"); }),
  mockDbUpdate: vi.fn(() => { throw new Error("ISOLATED_TEST_DB_ACCESS_DENIED"); }),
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
    mockDbSelect.mockReset().mockImplementation(() => { throw new Error("ISOLATED_TEST_DB_ACCESS_DENIED"); });
    mockDbUpdate.mockReset().mockImplementation(() => { throw new Error("ISOLATED_TEST_DB_ACCESS_DENIED"); });
    vi.stubEnv("SC915_REVIEWER_OPENAI_ENABLED", "false");
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"];
    mockService.current = { id: OTHER, name: "routine-automated", scopes: ["model:chat"] };
    mockGetProviderApiKey.mockImplementation((provider: string) => provider === "openai" ? "synthetic-key" : null);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("UNEXPECTED_UPSTREAM_NETWORK"); }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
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

describe("SC915 actual HTTP gateway with synthetic provider and database", () => {
  const patchFile = process.env.SC915_TEST_PATCH_FILE;
  const generation = "33333333-3333-4333-8333-333333333333";
  const tokenHash = "a".repeat(64);
  const reviewerBody = (patch: string) => ({
    model: "ai-core-agent-chat",
    messages: [{role: "user", content: "SC915_REVIEW_TARGET_PATCH"}],
    stream: false,
    reviewBundle: {repo: SC915_TARGET_REPO, pr: SC915_TARGET_PR, sha: SC915_TARGET_SHA, patch},
  });
  const reply = () => new Response(JSON.stringify({
    choices: [{message: {role: "assistant", content: "synthetic source review"}}],
    usage: {prompt_tokens: 2, completion_tokens: 1, total_tokens: 3},
  }), {status: 200, headers: {"content-type": "application/json"}});
  function fixture() {
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE", "disabled");
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", "");
    vi.stubEnv("SC915_REVIEWER_OPENAI_ENABLED", "true");
    vi.stubEnv("SC915_REVIEWER_APPROVED_SERVICE_ID", APPROVED);
    vi.stubEnv("SC915_REVIEWER_APPROVED_GENERATION_ID", generation);
    vi.stubEnv("SC915_REVIEW_TARGET_SHA", SC915_TARGET_SHA);
    vi.stubEnv("SC915_REVIEW_TARGET_PATCH_SHA256", SC915_PATCH_SHA256);
    mockService.current = {id: APPROVED, name: SC915_REVIEWER_NAME, scopes: ["model:chat"], credentialBinding: tokenHash};
    const now = Date.now();
    const row = {
      ...mockService.current, isActive: true, createdAt: new Date(now - 1000), expiresAt: new Date(now + 599000),
      metadata: {
        issue: 1986, generationId: generation, environment: "CST-DEV",
        source: "owner-sc915-one-time-issuance", purpose: "source-only-review",
        reviewerAgent: SC915_REVIEWER_AGENT, reviewTargetRepo: SC915_TARGET_REPO,
        reviewTargetPr: SC915_TARGET_PR, reviewTargetSha: SC915_TARGET_SHA,
        reviewTargetPatchSha256: SC915_PATCH_SHA256,
        issuedAt: new Date(now - 1000).toISOString(), modelRequestsUsed: 0,
      },
    };
    mockDbSelect.mockReset().mockImplementation(() => ({from: () => ({where: () => ({limit: async () => [row]})})}) as never);
    mockDbUpdate.mockReset().mockImplementation(() => ({
      set: () => ({where: () => ({returning: async () => {
        if (row.metadata.modelRequestsUsed >= 4) return [];
        row.metadata.modelRequestsUsed++;
        return [{id: APPROVED}];
      }})}),
    }) as never);
    mockGetProviderApiKey.mockReset().mockImplementation((provider: string) => provider === "openai" ? "synthetic-key" : null);
    const upstream = vi.fn(async () => reply());
    vi.stubGlobal("fetch", upstream);
    return {row, upstream};
  }
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    mockDbSelect.mockReset().mockImplementation(() => { throw new Error("ISOLATED_TEST_DB_ACCESS_DENIED"); });
    mockDbUpdate.mockReset().mockImplementation(() => { throw new Error("ISOLATED_TEST_DB_ACCESS_DENIED"); });
  });
  it("denies unverified source or caller tool fields before DB and provider use", async () => {
    const {upstream} = fixture();
    const server = await app();
    expect((await request(server).post(endpoint).send(reviewerBody("changed patch"))).status).toBe(403);
    expect((await request(server).post(endpoint).send({...reviewerBody("changed patch"),tools:[]})).status).toBe(403);
    expect(mockDbSelect).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });
  it.skipIf(!patchFile)("passes only the exact source, consumes a budget per attempt and never uses fallback", async () => {
    const {row,upstream} = fixture();
    const patch = readFileSync(patchFile!, "utf8");
    const server = await app();
    const review = reviewerBody(patch);
    for (let i=0;i<4;i++) expect((await request(server).post(endpoint).send(review)).status).toBe(200);
    expect((await request(server).post(endpoint).send(review)).status).toBe(403);
    expect(row.metadata.modelRequestsUsed).toBe(4);
    expect(upstream).toHaveBeenCalledTimes(4);
    for (const call of upstream.mock.calls as unknown as Array<[string, {body:string}]>) {
      const sent=JSON.parse(call[1].body);
      expect(sent.stream).toBe(false);
      expect(sent.messages[1]).toEqual({role:"user",content:patch});
      expect(sent.messages[0].role).toBe("system");
      expect(sent).not.toHaveProperty("reviewBundle");
      expect(sent).not.toHaveProperty("tools");
    }
    expect(mockGetProviderApiKey.mock.calls.every(c=>c[0]==="openai")).toBe(true);
  });
  it.skipIf(!patchFile)("requires separate DEV approval, denies inactive rows and denies budget failure without dispatch", async () => {
    const {row,upstream}=fixture();
    const review=reviewerBody(readFileSync(patchFile!, "utf8"));
    const server=await app();
    vi.stubEnv("SC915_REVIEWER_OPENAI_ENABLED", "false");
    expect((await request(server).post(endpoint).send(review)).status).toBe(403);
    expect(mockDbSelect).not.toHaveBeenCalled();
    vi.stubEnv("SC915_REVIEWER_OPENAI_ENABLED", "true");
    vi.stubEnv("APP_ENV","production");
    expect((await request(server).post(endpoint).send(review)).status).toBe(403);
    vi.stubEnv("APP_ENV","development");
    row.isActive=false;
    expect((await request(server).post(endpoint).send(review)).status).toBe(403);
    row.isActive=true;
    mockDbUpdate.mockImplementationOnce(()=>({set:()=>({where:()=>({returning:async()=>[]})})}) as never);
    expect((await request(server).post(endpoint).send(review)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });
  it.skipIf(!patchFile)("rejects non-text tool output and failed provider response without fallback", async () => {
    const {row,upstream}=fixture();
    const review=reviewerBody(readFileSync(patchFile!, "utf8"));
    const server=await app();
    upstream.mockResolvedValueOnce(new Response(JSON.stringify({choices:[{message:{role:"assistant",content:"",tool_calls:[]}}]}),{status:200}));
    expect((await request(server).post(endpoint).send(review)).status).toBe(502);
    upstream.mockResolvedValueOnce(new Response("synthetic failure",{status:429}));
    expect((await request(server).post(endpoint).send(review)).status).toBe(429);
    expect(row.metadata.modelRequestsUsed).toBe(2);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});
