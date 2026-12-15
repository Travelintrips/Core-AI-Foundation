import { renderAiCoreBlockerSop } from "../services/aiCoreOperationalSop.js";
import { readHandshakeSopSettings } from "../services/handshakeSopSettingsService.js";
import {
} from "../services/aiCoreCodingPolicyGuardService.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { parseBoundB00103Job, b00103StableEventId } from "../services/b00103BoundDevJob.js";
import { Router, type Response } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  aiCodingRunsTable,
  aiCodingTasksTable,
  db,
  isTransientDatabaseConnectionError,
  withTransientDatabaseRetry,
} from "@workspace/db";
import { startCodingOrchestration } from "../services/codingOrchestratorService.js";
import { mirrorAiTaskLedgerJob, notifyAiTaskLedgerSourceState } from "../services/aiTaskLedgerBridgeService.js";
import { logger } from "../lib/logger.js";
import {
  createConstrainedCodingProviderAdapter,
} from "../services/localCodingAiExecutionGateService.js";
import {
  createConstrainedModelInvocationAdapter,
  type ConstrainedModelProvider,
} from "../services/localCodingAiModelAdapterService.js";
import {
  describePreferredCodingModelConfig,
  resolveConfiguredCodingFallbackModel,
} from "../services/localCodingAiPreferredModelService.js";
import {
  readProductionCodingModelConfig,
  resolveAlternativeCloudCodingModels,
  resolveProductionCodingModel,
  type ProductionCodingModelSelection,
} from "../services/localCodingAiProductionModelService.js";
import { createScheduledOllamaProviderAdapter } from "../services/localCodingOllamaWorkerProviderService.js";
import {
  disableAutonomousCodingTask,
  enableAutonomousCodingTask,
  getAutonomousCodingTaskStatus,
  getAutonomousRuntimeStatus,
} from "../services/localCodingAutonomousRepairService.js";
import {
  classifyAiCoreWorkload,
  describeAiCoreWorkloadRouting,
  selectCloudModelForWorkload,
  type AiCoreWorkload,
  type AiCoreWorkloadRoute,
} from "../services/aiCoreWorkloadRouterService.js";
import {
  classifyAiCoreChatDispatch,
  DEFAULT_AI_CORE_CHAT_MODE,
  parseDirectOpenClawPcCommand,
  parseOpenClawPcCodingRequest,
  parseDevInternalStatusProbe,
  hasExplicitSourceChange,
  isExplicitCodingOrchestratorRequest,
  detectRemoteWorkerPreset,
  isAiCoreCapabilityQuery,
  type RemoteWorkerPreset,
} from "../services/aiCoreChatIntentService.js";
import {
  readAiCoreChatTextCostPolicy,
  describeAiCoreChatTextCostPolicy,
} from "../services/aiCoreChatTextCostPolicy.js";
import {
  getAiCoreDataToolReadiness,
  tryRunAiCoreDataTool,
} from "../services/aiCoreDataToolService.js";
import {
  detectAiCoreInfrastructureOperation,
  executeAiCoreInfrastructureOperation,
} from "../services/aiCoreInfrastructureControlService.js";
import {
  detectAiCoreGitHubOperation,
  executeAiCoreGitHubOperation,
} from "../services/aiCoreGitHubControlService.js";
import {
  parseAiCoreTrustedExecutionHandoff,
  stripAiCoreTrustedExecutionHandoff,
} from "../services/aiCoreTrustedHandoffService.js";
import {
  getAiCoreCapabilityRegistrySnapshot,
  renderAiCoreCapabilityRegistry,
} from "../services/aiCoreCapabilityRegistryService.js";
import {
  dispatchExternalAgentWork,
  ExternalAgentDispatchError,
  getExternalAgentWorkState,
  N8N_AGENT_CLIENT_ID,
  OPENCLAW_AGENT_CLIENT_ID,
  OPENHANDS_AGENT_CLIENT_ID,
} from "../services/externalAgentDispatchService.js";
import {
  dispatchDirectChatGptAccountWork,
  isDirectChatGptAccountReset,
  parseDirectChatGptAccountRequest,
  parseDirectChatGptAccountTarget,
  resolveDirectChatGptAccountTargetFromContext,
} from "../services/directChatGptAccountRouterService.js";
import {
  buildAdminDbUnresolvedAnswer,
  executeAdminMutationSql,
  executeAdminMcpEventStatusQuery,
  executeAdminNaturalTextLookup,
  executeAdminReadOnlySql,
  executeAiCoreAuditHistoryQuery,
  executeAdminSemanticQuery,
  executeAdminWorkerStatusQuery,
  executeAdminCodingTaskStatusQuery,
  extractAdminDbSemanticIntent,
  extractExplicitAdminMutationSql,
  extractExplicitReadOnlySql,
  formatAdminDbSchemaCatalog,
  inspectAdminDbSchemaCatalog,
  isAdminMcpEventStatusQuery,
  isAdminWorkerStatusQuery,
  isAdminCodingTaskStatusQuery,
  isAiCoreAuditHistoryQuery,
  sanitizeAdminDbError,
  renderAdminDbMutationResult,
  renderAdminDbQueryResult,
  renderAdminSemanticQueryResult,
  shouldAttemptAdminDbQuery,
  type AdminDbConversationMessage,
  type AdminDbDiscovery,
} from "../services/aiCoreAdminDbQueryService.js";
import { streamCloudChatNoFallback } from "../services/aiChatStreamingService.js";
import { getProviderApiKey } from "../services/aiSecretService.js";
import { deactivateRegisteredModel } from "../services/aiModelService.js";
import { runRemoteTrustedPowerShellTask } from "../services/remoteTrustedPowerShellTaskService.js";
import { waitForCodingWhatsappDelivery } from "../services/codingWhatsappNotificationService.js";
import { resolveAiCoreInternalBaseUrl } from "../services/aiCoreWhatsappChatService.js";
import {
  listAiCoreChatInboxMessages,
  markAiCoreChatInboxRead,
} from "../services/aiCoreChatInboxService.js";
import { InboxReadRequest } from "../services/aiCoreInboxReadSelection.js";
import {
  appendLearningsToMessage,
  promoteExplicitChatLearning,
  promoteOpenAiTeacherExample,
  recordChatLearningEvent,
  listAiCoreChatActivity,
  retrieveChatLearnings,
  retrieveOpenAiTeacherAnswer,
  retrieveRecentChatContext,
  type ChatLearningScope,
} from "../services/aiCoreChatLearningService.js";
import {
  buildConversationPrompt,
  contextualizeConversationCommand,
  parseConversationCommand,
  redactConversationText,
  sanitizeConversationContext,
  type ConversationSource,
} from "../services/aiCoreConversationService.js";
import { getGcpWorkspaceCostUsage } from "../services/gcpWorkspaceBillingService.js";
import {
  executeDirectConversationEvent,
  parseDirectConversationEventRequest,
} from "../services/aiCoreConversationEventControlService.js";
import { bindAiCoreTaskLifecycleReporting } from "../services/aiCoreTaskLifecycleBindingService.js";
import { reportCodingTaskTerminalTransition } from "../services/codingTaskTerminalReportingService.js";
import { releaseCodingFileReservations } from "../services/codingConflictRegistryService.js";
import { codingTaskPresentationStatus } from "../services/codingTaskPresentationService.js";
import {
  createAiCoreRealtimeSession,
  DEFAULT_AI_CORE_REALTIME_MODEL,
  DEFAULT_AI_CORE_REALTIME_VOICE,
  isAiCoreRealtimeVoiceConfigured,
} from "../services/aiCoreRealtimeVoiceService.js";
import {
  generateAndPersistImageViaRouter,
  isImageRouterConfigured,
} from "../services/imageRouterService.js";
import {
  parseChatGptWakeCommand,
  type ChatGptWakeCommand,
} from "../services/aiCoreChatGptWakeCommandService.js";
import {
  queueDevBrowserWake,
  resolveVerifiedDevWakeTarget,
} from "../services/devChatGptWakeService.js";

const router = Router();
const AI_CORE_VOICE_ENABLED = process.env["AI_CORE_VOICE_ENABLED"] !== "false";

const VOICE_WAKE_WORD = /^(?:hi|hai|hey)(?:\s|[,!.:;-]|$)/i;
const VOICE_TERM_NORMALIZATIONS: Array<[RegExp, string]> = [
  [/\bde[\s-]?ploy(?:ment)?\b/gi, "deployment"],
  [/\bdi[\s-]?ploy(?:ment)?\b/gi, "deployment"],
  [/\bdeplo+y\b/gi, "deploy"],
  [/\ber+or\b/gi, "error"],
  [/\bwa\s+gate\s*way\b/gi, "WA Gateway"],
  [/\bwhats?\s*app\s+gate\s*way\b/gi, "WA Gateway"],
  [/\bbiz\s*portal\b/gi, "BizPortal"],
  [/\bai\s*core\b/gi, "AI Core"],
  [/\bwork[\s-]?er\b/gi, "worker"],
  [/\bp[\s.-]*r\b/gi, "PR"],
  [/\bc[\s.-]*i\b/gi, "CI"],
];

function normalizeVoiceAgentCommand(message: string): { command: string; wakeWordMatched: boolean } {
  const trimmed = message.trim();
  if (!VOICE_WAKE_WORD.test(trimmed)) return { command: trimmed, wakeWordMatched: false };

  let command = trimmed.replace(VOICE_WAKE_WORD, "").trim();
  for (const [pattern, replacement] of VOICE_TERM_NORMALIZATIONS) {
    command = command.replace(pattern, replacement);
  }
  command = command.replace(/\s{2,}/g, " ").trim();
  return { command, wakeWordMatched: true };
}

const ChatRequest = z.object({
  submissionId: z.string().uuid().optional(),
  message: z.string().trim().min(1).max(50_000),
  mode: z.enum(["auto", "ask", "agent"]).default(DEFAULT_AI_CORE_CHAT_MODE),
  modelPolicy: z.enum(["economy", "smart", "auto", "cloud"]).default("smart"),
  projectName: z.string().trim().min(1).max(200).optional(),
  repository: z.string().trim().min(1).max(500).optional(),
  branch: z.string().trim().min(1).max(200).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  conversationId: z.string().trim().min(1).max(200).optional(),
  source: z.enum(["text", "voice", "whatsapp_voice"]).default("text"),
  image: z.object({
    mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
    base64: z.string().min(1).max(7_000_000),
  }).strict().optional(),
  context: z.array(
    z.object({
      role: z.enum(["user", "assistant"]),
      text: z.string().trim().min(1).max(5_000),
    }).strict(),
  ).max(12).optional(),
}).strict();

const VoiceCloneEnrollRequest = z.object({
  name: z.string().trim().min(1).max(120).default("AI Core - Suara Saya"),
  mimeType: z.string().trim().regex(/^audio\/[a-z0-9.+-]+$/i),
  audioBase64: z.string().min(1).max(8_500_000),
  consent: z.literal(true),
}).strict();

const VoiceCloneSpeakRequest = z.object({
  voiceId: z.string().trim().min(4).max(200),
  text: z.string().trim().min(1).max(1_200),
}).strict();

const VoiceLibrarySpeakRequest = z.object({
  text: z.string().trim().min(1).max(1_200),
}).strict();

const TaskId = z.string().uuid();

type ChatPolicy = z.infer<typeof ChatRequest>["modelPolicy"];

function isDirectImageGenerationRequest(message: string): boolean {
  const text = message.trim();
  if (!text) return false;
  return [
    /\b(?:buat(?:kan)?|bikin(?:kan)?|generate|render|ciptakan|create|draw|design)\b[\s\S]{0,100}\b(?:gambar|image|foto|photo|poster|ilustrasi|illustration|visual|artwork)\b/i,
    /\b(?:gambar|image|foto|photo|poster|ilustrasi|illustration|visual|artwork)\b[\s\S]{0,80}\b(?:buat(?:kan)?|bikin(?:kan)?|generate|render|create|draw)\b/i,
  ].some((pattern) => pattern.test(text));
}

async function runDirectImageGeneration(message: string): Promise<Record<string, unknown>> {
  const generated = await generateAndPersistImageViaRouter({
    prompt: message,
    width: 1024,
    height: 1024,
    steps: 20,
    cfg: 7,
    filenamePrefix: "ai-core-chat",
  });
  return {
    kind: "answer",
    reply: "Gambar selesai dibuat.",
    route: "GCP_IMAGE_ROUTER",
    provider: generated.provider,
    model: generated.model,
    workload: "IMAGE_GENERATION",
    costClass: "LOCAL_GPU",
    usage: null,
    estimatedCostUsd: 0,
    imageUrl: generated.imageUrl,
    promptId: generated.promptId,
    latencyMs: generated.latencyMs,
  };
}

const ASK_SYSTEM_PROMPT = [
  "You are AI Core Chat, the internal assistant for the AI Core control plane.",
  "Answer the user's question directly and concisely.",
  "This is the non-mutating answer path for the current response: do not claim that this path itself executed code, shell commands, deployments, merges, database changes, or external actions.",
  "AI Core Chat as a whole can execute read-only checks through trusted workers and can route coding work into the Coding Orchestrator/control plane automatically. When asked about capabilities, describe the overall AI Core Chat system, not only this answer path.",
  "Mutating requests are routed by AI Core to the control plane before this prompt is used; critical production actions must still stop at explicit approval gates.",
  "Never reveal or request secret values, API keys, passwords, tokens, or private credentials.",
  "Prefer Indonesian when the user writes Indonesian; otherwise follow the user's language.",
].join(" ");

const ADMIN_DB_PLANNER_SYSTEM_PROMPT = [
  "You are the PostgreSQL query planner for AI Core Chat's authenticated admin-only read path.",
  "Your job is to decide whether the user's request should read the database and, if so, produce exactly one safe read-only PostgreSQL query.",
  "Return exactly one JSON object and no markdown: {\"shouldQuery\":true|false,\"sql\":\"SELECT ...\"|null,\"databaseId\":\"primary or listed connection id\",\"reason\":\"short reason\"}.",
  "Only SELECT or WITH queries are allowed. Never emit INSERT, UPDATE, DELETE, MERGE, CREATE, ALTER, DROP, TRUNCATE, GRANT, REVOKE, COPY, CALL, DO, locking clauses, or functions that read server files or perform network access.",
  "Use only tables and columns listed in the supplied schema catalog. Return the databaseId listed with the chosen tables. A query must use tables from exactly one database connection.",
  "For fuzzy human names, company names, emails, phone numbers, codes, or labels, prefer ILIKE with surrounding percent wildcards unless the user explicitly asks for exact matching.",
  "Use explicit JOIN conditions. Never invent columns.",
  "Prefer LIMIT 100 for row listings. Aggregate/count queries may omit LIMIT.",
  "If the request is conceptual rather than asking for stored data, return shouldQuery=false.",
].join(" ");

const AdminDbPlan = z.object({
  shouldQuery: z.boolean(),
  databaseId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
  sql: z.string().trim().min(1).nullable(),
  reason: z.string().trim().max(500).optional(),
});

function createTaskNumber(): string {
  return `CWS-${randomUUID().slice(0, 8).toUpperCase()}`;
}

function isLocalProvider(provider: string): boolean {
  return ["ollama", "zerollm"].includes(provider.trim().toLowerCase());
}

type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

function numericCost(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseFloat(value)
        : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function estimateSelectionCostUsd(
  selection: ProductionCodingModelSelection,
  usage: TokenUsage | null,
): number | null {
  if (!usage) return null;

  const provider = String(selection.provider.slug).trim().toLowerCase();
  if (["ollama", "zerollm"].includes(provider)) return 0;

  const pricedModel = selection.model as typeof selection.model & {
    costPerInputToken?: unknown;
    costPerOutputToken?: unknown;
  };
  const inputUnit = numericCost(pricedModel.costPerInputToken);
  const outputUnit = numericCost(pricedModel.costPerOutputToken);
  if (inputUnit == null || outputUnit == null) return null;

  const estimated =
    usage.inputTokens * inputUnit + usage.outputTokens * outputUnit;
  return Number.isFinite(estimated)
    ? Number(estimated.toFixed(8))
    : null;
}

function safeProviderFailure(error: unknown): string {
  if (isTransientDatabaseConnectionError(error)) {
    return "Database AI Core sementara sibuk atau tidak tersedia. Silakan ulangi permintaan sebentar lagi.";
  }

  const message = error instanceof Error ? error.message : String(error);
  const normalized = message
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (/^failed query:/i.test(normalized) || /from ["']?ai_platform["']?/i.test(normalized)) {
    return "Database AI Core gagal memproses permintaan. Detail query disembunyikan dari tampilan chat.";
  }

  return normalized.slice(0, 500);
}

type ChatImageAttachment = NonNullable<z.infer<typeof ChatRequest>["image"]>;

function extractOpenAiResponseText(payload: Record<string, unknown>): string {
  if (typeof payload["output_text"] === "string" && payload["output_text"].trim()) {
    return payload["output_text"].trim();
  }
  const output = Array.isArray(payload["output"]) ? payload["output"] : [];
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const content = Array.isArray((item as Record<string, unknown>)["content"])
      ? ((item as Record<string, unknown>)["content"] as unknown[])
      : [];
    for (const part of content) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      const record = part as Record<string, unknown>;
      if (record["type"] === "output_text" && typeof record["text"] === "string") {
        parts.push(record["text"]);
      }
    }
  }
  return parts.join("\n").trim();
}

async function analyzeChatImage(
  image: ChatImageAttachment,
  userMessage: string,
): Promise<{ description: string; provider: string; model: string }> {
  const apiKey = getProviderApiKey("openai");
  if (!apiKey) {
    throw new Error(
      "Vision AI Core belum dikonfigurasi: OPENAI_API_KEY tidak tersedia. Gambar tidak disimpan.",
    );
  }

  const model = process.env["AI_CORE_VISION_MODEL"]?.trim() || "gpt-6-luna";
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_output_tokens: 1_200,
      input: [{
        role: "user",
        content: [
          {
            type: "input_text",
            text:
              "Analisis gambar ini secara faktual untuk membantu AI Core memahami permintaan pengguna. " +
              "Gunakan Bahasa Indonesia. Sebutkan teks/error/UI yang terlihat dan konteks penting. " +
              "Jangan mengklaim melakukan tindakan. Permintaan pengguna: " +
              userMessage.slice(0, 4_000),
          },
          {
            type: "input_image",
            image_url: `data:${image.mimeType};base64,${image.base64}`,
            detail: "auto",
          },
        ],
      }],
    }),
  });

  if (!response.ok) {
    const detail = safeProviderFailure(await response.text().catch(() => ""));
    throw new Error(
      `Vision provider gagal (HTTP ${response.status})${detail ? ": " + detail : "."}`,
    );
  }

  const payload = await response.json() as Record<string, unknown>;
  const description = extractOpenAiResponseText(payload);
  if (!description) {
    throw new Error("Vision provider tidak mengembalikan deskripsi gambar.");
  }
  return { description, provider: "openai", model };
}

function withImageContext(message: string, imageDescription: string): string {
  return [
    message,
    "",
    "[Konteks gambar yang diunggah pengguna]",
    imageDescription,
    "[Akhir konteks gambar]",
  ].join("\n");
}

function decodeBase64Audio(value: string): Buffer {
  const buffer = Buffer.from(value, "base64");
  if (!buffer.length) throw new Error("Sampel suara kosong.");
  if (buffer.length > 6 * 1024 * 1024) {
    throw new Error("Sampel suara maksimal 6 MB.");
  }
  return buffer;
}


function isExplicitRetiredModelFailure(
  providerSlug: string,
  error: unknown,
): boolean {
  const provider = providerSlug.trim().toLowerCase();
  if (!["google", "gemini", "google-gemini"].includes(provider)) return false;

  const detail = safeProviderFailure(error).toLowerCase();
  const explicitRetirement =
    detail.includes("no longer available") ||
    detail.includes("model is no longer available") ||
    detail.includes("model has been retired") ||
    detail.includes("model was retired");
  const explicitModelNotFound =
    detail.includes("http 404") &&
    (detail.includes('"status":"not_found"') ||
      detail.includes("status: not_found") ||
      detail.includes("model") && detail.includes("not found"));

  return explicitRetirement || explicitModelNotFound;
}

