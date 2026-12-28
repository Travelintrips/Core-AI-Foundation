import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const { mockBudgetClaim, mockRoutineBudgetClaim } = vi.hoisted(() => ({ mockBudgetClaim: vi.fn(), mockRoutineBudgetClaim: vi.fn() }));
vi.mock("../agentRuntimeOpenAiRoutineBudget.js", () => ({ consumeOpenClawRoutineDevRequest: mockRoutineBudgetClaim }));
vi.mock("../b00106ReviewerModelBudget.js", () => ({
  B00106_REVIEWER_SOURCE_COMMIT: "700ee8ecb121c56dc830cf0d8552277b1a3f4aa5",
  B00106_REVIEWER_SOURCE_BUNDLE_SHA256: "3788683299d5a9d037b69170d225e0a87a283c3e7b0f7a7a8dd27594c674a963",
  consumeB00106ReviewerModelRequest: mockBudgetClaim,
}));
import { allowOpenAiForRoutineDevService, OPENCLAW_ROUTINE_DEV_SERVICE_NAME, allowOpenAiForAuthenticatedService, B00106_REVIEWER_NAME, B00106_REVIEWER_MAX_LEASE_MINUTES, isB00106ReviewerIdentity, isB00106ReviewerName } from "../agentRuntimeOpenAiPolicy.js";

const APPROVED = "a1111111-1111-4111-8111-111111111111";
const OTHER = "b2222222-2222-4222-8222-222222222222";
const GENERATION = "c3333333-3333-4333-8333-333333333333";
const TOKEN_HASH = "a".repeat(64);
const originalAppEnv = process.env["APP_ENV"];
const service = (id: string = APPROVED, scopes: string[] = ["model:chat"], name: string = B00106_REVIEWER_NAME) => {
  // A clock tick between two reads would extend this exact ten-minute lease.
  const now = Date.now();
  return {
    id, name, scopes, authenticatedTokenHash: TOKEN_HASH,
    createdAt: new Date(now - 60_000),
    expiresAt: new Date(now + 9 * 60_000),
  };
};

