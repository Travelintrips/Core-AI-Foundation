import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { EventEmitter } from "node:events";
import request from "supertest";

const { mockGetProviderApiKey, mockBudgetClaim, mockQaBudgetClaim, mockService } = vi.hoisted(() => ({
  mockGetProviderApiKey: vi.fn(),
  mockBudgetClaim: vi.fn(),
  mockQaBudgetClaim: vi.fn(),
  mockService: { current: null as Record<string, unknown> | null },
}));
vi.mock("../b00106ReviewerModelBudget.js", () => ({
  B00106_REVIEWER_SOURCE_COMMIT: "700ee8ecb121c56dc830cf0d8552277b1a3f4aa5",
  B00106_REVIEWER_SOURCE_BUNDLE_SHA256: "3788683299d5a9d037b69170d225e0a87a283c3e7b0f7a7a8dd27594c674a963",
  consumeB00106ReviewerModelRequest: mockBudgetClaim,
}));

vi.mock("../uji10QaModelGrant.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../uji10QaModelGrant.js")>(),
  consumeUji10QaRequest: mockQaBudgetClaim,
}));

vi.mock("../../services/aiSecretService.js", () => ({
  getProviderApiKey: mockGetProviderApiKey,
}));

vi.mock("../../middleware/agentServiceAuth.js", () => ({
  requireAgentServiceScope:
    () =>
    (_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
      res.locals["aiAgentService"] = mockService.current;
      next();
    },
}));