async function quarantineRetiredCloudModel(
  selection: ProductionCodingModelSelection,
  error: unknown,
): Promise<boolean> {
  const provider = String(selection.provider.slug).trim().toLowerCase();
  const model = String(selection.model.modelId).trim();
  if (!isExplicitRetiredModelFailure(provider, error)) return false;

  await deactivateRegisteredModel(provider, model).catch(() => false);
  return true;
}

function unavailableAskReply(
  reply: string,
  warning: string,
  metadata: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "answer",
    route: "NO_LLM",
    provider: null,
    model: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    estimatedCostUsd: 0,
    ...metadata,
    reply,
    warning,
  };
}

function buildChatProvider(
  selection: ProductionCodingModelSelection,
  requestId: string,
): ConstrainedModelProvider {
  const providerSlug = String(selection.provider.slug).trim().toLowerCase();
  const modelId = String(selection.model.modelId).trim();
  const baseUrl =
    typeof selection.provider.baseUrl === "string" && selection.provider.baseUrl.trim()
      ? selection.provider.baseUrl.trim()
      : null;

  if (providerSlug === "ollama" && !baseUrl) {
    return createScheduledOllamaProviderAdapter({
      modelId,
      queuePriority: 95,
    });
  }

  return createConstrainedCodingProviderAdapter({
    providerSlug,
    modelId,
    ...(baseUrl ? { baseUrl } : {}),
    observability: {
      conversationId: requestId,
      agentName: "AI Core Chat",
      providerName: providerSlug,
      modelName: modelId,
      requestType: "chat",
      createdBy: "ai-core-chat",
    },
  });
}

async function invokeChatModel(
  selection: ProductionCodingModelSelection,
  message: string,
  systemPrompt = ASK_SYSTEM_PROMPT,
): Promise<{
  reply: string;
  provider: string;
  model: string;
  usage: TokenUsage;
  latencyMs: number;
  estimatedCostUsd: number | null;
}> {
  const requestId = randomUUID();
  const provider = String(selection.provider.slug).trim().toLowerCase();
  const model = String(selection.model.modelId).trim();
  const localProvider = isLocalProvider(provider);
  const textCostPolicy = readAiCoreChatTextCostPolicy();
  if (!localProvider && textCostPolicy.cloudTextBlocked) {
    throw new Error(textCostPolicy.reason);
  }
  const adapter = createConstrainedModelInvocationAdapter(
    buildChatProvider(selection, requestId),
  );
  // Interactive local chat must fail closed before the production reverse proxy
  // reaches its ~55s upstream timeout. The remote worker is pre-warmed before
  // it registers capacity, so a healthy Economy request should complete well
  // inside this 45s application deadline. Coding/planner calls use their own
  // invocation paths.
  // Economy chat must stay comfortably inside the production HTTP deadline.
  // A 512-token local cap let short deterministic prompts spend ~50s decoding
  // before the remote worker ceiling fired. Keep interactive local replies
  // intentionally small; coding/planner invocations use separate paths and
  // retain their larger output budgets.
  const chatMaxOutputTokens = localProvider
    ? Math.min(160, selection.maxOutputTokens || 160)
    : Math.min(4_096, selection.maxOutputTokens || 1_600);
  const chatTimeoutMs = localProvider
    ? Math.min(45_000, selection.timeoutMs + 10_000)
    : selection.timeoutMs;

  const response = await adapter.invoke({
    requestId,
    target: { provider, model },
    input: JSON.stringify({
      version: 1,
      system: systemPrompt,
      user: message,
    }),
    responseFormat: { type: "text" },
    maxOutputTokens: chatMaxOutputTokens,
    timeoutMs: chatTimeoutMs,
  });

  if (response.output.type !== "text") {
    throw new Error("AI Core Chat model returned a non-text response.");
  }

  return {
    reply: response.output.text,
    provider,
    model,
    usage: response.metadata.usage,
    latencyMs: response.metadata.latencyMs,
    estimatedCostUsd: estimateSelectionCostUsd(
      selection,
      response.metadata.usage,
    ),
  };
}

async function resolveCloudFallbackSelections(
  primary: ProductionCodingModelSelection,
): Promise<ProductionCodingModelSelection[]> {
  if (readAiCoreChatTextCostPolicy().cloudTextBlocked) return [];
  const alternatives = await resolveAlternativeCloudCodingModels({
    excludeTargets: [{
      provider: String(primary.provider.slug),
      model: String(primary.model.modelId),
    }],
    limit: 5,
  });
  if (!alternatives.ok) return [];

  const primaryProvider = String(primary.provider.slug).trim().toLowerCase();
  return [...alternatives.selections].sort((left, right) => {
    const leftProvider = String(left.provider.slug).trim().toLowerCase();
    const rightProvider = String(right.provider.slug).trim().toLowerCase();
    const leftSame = leftProvider === primaryProvider ? 0 : 1;
    const rightSame = rightProvider === primaryProvider ? 0 : 1;
    if (leftSame !== rightSame) return leftSame - rightSame;

    if (primaryProvider === "google" || primaryProvider === "gemini" || primaryProvider === "google-gemini") {
      const leftGemini25 = String(left.model.modelId) === "gemini-2.5-pro" ? 0 : 1;
      const rightGemini25 = String(right.model.modelId) === "gemini-2.5-pro" ? 0 : 1;
      if (leftGemini25 !== rightGemini25) return leftGemini25 - rightGemini25;
    }
    return 0;
  });
}

async function invokeCloudFallbackChain(
  primary: ProductionCodingModelSelection,
  message: string,
  systemPrompt = ASK_SYSTEM_PROMPT,
): Promise<
  | { ok: true; result: Awaited<ReturnType<typeof invokeChatModel>>; selection: ProductionCodingModelSelection }
  | { ok: false; errors: string[] }
> {
  const selections = await resolveCloudFallbackSelections(primary);
  const errors: string[] = [];
  for (const selection of selections) {
    try {
      const result = await invokeChatModel(selection, message, systemPrompt);
      return { ok: true, result, selection };
    } catch (error) {
      await quarantineRetiredCloudModel(selection, error);
      errors.push(
        String(selection.provider.slug) + "/" + String(selection.model.modelId) + ": " +
        (safeProviderFailure(error) || "provider failed"),
      );
    }
  }
  return { ok: false, errors };
}

async function resolveLocalSelection(): Promise<
  | { ok: true; selection: ProductionCodingModelSelection }
  | { ok: false; message: string }
> {
  const local = await resolveConfiguredCodingFallbackModel();
  if (!local.ok) return { ok: false, message: local.message };
  return { ok: true, selection: local.selection };
}

function chatWorkloadOutputCap(
  workload: AiCoreWorkload,
  configuredMax: number,
): number {
  const workloadOutputCap =
    workload === "CHAT"
      ? 900
      : workload === "REVIEW"
        ? 1_400
        : workload === "REASONING"
          ? 2_400
          : configuredMax;
  return Math.min(configuredMax, workloadOutputCap);
}

function configuredChatPrimaryProvider(): string {
  return (process.env["AI_CORE_CHAT_PRIMARY_PROVIDER"]?.trim() || "openai")
    .toLowerCase();
}

function configuredChatPrimaryModel(): string | null {
  const model = process.env["AI_CORE_CHAT_PRIMARY_MODEL"]?.trim();
  return model || null;
}

function configuredCloudSelectionFallback(
  workload: AiCoreWorkload,
): ProductionCodingModelSelection | null {
  const base = readProductionCodingModelConfig();
  const provider = configuredChatPrimaryProvider();
  const model = (
    configuredChatPrimaryModel() ||
    process.env["AI_CODING_PRIMARY_MODEL"]?.trim() ||
    (base.provider === provider ? base.model : undefined) ||
    "gpt-5.6-sol"
  ).trim();

  if (isLocalProvider(provider) || !getProviderApiKey(provider)) return null;
  if (!base.providerAllowlist.map((value) => value.trim().toLowerCase()).includes(provider)) {
    return null;
  }
  if (base.modelAllowlist.length > 0 && !base.modelAllowlist.includes(model)) {
    return null;
  }

  const maxOutputTokens = chatWorkloadOutputCap(workload, base.maxOutputTokens);

  return {
    model: {
      modelId: model,
      maxOutputTokens,
      capabilities: ["text"],
    },
    provider: { slug: provider },
    timeoutMs: base.timeoutMs,
    maxOutputTokens,
    selectionReason: "EXPLICIT_PROVIDER_AND_MODEL",
  };
}

function isDevInternalOnly(): boolean {
  return process.env["NODE_ENV"] !== "production" &&
    process.env["AI_CORE_DEV_EXECUTION_MODE"] === "internal-only";
}

async function resolveCloudSelection(workload: AiCoreWorkload): Promise<
  | { ok: true; selection: ProductionCodingModelSelection }
  | { ok: false; message: string }
> {
  const textCostPolicy = readAiCoreChatTextCostPolicy();
  if (textCostPolicy.cloudTextBlocked) {
    return { ok: false, message: textCostPolicy.reason };
  }
  const base = readProductionCodingModelConfig();
  const primaryProvider = configuredChatPrimaryProvider();
  const primaryModel = configuredChatPrimaryModel();
  let modelRegistryTransientFailure = false;
  let primaryFailure = "";

  if (!isLocalProvider(primaryProvider) && getProviderApiKey(primaryProvider)) {
    try {
      const resolvedPrimary = await resolveProductionCodingModel({
        ...base,
        provider: primaryProvider,
        model: primaryModel ?? undefined,
      });
      if (resolvedPrimary.ok) {
        const maxOutputTokens = chatWorkloadOutputCap(
          workload,
          resolvedPrimary.selection.maxOutputTokens,
        );
        return {
          ok: true,
          selection: {
            ...resolvedPrimary.selection,
            maxOutputTokens,
            model: {
              ...resolvedPrimary.selection.model,
              maxOutputTokens,
            },
          },
        };
      }
      primaryFailure = resolvedPrimary.message;
    } catch (error) {
      modelRegistryTransientFailure = isTransientDatabaseConnectionError(error);
      primaryFailure = safeProviderFailure(error);
    }
  } else {
    primaryFailure = isLocalProvider(primaryProvider)
      ? "AI Core Chat primary provider must be a cloud provider."
      : `AI Core Chat primary provider ${primaryProvider} is not configured with an API key.`;
  }

  const workloadModel = await selectCloudModelForWorkload(workload).catch((error: unknown) => {
    modelRegistryTransientFailure =
      modelRegistryTransientFailure || isTransientDatabaseConnectionError(error);
    return null;
  });
  if (workloadModel) {
    return {
      ok: true,
      selection: {
        model: workloadModel.model,
        provider: workloadModel.provider,
        timeoutMs: base.timeoutMs,
        maxOutputTokens: workloadModel.maxOutputTokens,
        selectionReason: "AUTO_CODING_CAPABILITY",
      },
    };
  }

  try {
    const fallback = configuredCloudSelectionFallback(workload);
    if (fallback) {
      if (modelRegistryTransientFailure) {
        logger.warn(
          { workload, provider: fallback.provider.slug, model: fallback.model.modelId },
          "[ai-core-chat] model registry unavailable; using configured chat-primary fallback",
        );
      }
      return { ok: true, selection: fallback };
    }
  } catch (error) {
    primaryFailure = [primaryFailure, safeProviderFailure(error)].filter(Boolean).join(" | ");
  }

  return {
    ok: false,
    message:
      primaryFailure ||
      "No configured AI Core Chat cloud model is available.",
  };
}

