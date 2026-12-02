import {
  readProductionCodingModelConfig,
  resolveAlternativeCloudCodingModel,
  resolveProductionCodingModel,
  type ProductionCodingModelFailure,
  type ProductionCodingModelSelection,
} from "./localCodingAiProductionModelService.js";
import { checkOllamaHealth, readOllamaLocalConfig } from "./ollamaLocalService.js";
import { getOllamaWorkerAvailability } from "./ollamaWorkerRegistryService.js";
import { hasRemoteOllamaWorker } from "./remoteOllamaWorkerService.js";

const DEFAULT_PRIMARY_PROVIDER = "openai";
const DEFAULT_PRIMARY_MODEL = "gpt-5.6-sol";
const DEFAULT_FALLBACK_PROVIDER = "ollama";
const DEFAULT_FALLBACK_MODEL = "qwen2.5-coder:7b";
const DEFAULT_LOCAL_TIMEOUT_MS = 180_000;
const MIN_LOCAL_TIMEOUT_MS = 15_000;
const MAX_LOCAL_TIMEOUT_MS = 300_000;

function localFallbackTimeoutMs(env: NodeJS.ProcessEnv): number {
  const parsed = Number.parseInt(env["AI_CODING_LOCAL_TIMEOUT_MS"] ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LOCAL_TIMEOUT_MS;
  return Math.max(MIN_LOCAL_TIMEOUT_MS, Math.min(MAX_LOCAL_TIMEOUT_MS, parsed));
}

export interface PreferredCodingModelResolution {
  ok: true;
  selection: ProductionCodingModelSelection;
  route: "PRIMARY" | "FALLBACK";
  primary: { provider: string; model: string };
  fallback: { provider: string; model: string } | null;
  primaryFailure?: ProductionCodingModelFailure;
}

export interface PreferredCodingModelFailure {
  ok: false;
  reason: string;
  message: string;
  primaryFailure: ProductionCodingModelFailure;
  fallbackFailure?: string;
}

function envFalse(value: string | undefined): boolean {
  return ["0", "false", "no", "off"].includes((value ?? "").trim().toLowerCase());
}


export interface CodingFallbackResolution {
  ok: true;
  selection: ProductionCodingModelSelection;
  fallback: { provider: string; model: string };
}

export interface CodingFallbackFailure {
  ok: false;
  reason: string;
  message: string;
}

export async function resolveConfiguredCodingFallbackModel(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodingFallbackResolution | CodingFallbackFailure> {
  const base = readProductionCodingModelConfig(env);
  const fallbackEnabled = !envFalse(env["AI_CODING_FALLBACK_ENABLED"]);
  if (!fallbackEnabled) {
    return {
      ok: false,
      reason: "FALLBACK_DISABLED",
      message: "Constrained coding fallback is disabled.",
    };
  }

  const fallbackProvider = (
    env["AI_CODING_FALLBACK_PROVIDER"] || DEFAULT_FALLBACK_PROVIDER
  ).trim().toLowerCase();
  const fallbackModel = (
    env["AI_CODING_FALLBACK_MODEL"] ||
    env["OLLAMA_MODEL"] ||
    DEFAULT_FALLBACK_MODEL
  ).trim();

  if (fallbackProvider !== "ollama") {
    return {
      ok: false,
      reason: "FALLBACK_PROVIDER_UNSUPPORTED",
      message: "Only loopback Ollama is supported as constrained local fallback.",
    };
  }

  if (!base.providerAllowlist.map((value) => value.toLowerCase()).includes("ollama")) {
    return {
      ok: false,
      reason: "FALLBACK_PROVIDER_NOT_ALLOWED",
      message: "Ollama is not present in AI_CODING_PROVIDER_ALLOWLIST.",
    };
  }

  if (
    base.modelAllowlist.length > 0 &&
    !base.modelAllowlist.includes(fallbackModel)
  ) {
    return {
      ok: false,
      reason: "FALLBACK_MODEL_NOT_ALLOWED",
      message: "Fallback model is not present in AI_CODING_MODEL_ALLOWLIST.",
    };
  }

  // A configured hosted Ollama runtime is authoritative for this model.
  // Select the scheduled adapter immediately and let invocation perform the
  // single reservation check. Avoid preliminary registry/remote-worker DB
  // lookups on every chat request; on production these duplicated round trips
  // can dominate end-to-end latency when the DB pool is under pressure.
  const hostedRuntimeEnabled = ["1", "true", "yes", "on"].includes(
    (env["OLLAMA_WORKER_RUNTIME_ENABLED"] ?? "").trim().toLowerCase(),
  );
  const hostedRuntimeModel = (
    env["OLLAMA_WORKER_MODEL"] ||
    env["OLLAMA_MODEL"] ||
    DEFAULT_FALLBACK_MODEL
  ).trim();

  if (hostedRuntimeEnabled && hostedRuntimeModel === fallbackModel) {
    return {
      ok: true,
      fallback: { provider: "ollama", model: fallbackModel },
      selection: {
        model: {
          modelId: fallbackModel,
          maxOutputTokens: base.maxOutputTokens,
          capabilities: ["code", "reasoning", "text", "local", "worker_pool"],
        },
        provider: { slug: "ollama" },
        timeoutMs: localFallbackTimeoutMs(env),
        maxOutputTokens: base.maxOutputTokens,
        selectionReason: "EXPLICIT_PROVIDER_AND_MODEL",
      },
    };
  }

  const registeredWorker = await getOllamaWorkerAvailability(fallbackModel)
    .catch(() => null);

  if (registeredWorker) {
    return {
      ok: true,
      fallback: { provider: "ollama", model: fallbackModel },
      selection: {
        model: {
          modelId: fallbackModel,
          maxOutputTokens: base.maxOutputTokens,
          capabilities: ["code", "reasoning", "text", "local", "worker_pool"],
        },
        provider: { slug: "ollama" },
        timeoutMs: localFallbackTimeoutMs(env),
        maxOutputTokens: base.maxOutputTokens,
        selectionReason: "EXPLICIT_PROVIDER_AND_MODEL",
      },
    };
  }

  const remoteWorkerAvailable = await hasRemoteOllamaWorker(fallbackModel)
    .catch(() => false);

  if (remoteWorkerAvailable) {
    return {
      ok: true,
      fallback: { provider: "ollama", model: fallbackModel },
      selection: {
        model: {
          modelId: fallbackModel,
          maxOutputTokens: base.maxOutputTokens,
          capabilities: ["code", "reasoning", "text", "local", "remote_worker_pool"],
        },
        provider: { slug: "ollama" },
        timeoutMs: localFallbackTimeoutMs(env),
        maxOutputTokens: base.maxOutputTokens,
        selectionReason: "EXPLICIT_PROVIDER_AND_MODEL",
      },
    };
  }

  let local;
  try {
    local = readOllamaLocalConfig({
      ...env,
      AI_CODING_FALLBACK_PROVIDER: "ollama",
      AI_CODING_FALLBACK_MODEL: fallbackModel,
      OLLAMA_MODEL: fallbackModel,
    });
  } catch (error) {
    return {
      ok: false,
      reason: "LOCAL_FALLBACK_UNAVAILABLE",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (!local.enabled) {
    return {
      ok: false,
      reason: "LOCAL_FALLBACK_UNAVAILABLE",
      message: "Ollama fallback is disabled.",
    };
  }

  const health = await checkOllamaHealth(local);
  if (health.status !== "ok") {
    return {
      ok: false,
      reason: "LOCAL_FALLBACK_UNAVAILABLE",
      message: health.detail || "Ollama health check failed.",
    };
  }

  return {
    ok: true,
    fallback: { provider: "ollama", model: local.model },
    selection: {
      model: {
        modelId: local.model,
        maxOutputTokens: base.maxOutputTokens,
        capabilities: ["code", "reasoning", "text", "local"],
      },
      provider: {
        slug: "ollama",
        baseUrl: local.baseUrl,
      },
      timeoutMs: localFallbackTimeoutMs(env),
      maxOutputTokens: base.maxOutputTokens,
      selectionReason: "EXPLICIT_PROVIDER_AND_MODEL",
    },
  };
}

export async function resolvePreferredCodingModel(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PreferredCodingModelResolution | PreferredCodingModelFailure> {
  const base = readProductionCodingModelConfig(env);
  const primaryProvider = (
    env["AI_CODING_PRIMARY_PROVIDER"] ||
    base.provider ||
    DEFAULT_PRIMARY_PROVIDER
  ).trim().toLowerCase();
  const primaryModel = (
    env["AI_CODING_PRIMARY_MODEL"] ||
    base.model ||
    DEFAULT_PRIMARY_MODEL
  ).trim();

  const fallbackEnabled = !envFalse(env["AI_CODING_FALLBACK_ENABLED"]);
  const fallbackProvider = (
    env["AI_CODING_FALLBACK_PROVIDER"] || DEFAULT_FALLBACK_PROVIDER
  ).trim().toLowerCase();
  const fallbackModel = (
    env["AI_CODING_FALLBACK_MODEL"] ||
    env["OLLAMA_MODEL"] ||
    DEFAULT_FALLBACK_MODEL
  ).trim();

  const primary = await resolveProductionCodingModel({
    ...base,
    provider: primaryProvider,
    model: primaryModel,
  });

  if (primary.ok) {
    return {
      ok: true,
      selection: primary.selection,
      route: "PRIMARY",
      primary: { provider: primaryProvider, model: primaryModel },
      fallback: fallbackEnabled
        ? { provider: fallbackProvider, model: fallbackModel }
        : null,
    };
  }

  if (!fallbackEnabled) {
    return {
      ok: false,
      reason: primary.reason,
      message: primary.message,
      primaryFailure: primary,
    };
  }

  const explicitPrimaryConfigured = Boolean(
    env["AI_CODING_PRIMARY_PROVIDER"]?.trim() ||
      env["AI_CODING_PRIMARY_MODEL"]?.trim() ||
      base.provider ||
      base.model,
  );

  const cloudFallback = !explicitPrimaryConfigured
    ? await resolveAlternativeCloudCodingModel({
        excludeProvider: primaryProvider,
        excludeModel: primaryModel,
        config: base,
      })
    : null;

  if (cloudFallback?.ok) {
    return {
      ok: true,
      route: "FALLBACK",
      primary: { provider: primaryProvider, model: primaryModel },
      fallback: {
        provider: String(cloudFallback.selection.provider.slug),
        model: String(cloudFallback.selection.model.modelId),
      },
      primaryFailure: primary,
      selection: cloudFallback.selection,
    };
  }

  const fallbackResolution = await resolveConfiguredCodingFallbackModel(env);
  if (fallbackResolution.ok) {
    return {
      ok: true,
      route: "FALLBACK",
      primary: { provider: primaryProvider, model: primaryModel },
      fallback: fallbackResolution.fallback,
      primaryFailure: primary,
      selection: fallbackResolution.selection,
    };
  }

  const lateCloudFallback = explicitPrimaryConfigured
    ? await resolveAlternativeCloudCodingModel({
        excludeProvider: primaryProvider,
        excludeModel: primaryModel,
        config: base,
      })
    : cloudFallback;

  if (lateCloudFallback?.ok) {
    return {
      ok: true,
      route: "FALLBACK",
      primary: { provider: primaryProvider, model: primaryModel },
      fallback: {
        provider: String(lateCloudFallback.selection.provider.slug),
        model: String(lateCloudFallback.selection.model.modelId),
      },
      primaryFailure: primary,
      selection: lateCloudFallback.selection,
    };
  }

  return {
    ok: false,
    reason: fallbackResolution.reason,
    message:
      "Primary coding model is unavailable and neither cloud nor local fallback could be used.",
    primaryFailure: primary,
    fallbackFailure:
      (lateCloudFallback && !lateCloudFallback.ok
        ? lateCloudFallback.message
        : "cloud fallback unavailable") +
      "; local fallback: " +
      fallbackResolution.message,
  };
}

export function describePreferredCodingModelConfig(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const base = readProductionCodingModelConfig(env);
  return {
    primaryProvider:
      env["AI_CODING_PRIMARY_PROVIDER"] || base.provider || DEFAULT_PRIMARY_PROVIDER,
    primaryModel:
      env["AI_CODING_PRIMARY_MODEL"] || base.model || DEFAULT_PRIMARY_MODEL,
    fallbackEnabled: !envFalse(env["AI_CODING_FALLBACK_ENABLED"]),
    fallbackProvider:
      env["AI_CODING_FALLBACK_PROVIDER"] || DEFAULT_FALLBACK_PROVIDER,
    fallbackModel:
      env["AI_CODING_FALLBACK_MODEL"] ||
      env["OLLAMA_MODEL"] ||
      DEFAULT_FALLBACK_MODEL,
    localFallbackTimeoutMs: localFallbackTimeoutMs(env),
    fallbackPolicy:
      "Primary is preferred; bounded constrained planners may fail over to the configured local fallback, then to another allowed configured cloud coding model when local fallback is unavailable.",
    apiKeysExposed: false,
  };
}
