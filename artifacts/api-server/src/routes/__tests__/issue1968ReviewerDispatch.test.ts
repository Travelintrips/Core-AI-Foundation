import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const { mockService, mockGetProviderApiKey, mockIssueBudgetClaim } = vi.hoisted(() => ({
  mockService: { current: {} as Record<string, unknown> },
  mockGetProviderApiKey: vi.fn(),
  mockIssueBudgetClaim: vi.fn(),
}));
vi.mock("../b00106ReviewerModelBudget.js", () => ({
  B00106_REVIEWER_SOURCE_COMMIT: "700ee8ecb121c56dc830cf0d8552277b1a3f4aa5",
  B00106_REVIEWER_SOURCE_BUNDLE_SHA256: "3788683299d5a9d037b69170d225e0a87a283c3e7b0f7a7a8dd27594c674a963",
  consumeB00106ReviewerModelRequest: vi.fn(async () => true),
}));
vi.mock("../issue1968ReviewerModelBudget.js", () => ({
  consumeIssue1968ReviewerModelRequest: mockIssueBudgetClaim,
}));
vi.mock("../issue1968ReviewerRequest.js", () => ({
  buildIssue1968ReviewerUpstreamRequest: vi.fn(() => ({
    ok: true,
    bundleSha256: "ce5a771d1fe2e71ece0495aba326d73ce0064426d542fefad9dad50e745d7137",
    body: {
      model: "ai-core-agent-chat",
      messages: [
        { role: "system", content: "server-fixed source-only reviewer prompt" },
        { role: "user", content: "verified exact PR #360 patch bundle" },
      ],
      stream: false,
    },
  })),
}));
vi.mock("../../services/aiSecretService.js", () => ({
  getProviderApiKey: mockGetProviderApiKey,
}));
vi.mock("../../middleware/agentServiceAuth.js", () => ({
  hashAgentServiceToken: vi.fn(() => "a".repeat(64)),
  requireAgentServiceScope: () =>
    (_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
      res.locals["aiAgentService"] = mockService.current;
      next();
    },
}));
vi.mock("../../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const REVIEWER_ID = "33333333-3333-4333-8333-333333333333";
const GENERATION_ID = "44444444-4444-4444-8444-444444444444";
const PATCH_SHA = "ce5a771d1fe2e71ece0495aba326d73ce0064426d542fefad9dad50e745d7137";
const TARGET_SHA = "439574cc0954c3113f593050d908adeae9d6e201";
const requestBody = {
  model: "ai-core-agent-chat",
  messages: [{ role: "user", content: "ISSUE1968_REVIEW_TARGET_PATCH_BUNDLE" }],
  metadata: {
    issue: 1968,
    purpose: "source-only-review",
    reviewerAgent: "cst-engineering-reviewer",
    executorAgent: "gpt02-dev",
    reviewTargetRepo: "Travelintrips/AI-Task-Hub",
    reviewTargetPr: 360,
    reviewTargetSha: TARGET_SHA,
    reviewTargetPatchSha256: PATCH_SHA,
    generationId: GENERATION_ID,
  },
  reviewBundle: { repo: "Travelintrips/AI-Task-Hub", pr: 360, sha: TARGET_SHA, patches: [] },
  stream: false,
};

function reviewerService(generationId = GENERATION_ID) {
  const now = Date.now();
  return {
    id: REVIEWER_ID,
    tokenHash: "a".repeat(64),
    name: "openclaw-issue1968-reviewer-dev",
    scopes: ["model:chat"],
    createdAt: new Date(now - 60_000),
    expiresAt: new Date(now + 9 * 60_000),
    metadata: {
      source: "owner-issue1968-one-time-issuance",
      issuedAt: new Date(now - 60_000).toISOString(),
      generationId,
      issue: 1968,
      environment: "CST-DEV",
      purpose: "source-only-review",
      reviewerAgent: "cst-engineering-reviewer",
      executorAgent: "gpt02-dev",
      reviewTargetRepo: "Travelintrips/AI-Task-Hub",
      reviewTargetPr: 360,
      reviewTargetSha: TARGET_SHA,
      reviewTargetPatchSha256: PATCH_SHA,
    },
  };
}

async function buildApp() {
  const { default: router } = await import("../agent-runtime.js");
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use(router);
  return app;
}

const endpoint = "/ai/agent-runtime/v1/chat/completions";

describe("Issue #1968 reviewer paid-dispatch admission", () => {
  beforeEach(() => {
    process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
    process.env["APP_ENV"] = "development";
    process.env["ISSUE1968_REVIEW_TARGET_SHA"] = TARGET_SHA;
    process.env["ISSUE1968_REVIEWER_OPENAI_ENABLED"] = "true";
    process.env["ISSUE1968_REVIEWER_APPROVED_SERVICE_ID"] = REVIEWER_ID;
    process.env["ISSUE1968_REVIEWER_APPROVED_GENERATION_ID"] = GENERATION_ID;
    mockService.current = reviewerService();
    mockGetProviderApiKey.mockReset();
    mockGetProviderApiKey.mockImplementation((provider: string) => provider === "openai" ? "synthetic-openai-key" : null);
    mockIssueBudgetClaim.mockReset();
    mockIssueBudgetClaim.mockResolvedValue(true);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("UNEXPECTED_UPSTREAM_NETWORK"); }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of [
      "AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE",
      "APP_ENV",
      "ISSUE1968_REVIEW_TARGET_SHA",
      "ISSUE1968_REVIEWER_OPENAI_ENABLED",
      "ISSUE1968_REVIEWER_APPROVED_SERVICE_ID",
      "ISSUE1968_REVIEWER_APPROVED_GENERATION_ID",
    ]) delete process.env[key];
  });

  it("stops new paid dispatch before budget debit when the model admission flag is disabled", async () => {
    process.env["ISSUE1968_REVIEWER_OPENAI_ENABLED"] = "false";
    const fetchMock = vi.mocked(globalThis.fetch);
    const response = await request(await buildApp()).post(endpoint).send(requestBody);
    expect(response.status).toBe(403);
    expect(response.body.error.type).toBe("provider_not_authorized");
    expect(mockIssueBudgetClaim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops dispatch when Owner approval belongs to a previous credential generation", async () => {
    process.env["ISSUE1968_REVIEWER_APPROVED_GENERATION_ID"] = "55555555-5555-4555-8555-555555555555";
    const fetchMock = vi.mocked(globalThis.fetch);
    const response = await request(await buildApp()).post(endpoint).send(requestBody);
    expect(response.status).toBe(403);
    expect(response.body.error.type).toBe("provider_not_authorized");
    expect(mockIssueBudgetClaim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("dispatches only the server-built tool-free prompt after exact approval and budget admission", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      id: "chatcmpl-issue1968-reviewer",
      object: "chat.completion",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "REVISE" } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await request(await buildApp()).post(endpoint).send(requestBody);
    expect(response.status).toBe(200);
    expect(mockIssueBudgetClaim).toHaveBeenCalledExactlyOnceWith(REVIEWER_ID, "a".repeat(64));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const upstream = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(upstream.model).toBe("gpt-4o");
    expect(upstream.messages).toEqual([
      { role: "system", content: "server-fixed source-only reviewer prompt" },
      { role: "user", content: "verified exact PR #360 patch bundle" },
    ]);
    expect(upstream).not.toHaveProperty("tools");
    expect(upstream).not.toHaveProperty("tool_choice");
    expect(upstream).not.toHaveProperty("metadata");
    expect(upstream).not.toHaveProperty("reviewBundle");
    expect(upstream.stream).toBe(false);
  });
});