function parseAdminDbPlan(raw: string): z.infer<typeof AdminDbPlan> {
  const cleaned = raw
    .trim()
    .replace(/^\`\`\`(?:json)?\s*/i, "")
    .replace(/\`\`\`\s*$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("Database planner did not return JSON.");
  }
  return AdminDbPlan.parse(JSON.parse(cleaned.slice(start, end + 1)));
}

async function tryRunAdminDbQuery(
  message: string,
  policy: ChatPolicy,
  context: AdminDbConversationMessage[] = [],
): Promise<Record<string, unknown> | null> {
  if (isAdminCodingTaskStatusQuery(message)) {
    const taskStatus = await executeAdminCodingTaskStatusQuery();
    return {
      kind: "answer",
      route: "ADMIN_DB_QUERY",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply: renderAdminDbQueryResult(taskStatus),
      databaseQuery: {
        sql: taskStatus.sql,
        rowCount: taskStatus.rowCount,
        truncated: taskStatus.truncated,
        elapsedMs: taskStatus.elapsedMs,
        sourceDatabaseId: taskStatus.sourceDatabaseId,
        reason: "Deterministic coding task lifecycle audit query.",
        access: "ADMIN_READ_ONLY",
      },
      data: taskStatus.rows,
    };
  }

  if (isAdminWorkerStatusQuery(message)) {
    const workerStatus = await executeAdminWorkerStatusQuery();
    return {
      kind: "answer",
      route: "ADMIN_DB_QUERY",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply: renderAdminDbQueryResult(workerStatus),
      databaseQuery: {
        sql: workerStatus.sql,
        rowCount: workerStatus.rowCount,
        truncated: workerStatus.truncated,
        elapsedMs: workerStatus.elapsedMs,
        sourceDatabaseId: workerStatus.sourceDatabaseId,
        reason: "Deterministic AI worker runtime inventory query.",
        access: "ADMIN_READ_ONLY",
      },
      data: workerStatus.rows,
    };
  }

  if (isAdminMcpEventStatusQuery(message)) {
    const eventStatus = await executeAdminMcpEventStatusQuery();
    return {
      kind: "answer",
      route: "ADMIN_DB_QUERY",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply:
        "Native AI Core event ai_core.task.terminal tersedia. Status subscription/delivery saat ini:\n\n" +
        renderAdminDbQueryResult(eventStatus),
      databaseQuery: {
        sql: eventStatus.sql,
        rowCount: eventStatus.rowCount,
        truncated: eventStatus.truncated,
        elapsedMs: eventStatus.elapsedMs,
        sourceDatabaseId: eventStatus.sourceDatabaseId,
        reason: "Deterministic MCP lifecycle event subscription/delivery status query.",
        access: "ADMIN_READ_ONLY",
      },
      data: eventStatus.rows,
    };
  }

  const semanticQuery = await executeAdminSemanticQuery(message, context);
  if (semanticQuery) {
    return {
      kind: "answer",
      route: "ADMIN_DB_QUERY",
      provider: null,
      model: null,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply: renderAdminSemanticQueryResult(semanticQuery),
      databaseQuery: {
        sql: semanticQuery.sql,
        rowCount: semanticQuery.rowCount,
        truncated: semanticQuery.truncated,
        elapsedMs: semanticQuery.elapsedMs,
        reason:
          "Schema-aware semantic aggregate over dynamically discovered application tables.",
        access: "ADMIN_READ_ONLY",
        confidence: semanticQuery.confidence,
        sourceTable: semanticQuery.sourceTable,
        sourceDatabaseId: semanticQuery.sourceDatabaseId,
        discovery: semanticQuery.discovery,
        valueColumn: semanticQuery.valueColumn,
        timeColumn: semanticQuery.timeColumn,
        statusFilterApplied: semanticQuery.statusFilterApplied,
        inheritedFromContext: semanticQuery.intent.inheritedFromContext,
      },
      data: semanticQuery.rows,
    };
  }

  if (!shouldAttemptAdminDbQuery(message) && !extractAdminDbSemanticIntent(message, context)) return null;

  const deterministicLookup = await executeAdminNaturalTextLookup(message);
  if (deterministicLookup) {
    return {
      kind: "answer",
      route: "ADMIN_DB_QUERY",
      provider: null,
      model: null,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply: renderAdminDbQueryResult(deterministicLookup),
      databaseQuery: {
        sql: deterministicLookup.sql,
        rowCount: deterministicLookup.rowCount,
        truncated: deterministicLookup.truncated,
        elapsedMs: deterministicLookup.elapsedMs,
        reason: "Deterministic dynamic text lookup over discovered application tables.",
        access: "ADMIN_READ_ONLY",
      },
      data: deterministicLookup.rows,
    };
  }

  const explicitSql = extractExplicitReadOnlySql(message);
  let plannedSql = explicitSql;
  let databaseId = "primary";
  let discovery: AdminDbDiscovery = { databases: [], tableCount: 0 };
  let plannerProvider: string | null = null;
  let plannerModel: string | null = null;
  let plannerUsage: TokenUsage | null = null;
  let plannerReason = explicitSql
    ? "Explicit admin SELECT/WITH query."
    : "Natural-language admin database lookup.";

  if (!plannedSql) {
    const inspected = await inspectAdminDbSchemaCatalog(message);
    const schemaCatalog = inspected.tables;
    discovery = inspected.discovery;
    const databaseIds = new Set(schemaCatalog.map((table) => table.databaseId ?? "primary"));
    const selectedDatabase = (id?: string): string => {
      if (id && databaseIds.has(id)) return id;
      if (!id && databaseIds.size === 1) return [...databaseIds][0]!;
      throw new Error("Database planner belum memilih satu koneksi terdaftar yang sesuai dengan metadata.");
    };
    const schemaText = formatAdminDbSchemaCatalog(schemaCatalog);
    const recentContext = context
      .slice(-8)
      .map((item) => item.role.toUpperCase() + ": " + item.text)
      .join("\n");
    const plannerMessage = [
      ...(recentContext
        ? ["RECENT CONVERSATION:", recentContext, ""]
        : []),
      "USER REQUEST:",
      message,
      "",
      "AVAILABLE DATABASE SCHEMA:",
      schemaText,
    ].join("\n");

    const useLocalOnly = policy === "economy";
    const cloud = useLocalOnly
      ? { ok: false as const, message: "Economy policy uses local planner." }
      : await resolveCloudSelection("REASONING");

    if (cloud.ok) {
      try {
        const planned = await invokeChatModel(
          cloud.selection,
          plannerMessage,
          ADMIN_DB_PLANNER_SYSTEM_PROMPT,
        );
        const plan = parseAdminDbPlan(planned.reply);
        if (!plan.shouldQuery || !plan.sql) return buildAdminDbUnresolvedAnswer(message, context, discovery);
        databaseId = selectedDatabase(plan.databaseId);
        plannedSql = plan.sql;
        plannerReason = plan.reason ?? plannerReason;
        plannerProvider = planned.provider;
        plannerModel = planned.model;
        plannerUsage = planned.usage;
      } catch (error) {
        const fallback = await invokeCloudFallbackChain(
          cloud.selection,
          plannerMessage,
          ADMIN_DB_PLANNER_SYSTEM_PROMPT,
        );
        if (fallback.ok) {
          const plan = parseAdminDbPlan(fallback.result.reply);
          if (!plan.shouldQuery || !plan.sql) return buildAdminDbUnresolvedAnswer(message, context, discovery);
          databaseId = selectedDatabase(plan.databaseId);
          plannedSql = plan.sql;
          plannerReason = plan.reason ?? plannerReason;
          plannerProvider = fallback.result.provider;
          plannerModel = fallback.result.model;
          plannerUsage = fallback.result.usage;
        } else {
          const local = await resolveLocalSelection();
          if (!local.ok) throw error;
          const planned = await invokeChatModel(
            local.selection,
            plannerMessage,
            ADMIN_DB_PLANNER_SYSTEM_PROMPT,
          );
          const plan = parseAdminDbPlan(planned.reply);
          if (!plan.shouldQuery || !plan.sql) return buildAdminDbUnresolvedAnswer(message, context, discovery);
          databaseId = selectedDatabase(plan.databaseId);
          plannedSql = plan.sql;
          plannerReason = plan.reason ?? plannerReason;
          plannerProvider = planned.provider;
          plannerModel = planned.model;
          plannerUsage = planned.usage;
        }
      }
    } else {
      const local = await resolveLocalSelection();
      if (!local.ok) return buildAdminDbUnresolvedAnswer(message, context, discovery);
      const planned = await invokeChatModel(
        local.selection,
        plannerMessage,
        ADMIN_DB_PLANNER_SYSTEM_PROMPT,
      );
      const plan = parseAdminDbPlan(planned.reply);
      if (!plan.shouldQuery || !plan.sql) return buildAdminDbUnresolvedAnswer(message, context, discovery);
      databaseId = selectedDatabase(plan.databaseId);
      plannedSql = plan.sql;
      plannerReason = plan.reason ?? plannerReason;
      plannerProvider = planned.provider;
      plannerModel = planned.model;
      plannerUsage = planned.usage;
    }
  }

  const result = await executeAdminReadOnlySql(plannedSql, databaseId);
  return {
    kind: "answer",
    route: "ADMIN_DB_QUERY",
    provider: plannerProvider,
    model: plannerModel,
    usage: plannerUsage ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
    estimatedCostUsd: null,
    workload: "DATA_LOOKUP",
    costClass: plannerUsage ? "LOW" : "ZERO",
    reply: renderAdminDbQueryResult(result),
    databaseQuery: {
      sql: result.sql,
      rowCount: result.rowCount,
      truncated: result.truncated,
      elapsedMs: result.elapsedMs,
      sourceDatabaseId: result.sourceDatabaseId,
      discovery,
      reason: plannerReason,
      access: "ADMIN_READ_ONLY",
    },
    data: result.rows,
  };
}

async function deterministicReply(
  message: string,
  workload: AiCoreWorkloadRoute,
): Promise<Record<string, unknown> | null> {
  const command = message
    .trim()
    .toLowerCase()
    .replace(/[.!?…]+$/g, "")
    .trim();
  const routingMeta = {
    workload: workload.workload,
    costClass: workload.costClass,
  };

  if (isAiCoreCapabilityQuery(command)) {
    const registry = await getAiCoreCapabilityRegistrySnapshot();
    return {
      kind: "answer",
      route: "CAPABILITY_REGISTRY",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      ...routingMeta,
      reply: renderAiCoreCapabilityRegistry(registry),
      capabilities: registry,
    };
  }

  if (["hello", "hi", "halo", "hai", "hey"].includes(command)) {
    return {
      kind: "answer",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      ...routingMeta,
      reply:
        "Halo. AI Core Chat aktif. Tanyakan, periksa, atau beri perintah dari chat yang sama; AI Core akan memilih jalur jawaban, worker read-only, atau Coding Orchestrator secara otomatis. Sapaan ini memakai 0 token LLM.",
    };
  }

  if (["/help", "help", "bantuan"].includes(command)) {
    return {
      kind: "answer",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      ...routingMeta,
      reply:
        "Perintah cepat: /status untuk runtime AI Core, /model untuk model coding, /routing untuk kebijakan biaya/model. Chat otomatis membedakan tanya, periksa/review, coding, dan tindakan kritis; coding masuk Coding Orchestrator dan tindakan kritis tetap berhenti di approval gate.",
    };
  }

  if (["/status", "status", "cek status", "status ai core", "health", "/health", "healthz", "/healthz", "cek health"].includes(command)) {
    const local = await resolveLocalSelection().catch((error: unknown) => ({
      ok: false as const,
      message: error instanceof Error ? error.message : String(error),
    }));
    const runtime = getAutonomousRuntimeStatus();
    return {
      kind: "answer",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      ...routingMeta,
      reply:
        `AI Core runtime: autonomous ${runtime.running ? "RUNNING" : "STOPPED"}; local AI ${local.ok ? "READY" : "UNAVAILABLE"}. Perintah ini memakai 0 token LLM.`,
      status: {
        autonomous: runtime,
        localModelReady: local.ok,
        ...(local.ok
          ? {
              localProvider: local.selection.provider.slug,
              localModel: local.selection.model.modelId,
            }
          : { localError: local.message }),
      },
    };
  }

  if (["/routing", "routing", "routing biaya", "/cost", "cost", "biaya"].includes(command)) {
    return {
      kind: "answer",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      ...routingMeta,
      reply:
        "Routing biaya aktif: status/perintah deterministic = 0 token; chat dan review = LOW; reasoning = MEDIUM; coding = Coding Orchestrator; tindakan production = explicit approval gate.",
      routingPolicy: describeAiCoreWorkloadRouting(),
    };
  }

  if (["/model", "model", "model status", "routing model"].includes(command)) {
    const config = describePreferredCodingModelConfig();
    return {
      kind: "answer",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      ...routingMeta,
      reply:
        `AI Core Chat primary: ${configuredChatPrimaryProvider()} / ${configuredChatPrimaryModel() ?? "active OpenAI model dari registry"}. Rekam jejak OpenAI yang valid dicek lebih dulu. Routing coding: primary ${String(config["primaryProvider"])} / ${String(config["primaryModel"])}, fallback ${String(config["fallbackProvider"])} / ${String(config["fallbackModel"])}. Ask Mode Economy tetap memprioritaskan local AI tanpa cloud.`,
      modelConfig: config,
    };
  }

  return null;
}

async function promoteTeacherFromResult(
  question: string,
  scope: ChatLearningScope | null,
  result: Record<string, unknown>,
): Promise<void> {
  if (!scope) return;
  if (String(result["provider"] ?? "").trim().toLowerCase() !== "openai") return;
  const answer = typeof result["reply"] === "string" ? result["reply"] : "";
  const model = typeof result["model"] === "string" ? result["model"] : "unknown";
  if (!answer.trim()) return;
  await promoteOpenAiTeacherExample({
    question,
    answer,
    scope,
    provider: "openai",
    model,
  }).catch(() => false);
}

// OpenAI reviews the user's meaning before broad keyword/SQL routing. Only
// narrowly scoped, read-only status requests can continue to deterministic tools.
// This gate cannot authorize mutations: agent/control-plane approval remains separate.
async function openAiFirstReadOnlyIntent(
  message: string,
  _policy: ChatPolicy,
  workload: ReturnType<typeof classifyAiCoreWorkload>,
  conversationalMessage: string,
): Promise<Record<string, unknown> | null> {
  const trimmed = message.trim();
  // An explicitly requested blocker-recovery SOP is deterministic operational guidance,
  // not an LLM classification. Never use this shortcut for arbitrary prompts.
  if (/^\/sop[ \t]+blocker(?:[ \t]+(?:resource-first|human-last))?[.!?]?[ \t]*$/i.test(trimmed)) {
    const configured = await readHandshakeSopSettings();
    return {
      kind: "answer", route: "DETERMINISTIC_BLOCKER_SOP", provider: null, model: null,
      workload: "REVIEW", costClass: "ZERO",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, estimatedCostUsd: 0,
      reply: renderAiCoreBlockerSop(configured.operationalSop),
    };
  }
  if (!trimmed || /^\/(?:status|model|routing|help)\b/i.test(trimmed)) return null;
  // In internal-only DEV, exact read-only status probes do not require a cloud
  // intent classifier. All other natural-language requests still fail closed.
  if (isDevInternalOnly()) {
    const probe = parseDevInternalStatusProbe(trimmed);
    const statusMeta = { workload: "DETERMINISTIC", costClass: "ZERO", executionLane: "NO_WORKER",
      workerDispatched: false };
    if (probe === "AI_CORE") {
      const runtime = getAutonomousRuntimeStatus();
      return {
        ...unavailableAskReply(
          `AI Core DEV internal-only; runtime autonomous ${runtime.running ? "RUNNING" : "STOPPED"}. Pemeriksaan status lokal, 0 token LLM. Tidak ada pekerjaan dikirim ke OpenClaw.`,
          "DEV_INTERNAL_ONLY_CLOUD_PROVIDER_DISABLED", statusMeta),
        route: "DEV_INTERNAL_STATUS",
        status: { autonomousRunning: runtime.running },
      };
    }
    if (probe === "OPENCLAW") {
      // Use only the existing fixed read-only registry operation. Never forward
      // the original input to a generic infrastructure or worker executor.
      const result = await runInfrastructureOperation("cek status OpenClaw").catch(() => null);
      if (result?.["operation"] === "EXTERNAL_AGENT_STATUS" && result["mutating"] === false) {
        return {
          ...unavailableAskReply(
            "Status registry OpenClaw berhasil dibaca, tanpa model atau dispatch worker. Ini bukan bukti OpenClaw menerima atau menjalankan pekerjaan.",
            "DEV_INTERNAL_ONLY_CLOUD_PROVIDER_DISABLED", statusMeta),
          route: "DEV_INTERNAL_STATUS",
          data: result["data"],
        };
      }
      return unavailableAskReply("Status registry OpenClaw belum dapat diverifikasi. Tidak ada pekerjaan yang dikirim.",
        "DEV_INTERNAL_STATUS_UNAVAILABLE", statusMeta);
    }
    return unavailableAskReply(
      "AI Core DEV berada dalam mode internal-only. Pesan ini tidak diteruskan ke OpenClaw dan tidak menjalankan pekerjaan. OpenAI tetap dinonaktifkan; pengiriman pekerjaan memerlukan jalur internal yang sudah berwenang.",
      "DEV_INTERNAL_ONLY_CLOUD_PROVIDER_DISABLED", { ...statusMeta, workload: workload.workload, costClass: workload.costClass });
  }
  // A cost restriction is not a transport or execution failure, and does
  // not grant permission to fall through to unrelated tools or workers.
  const textCostPolicy = readAiCoreChatTextCostPolicy();
  if (textCostPolicy.cloudTextBlocked) {
    return unavailableAskReply(
      "Model cloud untuk chat teks dibatasi oleh kebijakan biaya DEV. Status ini tidak menyatakan koneksi OpenClaw putus atau memberikan izin menjalankan pekerjaan.",
      textCostPolicy.reason,
      { workload: workload.workload, costClass: "ZERO", executionLane: "NO_WORKER", workerDispatched: false },
    );
  }
  // Classifier-derived workload must not choose or bypass the semantic brain.
  const cloud = await resolveCloudSelection("REASONING");
  const meta = { workload: workload.workload, costClass: workload.costClass };
  if (!cloud.ok || cloud.selection.provider.slug !== "openai") {
    return unavailableAskReply("OpenAI intent gate unavailable; unrelated database routes are disabled.",
      cloud.ok ? "Selected provider is not OpenAI." : cloud.message, meta);
  }
  const routingPrompt = [
    "Classify the user's request for safe, read-only AI Core Chat routing.",
    'Respond with exactly one JSON object: {"route":"ANSWER"} or {"route":"VERIFIED_TOOL"}.',
    "VERIFIED_TOOL is allowed ONLY if the request directly asks for observable AI Core jobs, worker status, deployment health, or GCP cost from integrated sources.",
    "Requests about OpenAI complimentary tokens/eligibility, architecture, integrations readiness, explanations, or TEST_ONLY event simulations are ANSWER unless an exact supporting tool exists.",
    "Never interpret a request for one subject as permission to query unrelated coding-task records.",
    "If uncertain choose ANSWER. This classification does not grant permission to modify anything.",
    "Request: " + trimmed,
  ].join("\n");
  try {
    const decision = await invokeChatModel(cloud.selection, routingPrompt);
    const reply = typeof decision.reply === "string" ? decision.reply : "";
    const routeMatch = reply.match(/"route"\s*:\s*"(ANSWER|VERIFIED_TOOL)"/i);
    // A reasoning-model response can be empty when its output budget is spent.
    // Default to a safe conversational answer instead of declaring the request
    // failed or accidentally falling through to an unrelated database query.
    // Legacy routes execute only after explicit OpenAI tool selection, and
    // never as a workaround for a misclassified coding/critical request.
    // Tool execution is admitted only for an explicit, narrowly scoped status
    // query. A generic model VERIFIED_TOOL classification is not sufficient:
    // it previously sent AI Task integration-readiness audits to deployment
    // health and sent conceptual questions to unrelated operational handlers.
    // Only explicit, single-purpose read-only status commands can invoke
    // legacy data handlers. Conceptual/audit/plan/test requests stay with OpenAI.
    const explicitStatusTool =
      /\b(?:CWS|INC)-[A-Z0-9]{8}\b/i.test(trimmed) &&
        /^(?:cek|check|lihat|periksa|status|show|get)\s+(?:status\s+)?(?:task|job)\s+(?:CWS|INC)-[A-Z0-9]{8}(?:\s+saja)?[.!?]?$/i.test(trimmed) ||
      /^(?:cek|check|lihat|periksa|status|show|get)\s+(?:(?:status|kesehatan|health)\s+)?(?:deployment|produksi|production|worker|workers|gcp billing|biaya gcp|gcp cost)(?:\s+saja)?[.!?]?$/i.test(trimmed);
    // LIVE deployment evidence must come from the dedicated source-of-truth
    // handler. Never let the language model invent a production SHA.
    const liveDeploymentEvidence = /^(?:check|cek|periksa|verify|verifikasi)\s+(?:live\s+)?(?:deployment\s+evidence|bukti\s+deployment)\b/i.test(trimmed) &&
      !/\b(?:audit|kesiapan|readiness|integrasi|integration|ai\s+task)\b/i.test(trimmed);
    if ((liveDeploymentEvidence || (routeMatch?.[1] === "VERIFIED_TOOL" && explicitStatusTool)) &&
        workload.workload !== "CODING" && workload.workload !== "CRITICAL_ACTION") return null;
    const answer = await invokeChatModel(cloud.selection,
      conversationalMessage +
      "\n\nAnswer the user's actual request. Never invent account-specific billing, permissions, status, token allocations or integration readiness. If you cannot inspect authoritative account/project data, say so explicitly.");
    if (typeof answer.reply !== "string" || !answer.reply.trim()) {
      return unavailableAskReply("OpenAI returned an empty reply. No irrelevant tool fallback was executed.",
        "Empty model response.", meta);
    }
    return { kind: "answer", route: "OPENAI_INTENT_FIRST", ...meta, ...answer };
  } catch (error) {
    const providerFailure = safeProviderFailure(error) || "Intent gate failure.";
    // Coding and critical-action intent already have deterministic downstream
    // routing plus their own execution/approval gates. A transient OpenAI
    // classifier failure (including PROVIDER_RATE_LIMIT) must not become a
    // single point of failure for those commands, and must never fall through
    // to unrelated database routing. Returning null here continues only to the
    // deterministic command router below; it does NOT authorize mutation.
    if (workload.workload === "CODING" || workload.workload === "CRITICAL_ACTION") {
      return null;
    }
    return unavailableAskReply("OpenAI intent gate failed; no unrelated database query executed.",
      providerFailure, meta);
  }
}

// An exact task-status question must never return an unfiltered task list,
// even if the legacy SQL planner accidentally issued a broad read-only query.
function scopeTaskStatusReply(
  request: string,
  result: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!result) return null;
  const taskNumber = request.match(/\b(?:CWS|INC)-[A-Z0-9]{8}\b/i)?.[0]?.toUpperCase();
  if (!taskNumber || result["route"] !== "ADMIN_DB_QUERY") return result;
  const rows = result["data"];
  if (!Array.isArray(rows)) {
    return { kind: "answer", route: "TASK_STATUS_UNVERIFIED", reply: "Status task " + taskNumber + " belum dapat diverifikasi dari hasil query ini.", verified: false };
  }
  const matching = rows.filter((row): row is Record<string, unknown> =>
    row !== null && typeof row === "object" &&
    String((row as Record<string, unknown>)["task_number"] ?? "").toUpperCase() === taskNumber);
  if (matching.length !== 1) {
    return { kind: "answer", route: "TASK_STATUS_UNVERIFIED", reply: "Status task " + taskNumber + " tidak dapat dipastikan dari hasil query.", verified: false, data: [] };
  }
  const task = matching[0]!;
  const state = String(task["persisted_status"] ?? "UNKNOWN");
  const run = String(task["run_status"] ?? "UNKNOWN");
  const autonomous = String(task["autonomous_status"] ?? "UNKNOWN");
  return {
    kind: "answer", route: "TASK_STATUS_SCOPED", verified: true,
    reply: "Task " + taskNumber + ": status " + state + ", run " + run + ", autonomous " + autonomous + ".",
    data: matching, workload: "DATA_LOOKUP", costClass: "ZERO",
    provider: null, model: null,
  };
}

async function answerAskMode(
  message: string,
  policy: ChatPolicy,
  context: AdminDbConversationMessage[] = [],
  routingMessage = message,
  teacherScope: ChatLearningScope | null = null,
): Promise<Record<string, unknown>> {
  const workload = classifyAiCoreWorkload(routingMessage);
  const conversationalMessage = buildConversationPrompt(message, context);
  const routingMeta = {
    workload: workload.workload,
    costClass: workload.costClass,
  };
  // Exact, read-only business data intents must take priority over semantic
  // routing. Otherwise an LLM answer can mask a working Data Tool.
  const prioritizedDataTool = await tryRunAiCoreDataTool(routingMessage);
  if (prioritizedDataTool.matched) {
    return {
      kind: "answer",
      route: "DATA_TOOL",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply: prioritizedDataTool.reply,
      dataTool: prioritizedDataTool.tool,
      data: prioritizedDataTool.data,
      ...(prioritizedDataTool.warning ? { warning: prioritizedDataTool.warning } : {}),
    };
  }
  const semantic = await openAiFirstReadOnlyIntent(routingMessage, policy, workload, conversationalMessage);
  if (semantic) return semantic;
  const deterministic = await deterministicReply(routingMessage, workload);
  if (deterministic) return deterministic;

  // Connection/health probes must stay deterministic. They are operational
  // checks, not business-data lookups, and must never fall through to the
  // Admin DB natural-language planner (which can invoke a model and timeout).
  const normalizedRoutingMessage = routingMessage
    .trim()
    .toLowerCase()
    .replace(/[.!?…]+$/g, "")
    .trim()
    .replace(/\s+/g, " ");
  if (/^(?:cek|check|periksa|test|uji|verify|verifikasi)\s+(?:koneksi|connection)(?:\s+(?:mcp|ai core|aicore|mcp ai core|ai core mcp))?$/.test(normalizedRoutingMessage)) {
    const runtime = getAutonomousRuntimeStatus();
    return {
      kind: "answer",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DETERMINISTIC",
      costClass: "ZERO",
      reply: `Koneksi AI Core sehat; MCP aktif dan runtime autonomous ${runtime.running ? "RUNNING" : "STOPPED"}. Pemeriksaan ini memakai 0 token LLM.`,
      status: { mcp: "READY", autonomous: runtime },
    };
  }

  // Read-only infrastructure checks must execute before data tools or cloud
  // fallback in Ask/MCP mode. This keeps query_ai_core deterministic and
  // prevents operational status requests from consuming model tokens.
  const askDispatch = classifyAiCoreChatDispatch(routingMessage);
  if (askDispatch.kind === "INFRA_OPERATION") {
    const infrastructure = await runInfrastructureOperation(routingMessage);
    if (infrastructure) {
      return {
        ...infrastructure,
        workload: askDispatch.workload.workload,
        costClass: askDispatch.workload.costClass,
        autoRouted: true,
        dispatch: askDispatch.kind,
        dispatchReason: askDispatch.reason,
        executionLane: askDispatch.executionLane,
      };
    }
  }

  // Reuse the same deterministic billing handler used by Agent/MCP mode so
  // Ask/Auto/Agent cannot drift to different response schemas.
  const billingStatus = await runGcpBillingStatusOperation(routingMessage);
  if (billingStatus) return billingStatus;

  // Read-only data tools run before any LLM. They never accept mutation verbs and
  // only execute parameterized SELECT queries against known business tables.
  const dataTool = await tryRunAiCoreDataTool(routingMessage);
  if (dataTool.matched) {
    return {
      kind: "answer",
      route: "DATA_TOOL",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply: dataTool.reply,
      dataTool: dataTool.tool,
      data: dataTool.data,
      ...(dataTool.warning ? { warning: dataTool.warning } : {}),
    };
  }

  if (isAiCoreAuditHistoryQuery(routingMessage)) {
    const result = await executeAiCoreAuditHistoryQuery().catch((error: unknown) => null);
    if (result) {
      return {
        kind: "answer",
        route: "AI_CORE_AUDIT_HISTORY",
        provider: null,
        model: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        estimatedCostUsd: 0,
        workload: "DATA_LOOKUP",
        costClass: "ZERO",
        reply: renderAdminDbQueryResult(result),
        databaseQuery: {
          sql: result.sql,
          rowCount: result.rowCount,
          truncated: result.truncated,
          elapsedMs: result.elapsedMs,
          sourceDatabaseId: result.sourceDatabaseId,
          reason: "Deterministic AI Core audit history lookup using canonical created_at column.",
          access: "ADMIN_READ_ONLY",
        },
        data: result.rows,
      };
    }
  }

  const adminDbQuery = await tryRunAdminDbQuery(routingMessage, policy, context).catch(
    (error: unknown) => ({
      kind: "answer",
      route: "ADMIN_DB_QUERY",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply:
        "Admin DB Query dikenali tetapi query read-only gagal. Tidak ada perubahan data yang dilakukan.",
      warning: sanitizeAdminDbError(error),
    }),
  );
  if (adminDbQuery) return scopeTaskStatusReply(routingMessage, adminDbQuery) ?? adminDbQuery;

  if (workload.workload === "CRITICAL_ACTION") {
    return {
      kind: "answer",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      ...routingMeta,
      reply:
        "Tindakan production/kritis harus masuk control plane dan berhenti pada explicit approval gate. Ask-only mode tidak menjalankannya. Klasifikasi ini memakai 0 token LLM.",
      requiresApproval: true,
    };
  }

  if (workload.workload === "CODING") {
    return {
      kind: "answer",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      ...routingMeta,
      reply:
        "Instruksi ini terdeteksi sebagai pekerjaan coding yang mengubah repository. Ask-only mode tidak menjalankannya; jalur Auto/Agent akan memasukkannya ke Coding Orchestrator, test, review, dan approval gate. Routing ini memakai 0 token LLM.",
      requiresAgent: true,
    };
  }

  if (teacherScope && context.length === 0) {
    const learned = await retrieveOpenAiTeacherAnswer(routingMessage, teacherScope).catch(() => null);
    if (learned) {
      return {
        kind: "answer",
        route: "LEARNED_MEMORY",
        provider: null,
        model: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        estimatedCostUsd: 0,
        ...routingMeta,
        reply: learned.answer,
        learnedFrom: {
          provider: learned.provider,
          model: learned.model,
          similarity: learned.similarity,
          learnedAt: learned.learnedAt,
        },
      };
    }
  }

  if (policy === "smart") {
    const cloud = await resolveCloudSelection(workload.workload);
    if (cloud.ok) {
      try {
        const result = await invokeChatModel(cloud.selection, conversationalMessage);
        await promoteTeacherFromResult(routingMessage, teacherScope, result);
        return { kind: "answer", route: "CLOUD", ...routingMeta, ...result };
      } catch (cloudError) {
        await quarantineRetiredCloudModel(cloud.selection, cloudError);
        const cloudFallback = await invokeCloudFallbackChain(cloud.selection, conversationalMessage);
        if (cloudFallback.ok) {
          await promoteTeacherFromResult(routingMessage, teacherScope, cloudFallback.result);
          return {
            kind: "answer",
            route: "CLOUD_FALLBACK",
            ...routingMeta,
            ...cloudFallback.result,
            warning:
              "Cloud primary sedang tidak tersedia; AI Core memakai cloud fallback " +
              String(cloudFallback.selection.provider.slug) + "/" +
              String(cloudFallback.selection.model.modelId) + ".",
          };
        }
        const local = await resolveLocalSelection();
        if (local.ok) {
          try {
            const result = await invokeChatModel(local.selection, conversationalMessage);
            return {
              kind: "answer",
              route: "LOCAL",
              ...routingMeta,
              ...result,
              warning:
                "Smart cloud route gagal, jadi AI Core memakai local fallback: " +
                safeProviderFailure(cloudError),
            };
          } catch (localError) {
            return unavailableAskReply(
              "Smart cloud dan local fallback sama-sama gagal menjawab.",
              [safeProviderFailure(cloudError), safeProviderFailure(localError)]
                .filter(Boolean)
                .join(" | "),
              routingMeta,
            );
          }
        }
        return unavailableAskReply(
          "Smart cloud gagal dan local fallback tidak tersedia.",
          [safeProviderFailure(cloudError), local.message].filter(Boolean).join(" | "),
          routingMeta,
        );
      }
    }

    const local = await resolveLocalSelection();
    if (local.ok) {
      try {
        const result = await invokeChatModel(local.selection, conversationalMessage);
        return { kind: "answer", route: "LOCAL", ...routingMeta, ...result };
      } catch (error) {
        return unavailableAskReply(
          "Tidak ada cloud model hemat yang tersedia dan local AI juga gagal menjawab.",
          safeProviderFailure(error) || "Local AI invocation failed.",
          routingMeta,
        );
      }
    }

    return unavailableAskReply(
      "Tidak ada cloud model yang sesuai maupun local AI yang tersedia.",
      cloud.message + " | " + local.message,
      routingMeta,
    );
  }

  if (policy === "economy") {
    const local = await resolveLocalSelection();
    if (!local.ok) {
      return {
        kind: "answer",
        route: "NO_LLM",
        provider: null,
        model: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        reply:
          "Local AI sedang tidak tersedia, jadi AI Core tidak memakai OpenAI agar tetap hemat token. Pilih Auto untuk mengizinkan fallback ke cloud atau Cloud untuk memakai provider cloud secara langsung.",
        warning: local.message,
      };
    }
    try {
      const result = await invokeChatModel(local.selection, conversationalMessage);
      return { kind: "answer", route: "LOCAL", ...routingMeta, ...result };
    } catch (error) {
      return unavailableAskReply(
        "Local AI terdeteksi tetapi gagal menjawab. Economy tidak akan memakai OpenAI secara otomatis. Pastikan Ollama worker online, atau pilih Auto untuk mengizinkan fallback cloud.",
        safeProviderFailure(error) || "Local AI invocation failed.",
        routingMeta,
      );
    }
  }

  if (policy === "cloud") {
    const cloud = await resolveCloudSelection(workload.workload);
    if (!cloud.ok) {
      return {
        kind: "answer",
        route: "NO_LLM",
        provider: null,
        model: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        reply: "Cloud model belum tersedia untuk AI Core Chat.",
        warning: cloud.message,
      };
    }
    try {
      const result = await invokeChatModel(cloud.selection, conversationalMessage);
      await promoteTeacherFromResult(routingMessage, teacherScope, result);
      return { kind: "answer", route: "CLOUD", ...routingMeta, ...result };
    } catch (error) {
      await quarantineRetiredCloudModel(cloud.selection, error);
      const cloudFallback = await invokeCloudFallbackChain(cloud.selection, conversationalMessage);
      if (cloudFallback.ok) {
        await promoteTeacherFromResult(routingMessage, teacherScope, cloudFallback.result);
        return {
          kind: "answer",
          route: "CLOUD_FALLBACK",
          ...routingMeta,
          ...cloudFallback.result,
          warning:
            "Cloud primary sedang tidak tersedia; AI Core memakai cloud fallback " +
            String(cloudFallback.selection.provider.slug) + "/" +
            String(cloudFallback.selection.model.modelId) + ".",
        };
      }
      return unavailableAskReply(
        "Semua cloud route yang tersedia gagal menjawab. Tidak ada tindakan sistem yang dijalankan.",
        [safeProviderFailure(error), ...cloudFallback.errors].filter(Boolean).join(" | "),
        routingMeta,
      );
    }
  }

  const local = await resolveLocalSelection();
  let localFailure = local.ok ? "" : local.message;
  if (local.ok) {
    try {
      const result = await invokeChatModel(local.selection, conversationalMessage);
      return { kind: "answer", route: "LOCAL", ...routingMeta, ...result };
    } catch (error) {
      // Auto mode is explicitly allowed to fall through to the configured cloud target.
      localFailure = safeProviderFailure(error) || "Local AI invocation failed.";
    }
  }

  const cloud = await resolveCloudSelection(workload.workload);
  if (!cloud.ok) {
    return unavailableAskReply(
      "Local AI gagal dan cloud fallback juga tidak tersedia.",
      [localFailure, cloud.message].filter(Boolean).join(" | "),
      routingMeta,
    );
  }

  try {
    const result = await invokeChatModel(cloud.selection, conversationalMessage);
    await promoteTeacherFromResult(routingMessage, teacherScope, result);
    return { kind: "answer", route: "CLOUD_FALLBACK", ...routingMeta, ...result };
  } catch (error) {
    await quarantineRetiredCloudModel(cloud.selection, error);
    const cloudFallback = await invokeCloudFallbackChain(cloud.selection, conversationalMessage);
    if (cloudFallback.ok) {
      await promoteTeacherFromResult(routingMessage, teacherScope, cloudFallback.result);
      return {
        kind: "answer",
        route: "CLOUD_FALLBACK",
        ...routingMeta,
        ...cloudFallback.result,
        warning:
          "Local/primary cloud route tidak tersedia; AI Core memakai cloud fallback " +
          String(cloudFallback.selection.provider.slug) + "/" +
          String(cloudFallback.selection.model.modelId) + ".",
      };
    }
    return unavailableAskReply(
      "Local AI dan seluruh cloud fallback sama-sama gagal menjawab. Coba lagi setelah provider pulih.",
      [localFailure, safeProviderFailure(error), ...cloudFallback.errors].filter(Boolean).join(" | "),
      routingMeta,
    );
  }
}

function writeStreamEvent(
  res: Response,
  event: "meta" | "delta" | "done" | "error",
  data: Record<string, unknown>,
): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function writeBufferedChatStream(
  res: Response,
  result: Record<string, unknown>,
): void {
  writeStreamEvent(res, "meta", {
    route: result["route"] ?? null,
    provider: result["provider"] ?? null,
    model: result["model"] ?? null,
    workload: result["workload"] ?? null,
    costClass: result["costClass"] ?? null,
  });

  const reply = typeof result["reply"] === "string" ? result["reply"] : "";
  if (reply) {
    writeStreamEvent(res, "delta", { text: reply });
  }

  writeStreamEvent(res, "done", {
    usage: result["usage"] ?? null,
    estimatedCostUsd: result["estimatedCostUsd"] ?? null,
    warning: result["warning"] ?? null,
    taskId: result["taskId"] ?? null,
    taskNumber: result["taskNumber"] ?? null,
    status: result["status"] ?? null,
    workspaceUrl: result["workspaceUrl"] ?? null,
    databaseQuery: result["databaseQuery"] ?? null,
    data: result["data"] ?? null,
    imageUrl: result["imageUrl"] ?? null,
    promptId: result["promptId"] ?? null,
    latencyMs: result["latencyMs"] ?? null,
    commandId: result["commandId"] ?? null,
    externalCommandId: result["externalCommandId"] ?? null,
    workerId: result["workerId"] ?? null,
    eventId: result["eventId"] ?? null,
    correlationId: result["correlationId"] ?? null,
    targetConversationId: result["targetConversationId"] ?? null,
    incomplete: false,
  });
}

async function streamAskMode(
  message: string,
  policy: ChatPolicy,
  res: Response,
  signal: AbortSignal,
  context: AdminDbConversationMessage[] = [],
  routingMessage = message,
  teacherScope: ChatLearningScope | null = null,
): Promise<void> {
  const workload = classifyAiCoreWorkload(routingMessage);
  const conversationalMessage = buildConversationPrompt(message, context);
  const routingMeta = {
    workload: workload.workload,
    costClass: workload.costClass,
  };

  const semantic = await openAiFirstReadOnlyIntent(routingMessage, policy, workload, conversationalMessage);
  if (semantic) {
    writeBufferedChatStream(res, semantic);
    return;
  }

  const deterministic = await deterministicReply(routingMessage, workload);
  if (deterministic) {
    writeBufferedChatStream(res, deterministic);
    return;
  }

  const streamDispatch = classifyAiCoreChatDispatch(routingMessage);
  if (streamDispatch.kind === "INFRA_OPERATION") {
    const infrastructure = await runInfrastructureOperation(routingMessage);
    if (infrastructure) {
      writeBufferedChatStream(res, {
        ...infrastructure,
        workload: streamDispatch.workload.workload,
        costClass: streamDispatch.workload.costClass,
        autoRouted: true,
        dispatch: streamDispatch.kind,
        dispatchReason: streamDispatch.reason,
        executionLane: streamDispatch.executionLane,
      });
      return;
    }
  }

  const dataTool = await tryRunAiCoreDataTool(routingMessage);
  if (dataTool.matched) {
    writeBufferedChatStream(res, {
      kind: "answer",
      route: "DATA_TOOL",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply: dataTool.reply,
      dataTool: dataTool.tool,
      data: dataTool.data,
      ...(dataTool.warning ? { warning: dataTool.warning } : {}),
    });
    return;
  }

  if (isAiCoreAuditHistoryQuery(routingMessage)) {
    const result = await executeAiCoreAuditHistoryQuery().catch((error: unknown) => null);
    if (result) {
      writeBufferedChatStream(res, {
        kind: "answer",
        route: "AI_CORE_AUDIT_HISTORY",
        provider: null,
        model: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        estimatedCostUsd: 0,
        workload: "DATA_LOOKUP",
        costClass: "ZERO",
        reply: renderAdminDbQueryResult(result),
        databaseQuery: {
          sql: result.sql,
          rowCount: result.rowCount,
          truncated: result.truncated,
          elapsedMs: result.elapsedMs,
          sourceDatabaseId: result.sourceDatabaseId,
          reason: "Deterministic AI Core audit history lookup using canonical created_at column.",
          access: "ADMIN_READ_ONLY",
        },
        data: result.rows,
      });
      return;
    }
  }

  const adminDbQuery = await tryRunAdminDbQuery(routingMessage, policy, context).catch(
    (error: unknown) => ({
      kind: "answer",
      route: "ADMIN_DB_QUERY",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      workload: "DATA_LOOKUP",
      costClass: "ZERO",
      reply:
        "Admin DB Query dikenali tetapi query read-only gagal. Tidak ada perubahan data yang dilakukan.",
      warning: sanitizeAdminDbError(error),
    }),
  );
  if (adminDbQuery) {
    writeBufferedChatStream(res, scopeTaskStatusReply(routingMessage, adminDbQuery) ?? adminDbQuery);
    return;
  }

  if (
    workload.workload === "CRITICAL_ACTION" ||
    workload.workload === "CODING" ||
    (policy !== "smart" && policy !== "cloud")
  ) {
    writeBufferedChatStream(res, await answerAskMode(message, policy, context, routingMessage, teacherScope));
    return;
  }

  if (teacherScope && context.length === 0) {
    const learned = await retrieveOpenAiTeacherAnswer(routingMessage, teacherScope).catch(() => null);
    if (learned) {
      writeBufferedChatStream(res, {
        kind: "answer",
        route: "LEARNED_MEMORY",
        provider: null,
        model: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        estimatedCostUsd: 0,
        ...routingMeta,
        reply: learned.answer,
        learnedFrom: {
          provider: learned.provider,
          model: learned.model,
          similarity: learned.similarity,
          learnedAt: learned.learnedAt,
        },
      });
      return;
    }
  }

  const cloud = await resolveCloudSelection(workload.workload);
  if (!cloud.ok) {
    writeBufferedChatStream(res, await answerAskMode(message, policy, context));
    return;
  }

  const provider = String(cloud.selection.provider.slug).trim().toLowerCase();
  const model = String(cloud.selection.model.modelId).trim();
  let emittedText = false;
  let completeReply = "";

  writeStreamEvent(res, "meta", {
    route: "CLOUD",
    provider,
    model,
    ...routingMeta,
    streaming: true,
  });

  try {
    const result = await streamCloudChatNoFallback({
      providerSlug: provider,
      modelId: model,
      baseUrl:
        typeof cloud.selection.provider.baseUrl === "string"
          ? cloud.selection.provider.baseUrl
          : null,
      systemPrompt: ASK_SYSTEM_PROMPT,
      prompt: conversationalMessage,
      maxOutputTokens: Math.min(
        4_096,
        cloud.selection.maxOutputTokens || 1_600,
      ),
      temperature: 0,
      signal,
      observability: {
        conversationId: randomUUID(),
        agentName: "AI Core Chat",
        providerName: provider,
        modelName: model,
        requestType: "chat-stream",
        createdBy: "ai-core-chat",
      },
      onDelta: (text) => {
        if (!text || signal.aborted || res.writableEnded) return;
        emittedText = true;
        completeReply += text;
        writeStreamEvent(res, "delta", { text });
      },
    });

    if (signal.aborted || res.writableEnded) return;

    await promoteTeacherFromResult(routingMessage, teacherScope, {
      provider,
      model,
      reply: completeReply,
    });

    writeStreamEvent(res, "done", {
      usage: result.usage,
      estimatedCostUsd: estimateSelectionCostUsd(
        cloud.selection,
        result.usage,
      ),
      latencyMs: result.latencyMs,
      providerRequestId: result.providerRequestId ?? null,
      incomplete: false,
    });
  } catch (error) {
    if (signal.aborted || res.writableEnded) return;

    const quarantined = await quarantineRetiredCloudModel(
      cloud.selection,
      error,
    );

    const failure =
      safeProviderFailure(error) || "Cloud streaming invocation failed.";

    if (!emittedText && quarantined) {
      const retry = await answerAskMode(message, policy, context, routingMessage, teacherScope);
      const retryModel =
        typeof retry["model"] === "string" ? retry["model"] : null;
      if (retryModel !== model || retry["route"] !== "CLOUD") {
        writeBufferedChatStream(res, {
          ...retry,
          warning:
            "Model cloud sebelumnya sudah retired/tidak tersedia dan telah dinonaktifkan otomatis. AI Core merutekan ulang request ini." +
            (typeof retry["warning"] === "string" && retry["warning"]
              ? " " + retry["warning"]
              : ""),
        });
        return;
      }
    }

    if (!emittedText) {
      const cloudFallback = await invokeCloudFallbackChain(cloud.selection, conversationalMessage);
      if (cloudFallback.ok) {
        await promoteTeacherFromResult(routingMessage, teacherScope, cloudFallback.result);
        writeStreamEvent(res, "meta", {
          route: "CLOUD_FALLBACK",
          provider: String(cloudFallback.selection.provider.slug),
          model: String(cloudFallback.selection.model.modelId),
          ...routingMeta,
          streaming: false,
          fallback: true,
        });
        writeBufferedChatStream(res, {
          kind: "answer",
          route: "CLOUD_FALLBACK",
          ...routingMeta,
          ...cloudFallback.result,
          warning:
            "Cloud primary sedang tidak tersedia; AI Core memakai cloud fallback " +
            String(cloudFallback.selection.provider.slug) + "/" +
            String(cloudFallback.selection.model.modelId) + ".",
        });
        return;
      }
    }

    if (!emittedText && policy === "smart") {
      const local = await resolveLocalSelection();
      if (local.ok) {
        try {
          writeStreamEvent(res, "meta", {
            route: "LOCAL",
            provider: String(local.selection.provider.slug),
            model: String(local.selection.model.modelId),
            ...routingMeta,
            streaming: false,
            fallback: true,
          });
          const result = await invokeChatModel(local.selection, conversationalMessage);
          writeBufferedChatStream(res, {
            kind: "answer",
            route: "LOCAL",
            ...routingMeta,
            ...result,
            warning:
              "Cloud route sedang tidak tersedia; AI Core memakai local fallback.",
          });
          return;
        } catch (localError) {
          writeBufferedChatStream(
            res,
            unavailableAskReply(
              "Cloud streaming dan local fallback sama-sama gagal menjawab.",
              [failure, safeProviderFailure(localError)]
                .filter(Boolean)
                .join(" | "),
              routingMeta,
            ),
          );
          return;
        }
      }

      writeBufferedChatStream(
        res,
        unavailableAskReply(
          "Cloud streaming gagal dan local fallback tidak tersedia.",
          [failure, local.message].filter(Boolean).join(" | "),
          routingMeta,
        ),
      );
      return;
    }

    if (!emittedText) {
      writeBufferedChatStream(
        res,
        unavailableAskReply(
          "Cloud AI sedang tidak dapat menjawab. Tidak ada tindakan sistem yang dijalankan.",
          failure,
          routingMeta,
        ),
      );
      return;
    }

    writeStreamEvent(res, "error", {
      message:
        "Streaming terhenti setelah sebagian jawaban diterima. Respons parsial dipertahankan.",
      warning: failure,
    });
    writeStreamEvent(res, "done", {
      usage: null,
      incomplete: true,
      warning: failure,
    });
  }
}


function remotePresetInstruction(preset: RemoteWorkerPreset): string {
  switch (preset) {
    case "build":
      return "Periksa repository lokal, tampilkan git status singkat dan commit HEAD, lalu jalankan build API server. Jangan mengubah atau menghapus file.";
    case "test":
      return "Periksa repository lokal, tampilkan git status singkat dan commit HEAD, lalu jalankan test API server. Jangan mengubah atau menghapus file.";
    case "review":
      return "Review perubahan repository lokal secara read-only dengan git status --short, git diff --name-only, dan git diff --check. Jangan mengubah atau menghapus file.";
    default:
      return "Periksa repository lokal secara read-only dengan git status --short, git rev-parse HEAD, node --version, dan pnpm --version. Jangan mengubah atau menghapus file.";
  }
}

async function maybeRunRemoteWorkerPreset(
  input: z.infer<typeof ChatRequest>,
  requestedPreset?: RemoteWorkerPreset | null,
): Promise<Record<string, unknown> | null> {
  const preset = requestedPreset ?? detectRemoteWorkerPreset(input.message);
  if (!preset) return null;

  if (
    input.repository &&
    !/^(travelintrips\/)?core-ai-foundation$/i.test(input.repository.trim())
  ) {
    return null;
  }

  const result = await runRemoteTrustedPowerShellTask({
    instruction: remotePresetInstruction(preset),
    requestedBy: "ai-core-chat-agent",
    modelId: "qwen2.5-coder:7b",
    timeoutMs: 180_000,
  });

  const execution = result["execution"] as Record<string, unknown> | undefined;
  return {
    kind: "agent_execution",
    route: "REMOTE_OLLAMA_POWERSHELL",
    provider: "ollama",
    model: "qwen2.5-coder:7b",
    usage: null,
    estimatedCostUsd: 0,
    preset,
    reply:
      `Remote worker operation '${preset}' selesai melalui trusted PowerShell policy.`,
    ...result,
    status: execution?.["status"] ?? null,
  };
}

const EXISTING_CWS_TASK = /\b(CWS-[0-9A-F]{8})\b/i;
const EXISTING_CWS_STOP = /\b(?:stop|hentikan|berhentikan|disable|nonaktifkan)\b/i;
const EXISTING_CWS_RESUME = /\b(?:lanjutkan|continue|resume|reactivate|aktifkan\s+kembali|selesaikan|complete|retry|rerun|requeue|redispatch|recover|unblock|pulihkan|jalankan\s+ulang|coba\s+ulang|antrekan\s+ulang)\b/i;

async function runExistingCodingTaskLifecycleCommand(
  message: string,
): Promise<Record<string, unknown> | null> {
  const match = message.match(EXISTING_CWS_TASK);
  if (!match) return null;

  // A task ID mentioned in an audit must not make quoted/negated lifecycle
  // words ("jangan dispatch/retry") perform a state-changing action.
  const readOnlyAudit = /\b(?:read[ -]?only|audit|monitor(?:ing)?|periksa|cek status)\b/i.test(message)
    && /\b(?:jangan|tanpa|tidak|no)\b/i.test(message);
  if (readOnlyAudit) {
    const taskNumber = match[1]!.toUpperCase();
    const [task] = await db.select().from(aiCodingTasksTable)
      .where(eq(aiCodingTasksTable.taskNumber, taskNumber)).limit(1);
    if (!task) return { kind: "validation", route: "CONTROL_PLANE", taskNumber, reply: `Task ${taskNumber} tidak ditemukan.` };
    const autonomous = await getAutonomousCodingTaskStatus(task.id);
    return {
      kind: "query", route: "CONTROL_PLANE", executionLane: "NO_WORKER",
      operation: "TASK_STATUS", mutating: false,
      taskId: task.id, taskNumber, status: task.status,
      autonomousStatus: (autonomous as { status?: unknown } | null)?.status ?? null,
      autonomousEnabled: (autonomous as { enabled?: unknown } | null)?.enabled ?? null,
      reply: `Status ${taskNumber}: ${task.status}; autonomous: ${String((autonomous as { status?: unknown } | null)?.status ?? "UNKNOWN")}.`,
    };
  }

  const wantsStop = EXISTING_CWS_STOP.test(message);
  const wantsResume = EXISTING_CWS_RESUME.test(message);
  if (!wantsStop && !wantsResume) return null;

  const taskNumber = match[1]!.toUpperCase();
  const [task] = await db
    .select()
    .from(aiCodingTasksTable)
    .where(eq(aiCodingTasksTable.taskNumber, taskNumber))
    .limit(1);

  if (!task) {
    return {
      kind: "validation",
      route: "CONTROL_PLANE",
      reply: `Task ${taskNumber} tidak ditemukan.`,
      taskNumber,
    };
  }

  if (wantsStop) {
    const stoppedAt = new Date();
    const stopSummary =
      "Task dihentikan manual melalui AI Core control plane. Autonomous, run aktif, analyzer job, dan file reservation telah dihentikan/dilepas; tidak ada dispatch lanjutan.";
    const wasTerminal = task.status === "COMPLETED" || task.status === "FAILED";

    await disableAutonomousCodingTask(task.id);

    const cleanup = await db.transaction(async (tx) => {
      const closedRuns = await tx
        .update(aiCodingRunsTable)
        .set({
          status: "COMPLETED",
          finishedAt: stoppedAt,
        })
        .where(
          and(
            eq(aiCodingRunsTable.taskId, task.id),
            eq(aiCodingRunsTable.status, "RUNNING"),
          ),
        )
        .returning({ id: aiCodingRunsTable.id });

      const cancelledJobs = await tx.execute(sql`
        UPDATE ai_platform.ai_jobs
        SET status = 'cancelled',
            completed_at = COALESCE(completed_at, ${stoppedAt}),
            error_message = COALESCE(error_message, ${stopSummary}),
            updated_at = ${stoppedAt}
        WHERE status IN ('queued', 'waiting', 'running', 'retrying')
          AND (
            payload_json->>'codingTaskId' = ${task.id}
            OR payload_json->>'taskId' = ${task.id}
          )
        RETURNING id
      `);

      let persistedStatus = task.status;
      if (!wasTerminal) {
        await tx
          .update(aiCodingTasksTable)
          .set({
            status: "READY_REVIEW",
            resultSummary: stopSummary,
          })
          .where(eq(aiCodingTasksTable.id, task.id));
        persistedStatus = "READY_REVIEW";
      }

      return {
        closedRuns: closedRuns.length,
        cancelledJobs: Array.isArray(cancelledJobs.rows)
          ? cancelledJobs.rows.length
          : 0,
        persistedStatus,
      };
    });

    const releasedReservations = await releaseCodingFileReservations(task.id)
      .catch((error) => {
        logger.warn(
          { error, taskId: task.id },
          "[ai-core-chat] manual stop could not release coding file reservations",
        );
        return 0;
      });

    if (!wasTerminal) {
      await reportCodingTaskTerminalTransition({
        taskId: task.id,
        status: "BLOCKED",
        message: stopSummary,
        source: "ai-core-chat-manual-stop",
      }).catch((error) => {
        logger.warn(
          { error, taskId: task.id },
          "[ai-core-chat] manual stop BLOCKED lifecycle report failed",
        );
      });
    }

    return {
      kind: "execution",
      route: "CONTROL_PLANE",
      reply:
        `Task ${task.taskNumber} dihentikan tanpa membuat task baru; ` +
        `${cleanup.closedRuns} run aktif ditutup, ${cleanup.cancelledJobs} analyzer/job dibatalkan, ` +
        `dan ${releasedReservations} file reservation dilepas.`,
      taskId: task.id,
      taskNumber: task.taskNumber,
      status: cleanup.persistedStatus === "READY_REVIEW"
        ? "BLOCKED"
        : cleanup.persistedStatus,
      persistedStatus: cleanup.persistedStatus,
      workspaceUrl: `/coding-workspace/${task.id}`,
      autonomous: false,
      closedRuns: cleanup.closedRuns,
      cancelledJobs: cleanup.cancelledJobs,
      releasedReservations,
    };
  }

  const current = await getAutonomousCodingTaskStatus(task.id);
  const currentMax = Number((current as { max_cycles?: unknown } | null)?.max_cycles ?? 40);
  const boundedMax = Math.min(100, Math.max(40, Number.isFinite(currentMax) ? currentMax + 40 : 80));
  await enableAutonomousCodingTask(task.id, boundedMax, { forceDisabled: true });
  // The scheduler can reconcile autonomous state concurrently. Always report
  // the persisted budget and status, never the requested values as success.
  const persistedAutonomous = await getAutonomousCodingTaskStatus(task.id);
  const persistedMax = Number((persistedAutonomous as { max_cycles?: unknown } | null)?.max_cycles ?? 0);
  const persistedState = String((persistedAutonomous as { status?: unknown } | null)?.status ?? "UNKNOWN");
  const accepted = persistedState === "ACTIVE" && persistedMax >= boundedMax;

  return {
    kind: "execution",
    operation: "TASK_RETRY",
    accepted,
    executionLane: "NO_WORKER",
    route: "CONTROL_PLANE",
    reply:
      accepted
        ? `Task ${task.taskNumber} dilanjutkan pada task yang sama; budget ${persistedMax} cycle terverifikasi. Tidak ada task duplikat yang dibuat.`
        : `Task ${task.taskNumber} belum terverifikasi ACTIVE dengan budget ${boundedMax}; status ${persistedState}, budget tersimpan ${persistedMax}. Tidak ada task baru dibuat.`,
    taskId: task.id,
    taskNumber: task.taskNumber,
    status: task.status,
    workspaceUrl: `/coding-workspace/${task.id}`,
    autonomous: true,
    maxCycles: persistedMax,
    requestedMaxCycles: boundedMax,
    autonomousStatus: persistedState,
  };
}

function githubDirectRequiredResponse(message: string): Record<string, unknown> {
  return {
    kind: "routing_guard",
    route: "GITHUB_DIRECT_REQUIRED",
    executionLane: "NO_WORKER",
    provider: "github",
    model: null,
    usage: null,
    estimatedCostUsd: 0,
    blocked: true,
    reason: "implicit_coding_orchestrator_blocked",
    reply:
      "Perintah mengubah source code dan tidak akan dikirim ke Coding Orchestrator. Jalankan perubahan langsung melalui GitHub. Jika memang ingin memakai Coding Orchestrator, sebutkan 'Coding Orchestrator' secara eksplisit.",
    originalIntent: message.slice(0, 500),
  };
}

async function startAgentTask(input: z.infer<typeof ChatRequest>): Promise<Record<string, unknown>> {
  if (!input.projectName || !input.repository || !input.branch) {
    return {
      kind: "validation",
      reply: "Agent Mode membutuhkan Project, Repository, dan Branch sebelum task dapat dijalankan.",
      missing: [
        ...(!input.projectName ? ["projectName"] : []),
        ...(!input.repository ? ["repository"] : []),
        ...(!input.branch ? ["branch"] : []),
      ],
    };
  }

  const { task, run } = await db.transaction(async (tx) => {
    const [createdTask] = await tx
      .insert(aiCodingTasksTable)
      .values({
        taskNumber: createTaskNumber(),
        projectName: input.projectName!,
        repository: input.repository!,
        branch: input.branch!,
        instruction: input.message,
        priority: input.priority ?? 50,
        status: "PENDING",
      })
      .returning();

    if (!createdTask) throw new Error("Failed to create AI Core coding task.");

    const [createdRun] = await tx
      .insert(aiCodingRunsTable)
      .values({
        taskId: createdTask.id,
        agentName: "Coding Orchestrator",
        status: "RUNNING",
        startedAt: new Date(),
      })
      .returning();

    if (!createdRun) throw new Error("Failed to create Coding Orchestrator run.");

    const [updatedTask] = await tx
      .update(aiCodingTasksTable)
      .set({ status: "ANALYZING" })
      .where(eq(aiCodingTasksTable.id, createdTask.id))
      .returning();

    return { task: updatedTask ?? createdTask, run: createdRun };
  });

  await mirrorAiTaskLedgerJob({
    externalId: `coding-task:${task.id}`,
    title: `AI Core coding task ${task.taskNumber}`,
    sessionId: input.conversationId ?? undefined,
  });
  void notifyAiTaskLedgerSourceState({
    externalId: `coding-task:${task.id}`,
    title: `AI Core coding task ${task.taskNumber}`,
    sessionId: input.conversationId ?? undefined,
    status: "ANALYZING",
    version: task.updatedAt,
  }).catch(() => undefined);

  await bindAiCoreTaskLifecycleReporting({
    taskId: task.id,
    conversationId: input.conversationId ?? null,
  }).catch((error) => {
    logger.warn(
      { error, taskId: task.id, conversationId: input.conversationId ?? null },
      "[ai-core-chat] failed to create passive task lifecycle reporting binding",
    );
  });

  try {
    await startCodingOrchestration({ task, run });
    await enableAutonomousCodingTask(task.id, 40);
  } catch (error) {
    await db
      .update(aiCodingTasksTable)
      .set({
        status: "FAILED",
        resultSummary:
          "AI Core Chat could not start the Coding Orchestrator: " +
          (error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)),
      })
      .where(eq(aiCodingTasksTable.id, task.id));
    throw error;
  }

  return {
    kind: "agent",
    route: "CONTROL_PLANE",
    provider: null,
    model: null,
    usage: null,
    reply:
      `Task ${task.taskNumber} dimulai. AI Core akan menganalisis repository, membagikan pekerjaan ke workstream/worker bila diperlukan, menjalankan langkah aman secara otomatis, dan berhenti pada critical approval seperti merge/deploy/database/security.`,
    taskId: task.id,
    taskNumber: task.taskNumber,
    status: "ANALYZING",
    workspaceUrl: `/coding-workspace/${task.id}`,
    autonomous: true,
  };
}

// DEV-only deterministic /job lane; never uses cloud intent classification.
function parseInternalDevJob(message: string): ChatGptWakeCommand | null {
  if (!/^\/job(?:\s|$)/i.test(message.trim())) return null;
  if (!isDevInternalOnly()) return null;
  const lines = message.trim().split(/\r?\n/);
  if (lines[0]?.trim().toLowerCase() !== "/job") return null;
  const fields = new Map<string, string>();
  const allowed = new Set(["environment", "target", "mode"]);
  let index = 1;
  for (; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (!line) continue;
    const match = /^(Environment|Target|Mode):\s*(.+)$/i.exec(line);
    if (!match) break;
    const key = match[1]!.toLowerCase();
    if (!allowed.has(key) || fields.has(key)) return null;
    fields.set(key, match[2]!.trim().toUpperCase());
  }
  if (fields.size !== 3 || fields.get("environment") !== "DEV" ||
      fields.get("mode") !== "TEST_ONLY" || !/^GPT[0-9]{2,4}$/.test(fields.get("target") ?? "")) return null;
  const instruction = lines.slice(index).join("\n").trim();
  // Prevent an invalid batch-bound request from falling back to legacy /job.
  if (/^\s*(?:BatchId|JobKey):/im.test(instruction)) return null;
  if (!instruction || instruction.length > 2000 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(instruction)) return null;
  return { accountAlias: fields.get("target")!, jobAlias: null, instruction };
}

async function startSimpleChatGptWake(
  command: ChatGptWakeCommand,
  requestHost?: string,
  expectedOwnerChannel?: string,
  expectedWorkerId?: string,
): Promise<Record<string, unknown>> {
  const target = await resolveVerifiedDevWakeTarget(command.accountAlias, requestHost, expectedOwnerChannel, expectedWorkerId);
  // Exactly one event for DEV Batch 001/B001-03. The existing queue checks
  // target, worker, instruction, attestation and terminal state on retries.
  const batchBound = command.jobAlias === "B001-03";
  const eventId = batchBound ? b00103StableEventId() : randomBytes(32).toString("hex");
  const jobLabel = command.jobAlias ?? "JOB";
  const correlationId = batchBound
    ? "gpt02-partial:" + eventId.slice(0, 48)
    : command.accountAlias.toLowerCase() + ":" +
      jobLabel.toLowerCase() + ":" + randomUUID();
  const queued = await queueDevBrowserWake({
    ownerChannel: target.ownerChannel,
    targetConversationId: target.targetConversationId,
    eventId,
    correlationId,
    instruction: command.instruction,
    jobAlias: command.jobAlias,
    requestHost,
    expectedWorkerId: target.workerId,
    ...(target.wakeBinding ? { expectedBindingFingerprint: target.wakeBinding.bindingFingerprint } : {}),
  });
  return {
    kind: "external_agent",
    route: "CHATGPT_DEV_WAKE",
    provider: "openclaw",
    model: null,
    usage: null,
    estimatedCostUsd: null,
    reply:
      command.accountAlias + " " + jobLabel +
      " diteruskan ke ChatGPT melalui OpenClaw DELL. Hasil terverifikasi akan kembali ke AI Core.",
    commandId: queued.commandId,
    status: queued.created ? "RECEIVED" : "ALREADY_QUEUED",
    accountAlias: command.accountAlias,
    jobAlias: command.jobAlias,
    targetConversationId: target.targetConversationId,
    workerId: queued.clientId,
    eventId,
    correlationId,
    executionLane: "TARGETED",
  };
}

async function startExternalAgentWork(
  input: z.infer<typeof ChatRequest>,
  clientId: string,
  authenticatedUserId?: string,
): Promise<Record<string, unknown>> {
  const directOpenClawPcCommand =
    clientId === OPENCLAW_AGENT_CLIENT_ID
      ? (parseOpenClawPcCodingRequest(input.message) ?? parseDirectOpenClawPcCommand(input.message))
      : null;
  const openClawExecutionProfile =
    clientId !== OPENCLAW_AGENT_CLIENT_ID
      ? null
      : directOpenClawPcCommand
        ? "pc-tools"
        : classifyAiCoreChatDispatch(input.message).workload.workload === "CHAT"
          ? "chat-no-tools"
          : "agent-tools";

  // The same authenticated chat submission keeps its command identity across
  // transport retries. Other callers retain their existing dispatch behavior.
  const submissionKey =
    clientId === OPENCLAW_AGENT_CLIENT_ID && authenticatedUserId && input.conversationId && input.submissionId
      ? createHash("sha256")
          .update(JSON.stringify([authenticatedUserId, input.conversationId, input.submissionId]))
          .digest("hex")
      : undefined;
  const dispatched = await dispatchExternalAgentWork({
    clientId,
    ...(submissionKey ? { externalCommandId: `ai-core-chat-${submissionKey}` } : {}),
    instruction:
      clientId !== OPENCLAW_AGENT_CLIENT_ID
        ? input.message
        : openClawExecutionProfile === "chat-no-tools"
          ? "[AI_CORE_CHAT_NO_TOOLS]\n" + input.message
          : (directOpenClawPcCommand ?? input.message),
    source: "ai-core-chat",
    metadata: {
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(submissionKey ? { chatSubmissionOwnerId: authenticatedUserId } : {}),
      ...(input.projectName ? { projectName: input.projectName } : {}),
      ...(input.repository ? { repository: input.repository } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      ...(openClawExecutionProfile ? { openClawExecutionProfile } : {}),
      source: input.source,
      ...(clientId === "openclaw-dell-chatgpt-wake-dev"
        ? { explicitWorkerTarget: true, preferredClientId: clientId }
        : {}),
      ...(clientId === OPENCLAW_AGENT_CLIENT_ID && /\bmonitor-direct\s+(ai-core-health|github-repository|hostinger-deployment)\b/i.test(input.message)
        ? { openClawExecutionProfile: "monitor-direct", directOperation: /\bmonitor-direct\s+(ai-core-health|github-repository|hostinger-deployment)\b/i.exec(input.message)![1]!.toLowerCase() }
        : {}),
    },
  });

  const provider =
    clientId === OPENHANDS_AGENT_CLIENT_ID
      ? "openhands"
      : clientId === N8N_AGENT_CLIENT_ID
        ? "n8n"
        : "openclaw";

  return {
    kind: "external_agent",
    route: "EXTERNAL_AGENT",
    provider,
    model: null,
    usage: null,
    estimatedCostUsd: null,
    reply:
      `Perintah sudah diterima AI Core dan didelegasikan ke ${provider} melalui role-scoped work queue. Critical production actions tetap membutuhkan approval AI Core.`,
    commandId: dispatched.command.id,
    externalCommandId: dispatched.command.externalCommandId,
    status: dispatched.command.status,
    clientId,
    created: dispatched.created,
  };
}

async function startDirectChatGptAccountWork(
  input: z.infer<typeof ChatRequest>,
  request: NonNullable<ReturnType<typeof parseDirectChatGptAccountRequest>>,
): Promise<Record<string, unknown>> {
  const routed = await dispatchDirectChatGptAccountWork({
    target: request.target,
    instruction: request.instruction,
    source: "ai-core-chat",
    projectName: input.projectName,
    repository: input.repository,
    branch: input.branch,
  });

  return {
    kind: "external_agent",
    route: "DIRECT_CHATGPT_ACCOUNT",
    provider: "openclaw",
    model: null,
    usage: null,
    estimatedCostUsd: null,
    executionLane: "TARGETED",
    reply:
      routed.dispatched.length === 2
        ? "Pekerjaan diteruskan ke dua akun ChatGPT DEV yang terikat. Hasil masing-masing akan kembali melalui work queue AI Core."
        : `Pekerjaan diteruskan ke akun ChatGPT DEV ${routed.dispatched[0]?.account ?? request.target}.`,
    target: routed.target,
    instruction: routed.instruction,
    commands: routed.dispatched,
    commandId: routed.dispatched[0]?.commandId ?? null,
    status: routed.dispatched.every((item) => item.status === "RECEIVED") ? "RECEIVED" : routed.dispatched[0]?.status ?? null,
  };
}

async function runAdminDbMutationOperation(
  message: string,
): Promise<Record<string, unknown> | null> {
  const statement = extractExplicitAdminMutationSql(message);
  if (!statement) return null;

  const result = await executeAdminMutationSql(statement);
  return {
    kind: "execution",
    route: "ADMIN_DB_MUTATION",
    provider: "postgres",
    model: null,
    usage: null,
    estimatedCostUsd: 0,
    mutating: true,
    reply: renderAdminDbMutationResult(result),
    rowCount: result.rowCount,
    elapsedMs: result.elapsedMs,
  };
}

async function runInfrastructureOperation(
  message: string,
): Promise<Record<string, unknown> | null> {
  const handoff = parseAiCoreTrustedExecutionHandoff(message);
  const command = stripAiCoreTrustedExecutionHandoff(message);
  const operation = detectAiCoreInfrastructureOperation(command);
  if (!operation) return null;

  const result = await executeAiCoreInfrastructureOperation({
    operation,
    requestedBy: handoff?.source ?? "ai-core-chat",
    message: command,
  });

  return {
    kind: "execution",
    route: "INFRA_CONTROL_PLANE",
    executionLane: "NO_WORKER",
    provider: result.provider,
    model: null,
    usage: null,
    estimatedCostUsd: 0,
    operation: result.operation,
    mutating: result.mutating,
    reply: result.reply,
    data: result.data,
    ...(handoff ? {
      trustedHandoff: {
        source: handoff.source,
        action: handoff.action,
        scope: handoff.scope,
        verifiedSha: handoff.verifiedSha,
        analysisComplete: handoff.analysisComplete,
        sourceVerified: handoff.sourceVerified,
      },
    } : {}),
  };
}

async function runGitHubOperation(
  message: string,
  repository?: string | null,
): Promise<Record<string, unknown> | null> {
  const handoff = parseAiCoreTrustedExecutionHandoff(message);
  const command = stripAiCoreTrustedExecutionHandoff(message);
  const operation = detectAiCoreGitHubOperation(command);
  if (!operation) return null;

  const result = await executeAiCoreGitHubOperation({
    operation,
    message: command,
    repository,
    requestedBy: handoff?.source ?? "ai-core-chat",
  });

  return {
    kind: "execution",
    route: "GITHUB_CONTROL_PLANE",
    executionLane: "NO_WORKER",
    provider: "github",
    model: null,
    usage: null,
    estimatedCostUsd: 0,
    operation: result.operation,
    mutating: result.mutating,
    reply: result.reply,
    data: result.data,
    repository: result.repository,
    ...(handoff ? {
      trustedHandoff: {
        source: handoff.source,
        action: handoff.action,
        scope: handoff.scope,
        verifiedSha: handoff.verifiedSha,
        analysisComplete: handoff.analysisComplete,
        sourceVerified: handoff.sourceVerified,
      },
    } : {}),
  };
}

function isGcpBillingStatusRequest(message: string): boolean {
  const text = message.trim().replace(/^@\s*/, "");
  const isBilling = /\b(?:gcp|google cloud)\b/i.test(text) &&
    /\b(?:billing|billing export|bigquery|biaya|cost|usage cost|tagihan)\b/i.test(text);
  if (!isBilling) return false;

  // Mutation intent must never be swallowed by the deterministic read-only
  // billing status handler, even when the same command also says cek/status.
  if (/\b(?:aktifkan|enable|setup|set up|configure|konfigurasikan|buat|create|set|ubah|update|grant|beri|pasang|install|deploy|redeploy|restart)\b/i.test(text)) {
    return false;
  }

  return /\b(?:cek|check|status|configured|konfigurasi|periksa|inspect|lihat|akses|access|permission|permissions|izin|capability|capabilities|readiness|ready|tersedia|available)\b/i.test(text);
}

async function runGcpBillingStatusOperation(
  message: string,
): Promise<Record<string, unknown> | null> {
  if (!isGcpBillingStatusRequest(message)) return null;
  const readBilling = async (range: "daily" | "monthly") =>
    await getGcpWorkspaceCostUsage(range).catch((error: unknown) => ({
      configured: false as const,
      range,
      currency: process.env["GCP_BILLING_CURRENCY"] ?? "IDR",
      projectId: process.env["GCP_OLLAMA_VM_PROJECT"] ?? "",
      totalCost: 0,
      totalUsageHours: 0,
      series: [],
      message: error instanceof Error ? error.message : "GCP Billing status check failed.",
    }));
  const [billing, monthlyBilling] = await Promise.all([
    readBilling("daily"),
    readBilling("monthly"),
  ]);
  return {
    kind: "answer",
    route: "GCP_BILLING_STATUS",
    provider: null,
    model: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    estimatedCostUsd: 0,
    workload: "DETERMINISTIC",
    costClass: "ZERO",
    mutating: false,
    reply: billing.configured
      ? "GCP Billing Export Workspace sudah configured dan dapat dibaca."
      : "GCP Billing Export Workspace belum configured atau belum dapat dibaca.",
    billing: {
      configured: billing.configured,
      projectId: billing.projectId,
      currency: billing.currency,
      daily: {
        totalCost: billing.totalCost,
        totalUsageHours: billing.totalUsageHours,
      },
      monthly: {
        configured: monthlyBilling.configured,
        totalCost: monthlyBilling.totalCost,
        totalUsageHours: monthlyBilling.totalUsageHours,
      },
      ...(billing.configured ? {} : { message: billing.message }),
    },
  };
}

async function runAutoMode(
  input: z.infer<typeof ChatRequest>,
  executionInput: z.infer<typeof ChatRequest> = input,
  teacherScope: ChatLearningScope | null = null,
): Promise<Record<string, unknown>> {
  // Universal execution gate: only messages explicitly prefixed with @ may
  // enter any mutating/control-plane path. Everything else stays conversational.
  if (!input.message.trim().startsWith("@")) {
    return await answerAskMode(
      executionInput.message,
      input.modelPolicy,
      input.context ?? [],
      input.message,
      teacherScope,
    );
  }

  const commandMessage = input.message.trim().slice(1).trim();
  if (!commandMessage) {
    return {
      kind: "validation",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      reply: "Perintah tidak boleh kosong.",
    };
  }
  input = { ...input, message: commandMessage };
  executionInput = { ...executionInput, message: commandMessage };

  const parsedConversation = parseConversationCommand(input.message, input.context ?? []);
  const contextualCommand = contextualizeConversationCommand(
    input.message,
    input.context ?? [],
  );

  const directAccountRequest = parseDirectChatGptAccountRequest(contextualCommand);
  if (directAccountRequest) {
    return await startDirectChatGptAccountWork(
      { ...executionInput, message: contextualCommand },
      directAccountRequest,
    );
  }

  // The @ prefix authorizes entering the agent gateway, not choosing a tool.
  // Let OpenAI interpret single natural-language requests before keyword SQL
  // shortcuts. Actual coding and critical actions continue through existing
  // deterministic permission gates; this preflight never authorizes mutation.
  // Deterministic authenticated actions must not be swallowed by a
  // read-only LLM intent response. In particular, OpenClaw desktop wake
  // requests have to reach the external-agent queue after confirmation.
  const preflightDispatch = classifyAiCoreChatDispatch(contextualCommand);
  if (parsedConversation.commands.length <= 1 && preflightDispatch.kind === "ANSWER") {
    const intentWorkload = classifyAiCoreWorkload(contextualCommand);
    const semantic = await openAiFirstReadOnlyIntent(
      contextualCommand,
      input.modelPolicy,
      intentWorkload,
      buildConversationPrompt(contextualCommand, input.context ?? []),
    );
    if (semantic) return { ...semantic, executionLane: "NO_WORKER" };
  }

  const existingTaskLifecycle = await runExistingCodingTaskLifecycleCommand(contextualCommand);
  if (existingTaskLifecycle) return existingTaskLifecycle;
  if (parsedConversation.ambiguous) {
    return {
      kind: "clarification",
      route: "NO_LLM",
      provider: null,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0,
      confidence: parsedConversation.confidence,
      reply: "Saya belum cukup yakin perintah itu merujuk ke task/project yang mana. Sebutkan nama project, task, atau worker yang dimaksud.",
    };
  }

  if (parsedConversation.commands.length > 1) {
    const results: Array<Record<string, unknown>> = [];
    let codingTaskCount = 0;

    for (const command of parsedConversation.commands) {
      const childInput = { ...executionInput, message: command };
      const directAccountRequest = parseDirectChatGptAccountRequest(command);
      if (directAccountRequest) {
        results.push(await startDirectChatGptAccountWork(childInput, directAccountRequest));
        continue;
      }
      const decision = classifyAiCoreChatDispatch(command);

      if (decision.kind === "INFRA_OPERATION") {
        const result = await runInfrastructureOperation(command);
        if (result) {
          results.push({ ...result, executionLane: "NO_WORKER" });
          continue;
        }
      }

      if (decision.kind === "GITHUB_OPERATION") {
        const result = await runGitHubOperation(command, input.repository);
        if (result) {
          results.push({ ...result, executionLane: "NO_WORKER" });
          continue;
        }
      }

      if (decision.kind === "REMOTE_READONLY") {
        const result = await maybeRunRemoteWorkerPreset(
          { ...input, message: command },
          decision.preset,
        );
        if (result) {
          results.push({ ...result, executionLane: "TARGETED" });
          continue;
        }
      }

      if (decision.kind === "EXTERNAL_AGENT") {
        results.push(await startExternalAgentWork(
          childInput,
          decision.externalAgentClientId ?? OPENCLAW_AGENT_CLIENT_ID,
        ));
        continue;
      }

      if (decision.kind === "GITHUB_DIRECT_REQUIRED") {
        results.push({
          ...(await startAgentTask(childInput)),
          executionLane: "CODING",
        });
        continue;
      }

      if (decision.kind === "CONTROL_PLANE") {
        if (!input.projectName || !input.repository || !input.branch) {
          results.push({
            kind: "validation",
            executionLane: "CODING",
            reply:
              "Sub-perintah coding membutuhkan Project, Repository, dan Branch.",
          });
          continue;
        }
        codingTaskCount += 1;
        results.push({
          ...(await startAgentTask(childInput)),
          executionLane: "CODING",
        });
        continue;
      }

      results.push({
        ...(await answerAskMode(
          command,
          input.modelPolicy,
          input.context ?? [],
          command,
          teacherScope,
        )),
        executionLane: decision.executionLane,
      });
    }

    return {
      kind: "multi_route",
      route: "BOUNDED_CONTROL_PLANE",
      provider: null,
      model: null,
      usage: null,
      estimatedCostUsd: 0,
      confidence: parsedConversation.confidence,
      codingTaskCount,
      noWorkerCount: results.filter((item) => item["executionLane"] === "NO_WORKER").length,
      reply:
        codingTaskCount > 0
          ? `${results.length} sub-perintah diproses; hanya ${codingTaskCount} yang membutuhkan coding worker.`
          : `${results.length} sub-perintah diproses tanpa membuat coding task.`,
      results,
    };
  }

  const dbMutation = await runAdminDbMutationOperation(input.message);
  if (dbMutation) {
    return {
      ...dbMutation,
      workload: "DATA_MUTATION",
      costClass: "ZERO",
      autoRouted: true,
      dispatch: "DB_MUTATION",
      dispatchReason: "Explicit SQL mutation executed by the AI Core database executor.",
    };
  }

  const decision = classifyAiCoreChatDispatch(contextualCommand);
  const routingMeta = {
    workload: decision.workload.workload,
    costClass: decision.workload.costClass,
    autoRouted: true,
    dispatch: decision.kind,
    dispatchReason: decision.reason,
    executionLane: decision.executionLane,
  };

  if (decision.kind === "INFRA_OPERATION") {
    const result = await runInfrastructureOperation(input.message);
    if (result) return { ...result, ...routingMeta };
  }

  if (decision.kind === "GITHUB_OPERATION") {
    const result = await runGitHubOperation(input.message, input.repository);
    if (result) return { ...result, ...routingMeta };
  }

  if (decision.kind === "GITHUB_DIRECT_REQUIRED") {
    return { ...(await startAgentTask({ ...executionInput, message: contextualCommand })), ...routingMeta };
  }

  if (decision.kind === "CONTROL_PLANE") {
    const result = await startAgentTask({ ...executionInput, message: contextualCommand });
    return { ...result, ...routingMeta };
  }

  if (decision.kind === "EXTERNAL_AGENT") {
    const external = await startExternalAgentWork(
      { ...executionInput, message: contextualCommand },
      decision.externalAgentClientId ?? OPENCLAW_AGENT_CLIENT_ID,
    );
    return { ...external, ...routingMeta };
  }

  if (decision.kind === "REMOTE_READONLY") {
    const remote = await maybeRunRemoteWorkerPreset(
      { ...input, message: contextualCommand },
      decision.preset,
    );
    if (remote) return { ...remote, ...routingMeta };
  }

  const answer = await answerAskMode(
    executionInput.message,
    input.modelPolicy,
    input.context ?? [],
    input.message,
    teacherScope,
  );
  return { ...routingMeta, ...answer };
}

router.get("/ai/core-chat/connector/openapi.json", (_req, res): void => {
  const serverUrl =
    process.env["AI_CORE_PUBLIC_BASE_URL"]?.trim() ||
    process.env["PUBLIC_APP_URL"]?.trim() ||
    "https://aicore.cstlogistic.co.id";

  res.json({
    openapi: "3.1.0",
    info: {
      title: "AI Core Direct Command Connector",
      version: "1.0.0",
      description:
        "Scoped connector for submitting text instructions to AI Core Chat and reading coding-task progress. The connector key cannot access general admin/database endpoints.",
    },
    servers: [{ url: serverUrl.replace(/\/$/, "") + "/api" }],
    components: {
      securitySchemes: {
        aiCoreConnectorKey: {
          type: "apiKey",
          in: "header",
          name: "x-ai-core-connector-key",
        },
      },
      schemas: {
        CommandRequest: {
          type: "object",
          additionalProperties: false,
          required: ["message", "mode"],
          properties: {
            message: { type: "string", minLength: 1, maxLength: 50000 },
            mode: { type: "string", const: "agent" },
            modelPolicy: {
              type: "string",
              enum: ["economy", "smart", "auto", "cloud"],
              default: "smart",
            },
            projectName: { type: "string", default: "Core AI Foundation" },
            repository: {
              type: "string",
              default: "Travelintrips/Core-AI-Foundation",
            },
            branch: { type: "string", default: "main" },
            priority: { type: "integer", minimum: 0, maximum: 100, default: 50 },
            conversationId: { type: "string" },
            source: { type: "string", const: "text" },
          },
        },
      },
    },
    security: [{ aiCoreConnectorKey: [] }],
    paths: {
      "/ai/core-chat/messages": {
        post: {
          operationId: "sendAiCoreCommand",
          summary: "Send a text command directly to AI Core",
          description:
            "Submit an execution instruction through AI Core Chat agent mode. Returns a taskId/taskNumber when routed to Coding Orchestrator.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CommandRequest" },
              },
            },
          },
          responses: {
            "200": { description: "Command handled synchronously" },
            "202": { description: "Command accepted as an AI Core task" },
            "400": { description: "Invalid request" },
            "401": { description: "Invalid or missing connector key" },
            "503": { description: "AI Core temporarily unavailable" },
          },
        },
      },
      "/ai/core-chat/tasks/{id}/progress": {
        get: {
          operationId: "getAiCoreTaskProgress",
          summary: "Read AI Core coding-task progress",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ],
          responses: {
            "200": { description: "Current task progress" },
            "400": { description: "Invalid task id" },
            "401": { description: "Invalid or missing connector key" },
            "404": { description: "Task not found" },
          },
        },
      },
    },
  });
});

router.get("/ai/core-chat/config", async (_req, res): Promise<void> => {
  const [local] = await Promise.all([
    resolveLocalSelection().catch((error: unknown) => ({
      ok: false as const,
      message: error instanceof Error ? error.message : String(error),
    })),
  ]);
  const modelConfig = describePreferredCodingModelConfig();
  const runtime = getAutonomousRuntimeStatus();
  const textCostPolicy = describeAiCoreChatTextCostPolicy();

  res.json({
    textCloudCostPolicy: textCostPolicy,
    defaultMode: DEFAULT_AI_CORE_CHAT_MODE,
    modes: ["auto", "ask", "agent"],
    autoRouting: {
      answer: ["DETERMINISTIC", "CHAT", "REASONING"],
      remoteReadonly: ["REVIEW"],
      infrastructure: ["GCP", "HOSTINGER", "EXTERNAL_AGENT_STATUS"],
      externalAgent: ["EXPLICIT_OPENCLAW_DELEGATION"],
      controlPlane: ["CRITICAL_ACTION", "EXPLICIT_CODING_ORCHESTRATOR_ONLY"],
      githubDirectDefault: ["CODING", "SOURCE_CHANGE"],
      criticalApprovalPreserved: true,
    },
    defaultModelPolicy: "smart",
    routing: ["NO_LLM", "DATA_TOOL", "LEARNED_MEMORY", "SMART_CLOUD", "LOCAL", "CLOUD"],
    chatPrimary: {
      provider: configuredChatPrimaryProvider(),
      model: configuredChatPrimaryModel(),
      providerConfigured: Boolean(getProviderApiKey(configuredChatPrimaryProvider())),
      strategy: textCostPolicy.cloudTextBlocked
        ? "cloud-text-blocked; existing deterministic/local handling only"
        : "history-first -> OpenAI-primary -> cloud fallback -> local fallback",
    },
    streaming: {
      enabled: true,
      endpoint: "/api/ai/core-chat/messages/stream",
      defaultPolicy: "smart",
      cloudProviders: ["openai", "anthropic", "gemini", "mistral"],
    },
    voice: {
      enabled: AI_CORE_VOICE_ENABLED,
      input: "browser-speech-recognition",
      output: "browser-speech-synthesis",
      language: "id-ID",
      presets: ["auto", "male", "female_soft", "female_firm", "cloned"],
      cloneProvider: "elevenlabs",
      cloneProviderConfigured: Boolean(getProviderApiKey("elevenlabs")),
      libraryProvider: "elevenlabs",
      libraryProviderConfigured: Boolean(getProviderApiKey("elevenlabs")),
      libraryEndpoint: "/api/ai/core-chat/voices",
      transcriptEndpoint: "/api/ai/core-chat/messages",
      whatsappVoiceSourceReserved: true,
      secretsRedactedBeforePersistence: true,
      realtime: {
        available: isAiCoreRealtimeVoiceConfigured(),
        transport: "webrtc",
        provider: "openai",
        model: DEFAULT_AI_CORE_REALTIME_MODEL,
        voice: DEFAULT_AI_CORE_REALTIME_VOICE,
        sessionEndpoint: "/api/ai/core-chat/realtime/session",
        ephemeralCredentials: true,
        semanticVad: true,
        bargeIn: true,
        fallback: "standard",
      },
    },
    imageUpload: {
      enabled: true,
      mimeTypes: ["image/jpeg", "image/png", "image/webp"],
      maxBytes: 5 * 1024 * 1024,
      visionProvider: "openai",
      visionModel: process.env["AI_CORE_VISION_MODEL"]?.trim() || "gpt-6-luna",
      providerConfigured: Boolean(getProviderApiKey("openai")),
      persisted: false,
    },
    learning: {
      version: 2,
      explicitRules: true,
      openAiTeacherMemory: true,
      teacherReuseRoute: "LEARNED_MEMORY",
      teacherReuseCostTokens: 0,
      teacherTtlDays: 30,
      excludesDynamicQuestions: true,
      secretsRedacted: true,
    },
    workloadRouting: describeAiCoreWorkloadRouting(),
    local: local.ok
      ? {
          ready: true,
          provider: local.selection.provider.slug,
          model: local.selection.model.modelId,
        }
      : { ready: false, error: local.message },
    autonomous: runtime,
    codingModel: modelConfig,
    secretsExposed: false,
  });
});

router.post("/ai/core-chat/realtime/session", async (_req, res): Promise<void> => {
  if (!AI_CORE_VOICE_ENABLED) {
    res.status(503).json({ error: "Voice sementara dinonaktifkan.", available: false });
    return;
  }
  if (!isAiCoreRealtimeVoiceConfigured()) {
    res.status(503).json({ error: "Realtime voice belum dikonfigurasi.", available: false, provider: "openai" });
    return;
  }
  try {
    const session = await createAiCoreRealtimeSession();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    res.status(201).json({
      available: true, transport: "webrtc", provider: "openai",
      model: session.model, voice: session.voice,
      clientSecret: session.clientSecret, expiresAt: session.expiresAt,
      webrtcUrl: session.webrtcUrl,
    });
  } catch (error) {
    logger.warn({ err: safeProviderFailure(error) }, "[ai-core-chat] realtime session creation failed");
    res.status(503).json({ error: safeProviderFailure(error), available: false });
  }
});

router.get("/ai/core-chat/voices", async (_req, res): Promise<void> => {
  if (!AI_CORE_VOICE_ENABLED) {
    res.status(503).json({ error: "Voice sementara dinonaktifkan.", enabled: false });
    return;
  }
  const apiKey = getProviderApiKey("elevenlabs");
  if (!apiKey) {
    res.status(503).json({ error: "Voice provider belum dikonfigurasi.", providerConfigured: false });
    return;
  }
  try {
    const response = await fetch("https://api.elevenlabs.io/v1/voices", {
      headers: { "xi-api-key": apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`ElevenLabs voice library failed (HTTP ${response.status}): ${safeProviderFailure(await response.text().catch(() => ""))}`);
    }
    const payload = await response.json() as { voices?: Array<Record<string, unknown>> };
    const voices = (payload.voices ?? []).map((voice) => {
      const labels = voice["labels"] && typeof voice["labels"] === "object"
        ? voice["labels"] as Record<string, unknown>
        : {};
      return {
        voiceId: typeof voice["voice_id"] === "string" ? voice["voice_id"] : "",
        name: typeof voice["name"] === "string" ? voice["name"] : "Voice",
        category: typeof voice["category"] === "string" ? voice["category"] : null,
        gender: typeof labels["gender"] === "string" ? labels["gender"] : null,
        age: typeof labels["age"] === "string" ? labels["age"] : null,
        accent: typeof labels["accent"] === "string" ? labels["accent"] : null,
        description: typeof labels["description"] === "string" ? labels["description"] : null,
        previewUrl: typeof voice["preview_url"] === "string" ? voice["preview_url"] : null,
      };
    }).filter((voice) => voice.voiceId);
    res.status(200).json({
      provider: "elevenlabs",
      voices,
      defaultVoiceId: process.env["AI_CORE_DEFAULT_VOICE_ID"]?.trim() || null,
    });
  } catch (error) {
    res.status(503).json({ error: safeProviderFailure(error) });
  }
});

router.post("/ai/core-chat/voices/:voiceId/preview", async (req, res): Promise<void> => {
  if (!AI_CORE_VOICE_ENABLED) {
    res.status(503).json({ error: "Voice sementara dinonaktifkan.", enabled: false });
    return;
  }
  const voiceId = String(req.params["voiceId"] ?? "").trim();
  const text = typeof req.body?.text === "string" && req.body.text.trim()
    ? req.body.text.trim().slice(0, 400)
    : "Halo, ini contoh suara AI Core. Silakan pilih suara yang paling nyaman.";
  if (!voiceId) {
    res.status(400).json({ error: "voiceId wajib diisi." });
    return;
  }
  const apiKey = getProviderApiKey("elevenlabs");
  if (!apiKey) {
    res.status(503).json({ error: "Voice provider belum dikonfigurasi." });
    return;
  }
  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: { "xi-api-key": apiKey, "content-type": "application/json", accept: "audio/mpeg" },
        body: JSON.stringify({
          text,
          model_id: process.env["AI_CORE_VOICE_CLONE_MODEL"]?.trim() || "eleven_multilingual_v2",
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) {
      throw new Error(`ElevenLabs voice preview failed (HTTP ${response.status}): ${safeProviderFailure(await response.text().catch(() => ""))}`);
    }
    const audio = Buffer.from(await response.arrayBuffer());
    res.status(200).json({
      voiceId,
      audioBase64: audio.toString("base64"),
      mimeType: "audio/mpeg",
      provider: "elevenlabs",
    });
  } catch (error) {
    res.status(503).json({ error: safeProviderFailure(error) });
  }
});

router.post("/ai/core-chat/voices/:voiceId/speak", async (req, res): Promise<void> => {
  if (!AI_CORE_VOICE_ENABLED) {
    res.status(503).json({ error: "Voice sementara dinonaktifkan.", enabled: false });
    return;
  }
  const voiceId = String(req.params["voiceId"] ?? "").trim();
  if (voiceId.length < 4 || voiceId.length > 200) {
    res.status(400).json({ error: "voiceId tidak valid." });
    return;
  }
  const parsed = VoiceLibrarySpeakRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Text voice library tidak valid." });
    return;
  }
  const apiKey = getProviderApiKey("elevenlabs");
  if (!apiKey) {
    res.status(503).json({ error: "Voice provider belum dikonfigurasi." });
    return;
  }
  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: {
          "xi-api-key": apiKey,
          "content-type": "application/json",
          accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text: parsed.data.text,
          model_id: process.env["AI_CORE_VOICE_CLONE_MODEL"]?.trim() || "eleven_multilingual_v2",
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `ElevenLabs voice synthesis failed (HTTP ${response.status}): ${safeProviderFailure(await response.text().catch(() => ""))}`,
      );
    }
    const audio = Buffer.from(await response.arrayBuffer());
    res.status(200).json({
      voiceId,
      audioBase64: audio.toString("base64"),
      mimeType: "audio/mpeg",
      provider: "elevenlabs",
    });
  } catch (error) {
    res.status(503).json({ error: safeProviderFailure(error) });
  }
});

router.post("/ai/core-chat/voice-clone/enroll", async (req, res): Promise<void> => {
  if (!AI_CORE_VOICE_ENABLED) {
    res.status(503).json({ error: "Voice sementara dinonaktifkan.", enabled: false });
    return;
  }

  const parsed = VoiceCloneEnrollRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const apiKey = getProviderApiKey("elevenlabs");
  if (!apiKey) {
    res.status(503).json({
      error: "Voice cloning provider belum dikonfigurasi. Tambahkan ELEVENLABS_API_KEY di environment production.",
      providerConfigured: false,
    });
    return;
  }

  try {
    const audio = decodeBase64Audio(parsed.data.audioBase64);
    const form = new FormData();
    form.append("name", parsed.data.name);
    form.append(
      "files",
      new Blob([new Uint8Array(audio)], { type: parsed.data.mimeType }),
      "ai-core-voice-sample",
    );
    form.append("remove_background_noise", "false");
    form.append(
      "description",
      "Voice clone for authenticated AI Core Chat user. Enrollment submitted with explicit consent.",
    );

    const response = await fetch("https://api.elevenlabs.io/v1/voices/add", {
      method: "POST",
      headers: { "xi-api-key": apiKey },
      body: form,
    });
    if (!response.ok) {
      throw new Error(
        `ElevenLabs enrollment failed (HTTP ${response.status}): ` +
          safeProviderFailure(await response.text().catch(() => "")),
      );
    }
    const payload = await response.json() as Record<string, unknown>;
    const voiceId = typeof payload["voice_id"] === "string" ? payload["voice_id"] : "";
    if (!voiceId) throw new Error("Voice provider tidak mengembalikan voice id.");

    res.status(201).json({
      voiceId,
      requiresVerification: payload["requires_verification"] === true,
      provider: "elevenlabs",
      samplePersistedByAiCore: false,
    });
  } catch (error) {
    res.status(503).json({ error: safeProviderFailure(error) });
  }
});

router.post("/ai/core-chat/voice-clone/speak", async (req, res): Promise<void> => {
  if (!AI_CORE_VOICE_ENABLED) {
    res.status(503).json({ error: "Voice sementara dinonaktifkan.", enabled: false });
    return;
  }

  const parsed = VoiceCloneSpeakRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const apiKey = getProviderApiKey("elevenlabs");
  if (!apiKey) {
    res.status(503).json({ error: "Voice cloning provider belum dikonfigurasi." });
    return;
  }

  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(parsed.data.voiceId)}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: {
          "xi-api-key": apiKey,
          "content-type": "application/json",
          accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text: parsed.data.text,
          model_id: process.env["AI_CORE_VOICE_CLONE_MODEL"]?.trim() || "eleven_multilingual_v2",
        }),
      },
    );
    if (!response.ok) {
      throw new Error(
        `ElevenLabs TTS failed (HTTP ${response.status}): ` +
          safeProviderFailure(await response.text().catch(() => "")),
      );
    }
    const audio = Buffer.from(await response.arrayBuffer());
    res.status(200).json({
      audioBase64: audio.toString("base64"),
      mimeType: "audio/mpeg",
      provider: "elevenlabs",
    });
  } catch (error) {
    res.status(503).json({ error: safeProviderFailure(error) });
  }
});

router.post("/ai/core-chat/whatsapp/e2e", async (_req, res): Promise<void> => {
  const secret = (process.env["AI_CODING_WA_INCOMING_SECRET"] ?? "").trim();
  const senderConfig = (
    process.env["AI_CORE_WA_ALLOWED_SENDERS"] ??
    process.env["AI_CODING_WA_ALLOWED_SENDERS"] ??
    ""
  ).trim();
  const sender = senderConfig
    .split(",")
    .map((value) => value.replace(/\D/g, ""))
    .find(Boolean) ?? "";
  if (!secret || !sender) {
    res.status(503).json({
      ok: false,
      error: "AI_CORE_WA_E2E_NOT_CONFIGURED",
      configured: {
        incomingSecret: Boolean(secret),
        allowedSender: Boolean(sender),
      },
    });
    return;
  }

  const incomingMessageId = `e2e-voice-${randomUUID()}`;

  try {
    // Use a checked-in deterministic speech fixture instead of calling a TTS
    // provider. Production verification must validate our WhatsApp voice path,
    // not fail because an unrelated fixture provider is rate-limited.
    const fixture = await import("../fixtures/aiCoreWhatsappVoiceE2eFixture.js");
    const audio = Buffer.from(fixture.AI_CORE_WA_E2E_VOICE_WAV_BASE64, "base64");
    if (!audio.length || audio.length > 2 * 1024 * 1024) {
      throw new Error("WhatsApp voice E2E fixture has an invalid size.");
    }

    const payload = {
      event: "message.received",
      ...(process.env["AI_CORE_WA_E2E_DEVICE_ID"]?.trim()
        ? { deviceId: process.env["AI_CORE_WA_E2E_DEVICE_ID"]!.trim() }
        : {}),
      senderPhone: sender,
      voiceNote: {
        mimeType: "audio/wav",
        base64: audio.toString("base64"),
        ptt: true,
        seconds: 1,
        byteLength: audio.length,
      },
      message: {
        key: {
          id: incomingMessageId,
          remoteJid: `${sender}@s.whatsapp.net`,
          fromMe: false,
        },
        message: {
          audioMessage: {
            mimetype: "audio/wav",
            ptt: true,
            seconds: 1,
          },
        },
      },
    };

    const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
    const signature = createHmac("sha256", secret).update(rawBody).digest("hex");
    const webhookResponse = await fetch(
      `${resolveAiCoreInternalBaseUrl()}/api/ai/coding/whatsapp/webhook`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cst-wa-signature": signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(120_000),
      },
    );
    const webhookBody = await webhookResponse.json().catch(() => null) as
      | Record<string, unknown>
      | null;

    const outboundMessageId =
      webhookBody && typeof webhookBody["messageId"] === "string"
        ? webhookBody["messageId"]
        : null;
    if (
      !webhookResponse.ok ||
      webhookBody?.["kind"] !== "AI_CORE_CHAT" ||
      webhookBody?.["replied"] !== true ||
      webhookBody?.["inputSource"] !== "whatsapp_voice" ||
      !outboundMessageId
    ) {
      const webhookDelivery =
        webhookBody?.["delivery"] &&
        typeof webhookBody["delivery"] === "object" &&
        !Array.isArray(webhookBody["delivery"])
          ? webhookBody["delivery"] as Record<string, unknown>
          : null;
      res.status(502).json({
        ok: false,
        error: "AI_CORE_WA_E2E_WEBHOOK_FAILED",
        mode: "voice_note",
        webhookStatus: webhookResponse.status,
        kind: webhookBody?.["kind"] ?? null,
        replied: webhookBody?.["replied"] ?? false,
        inputSource: webhookBody?.["inputSource"] ?? null,
        route: webhookBody?.["route"] ?? null,
        deliveryStatus:
          typeof webhookDelivery?.["status"] === "string"
            ? webhookDelivery["status"]
            : null,
        deliveryGatewayStatus:
          typeof webhookDelivery?.["gatewayStatus"] === "number"
            ? webhookDelivery["gatewayStatus"]
            : null,
      });
      return;
    }

    const delivery = await waitForCodingWhatsappDelivery(outboundMessageId, {
      // Gateway sends use bounded retries with exponential backoff. A healthy
      // fourth attempt can complete around the one-minute mark, so do not
      // declare delivery failure before the configured retry window is exhausted.
      timeoutMs: 90_000,
      pollIntervalMs: 1_000,
    });
    if (delivery.status !== "sent") {
      res.status(502).json({
        ok: false,
        error: "AI_CORE_WA_E2E_DELIVERY_FAILED",
        mode: "voice_note",
        webhookStatus: webhookResponse.status,
        route: webhookBody?.["route"] ?? null,
        delivery,
        senderSuffix: sender.slice(-4),
      });
      return;
    }

    res.status(200).json({
      ok: true,
      mode: "voice_note",
      inputSource: "whatsapp_voice",
      fixtureModel: "checked-in-wav",
      webhookStatus: webhookResponse.status,
      route: webhookBody?.["route"] ?? null,
      provider: webhookBody?.["provider"] ?? null,
      model: webhookBody?.["model"] ?? null,
      senderSuffix: sender.slice(-4),
      delivery: {
        status: delivery.status,
        messageId: delivery.messageId,
        sentAt: delivery.sentAt ?? null,
        waMessageId: delivery.waMessageId ?? null,
      },
    });
  } catch (error) {
    res.status(503).json({
      ok: false,
      error: "AI_CORE_WA_E2E_REQUEST_FAILED",
      mode: "voice_note",
      detail: safeProviderFailure(error),
      senderSuffix: sender.slice(-4),
    });
  }
});

const AiCoreActivityQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  conversationId: z.string().trim().min(1).max(200).optional(),
});

router.get("/ai/core-chat/activity", async (req, res): Promise<void> => {
  const parsed = AiCoreActivityQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  try {
    const items = await listAiCoreChatActivity({
      conversationId: parsed.data.conversationId ?? null,
      limit: parsed.data.limit,
    });
    res.json({
      items,
      count: items.length,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error }, "[ai-core-chat] failed to list ChatGPT ↔ AI Core activity");
    res.status(503).json({ error: "AI Core activity timeline is temporarily unavailable." });
  }
});

router.get("/ai/core-chat/capabilities", async (_req, res): Promise<void> => {
  const registry = await getAiCoreCapabilityRegistrySnapshot();
  res.status(200).json(registry);
});

router.get("/ai/core-chat/databases/metadata", async (_req, res): Promise<void> => {
  try {
    const metadata = await inspectAdminDbSchemaCatalog();
    res.status(200).json({ ...metadata, secretsExposed: false });
  } catch (error) {
    res.status(503).json({ error: sanitizeAdminDbError(error), secretsExposed: false });
  }
});

router.get("/ai/core-chat/data-tools/readiness", async (_req, res): Promise<void> => {
  try {
    const readiness = await getAiCoreDataToolReadiness();
    res.status(200).json(readiness);
  } catch (error) {
    res.status(200).json({
      status: "degraded",
      tools: {
        sportCenterBookingLookup: {
          ready: false,
          missing: ["readiness_query_failed"],
        },
        tenantOutstandingSummary: {
          ready: false,
          missing: ["readiness_query_failed"],
        },
      },
      warning: safeProviderFailure(error),
    });
  }
});

router.post("/ai/core-chat/messages/stream", async (req, res): Promise<void> => {
  const parsed = ChatRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  if (/^\/job(?:\s|$)/i.test(parsed.data.message.trim()) &&
      !(isDevInternalOnly() && parseBoundB00103Job(parsed.data.message)) && !parseInternalDevJob(parsed.data.message)) {
    res.status(400).json({ error: "INVALID_DEV_JOB_COMMAND" });
    return;
  }
  if (parsed.data.mode === "agent") {
    res.status(400).json({
      error: "Streaming endpoint supports Ask/Auto only; Agent Mode uses the control-plane endpoint.",
    });
    return;
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);

  try {
    const simpleWakeCommand = !parsed.data.image
      ? ((isDevInternalOnly() ? parseBoundB00103Job(parsed.data.message) : null) ?? parseInternalDevJob(parsed.data.message) ?? parseChatGptWakeCommand(parsed.data.message))
      : null;
    if (simpleWakeCommand) {
      writeBufferedChatStream(res, await startSimpleChatGptWake(simpleWakeCommand, req.hostname,
          parsed.data.conversationId?.startsWith("ai-engine-oauth:") ? parsed.data.conversationId : undefined,
          parsed.data.message.trim().startsWith("/job") && simpleWakeCommand.accountAlias === "GPT02"
            ? "openclaw-dell-chatgpt-wake-dev" : undefined));
      return;
    }

    // Explicit coding in AI Core Chat streams is delegated to the authenticated
    // controlled task lane; never streamed as an unverified LLM coding answer.
    const streamCoding = classifyAiCoreChatDispatch(parsed.data.message);
    if (streamCoding.kind === "GITHUB_DIRECT_REQUIRED" ||
        (streamCoding.kind === "CONTROL_PLANE" && streamCoding.workload.workload === "CODING")) {
      writeBufferedChatStream(res, await startAgentTask(parsed.data));
      return;
    }
    const scope = {
      sessionId: parsed.data.conversationId ?? null,
      projectName: parsed.data.projectName ?? null,
      repository: parsed.data.repository ?? null,
      branch: parsed.data.branch ?? null,
    };
    const safeMessage = redactConversationText(parsed.data.message);
    const explicitContext = sanitizeConversationContext(parsed.data.context);
    const recoveredContext =
      explicitContext.length === 0 && parsed.data.conversationId
        ? await retrieveRecentChatContext(scope).catch(() => [])
        : [];
    const safeContext =
      explicitContext.length > 0
        ? explicitContext
        : sanitizeConversationContext(recoveredContext);
    await recordChatLearningEvent({
      role: "user",
      content: safeMessage,
      scope,
      metadata: { mode: parsed.data.mode, modelPolicy: parsed.data.modelPolicy, streaming: true, source: parsed.data.source, imageAttached: Boolean(parsed.data.image) },
    }).catch(() => undefined);
    await promoteExplicitChatLearning(safeMessage, scope).catch(() => false);
    const learnings = await retrieveChatLearnings(scope).catch(() => []);
    let effectiveMessage = appendLearningsToMessage(safeMessage, learnings);
    if (parsed.data.image) {
      const vision = await analyzeChatImage(parsed.data.image, safeMessage);
      effectiveMessage = withImageContext(effectiveMessage, vision.description);
    }

    if (
      !parsed.data.image &&
      isImageRouterConfigured() &&
      isDirectImageGenerationRequest(safeMessage)
    ) {
      const result = await runDirectImageGeneration(safeMessage);
      writeBufferedChatStream(res, result);
      return;
    }

    const directConversationEvent =
      !parsed.data.image
        ? parseDirectConversationEventRequest(safeMessage)
        : null;
    if (directConversationEvent) {
      const result = await executeDirectConversationEvent(directConversationEvent);
      writeBufferedChatStream(res, result);
      return;
    }

    const directOpenClawPcCommand =
      !parsed.data.image
        ? (parseOpenClawPcCodingRequest(safeMessage) ?? parseDirectOpenClawPcCommand(safeMessage))
        : null;
    if (directOpenClawPcCommand) {
      const result = await startExternalAgentWork(
        { ...parsed.data, message: safeMessage, context: safeContext },
        OPENCLAW_AGENT_CLIENT_ID,
        req.internalUser ? String(req.internalUser.id) : undefined,
      );
      writeBufferedChatStream(res, result);
      return;
    }

    if (parsed.data.mode === "auto") {
      const rawInput = { ...parsed.data, message: safeMessage, context: safeContext };
      const effectiveInput = {
        ...parsed.data,
        message: effectiveMessage,
        context: safeContext,
      };
      const dispatch = classifyAiCoreChatDispatch(rawInput.message);

      if (
        extractExplicitAdminMutationSql(rawInput.message) ||
        dispatch.kind !== "ANSWER"
      ) {
        const result = await runAutoMode(
          rawInput,
          effectiveInput,
          !parsed.data.image && safeContext.length === 0 ? scope : null,
        );
        writeBufferedChatStream(res, result);
        return;
      }
    }

    await streamAskMode(
      effectiveMessage,
      parsed.data.modelPolicy,
      res,
      controller.signal,
      safeContext,
      safeMessage,
      !parsed.data.image && safeContext.length === 0 ? scope : null,
    );
  } catch (error) {
    if (!controller.signal.aborted && !res.writableEnded) {
      writeStreamEvent(res, "error", {
        message: "AI Core Chat streaming request failed.",
        warning:
          error instanceof Error
            ? safeProviderFailure(error)
            : "Unknown streaming failure.",
      });
      writeStreamEvent(res, "done", {
        usage: null,
        incomplete: true,
      });
    }
  } finally {
    res.removeListener("close", abort);
    if (!res.writableEnded) res.end();
  }
});

router.post("/ai/core-chat/messages", async (req, res): Promise<void> => {
  const parsed = ChatRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const simpleWakeCommand = !parsed.data.image
    ? ((isDevInternalOnly() ? parseBoundB00103Job(parsed.data.message) : null) ?? parseInternalDevJob(parsed.data.message) ?? parseChatGptWakeCommand(parsed.data.message))
    : null;

  if (/^\/job(?:\s|$)/i.test(parsed.data.message.trim()) && !simpleWakeCommand) {
    res.status(400).json({ error: "INVALID_DEV_JOB_COMMAND" });
    return;
  }
  // Refuse source-changing coding at the chat boundary in every mode,
  // rather than returning the ambiguous internal NO_WORKER routing lane.

  if (parsed.data.mode === "agent" && (parsed.data.source === "voice" || parsed.data.source === "whatsapp_voice")) {
    // Keep the required @ authorization marker while normalizing spoken wake words.
    const authorized = parsed.data.message.trim().startsWith("@");
    const spokenCommand = authorized ? parsed.data.message.trim().slice(1).trim() : parsed.data.message;
    const normalizedVoice = normalizeVoiceAgentCommand(spokenCommand);
    if (!normalizedVoice.wakeWordMatched) {
      res.status(403).json({
        error: "Execution blocked: voice commands must begin with Hi, Hai, or Hey.",
        blocked: true,
        reason: "missing_voice_execution_prefix",
        requiredPrefix: "Hi",
        acceptedSpeechVariants: ["Hi", "Hai", "Hey"],
      });
      return;
    }
    parsed.data.message = authorized ? "@"+normalizedVoice.command : normalizedVoice.command;
    if (!parsed.data.message) {
      res.status(400).json({ error: "Voice command is empty after Hi prefix." });
      return;
    }
  }

  if (parsed.data.mode === "agent" && !simpleWakeCommand && !parsed.data.message.trim().startsWith("@")) {
    res.status(403).json({
      error: "Execution blocked: commands must begin with @.",
      blocked: true,
      reason: "missing_execution_prefix",
      requiredPrefix: "@",
    });
    return;
  }

  try {
    const scope = {
      sessionId: parsed.data.conversationId ?? null,
      projectName: parsed.data.projectName ?? null,
      repository: parsed.data.repository ?? null,
      branch: parsed.data.branch ?? null,
    };
    const safeMessage = redactConversationText(parsed.data.message);
    const explicitContext = sanitizeConversationContext(parsed.data.context);
    const recoveredContext =
      explicitContext.length === 0 && parsed.data.conversationId
        ? await retrieveRecentChatContext(scope).catch(() => [])
        : [];
    const safeContext =
      explicitContext.length > 0
        ? explicitContext
        : sanitizeConversationContext(recoveredContext);
    await recordChatLearningEvent({
      role: "user",
      content: safeMessage,
      scope,
      metadata: { mode: parsed.data.mode, modelPolicy: parsed.data.modelPolicy, source: parsed.data.source, imageAttached: Boolean(parsed.data.image) },
    }).catch(() => undefined);
    await promoteExplicitChatLearning(safeMessage, scope).catch(() => false);

    const learnings = await retrieveChatLearnings(scope).catch(() => []);
    let effectiveMessage = appendLearningsToMessage(safeMessage, learnings);
    if (parsed.data.image) {
      const vision = await analyzeChatImage(parsed.data.image, safeMessage);
      effectiveMessage = withImageContext(effectiveMessage, vision.description);
    }
    const effectiveInput = {
      ...parsed.data,
      message: effectiveMessage,
      context: safeContext,
    };

    const rawInput = { ...parsed.data, message: safeMessage, context: safeContext };
    const directAccountMessage = rawInput.message.trim().startsWith("@")
      ? rawInput.message.trim().slice(1).trim()
      : rawInput.message;
    const directAccountRequest = !parsed.data.image
      ? parseDirectChatGptAccountRequest(directAccountMessage)
      : null;
    const directAccountTarget = !parsed.data.image
      ? parseDirectChatGptAccountTarget(directAccountMessage)
      : null;
    const directAccountReset = !parsed.data.image
      ? isDirectChatGptAccountReset(rawInput.message)
      : false;
    const inheritedDirectAccountTarget = !parsed.data.image && !directAccountTarget && !directAccountReset
      ? resolveDirectChatGptAccountTargetFromContext(rawInput.context)
      : null;
    const inheritedDirectAccountRequest =
      inheritedDirectAccountTarget && rawInput.message.trim().startsWith("@") && directAccountMessage.length > 0
        ? { target: inheritedDirectAccountTarget, instruction: directAccountMessage }
        : null;
    const rawDispatch = classifyAiCoreChatDispatch(rawInput.message);
    const directConversationEvent =
      !parsed.data.image
        ? parseDirectConversationEventRequest(rawInput.message)
        : null;
    const directOpenClawPcCommand =
      !parsed.data.image
        ? (parseOpenClawPcCodingRequest(rawInput.message) ?? parseDirectOpenClawPcCommand(rawInput.message))
        : null;
    // Explicit DELL commands take precedence over ChatGPT account aliases.
    // A pinned worker is fail-closed: never substitute a legacy account or PC.
    const explicitDellWorker = parsed.data.mode === "agent" &&
      rawInput.message.trim().startsWith("@") &&
      /\bopenclaw-dell-chatgpt-wake-dev\b/i.test(rawInput.message);
    const result =
      explicitDellWorker
        ? await startExternalAgentWork(effectiveInput, "openclaw-dell-chatgpt-wake-dev")
        : simpleWakeCommand
        ? await startSimpleChatGptWake(simpleWakeCommand, req.hostname,
          parsed.data.conversationId?.startsWith("ai-engine-oauth:") ? parsed.data.conversationId : undefined,
          parsed.data.message.trim().startsWith("/job") && simpleWakeCommand.accountAlias === "GPT02"
            ? "openclaw-dell-chatgpt-wake-dev" : undefined)
        : directAccountReset
        ? {
            kind: "external_agent_binding",
            route: "DIRECT_CHATGPT_ACCOUNT_BINDING",
            provider: "openclaw",
            model: null,
            usage: null,
            estimatedCostUsd: 0,
            status: "UNBOUND",
            reply: "Binding akun ChatGPT untuk percakapan ini dilepas. Perintah berikutnya tidak akan mewarisi target akun sebelumnya.",
          }
        : directAccountRequest
        ? await startDirectChatGptAccountWork(
            { ...effectiveInput, message: directAccountMessage },
            directAccountRequest,
          )
        : directAccountTarget
        ? {
            kind: "external_agent_binding",
            route: "DIRECT_CHATGPT_ACCOUNT_BINDING",
            provider: "openclaw",
            model: null,
            usage: null,
            estimatedCostUsd: 0,
            status: "BOUND",
            target: directAccountTarget,
            reply: `Akun ChatGPT DEV ${directAccountTarget} dipilih untuk percakapan ini. Pesan lanjutan cukup diawali @ tanpa mengulang nama akun.`,
          }
        : inheritedDirectAccountRequest
        ? await startDirectChatGptAccountWork(
            { ...effectiveInput, message: directAccountMessage },
            inheritedDirectAccountRequest,
          )
        : directOpenClawPcCommand
        ? await startExternalAgentWork(
            effectiveInput,
            OPENCLAW_AGENT_CLIENT_ID,
            req.internalUser ? String(req.internalUser.id) : undefined,
          )
        : directConversationEvent
        ? await executeDirectConversationEvent(directConversationEvent)
        : effectiveInput.mode !== "agent" &&
      !parsed.data.image &&
      isImageRouterConfigured() &&
      isDirectImageGenerationRequest(rawInput.message)
        ? await runDirectImageGeneration(rawInput.message)
        : effectiveInput.mode === "agent"
        ? (await runGcpBillingStatusOperation(rawInput.message)) ??
          (await runAdminDbMutationOperation(rawInput.message)) ??
          (rawDispatch.kind === "INFRA_OPERATION"
            ? await runInfrastructureOperation(rawInput.message)
            : null) ??
          (rawDispatch.kind === "GITHUB_OPERATION"
            ? await runGitHubOperation(rawInput.message, rawInput.repository)
            : null) ??
          (rawDispatch.kind === "GITHUB_DIRECT_REQUIRED"
            ? await startAgentTask(effectiveInput)
            : null) ??
          (rawDispatch.kind === "EXTERNAL_AGENT"
            ? await startExternalAgentWork(
                effectiveInput,
                rawDispatch.externalAgentClientId ?? OPENCLAW_AGENT_CLIENT_ID,
              )
            : null) ??
          (rawDispatch.kind === "REMOTE_READONLY"
            ? await maybeRunRemoteWorkerPreset(rawInput)
            : null) ??
          await startAgentTask(effectiveInput)
        : (rawDispatch.kind === "GITHUB_DIRECT_REQUIRED" || (rawDispatch.kind === "CONTROL_PLANE" && rawDispatch.workload.workload === "CODING"))
          ? await startAgentTask(effectiveInput)
        : effectiveInput.mode === "ask"
          ? await answerAskMode(
              effectiveInput.message,
              effectiveInput.modelPolicy,
              effectiveInput.context ?? [],
              rawInput.message,
              !parsed.data.image && safeContext.length === 0 ? scope : null,
            )
          : await runAutoMode(
              rawInput,
              effectiveInput,
              !parsed.data.image && safeContext.length === 0 ? scope : null,
            );

    const assistantContent =
      typeof result["reply"] === "string"
        ? result["reply"]
        : JSON.stringify({ kind: result["kind"], status: result["status"] ?? null });
    await recordChatLearningEvent({
      role: "assistant",
      content: redactConversationText(assistantContent),
      scope,
      metadata: {
        route: result["route"] ?? null,
        kind: result["kind"] ?? null,
        status: result["status"] ?? null,
        taskId: result["taskId"] ?? null,
        learningCount: learnings.length,
      },
    }).catch(() => undefined);

    res
      .status(
        result["kind"] === "agent" || result["kind"] === "external_agent"
          ? 202
          : 200,
      )
      .json(result);
  } catch (error) {
    const workerError = error instanceof ExternalAgentDispatchError ? error : null;
    res.status(503).json({
      error: workerError?.message ?? safeProviderFailure(error) ?? "AI Core Chat request failed.",
      ...(workerError ? {
        code: workerError.code,
        reasonCategory: workerError.code === "CAPABILITY_DENIED" ? "SOP_POLICY" : workerError.code === "AGENT_UNAVAILABLE" ? "WORKER_AVAILABILITY" : "REGISTRATION",
        executionLane: "NO_WORKER",
        executed: false,
      } : {}),
    });
  }
});

router.get("/ai/core-chat/external-work/:id", async (req, res): Promise<void> => {
  const commandId = TaskId.safeParse(req.params["id"]);
  if (!commandId.success) {
    res.status(400).json({ error: "Invalid external work id" });
    return;
  }

  const state = await getExternalAgentWorkState(commandId.data);
  if (!state) {
    res.status(404).json({ error: "External work item not found" });
    return;
  }

  res.json(state);
});

router.post("/ai/core-chat/external-work/:commandId/ack", async (req, res): Promise<void> => {
  if (!req.internalUser) {
    res.status(401).json({ error: "Authenticated chat session required" });
    return;
  }
  const parsed = z.object({
    commandId: z.string().uuid(),
    responseId: z.string().uuid(),
    conversationId: z.string().trim().min(1).max(200),
  }).strict().safeParse({
    commandId: req.params["commandId"],
    responseId: req.body?.responseId,
    conversationId: req.body?.conversationId,
  });
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid callback acknowledgment" });
    return;
  }

  const { commandId, responseId, conversationId } = parsed.data;
  const ownerId = String(req.internalUser.id);
  const result = await db.execute(sql`
    UPDATE ai_platform.ai_coding_bridge_responses AS response
    SET acknowledged_at = COALESCE(response.acknowledged_at, NOW())
    FROM ai_platform.ai_coding_bridge_commands AS command
    WHERE response.id = ${responseId}::uuid
      AND response.command_id = ${commandId}::uuid
      AND command.id = response.command_id
      AND command.source = 'ai-core-chat'
      AND command.command_type = 'EXTERNAL_AGENT_WORK'
      AND command.metadata_json ->> 'chatSubmissionOwnerId' = ${ownerId}
      AND command.metadata_json ->> 'conversationId' = ${conversationId}
      AND response.kind IN ('COMPLETED', 'FAILED')
      AND response.kind = command.status
    RETURNING response.id
  `);
  if (!result.rows?.length) {
    res.status(404).json({ error: "Terminal chat callback not found" });
    return;
  }
  res.json({ acknowledged: true });
});

router.get("/ai/core-chat/inbox", async (req, res): Promise<void> => {
  const limit = Math.max(1, Math.min(100, Number(req.query["limit"] ?? 50) || 50));
  try {
    res.json(await listAiCoreChatInboxMessages(limit));
  } catch (error) {
    logger.warn({ error }, "[ai-core-chat] inbox read failed");
    res.status(503).json({ error: "AI Core inbox is temporarily unavailable." });
  }
});

router.post("/ai/core-chat/inbox/read", async (req, res): Promise<void> => {
  const parsed = InboxReadRequest.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  try {
    const updated = await markAiCoreChatInboxRead(parsed.data.ids);
    res.json({ updated });
  } catch (error) {
    logger.warn({ error }, "[ai-core-chat] inbox mark-read failed");
    res.status(503).json({ error: "AI Core inbox could not update read state." });
  }
});

router.get("/ai/core-chat/tasks/:id/progress", async (req, res): Promise<void> => {
  const taskId = TaskId.safeParse(req.params["id"]);
  if (!taskId.success) {
    res.status(400).json({ error: "Invalid task id" });
    return;
  }

  const [task] = await withTransientDatabaseRetry(() => db
    .select()
    .from(aiCodingTasksTable)
    .where(eq(aiCodingTasksTable.id, taskId.data))
    .limit(1),
  { attempts: 3, baseDelayMs: 150 });

  if (!task) {
    res.status(404).json({ error: "Coding task not found" });
    return;
  }

  const [latestRun] = await withTransientDatabaseRetry(() => db
    .select()
    .from(aiCodingRunsTable)
    .where(eq(aiCodingRunsTable.taskId, task.id))
    .orderBy(desc(aiCodingRunsTable.startedAt))
    .limit(1),
  { attempts: 3, baseDelayMs: 150 });

  const [autonomous, approvalSnapshot] = await Promise.all([
    getAutonomousCodingTaskStatus(task.id).catch(() => null),
    db.execute(sql`
      SELECT
        EXISTS (
          SELECT 1
          FROM ai_platform.ai_coding_critical_approvals approval
          WHERE approval.task_id = ${task.id}::uuid
            AND approval.status IN ('PENDING', 'REQUESTED', 'AWAITING_APPROVAL')
        ) AS has_pending_critical_approval,
        EXISTS (
          SELECT 1
          FROM ai_platform.ai_jobs j
          WHERE j.status IN ('queued', 'waiting', 'retrying', 'running')
            AND (
              j.payload_json->>'codingTaskId' = ${task.id}::text
              OR j.payload_json->>'childTaskId' = ${task.id}::text
              OR EXISTS (
                SELECT 1
                FROM ai_platform.ai_coding_workstreams w
                JOIN ai_platform.ai_coding_task_graphs g ON g.id = w.graph_id
                WHERE g.task_id = ${task.id}::uuid
                  AND w.id::text = j.payload_json->>'workstreamId'
              )
            )
        ) AS has_active_job
    `),
  ]);
  const presentedStatus = codingTaskPresentationStatus({
    taskStatus: task.status,
    autonomousStatus:
      autonomous && typeof (autonomous as { status?: unknown }).status === "string"
        ? String((autonomous as { status?: unknown }).status)
        : null,
    latestRunStatus: latestRun?.status ?? null,
    hasActiveRun: latestRun?.status === "RUNNING",
    hasActiveJob:
      (approvalSnapshot.rows?.[0] as { has_active_job?: boolean } | undefined)
        ?.has_active_job === true,
    hasPendingCriticalApproval:
      (approvalSnapshot.rows?.[0] as { has_pending_critical_approval?: boolean } | undefined)
        ?.has_pending_critical_approval === true,
  });

  res.json({
    task: {
      id: task.id,
      taskNumber: task.taskNumber,
      projectName: task.projectName,
      repository: task.repository,
      branch: task.branch,
      status: presentedStatus,
      persistedStatus: task.status,
      resultSummary: task.resultSummary,
      updatedAt: task.updatedAt,
    },
    autonomous,
    latestRun: latestRun
      ? {
          id: latestRun.id,
          agentName: latestRun.agentName,
          status: latestRun.status,
          errorMessage: latestRun.errorMessage,
          startedAt: latestRun.startedAt,
          finishedAt: latestRun.finishedAt,
        }
      : null,
    workspaceUrl: `/coding-workspace/${task.id}`,
  });
});

export default router;
