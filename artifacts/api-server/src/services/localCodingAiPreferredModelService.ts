import {
  readProductionCodingModelConfig,
  resolveAlternativeCloudCodingModel,
  resolveProductionCodingModel,
  type ProductionCodingModelFailure,
  type ProductionCodingModelSelection,
} from "./localCodingAiProductionModelService.js";

const DEFAULT_PRIMARY_PROVIDER = "google";
const DEFAULT_PRIMARY_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_FALLBACK_PROVIDER = "google";
const DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash";
function envTrue(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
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

/**
 * Cloud-only coding fallback. Fallback is opt-in and never selects Ollama.
 * The same active-model, provider-key, health, and allowlist checks used by
 * the primary resolver apply to this selection.
 */
export async function resolveConfiguredCodingFallbackModel(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodingFallbackResolution | CodingFallbackFailure> {
  const base = readProductionCodingModelConfig(env);
  if (!envTrue(env["AI_CODING_FALLBACK_ENABLED"])) {
    return {
      ok: false,
      reason: "FALLBACK_DISABLED",
      message: "Coding fallback is disabled unless explicitly enabled.",
    };
  }

  const fallbackProvider = (
    env["AI_CODING_FALLBACK_PROVIDER"] || DEFAULT_FALLBACK_PROVIDER
  ).trim().toLowerCase();
  const fallbackModel = (
    env["AI_CODING_FALLBACK_MODEL"] || DEFAULT_FALLBACK_MODEL
  ).trim();

  if (fallbackProvider === "ollama") {
    return {
      ok: false,
      reason: "FALLBACK_PROVIDER_UNSUPPORTED",
      message: "Ollama is retired from the coding execution path.",
    };
  }

  const resolved = await resolveProductionCodingModel({
    ...base,
    provider: fallbackProvider,
    model: fallbackModel,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      reason: resolved.reason,
      message: resolved.message,
    };
  }

  return {
    ok: true,
    fallback: { provider: fallbackProvider, model: fallbackModel },
    selection: resolved.selection,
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
    env["AI_AGENT_RUNTIME_GEMINI_MODEL"] ||
    DEFAULT_PRIMARY_MODEL
  ).trim();

  const fallbackEnabled = envTrue(env["AI_CODING_FALLBACK_ENABLED"]);
  const fallbackProvider = (
    env["AI_CODING_FALLBACK_PROVIDER"] || DEFAULT_FALLBACK_PROVIDER
  ).trim().toLowerCase();
  const fallbackModel = (
    env["AI_CODING_FALLBACK_MODEL"] || DEFAULT_FALLBACK_MODEL
  ).trim();

  if (fallbackProvider === "ollama" && fallbackEnabled) {
    return {
      ok: false,
      reason: "FALLBACK_PROVIDER_UNSUPPORTED",
      message: "Ollama is retired from the coding execution path.",
      primaryFailure: {
        ok: false,
        reason: "PROVIDER_NOT_ALLOWED",
        message: "Ollama is not an allowed coding provider.",
      },
    };
  }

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
      "Primary Gemini coding model is unavailable and the configured Gemini fallback could not be used.",
    primaryFailure: primary,
    fallbackFailure:
      (lateCloudFallback && !lateCloudFallback.ok
        ? lateCloudFallback.message
        : "cloud fallback unavailable") +
      "; configured cloud fallback: " +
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
      env["AI_CODING_PRIMARY_MODEL"] ||
      base.model ||
      env["AI_AGENT_RUNTIME_GEMINI_MODEL"] ||
      DEFAULT_PRIMARY_MODEL,
    fallbackEnabled: envTrue(env["AI_CODING_FALLBACK_ENABLED"]),
    fallbackProvider:
      env["AI_CODING_FALLBACK_PROVIDER"] || DEFAULT_FALLBACK_PROVIDER,
    fallbackModel:
      env["AI_CODING_FALLBACK_MODEL"] || DEFAULT_FALLBACK_MODEL,
    fallbackPolicy:
      "Gemini is primary. Cloud fallback is opt-in, restricted to the configured Gemini provider allowlist, and never uses Ollama or OpenAI.",
    apiKeysExposed: false,
  };
}