describe("OpenAI default-off policy contract", () => {
  beforeEach(() => { process.env["APP_ENV"] = "development"; });
  afterEach(() => {
    if (originalAppEnv === undefined) delete process.env["APP_ENV"];
    else process.env["APP_ENV"] = originalAppEnv;
  });

  it("denies by default even for a service holding model:chat", () => {
    expect(allowOpenAiForAuthenticatedService(service(), undefined, undefined)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "", APPROVED)).toBe(false);
  });
  it("requires exact dedicated-service mode and exact authenticated UUID", () => {
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED)).toBe(true);
    expect(allowOpenAiForAuthenticatedService(service(OTHER), "dedicated-service", APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "true", APPROVED)).toBe(false);
  });
  it("accepts only the stable Owner-approved reviewer principal name", () => {
    expect(isB00106ReviewerName(B00106_REVIEWER_NAME)).toBe(true);
    expect(isB00106ReviewerName(`${B00106_REVIEWER_NAME}:${GENERATION}`)).toBe(false);
    expect(isB00106ReviewerName("openclaw-pc-worker-999")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED)).toBe(true);
  });
  it("fails closed without scoped authenticated identity", () => {
    expect(allowOpenAiForAuthenticatedService({ id: APPROVED }, "dedicated-service", APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(APPROVED, ["agent:work"]), "dedicated-service", APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(null, "dedicated-service", APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService({ id: APPROVED, scopes: "model:chat" }, "dedicated-service", APPROVED)).toBe(false);
  });
  it("rejects corrupt, ambiguous, duplicated, or noncanonical service allowlists", () => {
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED + ",bad-id")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED + "," + APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED + "," + OTHER)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", " ")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", " " + APPROVED)).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED + ";anything")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED.toUpperCase())).toBe(false);
  });

  it("allows only the exact routine OpenClaw DEV service under its separate grant", () => {
    const routine = { id: "0866d8d1-ee56-4d08-a457-804c0daf73cf", name: OPENCLAW_ROUTINE_DEV_SERVICE_NAME, scopes: ["model:chat"] };
    expect(allowOpenAiForRoutineDevService(routine, "single-service", routine.id, "development")).toBe(true);
    expect(allowOpenAiForRoutineDevService(routine, "single-service", routine.id, "production")).toBe(false);
    expect(allowOpenAiForRoutineDevService(routine, "disabled", routine.id, "development")).toBe(false);
    expect(allowOpenAiForRoutineDevService({ ...routine, id: OTHER }, "single-service", routine.id, "development")).toBe(false);
    expect(allowOpenAiForRoutineDevService({ ...routine, id: OTHER }, "single-service", OTHER, "development")).toBe(false);
    expect(allowOpenAiForRoutineDevService(routine, "single-service", routine.id, null)).toBe(false);
    expect(allowOpenAiForRoutineDevService({ ...routine, name: "openclaw-pc-worker-88" }, "single-service", routine.id, "development")).toBe(false);
    expect(allowOpenAiForRoutineDevService({ ...routine, scopes: ["model:chat", "agent:work"] }, "single-service", routine.id, "development")).toBe(false);
    expect(allowOpenAiForRoutineDevService(service(APPROVED), "single-service", APPROVED, "development")).toBe(false);
    expect(allowOpenAiForRoutineDevService(routine, "single-service", routine.id.toUpperCase(), "development")).toBe(false);
  });

  it("allows the reviewer exception only in development", () => {
    const now = Date.now();
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED, now, "production")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", APPROVED, now, "test")).toBe(false);
  });

  it("classifies archived names and malformed allowlist UUIDs as restricted identities", () => {
    const ordinaryWorker = service(OTHER, ["model:chat"], "openclaw-pc-worker-88");
    expect(isB00106ReviewerIdentity(service(APPROVED, ["model:chat"], B00106_REVIEWER_NAME + "-expired-11111111"))).toBe(true);
    expect(isB00106ReviewerIdentity(ordinaryWorker, " " + APPROVED + " " + OTHER)).toBe(true);
    expect(isB00106ReviewerIdentity(ordinaryWorker, "x".repeat(600) + " " + OTHER)).toBe(true);
    expect(isB00106ReviewerIdentity(ordinaryWorker, "x".repeat(8193))).toBe(true);
    expect(isB00106ReviewerIdentity(ordinaryWorker, "prefix-with-no-delimiter-" + OTHER + "-suffix")).toBe(true);
    expect(isB00106ReviewerIdentity(ordinaryWorker, APPROVED + OTHER)).toBe(true);
  });
  it("rejects a shared worker even when its UUID is allowlisted", () => {
    expect(allowOpenAiForAuthenticatedService(
      { ...service(), name: "gpt02-dell-dev-20261103" }, "dedicated-service", APPROVED,
    )).toBe(false);
    expect(allowOpenAiForAuthenticatedService(
      service(APPROVED, ["model:chat", "agent:work"]), "dedicated-service", APPROVED,
    )).toBe(false);
  });
  it("uses the exact ten-minute lease and rejects expiry missing, expired, or over limit", () => {
    expect(B00106_REVIEWER_MAX_LEASE_MINUTES).toBe(10);
    const now = Date.now();
    const s = service();
    expect(s.expiresAt.getTime() - s.createdAt.getTime()).toBe(600_000);
    expect(allowOpenAiForAuthenticatedService(s, "dedicated-service", APPROVED, now)).toBe(true);
    expect(allowOpenAiForAuthenticatedService(
      { ...s, expiresAt: new Date(s.expiresAt.getTime() + 1) }, "dedicated-service", APPROVED, now,
    )).toBe(false);
    expect(allowOpenAiForAuthenticatedService(
      { ...s, expiresAt: null }, "dedicated-service", APPROVED, now,
    )).toBe(false);
    expect(allowOpenAiForAuthenticatedService(
      { ...s, expiresAt: new Date(now - 1) }, "dedicated-service", APPROVED, now,
    )).toBe(false);
    expect(allowOpenAiForAuthenticatedService(
      { ...s, createdAt: new Date(now - 60_000), expiresAt: new Date(now + 11 * 60_000) },
      "dedicated-service", APPROVED, now,
    )).toBe(false);
    expect(allowOpenAiForAuthenticatedService(
      { ...s, createdAt: new Date(now + 1) }, "dedicated-service", APPROVED, now,
    )).toBe(false);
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
  hashAgentServiceToken: (token: string) => `synthetic-hash:${token.length}`,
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
  beforeEach(() => {
    process.env["APP_ENV"] = "development";
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"];
    mockService.current = { id: OTHER, name: "routine-automated", scopes: ["model:chat"] };
    mockBudgetClaim.mockReset();
    mockBudgetClaim.mockResolvedValue(true);
    mockRoutineBudgetClaim.mockReset();
    mockRoutineBudgetClaim.mockResolvedValue(true);
    mockGetProviderApiKey.mockImplementation((provider: string) => provider === "openai" ? "synthetic-key" : null);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("UNEXPECTED_UPSTREAM_NETWORK"); }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"];
    if (originalAppEnv === undefined) delete process.env["APP_ENV"];
    else process.env["APP_ENV"] = originalAppEnv;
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
  }, 15000);

  it("health is ok only for an allowlisted authenticated service", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = service(APPROVED);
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

  it("allows only the exact routine OpenClaw DEV service to use OpenAI", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockService.current = {
      id: "0866d8d1-ee56-4d08-a457-804c0daf73cf",
      name: "openclaw-pc-worker-99",
      scopes: ["model:chat"],
    };
    mockGetProviderApiKey.mockImplementation((provider: string) => provider === "openai" ? "synthetic-key" : null);
    const spy = vi.fn().mockResolvedValueOnce(upstreamResponse());
    vi.stubGlobal("fetch", spy);
    const health = await request(await app()).get("/ai/agent-runtime/health");
    expect(health.body).toMatchObject({ status: "ok", upstreamAuthorized: true });
    expect(health.body.providers).toEqual([expect.objectContaining({ provider: "openai" })]);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(200);
    expect(res.headers["x-ai-core-provider"]).toBe("openai");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mockRoutineBudgetClaim).toHaveBeenCalledExactlyOnceWith(mockService.current);
    expect(mockBudgetClaim).not.toHaveBeenCalled();
    const forwarded = JSON.parse(String(spy.mock.calls[0]?.[1]?.body));
    expect(forwarded).toMatchObject({ n: 1, max_completion_tokens: 2048 });
    expect(forwarded.max_tokens).toBeUndefined();
  });

  it("preserves the stricter caller token ceiling including tool-free requests", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockService.current = { id: "0866d8d1-ee56-4d08-a457-804c0daf73cf", name: "openclaw-pc-worker-99", scopes: ["model:chat"] };
    const spy = vi.fn().mockImplementation(() => Promise.resolve(upstreamResponse()));
    vi.stubGlobal("fetch", spy);
    for (const payload of [
      { ...body, max_tokens: 128 }, { ...body, max_completion_tokens: 128 },
      { ...body, model: "ai-core-agent-chat", max_tokens: 128 },
      { ...body, max_tokens: 128, max_completion_tokens: 400 },
      { ...body, max_tokens: 400, max_completion_tokens: 128 },
    ]) {
      expect((await request(await app()).post(endpoint).send(payload)).status).toBe(200);
      const forwarded = JSON.parse(String(spy.mock.calls.at(-1)?.[1]?.body));
      expect(forwarded).toMatchObject({ n: 1, max_completion_tokens: 128 });
      expect(forwarded.max_tokens).toBeUndefined();
    }
  });

  it("rejects malformed output limits before budget debit or provider access", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockService.current = { id: "0866d8d1-ee56-4d08-a457-804c0daf73cf", name: "openclaw-pc-worker-99", scopes: ["model:chat"] };
    for (const invalid of [0, -1, 0.5, "128", null]) {
      for (const key of ["max_tokens", "max_completion_tokens"]) {
        expect((await request(await app()).post(endpoint).send({ ...body, [key]: invalid })).status).toBe(400);
      }
    }
    expect(mockRoutineBudgetClaim).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("does not advertise OpenAI to unauthorized identities in mixed-provider health", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockGetProviderApiKey.mockImplementation((provider: string) => ["openai", "gemini"].includes(provider) ? "synthetic-key" : null);
    const response = await request(await app()).get("/ai/agent-runtime/health");
    expect(response.status).toBe(200);
    expect(response.body.providers).toEqual([expect.objectContaining({ provider: "gemini" })]);
    expect(mockRoutineBudgetClaim).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects client identity headers when the authenticated service is not the routine coordinator", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockService.current = { id: OTHER, name: "routine-automated", scopes: ["model:chat"] };
    const res = await request(await app()).post(endpoint)
      .set("x-ai-agent-service-id", "0866d8d1-ee56-4d08-a457-804c0daf73cf")
      .set("x-ai-core-manual-approval", "true")
      .send(body);
    expect(res.status).toBe(403);
    expect(mockRoutineBudgetClaim).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("fails closed without an atomic routine budget credit", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockService.current = { id: "0866d8d1-ee56-4d08-a457-804c0daf73cf", name: "openclaw-pc-worker-99", scopes: ["model:chat"] };
    mockGetProviderApiKey.mockImplementation((provider: string) => ["openai", "gemini"].includes(provider) ? "synthetic-key" : null);
    mockRoutineBudgetClaim.mockResolvedValue(false);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(429);
    expect(res.body.error.type).toBe("routine_request_budget_denied");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("denies the routine grant outside DEV and for reviewer or UJI-10 identities", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockGetProviderApiKey.mockImplementation((provider: string) => provider === "openai" ? "synthetic-key" : null);
    const spy = vi.fn().mockResolvedValue(upstreamResponse());
    vi.stubGlobal("fetch", spy);
    mockService.current = { id: "0866d8d1-ee56-4d08-a457-804c0daf73cf", name: "openclaw-pc-worker-99", scopes: ["model:chat"] };
    process.env["APP_ENV"] = "production";
    let res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    process.env["APP_ENV"] = "development";
    mockService.current = service(APPROVED);
    res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(403);
    mockService.current = { id: "db8e6550-a13a-4bbf-a52a-a71ed0348492", name: "openclaw-uji10-coordinator-dev", scopes: ["model:chat"] };
    res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it("keeps Gemini-only requests available without spending the routine OpenAI budget", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockService.current = { id: "0866d8d1-ee56-4d08-a457-804c0daf73cf", name: "openclaw-pc-worker-99", scopes: ["model:chat"] };
    mockGetProviderApiKey.mockImplementation((provider: string) => provider === "gemini" ? "synthetic-key" : null);
    const spy = vi.fn().mockResolvedValueOnce(upstreamResponse());
    vi.stubGlobal("fetch", spy);
    const response = await request(await app()).post(endpoint).send({ ...body, max_tokens: 9000, n: 4 });
    expect(response.status).toBe(200);
    expect(response.headers["x-ai-core-provider"]).toBe("gemini");
    expect(mockRoutineBudgetClaim).not.toHaveBeenCalled();
    const forwarded = JSON.parse(String(spy.mock.calls[0]?.[1]?.body));
    expect(forwarded).toMatchObject({ max_tokens: 9000, n: 4 });
  });

  it("restores caller parameters for Gemini fallback after an OpenAI attempt", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockService.current = { id: "0866d8d1-ee56-4d08-a457-804c0daf73cf", name: "openclaw-pc-worker-99", scopes: ["model:chat"] };
    mockGetProviderApiKey.mockImplementation((provider: string) => ["openai", "gemini"].includes(provider) ? "synthetic-key" : null);
    const spy = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "temporary" } }), { status: 429 }))
      .mockResolvedValueOnce(upstreamResponse());
    vi.stubGlobal("fetch", spy);
    const response = await request(await app()).post(endpoint).send({ ...body, max_tokens: 9000, n: 4 });
    expect(response.status).toBe(200);
    expect(response.headers["x-ai-core-provider"]).toBe("gemini");
    expect(mockRoutineBudgetClaim).toHaveBeenCalledExactlyOnceWith(mockService.current);
    const openAiBody = JSON.parse(String(spy.mock.calls[0]?.[1]?.body));
    expect(openAiBody).toMatchObject({ max_completion_tokens: 2048, n: 1 });
    expect(openAiBody.max_tokens).toBeUndefined();
    const geminiBody = JSON.parse(String(spy.mock.calls[1]?.[1]?.body));
    expect(geminiBody).toMatchObject({ max_tokens: 9000, n: 4 });
    expect(geminiBody.max_completion_tokens).toBeUndefined();
  });

  it("rejects oversized routine OpenAI input before consuming budget", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_MODE"] = "single-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_ROUTINE_SERVICE_ID"] = "0866d8d1-ee56-4d08-a457-804c0daf73cf";
    mockService.current = { id: "0866d8d1-ee56-4d08-a457-804c0daf73cf", name: "openclaw-pc-worker-99", scopes: ["model:chat"] };
    const res = await request(await app()).post(endpoint).send({ ...body, padding: "x".repeat(65 * 1024) });
    expect(res.status).toBe(413);
    expect(mockRoutineBudgetClaim).not.toHaveBeenCalled();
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
    mockService.current = service(APPROVED);
    const spy = vi.fn().mockResolvedValueOnce(upstreamResponse());
    vi.stubGlobal("fetch", spy);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(200);
    expect(res.headers["x-ai-core-provider"]).toBe("openai");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mockBudgetClaim).toHaveBeenCalledExactlyOnceWith(APPROVED, TOKEN_HASH);
  });

  it("denies a reviewer when the allowlist contains two distinct valid UUIDs", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED + "," + OTHER;
    mockService.current = service(APPROVED);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe("provider_not_authorized");
    expect(mockBudgetClaim).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("blocks an active archived reviewer identity from every configured provider", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = service(APPROVED, ["model:chat"], B00106_REVIEWER_NAME + "-expired-11111111");
    mockGetProviderApiKey.mockImplementation((provider: string) =>
      ["openai", "gemini"].includes(provider) ? "synthetic-key" : null);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe("provider_not_authorized");
    expect(mockBudgetClaim).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("denies the reviewer exception outside DEV before budget debit or upstream", async () => {
    process.env["APP_ENV"] = "production";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = service(APPROVED);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe("provider_not_authorized");
    expect(mockBudgetClaim).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("refuses upstream invocation when atomic reviewer budget is denied", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = service(APPROVED);
    mockBudgetClaim.mockResolvedValue(false);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe("reviewer_request_budget_denied");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("fails closed on database claim error, never sending to provider", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = service(APPROVED);
    mockBudgetClaim.mockRejectedValue(new Error("DB_IS_DOWN"));
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(503);
    expect(res.body.error.type).toBe("reviewer_request_budget_unavailable");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("allows a non-OpenAI provider for routine services without authorizing OpenAI", async () => {
    mockGetProviderApiKey.mockImplementation((provider: string) =>
      ["openai", "gemini"].includes(provider) ? "synthetic-key" : null);
    const spy = vi.fn().mockResolvedValueOnce(upstreamResponse());
    vi.stubGlobal("fetch", spy);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(200);
    expect(res.headers["x-ai-core-provider"]).toBe("gemini");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mockBudgetClaim).not.toHaveBeenCalled();
  });

  it("does not fall back from the dedicated reviewer OpenAI request", async () => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = APPROVED;
    mockService.current = service(APPROVED);
    mockGetProviderApiKey.mockImplementation((provider: string) =>
      ["openai", "gemini"].includes(provider) ? "synthetic-key" : null);
    const spy = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 429 }));
    vi.stubGlobal("fetch", spy);
    const res = await request(await app()).post(endpoint).send(body);
    expect(res.status).toBe(429);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mockBudgetClaim).toHaveBeenCalledExactlyOnceWith(APPROVED, TOKEN_HASH);
  });
});