vi.mock("../../lib/logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

async function buildApp() {
  const { default: router } = await import("../agent-runtime.js");
  const app = express();
  app.use(express.json());
  app.use(router);
  return app;
}

const REVIEWER_SERVICE_ID = "11111111-1111-4111-8111-111111111111";
const REVIEWER_TOKEN_HASH = "a".repeat(64);
const originalAppEnv = process.env["APP_ENV"];

function authorizeReviewerOpenAi() {
  const now = Date.now();
  process.env["APP_ENV"] = "development";
  process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"] = "dedicated-service";
  process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"] = REVIEWER_SERVICE_ID;
  mockService.current = {
    id: REVIEWER_SERVICE_ID,
    name: "openclaw-pc-worker-413",
    scopes: ["model:chat"],
    createdAt: new Date(now - 60_000),
    expiresAt: new Date(now + 9 * 60_000),
    authenticatedTokenHash: REVIEWER_TOKEN_HASH,
  };
}

describe("agent runtime provider fallback", () => {
  it("adapts a JSON chat completion into canonical SSE when upstream ignores stream=true", async () => {
    authorizeReviewerOpenAi();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({
        id: "chatcmpl-json-fallback",
        object: "chat.completion",
        created: 1_797_099_000,
        model: "gpt-4o-2024-08-06",
        choices: [{
          index: 0,
          message: { role: "assistant", content: "JSON_STREAM_ADAPTED" },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    );

    const app = await buildApp();
    const res = await request(app)
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({
        model: "ai-core-agent",
        messages: [{ role: "user", content: "Return JSON_STREAM_ADAPTED." }],
        tools: [{ type: "function", function: { name: "read", description: "Read source", parameters: { type: "object", properties: {} } } }],
        stream: true,
      });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.text).toContain('"content":"JSON_STREAM_ADAPTED"');
    expect(res.text).toContain('"finish_reason":"stop"');
    expect(res.text).toContain('"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}');
    expect(res.text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockBudgetClaim).toHaveBeenCalledExactlyOnceWith(REVIEWER_SERVICE_ID, REVIEWER_TOKEN_HASH);
  });

  it("indexes multiple JSON completion tool calls in streaming deltas", async () => {
    authorizeReviewerOpenAi();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({
        id: "chatcmpl-tool-fallback",
        object: "chat.completion",
        created: 1_797_099_001,
        model: "gpt-4o-2024-08-06",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_one", type: "function", function: { name: "read", arguments: "{}" } },
              { id: "call_two", type: "function", function: { name: "list", arguments: "{\"path\":\".\"}" } },
            ],
          },
          finish_reason: "tool_calls",
        }],
      }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }),
    );

    const res = await request(await buildApp())
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({ model: "ai-core-agent", messages: [{ role: "user", content: "Read and list." }], stream: true });

    expect(res.status).toBe(200);
    const frames = res.text.split(/\r?\n\r?\n/).filter((frame: string) => frame.startsWith("data: "));
    expect(frames.filter((frame: string) => frame === "data: [DONE]")).toHaveLength(1);
    const first = JSON.parse(frames[0]!.slice(6));
    expect(first.choices[0].delta.tool_calls.map((call: { index: number }) => call.index)).toEqual([0, 1]);
    expect(first.choices[0].finish_reason).toBeNull();
    const finish = JSON.parse(frames[1]!.slice(6));
    expect(finish.choices[0].finish_reason).toBe("tool_calls");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves nullable refusal, audio output, and emits logprobs only once", async () => {
    authorizeReviewerOpenAi();
    const logprobs = { content: [{ token: "OK", logprob: -0.01, bytes: [79, 75], top_logprobs: [] }] };
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      id: "chatcmpl-optional-fields",
      object: "chat.completion",
      created: 1_797_099_005,
      model: "gpt-4o-2024-08-06",
      system_fingerprint: null,
      service_tier: "priority",
      usage: null,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "OK", refusal: null },
          finish_reason: "stop",
          logprobs,
        },
        {
          index: 1,
          message: {
            role: "assistant",
            content: null,
            audio: { id: "audio_1", data: "AQID", expires_at: 1_797_099_999, transcript: "spoken" },
          },
          finish_reason: "stop",
        },
        {
          index: 2,
          message: { role: "assistant", content: "I cannot help with that request.", refusal: "safety" },
          finish_reason: "content_filter",
        },
        {
          index: 3,
          message: { role: "assistant", content: "OK", function_call: null, tool_calls: null },
          finish_reason: "stop",
        },
        {
          index: 4,
          message: { role: "assistant", content: "OK" },
          finish_reason: null,
        },
      ],
    }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }));

    const res = await request(await buildApp())
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({ model: "ai-core-agent", messages: [{ role: "user", content: "Return the optional fields." }], stream: true });

    expect(res.status).toBe(200);
    const frames = res.text.split(/\r?\n\r?\n/).filter((frame: string) => frame.startsWith("data: "));
    const chunks = frames.filter((frame: string) => frame !== "data: [DONE]").map((frame: string) => JSON.parse(frame.slice(6)));
    expect(chunks).toHaveLength(11);
    expect(chunks[0].system_fingerprint).toBeNull();
    expect(chunks[0].service_tier).toBe("priority");
    expect(chunks[0].choices[0].delta.refusal).toBeNull();
    expect(chunks[0].choices[0].logprobs).toEqual(logprobs);
    expect(chunks[1].choices[0]).not.toHaveProperty("logprobs");
    expect(chunks[2].choices[0].delta.audio).toEqual({
      id: "audio_1", data: "AQID", expires_at: 1_797_099_999, transcript: "spoken",
    });
    expect(chunks[3].choices[0]).not.toHaveProperty("logprobs");
    expect(chunks[4].choices[0].delta.refusal).toBe("safety");
    expect(chunks[4].choices[0].finish_reason).toBeNull();
    expect(chunks[5].choices[0].finish_reason).toBe("content_filter");
    expect(chunks[6].choices[0].delta.function_call).toBeNull();
    expect(chunks[6].choices[0].delta.tool_calls).toBeNull();
    expect(chunks[7].choices[0].finish_reason).toBe("stop");
    expect(chunks[8].choices[0].finish_reason).toBeNull();
    expect(chunks[9].choices[0].finish_reason).toBeNull();
    expect(chunks[10].choices).toEqual([]);
    expect(chunks[10].usage).toBeNull();
    expect(frames.filter((frame: string) => frame === "data: [DONE]")).toHaveLength(1);
  });

  it("rejects malformed or incomplete chat completions instead of inventing successful metadata", async () => {
    authorizeReviewerOpenAi();
    const valid = {
      id: "chatcmpl-valid",
      object: "chat.completion",
      created: 1_797_099_002,
      model: "gpt-4o-2024-08-06",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    };
    const { id: _id, ...missingId } = valid;
    const invalid = [
      missingId,
      { ...valid, object: "not-a-completion" },
      { ...valid, choices: [{ index: 0, message: {}, finish_reason: "stop" }] },
      { ...valid, choices: [{ index: 0, message: { role: "assistant", content: "OK" } }] },
      { ...valid, error: { message: "error must not be hidden" } },
      { ...valid, choices: [{ index: 0, message: { role: "assistant", content: null, audio: {} }, finish_reason: "stop" }] },
      { ...valid, choices: [{ index: 0, message: { role: "assistant", content: null, audio: { id: "audio_1", expires_at: 1, data: "", transcript: "", format: "mp3", voice: "alloy" } }, finish_reason: "stop" }] },
      { ...valid, choices: [{ index: 0, message: { role: "assistant", content: null, audio: { id: "audio_1", expires_at: "later", data: "AQID", transcript: "spoken" } }, finish_reason: "stop" }] },
      { ...valid, choices: [{ index: 0, message: { role: "assistant", content: null, audio: { expires_at: 1_797_099_999, data: "AQID", transcript: "spoken" } }, finish_reason: "stop" }] },
      { ...valid, choices: [{ index: 0, message: { role: "assistant", content: null, audio: { id: "audio_1", expires_at: 1_797_099_999, data: "AQID" } }, finish_reason: "stop" }] },
    ];
    const fetchMock = vi.spyOn(globalThis, "fetch");
    for (const payload of invalid) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      }));
    }
    const app = await buildApp();
    for (let index = 0; index < invalid.length; index += 1) {
      const res = await request(app)
        .post("/ai/agent-runtime/v1/chat/completions")
        .send({ model: "ai-core-agent", messages: [{ role: "user", content: "Return OK." }], stream: true });
      expect(res.status).toBe(502);
      expect(res.body.error.type).toBe("upstream_stream_incompatible");
      expect(res.text).not.toContain("[DONE]");
    }
    expect(fetchMock).toHaveBeenCalledTimes(invalid.length);
  });

  it.each(["text/html; charset=utf-8", "text/plain", ""]) (
    "rejects JSON bodies with unsupported content type %s",
    async (contentType) => {
      authorizeReviewerOpenAi();
      const payload = JSON.stringify({
        id: "chatcmpl-json-wrong-type",
        object: "chat.completion",
        created: 1_797_099_003,
        model: "gpt-4o-2024-08-06",
        choices: [{ index: 0, message: { role: "assistant", content: "NO" }, finish_reason: "stop" }],
      });
      const body = contentType
        ? new Response(payload, { status: 200, headers: { "content-type": contentType } })
        : new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(payload));
              controller.close();
            },
          }), { status: 200 });
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(body);
      const res = await request(await buildApp())
        .post("/ai/agent-runtime/v1/chat/completions")
        .send({ model: "ai-core-agent", messages: [{ role: "user", content: "Return NO." }], stream: true });
      expect(res.status).toBe(502);
      expect(res.body.error.type).toBe("upstream_stream_incompatible");
    },
  );

  it("rejects an empty upstream event-stream body before sending HTTP 200", async () => {
    authorizeReviewerOpenAi();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    }));
    const res = await request(await buildApp())
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({ model: "ai-core-agent", messages: [{ role: "user", content: "Return PASS." }], stream: true });
    expect(res.status).toBe(502);
    expect(res.body.error.type).toBe("upstream_stream_incompatible");
  });

  it("rejects an event-stream body that contains only zero-length chunks", async () => {
    authorizeReviewerOpenAi();
    const emptyChunks = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(new Uint8Array(0));
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(emptyChunks, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    }));
    const res = await request(await buildApp())
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({ model: "ai-core-agent", messages: [{ role: "user", content: "Return PASS." }], stream: true });
    expect(res.status).toBe(502);
    expect(res.body.error.type).toBe("upstream_stream_incompatible");
  });

  it("waits for response backpressure to drain before writing the next SSE chunk", async () => {
    const { writeResponseChunk } = await import("../agent-runtime.js");
    const response = new EventEmitter() as unknown as import("express").Response;
    const write = vi.fn(() => false);
    Object.assign(response, { destroyed: false, writableEnded: false, writableNeedDrain: true, write });
    const controller = new AbortController();
    let settled = false;
    const pending = writeResponseChunk(response, "data: chunk\n\n", controller.signal).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    Object.assign(response, { writableNeedDrain: false });
    response.emit("drain");
    await expect(pending).resolves.toBeUndefined();
    expect(settled).toBe(true);
    expect(write).toHaveBeenCalledExactlyOnceWith("data: chunk\n\n");
  });

  it("cancels a backpressured response write when the upstream signal aborts", async () => {
    const { writeResponseChunk } = await import("../agent-runtime.js");
    const response = new EventEmitter() as unknown as import("express").Response;
    const write = vi.fn(() => false);
    Object.assign(response, { destroyed: false, writableEnded: false, writableNeedDrain: true, write });
    const controller = new AbortController();
    const pending = writeResponseChunk(response, "data: chunk\n\n", controller.signal);
    controller.abort(new Error("test upstream abort"));
    await expect(pending).rejects.toThrow("test upstream abort");
  });

  it("stops a backpressured response write when the downstream closes", async () => {
    const { writeResponseChunk } = await import("../agent-runtime.js");
    const response = new EventEmitter() as unknown as import("express").Response;
    const write = vi.fn(() => false);
    Object.assign(response, { destroyed: false, writableEnded: false, writableNeedDrain: true, write });
    const controller = new AbortController();
    const pending = writeResponseChunk(response, "data: chunk\n\n", controller.signal);
    response.emit("close");
    await expect(pending).rejects.toThrow("Downstream response closed");
  });

  it("rejects a JSON error body instead of mislabeling it as a successful SSE stream", async () => {
    authorizeReviewerOpenAi();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { type: "upstream_error", message: "private diagnostic" } }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    );

    const app = await buildApp();
    const res = await request(app)
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({ model: "ai-core-agent", messages: [{ role: "user", content: "Return PASS." }], stream: true });

    expect(res.status).toBe(502);
    expect(res.body.error.type).toBe("upstream_stream_incompatible");
    expect(res.text).not.toContain("private diagnostic");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves OpenAI SSE event framing byte-for-byte for dedicated reviewer requests", async () => {
    authorizeReviewerOpenAi();
    const sse = [
      'data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\r\n\r\n',
      'data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"PASS"},"finish_reason":null}]}\r\n\r\n',
      'data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\r\n\r\n',
      'data: [DONE]\r\n\r\n',
    ].join('');
    const encoder = new TextEncoder();
    const bytes = encoder.encode(sse);
    const chunks = [bytes.slice(0, 23), bytes.slice(23, 97), bytes.slice(97, 151), bytes.slice(151)];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      }),
    );
    const app = await buildApp();
    const res = await request(app)
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({
        model: "ai-core-agent",
        messages: [{ role: "system", content: "Review source safely." }, { role: "user", content: "Return PASS." }],
        tools: [{ type: "function", function: { name: "read", description: "Read source", parameters: { type: "object", properties: {} } } }],
        stream: true,
      });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.text).toBe(sse);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    const forwarded = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(forwarded.stream).toBe(true);
    expect(mockBudgetClaim).toHaveBeenCalledExactlyOnceWith(REVIEWER_SERVICE_ID, REVIEWER_TOKEN_HASH);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    mockGetProviderApiKey.mockReset();
    mockBudgetClaim.mockReset();
    mockQaBudgetClaim.mockReset();
    mockQaBudgetClaim.mockResolvedValue(true);
    mockBudgetClaim.mockImplementation(async (serviceId: unknown, tokenHash: unknown) =>
      serviceId === REVIEWER_SERVICE_ID && tokenHash === REVIEWER_TOKEN_HASH,
    );
    mockService.current = null;
    process.env["APP_ENV"] = "development";
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"];
    delete process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"];
    mockGetProviderApiKey.mockImplementation((slug: string) =>
      ["openai", "gemini", "mistral", "anthropic"].includes(slug)
        ? "key-" + slug
        : null,
    );

    delete process.env["AI_AGENT_RUNTIME_OPENAI_MODEL"];
    delete process.env["AI_AGENT_RUNTIME_GEMINI_MODEL"];
    delete process.env["AI_AGENT_RUNTIME_MISTRAL_MODEL"];
    delete process.env["AI_AGENT_RUNTIME_ANTHROPIC_MODEL"];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalAppEnv === undefined) delete process.env["APP_ENV"];
    else process.env["APP_ENV"] = originalAppEnv;
  });

  it("shows only OpenAI to the authorized reviewer with every key configured", async () => {
    authorizeReviewerOpenAi();
    const res = await request(await buildApp()).get("/ai/agent-runtime/health");
    expect(res.status).toBe(200);
    expect(res.body.providers).toEqual([{ provider: "openai", model: "gpt-4o" }]);
    expect(mockBudgetClaim).not.toHaveBeenCalled();
  });

  it("never exposes or calls a substitute provider when reviewer OpenAI is unavailable", async () => {
    authorizeReviewerOpenAi();
    mockGetProviderApiKey.mockImplementation((slug: string) => slug === "gemini" ? "synthetic-key" : null);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected upstream"));
    const app = await buildApp();
    const health = await request(app).get("/ai/agent-runtime/health");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ status: "degraded", upstreamConfigured: true, upstreamAuthorized: false, providers: [] });
    const res = await request(app).post("/ai/agent-runtime/v1/chat/completions")
      .send({ model: "ai-core-agent", messages: [{ role: "user", content: "Hello" }] });
    expect(res.status).toBe(503);
    expect(res.body.error.type).toBe("provider_unavailable");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockBudgetClaim).not.toHaveBeenCalled();
  });

  it("uses the proven Codestral model as the default Mistral fallback", async () => {
    const app = await buildApp();
    const res = await request(app).get("/ai/agent-runtime/health");

    expect(res.status).toBe(200);
    expect(res.body.providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: "mistral",
          model: "codestral-latest",
        }),
      ]),
    );
  });

  it("reports Anthropic as a configured fallback", async () => {
    const app = await buildApp();
    const res = await request(app).get("/ai/agent-runtime/health");

    expect(res.status).toBe(200);
    expect(res.body.providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: "anthropic",
          model: "claude-opus-4-8",
        }),
      ]),
    );
  });

  it.each(["created", "model"] as const)("rejects a streaming CHAT completion missing %s", async (field) => {
    authorizeReviewerOpenAi();
    const completion: Record<string, unknown> = {
      id: "chatcmpl-incomplete",
      object: "chat.completion",
      created: 1_797_099_004,
      model: "gpt-4o",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "INCOMPLETE_RESULT" } }],
    };
    delete completion[field];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const app = await buildApp();
    const res = await request(app)
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({ model: "ai-core-agent", stream: true, messages: [{ role: "user", content: "Hello" }] });
    expect(res.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.text).not.toContain("INCOMPLETE_RESULT");
  });

  it("strips OpenClaw tools for marked CHAT work even on the legacy model alias", async () => {
    authorizeReviewerOpenAi();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "chatcmpl-marked-chat",
          object: "chat.completion",
          created: 1_797_099_004,
          model: "gpt-4o",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "OPENCLAW_OPENAI_API_E2E_OK" },
            },
          ],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    const app = await buildApp();
    const res = await request(app)
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({
        model: "ai-core-agent",
        messages: [
          {
            role: "system",
            content: [
              {
                type: "text",
                text: "You are OpenClaw.",
                cache_control: { type: "ephemeral" },
              },
            ],
            providerOptions: { openai: { cache: true } },
          },
          {
            role: "tool",
            content: "stale tool result",
            tool_call_id: "call_123",
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "[AI_CORE_CHAT_NO_TOOLS]\nReply exactly OPENCLAW_OPENAI_API_E2E_OK",
                cache_control: { type: "ephemeral" },
              },
            ],
            name: "operator",
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "shell",
              description: "Run a bounded shell command",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        tool_choice: "auto",
        parallel_tool_calls: true,
        reasoning_effort: "high",
        metadata: { source: "openclaw" },
        store: true,
        stream: true,
      });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
      tools?: unknown;
      tool_choice?: unknown;
      parallel_tool_calls?: unknown;
    };
    expect(body.model).toBe("gpt-4o");
    expect(body.messages).toEqual([
      {
        role: "system",
        content: "You are OpenClaw.",
      },
      {
        role: "user",
        content: "Reply exactly OPENCLAW_OPENAI_API_E2E_OK",
      },
    ]);
    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("tool_choice");
    expect(body).not.toHaveProperty("parallel_tool_calls");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("metadata");
    expect(body).not.toHaveProperty("store");
    expect(body.stream).toBe(false);
  });

  it("accepts the tool-free OpenClaw chat model alias", async () => {
    authorizeReviewerOpenAi();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "chatcmpl-chat-alias",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "OPENCLAW_OPENAI_API_E2E_OK" },
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    const app = await buildApp();
    const res = await request(app)
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({
        model: "ai-core-agent-chat",
        messages: [{ role: "user", content: "Reply exactly OPENCLAW_OPENAI_API_E2E_OK" }],
        stream: false,
      });

    expect(res.status).toBe(200);
    expect(res.headers["x-ai-core-provider"]).toBe("openai");
    expect(res.body.choices[0].message.content).toBe("OPENCLAW_OPENAI_API_E2E_OK");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as { model: string };
    expect(body.model).toBe("gpt-4o");
  });

  it("returns bounded sanitized upstream rejection details", async () => {
    authorizeReviewerOpenAi();
    mockGetProviderApiKey.mockImplementation((slug: string) =>
      slug === "openai" ? "key-openai" : null,
    );

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            message: "Unsupported value: 'text'. Supported values are: 'input_text'.",
            type: "invalid_request_error",
            param: "messages[1].content[0].type",
            code: "unsupported_value",
            secret: "must-not-leak",
          },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    const app = await buildApp();
    const res = await request(app)
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({
        model: "ai-core-agent-chat",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "Reply exactly OK" }],
          },
        ],
        stream: false,
      });

    expect(res.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.body.error.upstream).toEqual({
      provider: "openai",
      model: "gpt-4o",
      type: "invalid_request_error",
      code: "unsupported_value",
      param: "messages[1].content[0].type",
      message: "Unsupported value: 'text'. Supported values are: 'input_text'.",
    });
    expect(JSON.stringify(res.body)).not.toContain("must-not-leak");
  });

  it("falls back to Anthropic across non-OpenAI providers when they are rate limited", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{}", { status: 429 }))
      .mockResolvedValueOnce(new Response("{}", { status: 429 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: "AICORE_SMOKE_OK" },
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      );

    const app = await buildApp();
    const res = await request(app)
      .post("/ai/agent-runtime/v1/chat/completions")
      .send({
        model: "ai-core-agent",
        messages: [{ role: "user", content: "Reply exactly AICORE_SMOKE_OK" }],
        stream: false,
      });

    expect(res.status).toBe(200);
    expect(res.headers["x-ai-core-provider"]).toBe("anthropic");
    expect(res.headers["x-ai-core-model"]).toBe("claude-opus-4-8");
    expect(res.body.choices[0].message.content).toBe("AICORE_SMOKE_OK");
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const [url, init] = fetchMock.mock.calls[2]!;
    expect(String(url)).toBe("https://api.anthropic.com/v1/chat/completions");
    expect(init?.headers).toMatchObject({
      authorization: "Bearer key-anthropic",
      "content-type": "application/json",
    });

    const body = JSON.parse(String(init?.body)) as { model: string };
    expect(body.model).toBe("claude-opus-4-8");
  });
  async function authorizeQa() {
    const { UJI10_QA_ROLES, UJI10_QA_GRANT } = await import("../uji10QaModelGrant.js");
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID", UJI10_QA_GRANT);
    vi.stubEnv("AI_DISPATCHER_ENABLED", "false");
    vi.stubEnv("AI_DEV_SAFE_WORKERS_ENABLED", "false");
    vi.stubEnv("AI_PRODUCTION_WORKERS_ALLOWED", "false");
    const now = Date.now();
    mockService.current = { ...UJI10_QA_ROLES[0], scopes: ["model:chat"], createdAt: new Date(now - 1000),
      expiresAt: new Date(now + 60_000), authenticatedTokenHash: "b".repeat(64) };
  }

  it("allows only OpenAI for QA, debits once, bounds output, and preserves actual 429 without fallback", async () => {
    await authorizeQa();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      error: { type: "insufficient_quota", code: "insufficient_quota", message: "synthetic fixture" },
    }), { status: 429 }));
    const app = await buildApp();
    const health = await request(app).get("/ai/agent-runtime/health").set("Host", "dev.cstlogistic.co.id");
    expect(health.body.providers).toEqual([{ provider: "openai", model: "gpt-4o" }]);
    const result = await request(app).post("/ai/agent-runtime/v1/chat/completions").set("Host", "dev.cstlogistic.co.id")
      .send({ model: "ai-core-agent", messages: [{ role: "user", content: "synthetic fixture" }], n: 9, max_tokens: 999999 });
    expect(result.status).toBe(429);
    expect(result.body.error.upstream.code).toBe("insufficient_quota");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://api.openai.com/v1/chat/completions");
    const sent = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(sent).toMatchObject({ n: 1, max_completion_tokens: 2048 });
    expect(sent).not.toHaveProperty("max_tokens");
    expect(mockQaBudgetClaim).toHaveBeenCalledTimes(1);
    expect(mockBudgetClaim).not.toHaveBeenCalled();
  });

  it("denies QA on the wrong host, disabled window, or exhausted budget without fallback", async () => {
    await authorizeQa();
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const app = await buildApp();
    const body = { model: "ai-core-agent", messages: [{ role: "user", content: "synthetic" }] };
    expect((await request(app).post("/ai/agent-runtime/v1/chat/completions").set("Host", "aicore.cstlogistic.co.id").send(body)).status).toBe(403);
    expect(mockQaBudgetClaim).not.toHaveBeenCalled();
    vi.stubEnv("AI_DISPATCHER_ENABLED", "true");
    expect((await request(app).post("/ai/agent-runtime/v1/chat/completions").set("Host", "dev.cstlogistic.co.id").send(body)).status).toBe(403);
    expect(mockQaBudgetClaim).not.toHaveBeenCalled();
    vi.stubEnv("AI_DISPATCHER_ENABLED", "false");
    mockQaBudgetClaim.mockResolvedValueOnce(false);
    const denied = await request(app).post("/ai/agent-runtime/v1/chat/completions").set("Host", "dev.cstlogistic.co.id").send(body);
    expect(denied.status).toBe(403);
    expect(denied.body.error.type).toBe("qa_request_budget_denied");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockBudgetClaim).not.toHaveBeenCalled();
  });

});

