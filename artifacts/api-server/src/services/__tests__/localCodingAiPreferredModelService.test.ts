import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  primaryOk: true,
  fallbackOk: true,
  primaryReason: "NO_CONFIGURED_PROVIDER_KEY",
  cloudFallbackOk: false,
  alternativeCalls: 0,
}));

vi.mock("../localCodingAiProductionModelService.js", async () => {
  const actual = await vi.importActual<any>("../localCodingAiProductionModelService.js");
  return {
    ...actual,
    readProductionCodingModelConfig: vi.fn((env: NodeJS.ProcessEnv) => ({
      provider: env.AI_CODING_PROVIDER,
      model: env.AI_CODING_MODEL,
      providerAllowlist: ["google", "google-gemini", "gemini"],
      modelAllowlist: [],
      timeoutMs: 45_000,
      maxOutputTokens: 4_096,
    })),
    resolveAlternativeCloudCodingModel: vi.fn(async () => {
      mocks.alternativeCalls += 1;
      if (mocks.cloudFallbackOk) {
        return {
          ok: true,
          selection: {
            provider: { slug: "google" },
            model: { modelId: "gemini-3.5-flash", capabilities: ["code", "reasoning", "text"] },
            timeoutMs: 45_000,
            maxOutputTokens: 4_096,
            selectionReason: "AUTO_CODING_CAPABILITY",
          },
        };
      }
      return {
        ok: false,
        reason: "NO_CODING_CAPABLE_MODEL",
        message: "no allowed Gemini cloud fallback",
      };
    }),
    resolveProductionCodingModel: vi.fn(async (config: any) => {
      const isFallback = config.model === "gemini-3.5-flash";
      const succeeds = isFallback ? mocks.fallbackOk : mocks.primaryOk;
      if (succeeds) {
        return {
          ok: true,
          selection: {
            provider: { slug: config.provider },
            model: { modelId: config.model, capabilities: ["code", "reasoning", "text"] },
            timeoutMs: config.timeoutMs,
            maxOutputTokens: config.maxOutputTokens,
            selectionReason: "EXPLICIT_PROVIDER_AND_MODEL",
          },
        };
      }
      return {
        ok: false,
        reason: mocks.primaryReason,
        message: "configured Gemini model unavailable",
      };
    }),
  };
});

import {
  describePreferredCodingModelConfig,
  resolveConfiguredCodingFallbackModel,
  resolvePreferredCodingModel,
} from "../localCodingAiPreferredModelService.js";

describe("Gemini-only constrained coding model routing", () => {
  beforeEach(() => {
    mocks.primaryOk = true;
    mocks.fallbackOk = true;
    mocks.primaryReason = "NO_CONFIGURED_PROVIDER_KEY";
    mocks.cloudFallbackOk = false;
    mocks.alternativeCalls = 0;
  });

  it("defaults to Gemini 3.5 Flash Lite with cloud fallback disabled", () => {
    expect(describePreferredCodingModelConfig({} as NodeJS.ProcessEnv)).toMatchObject({
      primaryProvider: "google",
      primaryModel: "gemini-3.5-flash-lite",
      fallbackEnabled: false,
      fallbackProvider: "google",
      fallbackModel: "gemini-3.5-flash",
      apiKeysExposed: false,
    });
  });

  it("resolves Gemini 3.5 Flash Lite as the primary coding model", async () => {
    await expect(resolvePreferredCodingModel({} as NodeJS.ProcessEnv)).resolves.toMatchObject({
      ok: true,
      route: "PRIMARY",
      primary: { provider: "google", model: "gemini-3.5-flash-lite" },
      selection: {
        provider: { slug: "google" },
        model: { modelId: "gemini-3.5-flash-lite" },
      },
      fallback: null,
    });
    expect(mocks.alternativeCalls).toBe(0);
  });

  it("does not enable fallback when no explicit fallback setting is present", async () => {
    await expect(resolveConfiguredCodingFallbackModel({} as NodeJS.ProcessEnv)).resolves.toMatchObject({
      ok: false,
      reason: "FALLBACK_DISABLED",
    });
  });

  it("resolves an explicitly enabled Gemini cloud fallback", async () => {
    await expect(resolveConfiguredCodingFallbackModel({
      AI_CODING_FALLBACK_ENABLED: "true",
      AI_CODING_FALLBACK_PROVIDER: "google",
      AI_CODING_FALLBACK_MODEL: "gemini-3.5-flash",
    } as NodeJS.ProcessEnv)).resolves.toMatchObject({
      ok: true,
      fallback: { provider: "google", model: "gemini-3.5-flash" },
      selection: {
        provider: { slug: "google" },
        model: { modelId: "gemini-3.5-flash" },
      },
    });
  });

  it("rejects Ollama as a fallback provider even when explicitly configured", async () => {
    await expect(resolveConfiguredCodingFallbackModel({
      AI_CODING_FALLBACK_ENABLED: "true",
      AI_CODING_FALLBACK_PROVIDER: "ollama",
      AI_CODING_FALLBACK_MODEL: "qwen2.5-coder:7b",
    } as NodeJS.ProcessEnv)).resolves.toMatchObject({
      ok: false,
      reason: "FALLBACK_PROVIDER_UNSUPPORTED",
    });
  });

  it("fails closed when Gemini primary is unavailable and fallback is disabled", async () => {
    mocks.primaryOk = false;
    await expect(resolvePreferredCodingModel({} as NodeJS.ProcessEnv)).resolves.toMatchObject({
      ok: false,
      reason: "NO_CONFIGURED_PROVIDER_KEY",
      primaryFailure: { reason: "NO_CONFIGURED_PROVIDER_KEY" },
    });
    expect(mocks.alternativeCalls).toBe(0);
  });

  it("uses only an allowed Gemini cloud alternative when fallback is explicitly enabled", async () => {
    mocks.primaryOk = false;
    mocks.cloudFallbackOk = true;
    await expect(resolvePreferredCodingModel({
      AI_CODING_FALLBACK_ENABLED: "true",
    } as NodeJS.ProcessEnv)).resolves.toMatchObject({
      ok: true,
      route: "FALLBACK",
      primary: { provider: "google", model: "gemini-3.5-flash-lite" },
      fallback: { provider: "google", model: "gemini-3.5-flash" },
      selection: {
        provider: { slug: "google" },
        model: { modelId: "gemini-3.5-flash" },
      },
    });
    expect(mocks.alternativeCalls).toBe(1);
  });

  it("uses a configured Gemini fallback for an explicitly configured primary", async () => {
    mocks.primaryOk = false;
    await expect(resolvePreferredCodingModel({
      AI_CODING_PRIMARY_PROVIDER: "google",
      AI_CODING_PRIMARY_MODEL: "gemini-3.5-flash-lite",
      AI_CODING_FALLBACK_ENABLED: "true",
      AI_CODING_FALLBACK_PROVIDER: "google",
      AI_CODING_FALLBACK_MODEL: "gemini-3.5-flash",
    } as NodeJS.ProcessEnv)).resolves.toMatchObject({
      ok: true,
      route: "FALLBACK",
      fallback: { provider: "google", model: "gemini-3.5-flash" },
      selection: {
        provider: { slug: "google" },
        model: { modelId: "gemini-3.5-flash" },
      },
    });
  });

  it("does not fall back to OpenAI or Ollama when Gemini fails", async () => {
    mocks.primaryOk = false;
    mocks.fallbackOk = false;
    await expect(resolvePreferredCodingModel({
      AI_CODING_FALLBACK_ENABLED: "true",
      AI_CODING_FALLBACK_PROVIDER: "google",
      AI_CODING_FALLBACK_MODEL: "gemini-3.5-flash",
    } as NodeJS.ProcessEnv)).resolves.toMatchObject({
      ok: false,
      reason: "NO_CONFIGURED_PROVIDER_KEY",
      primaryFailure: { reason: "NO_CONFIGURED_PROVIDER_KEY" },
    });
  });
});