describe("J04 receipt-only route", () => {
  it("remains disabled by default and refuses an unbound principal, without invoking a provider", async () => {
    const prior = mockService.current;
    const provider = vi.spyOn(globalThis, "fetch");
    try {
      vi.stubEnv("APP_ENV", "development");
      vi.stubEnv("AI_CORE_J04_RECEIPT_TRANSPORT_ENABLED", "false");
      mockService.current = { id: "11111111-1111-4111-8111-111111111111", name: "openclaw-pchp-dev", scopes: ["agent:work"] };
      const app = await buildApp();
      const disabled = await request(app).post("/ai/agent-runtime/j04/native-receipt")
        .set("Host", "dev.cstlogistic.co.id").send({});
      expect(disabled.status).toBe(403);
      expect(disabled.body.reason).toBe("j04_transport_disabled");
      vi.stubEnv("AI_CORE_J04_RECEIPT_TRANSPORT_ENABLED", "true");
      mockService.current = null;
      const denied = await request(app).post("/ai/agent-runtime/j04/native-receipt")
        .set("Host", "dev.cstlogistic.co.id").send({ authenticated: true });
      expect(denied.status).toBe(403);
      expect(denied.body.reason).toBe("j04_worker_not_authorized");
      expect(provider).not.toHaveBeenCalled();
    } finally {
      provider.mockRestore();
      mockService.current = prior;
      vi.unstubAllEnvs();
    }
  });
});
