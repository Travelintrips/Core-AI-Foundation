import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import { and, desc, eq } from "drizzle-orm";
import {
  aiCodingRunsTable,
  aiCodingTasksTable,
  db,
  withTransientDatabaseRetry,
  type AiCodingRun,
  type AiCodingTask,
} from "@workspace/db";
import { logAudit } from "./aiAuditService.js";
import { executeAINoFallback, type ObservabilityContext } from "./aiExecutionService.js";
import { resolvePreferredCodingModel } from "./localCodingAiPreferredModelService.js";
import {
  readProductionCodingModelConfig,
  resolveAlternativeCloudCodingModels,
  type ProductionCodingModelSelection,
} from "./localCodingAiProductionModelService.js";
import { createScheduledOllamaProviderAdapter } from "./localCodingOllamaWorkerProviderService.js";
import {
  CONSTRAINED_MODEL_CAPABILITIES,
  MODEL_INVOCATION_LIMITS,
  ModelInvocationError,
  ProviderInvocationError,
  createConstrainedModelInvocationAdapter,
  type ConstrainedModelInvocationAdapter,
  type ConstrainedModelProvider,
  type ModelInvocationMetadata,
  type ModelTarget,
} from "./localCodingAiModelAdapterService.js";
import {
  LocalAiHandoffError,
  assertApprovedAiHandoffFresh,
  type ApprovedAiHandoffLease,
} from "./localCodingAiHandoffService.js";
import {
  parseLocalCodingAiProposalV1,
  validateLocalCodingAiProposalV1,
  type LocalCodingAiProposalBinding,
  type LocalCodingAiProposalV1,
} from "./localCodingAiProposalContractService.js";
import { localCodingAiProposalV1JsonSchema } from "./localCodingAiProposalJsonSchema.js";
import {
  computeAiProposalRepositoryHash,
  validateAiProposalPolicy,
} from "./localCodingAiProposalPolicyService.js";
import {
  applyAiProposalPatch,
  type AiPatchApplyResult,
} from "./localCodingAiPatchApplierService.js";
import {
  buildLocalCodingAiPrompt,
  LOCAL_CODING_AI_PROMPT_LIMITS,
  type LocalCodingAiPrompt,
} from "./localCodingAiPromptBuilderService.js";
import { prepareRepositoryWorkspace } from "./repositoryAnalyzerService.js";

const execFileAsync = promisify(execFile);
const DEFAULT_MODEL_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;

export type LocalCodingAiExecutionGateErrorKind =
  | "NOT_FOUND"
  | "NOT_READY"
  | "EXPIRED"
  | "REVOKED"
  | "STALE_HEAD"
  | "INVALID_CONTEXT"
  | "MODEL_UNAVAILABLE"
  | "MODEL_FAILED"
  | "INVALID_PROPOSAL"
  | "POLICY_REJECTED"
  | "APPLY_FAILED";

export class LocalCodingAiExecutionGateError extends Error {
  constructor(
    message: string,
    readonly kind: LocalCodingAiExecutionGateErrorKind,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LocalCodingAiExecutionGateError";
  }
}

interface AiExecutionSnapshot {
  task: AiCodingTask;
  orchestratorRun: AiCodingRun;
  payload: Record<string, unknown>;
  runs: AiCodingRun[];
}

interface ReservedAiExecution {
  task: AiCodingTask;
  orchestratorRunId: string;
  run: AiCodingRun;
  created: boolean;
}

export interface ConstrainedAiProposalResult {
  proposal: LocalCodingAiProposalV1;
  metadata: ModelInvocationMetadata;
}

export interface ValidatedAiCandidatePatch {
  proposal: LocalCodingAiProposalV1;
  applyResult: AiPatchApplyResult;
  policyFiles: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parsePayload(logs: string | null): Record<string, unknown> | null {
  if (!logs) return null;
  try {
    const parsed = JSON.parse(logs) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mapHandoffError(error: LocalAiHandoffError): LocalCodingAiExecutionGateError {
  const kind: LocalCodingAiExecutionGateErrorKind =
    error.kind === "NOT_FOUND" ||
    error.kind === "NOT_READY" ||
    error.kind === "EXPIRED" ||
    error.kind === "REVOKED" ||
    error.kind === "STALE_HEAD"
      ? error.kind
      : "INVALID_CONTEXT";
  return new LocalCodingAiExecutionGateError(error.message, kind);
}

function clampTimeout(value = process.env["AI_CODING_MODEL_TIMEOUT_MS"]): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MODEL_TIMEOUT_MS;
  return Math.max(1_000, Math.min(60_000, parsed));
}

function clampOutputTokens(value = process.env["AI_CODING_MODEL_MAX_OUTPUT_TOKENS"]): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_OUTPUT_TOKENS;
  return Math.max(256, Math.min(8_192, parsed));
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

export function normalizeGitHeadOutput(raw: unknown): string {
  const candidate =
    typeof raw === "string" || Buffer.isBuffer(raw) || raw instanceof Uint8Array
      ? raw
      : isRecord(raw)
        ? raw.stdout
        : "";

  const stdout = Buffer.isBuffer(candidate)
    ? candidate.toString("utf8")
    : candidate instanceof Uint8Array
      ? Buffer.from(candidate).toString("utf8")
      : typeof candidate === "string"
        ? candidate
        : "";
  return stdout.trim().toLowerCase();
}

async function gitHead(root: string): Promise<string> {
  const result = await execFileAsync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: root,
    timeout: 15_000,
    maxBuffer: 1_000_000,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      LANG: "C",
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  const normalized = normalizeGitHeadOutput(result);
  if (!/^[0-9a-f]{40}$/.test(normalized)) {
    throw new LocalCodingAiExecutionGateError(
      "git rev-parse HEAD returned an invalid or empty commit SHA",
      "INVALID_CONTEXT",
      {
        stdoutType:
          result && typeof (result as { stdout?: unknown }).stdout === "object"
            ? (result as { stdout?: unknown }).stdout?.constructor?.name ?? "object"
            : typeof (result as { stdout?: unknown } | null | undefined)?.stdout,
        stdoutLength: normalized.length,
      },
    );
  }
  return normalized;
}

export function buildAiProposalBinding(
  lease: ApprovedAiHandoffLease,
): LocalCodingAiProposalBinding {
  return {
    taskId: lease.package.task.id,
    packageHash: lease.packageHash,
    baseHeadSha: lease.package.repository.baseHeadSha,
    currentPatchSha256: lease.package.currentPatch.sha256,
    // Bind the validator to the exact authorized prefix shown to the model.
    // The larger handoff candidate set stays available as context, but must
    // never broaden Proposal Contract V1 beyond its 12-file model prompt.
    allowedFiles: lease.package.allowedFiles.slice(0, LOCAL_CODING_AI_PROMPT_LIMITS.maxAllowedFiles),
  };
}

export function serializeBoundedModelPrompt(prompt: LocalCodingAiPrompt): string {
  return JSON.stringify({
    version: 1,
    system: prompt.system,
    user: prompt.user,
  });
}

function parseBoundedModelPrompt(input: string): { system: string; user: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input) as unknown;
  } catch {
    throw new ProviderInvocationError("Bounded coding model input is malformed", "BAD_REQUEST");
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.system !== "string" ||
    typeof parsed.user !== "string" ||
    Object.keys(parsed).some((key) => !["version", "system", "user"].includes(key))
  ) {
    throw new ProviderInvocationError("Bounded coding model input is invalid", "BAD_REQUEST");
  }
  return { system: parsed.system, user: parsed.user };
}

function mapProviderFailure(error: unknown): ProviderInvocationError {
  if (error instanceof ProviderInvocationError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const detail = message
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 700);
  if (/auth|api key|401|403/i.test(message)) {
    return new ProviderInvocationError(
      "Constrained provider authentication failed" + (detail ? ": " + detail : ""),
      "AUTH",
    );
  }
  if (/rate limit|quota|429/i.test(message)) {
    return new ProviderInvocationError(
      "Constrained provider rate limit reached" + (detail ? ": " + detail : ""),
      "RATE_LIMIT",
    );
  }
  if (/timeout|network|fetch failed|unavailable|502|503|504/i.test(message)) {
    return new ProviderInvocationError(
      "Constrained provider is unavailable" + (detail ? ": " + detail : ""),
      "UNAVAILABLE",
    );
  }
  if (/400|bad request|unsupported/i.test(message)) {
    return new ProviderInvocationError(
      "Constrained provider rejected the request" + (detail ? ": " + detail : ""),
      "BAD_REQUEST",
    );
  }
  return new ProviderInvocationError(
    "Constrained provider invocation failed" + (detail ? ": " + detail : ""),
    "UNKNOWN",
  );
}

export function createConstrainedCodingProviderAdapter(input: {
  providerSlug: string;
  modelId: string;
  baseUrl?: string | null;
  observability?: ObservabilityContext;
  jsonOutput?: boolean;
}): ConstrainedModelProvider {
  return {
    provider: input.providerSlug,
    model: input.modelId,
    capabilities: CONSTRAINED_MODEL_CAPABILITIES,
    async invoke(request, context) {
      const bounded = parseBoundedModelPrompt(request.input);
      const commonExecutionInput = {
        prompt: bounded.user,
        systemPrompt:
          bounded.system +
          (request.responseFormat.type === "structured"
            ? " Return exactly one JSON object matching the requested structured schema. No markdown fences or prose."
            : ""),
        model: {
          modelId: input.modelId,
          maxOutputTokens: request.maxOutputTokens,
        },
        provider: {
          slug: input.providerSlug,
          ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
        },
        temperature: 0,
        maxTokens: request.maxOutputTokens,
        ...(input.jsonOutput || request.responseFormat.type === "structured"
          ? { jsonOutput: true as const }
          : {}),
        signal: context.signal,
        observability: input.observability,
      };

      try {
        let result;
        try {
          result = await executeAINoFallback({
            ...commonExecutionInput,
            ...(request.responseFormat.type === "structured"
              ? { responseJsonSchema: request.responseFormat.jsonSchema }
              : {}),
          });
        } catch (error) {
          const mapped = mapProviderFailure(error);
          const canRetryGeminiWithoutSchema =
            input.providerSlug === "google" &&
            request.responseFormat.type === "structured" &&
            mapped.code === "BAD_REQUEST" &&
            /Gemini API request failed \(HTTP 400\)|INVALID_ARGUMENT/i.test(
              mapped.message,
            );

          if (!canRetryGeminiWithoutSchema) {
            throw mapped;
          }

          // Gemini's supported JSON Schema subset varies by endpoint/model.
          // Retry once in JSON-only mode, then keep the exact same bounded
          // parse + Contract V1/binding/policy validation on the server.
          result = await executeAINoFallback(commonExecutionInput);
        }

        const output =
          request.responseFormat.type === "structured"
            ? {
                type: "structured" as const,
                value: parseBoundedStructuredProviderJson(result.content),
              }
            : { type: "text" as const, text: result.content };
        return {
          output,
          usage: {
            inputTokens: result.promptTokens,
            outputTokens: result.completionTokens,
            totalTokens: result.tokensUsed,
          },
        };
      } catch (error) {
        throw mapProviderFailure(error);
      }
    },
  };
}

function parseBoundedStructuredProviderJson(rawOutput: string): unknown {
  const candidates = boundedJsonObjectCandidates(rawOutput);
  if (candidates.length !== 1) {
    throw new ProviderInvocationError(
      "Constrained provider returned ambiguous structured JSON",
      "BAD_REQUEST",
    );
  }

  try {
    return JSON.parse(candidates[0]!) as unknown;
  } catch {
    throw new ProviderInvocationError(
      "Constrained provider returned malformed structured JSON",
      "BAD_REQUEST",
    );
  }
}

function isRecoverableStructuredOutputError(error: unknown): boolean {
  if (!(error instanceof ModelInvocationError)) return false;
  if (error.code === "MALFORMED_RESPONSE") return true;
  if (error.code !== "PROVIDER_BAD_REQUEST") return false;

  const cause = error.cause;
  return (
    cause instanceof ProviderInvocationError &&
    /malformed structured JSON|ambiguous structured JSON/i.test(cause.message)
  );
}

function stripExactJsonFence(value: string): string {
  const fenced = /^\`\`\`(?:json)?[\t ]*(?:\r?\n)?([\s\S]*?)(?:\r?\n)?\`\`\`$/i.exec(
    value.trim(),
  );
  return (fenced?.[1] ?? value).trim();
}

function unwrapBoundedJsonString(value: string): string {
  let candidate = value.trim();

  // Providers occasionally wrap their JSON payload as a JSON string. Unwrap
  // at most two layers so transport quirks are tolerated without turning this
  // into a general-purpose decoder.
  for (let layer = 0; layer < 2; layer += 1) {
    if (!candidate.startsWith('"') || !candidate.endsWith('"')) break;
    try {
      const decoded = JSON.parse(candidate) as unknown;
      if (typeof decoded !== "string") break;
      candidate = decoded.trim();
    } catch {
      break;
    }
  }

  return candidate;
}

function extractBalancedJsonObjects(value: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;

    if (start < 0) {
      if (char === "{") {
        start = index;
        depth = 1;
        inString = false;
        escaped = false;
      }
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char !== "}") continue;

    depth -= 1;
    if (depth !== 0) continue;

    const candidate = value.slice(start, index + 1).trim();
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isRecord(parsed)) candidates.push(candidate);
    } catch {
      // Ignore malformed fragments. Contract validation decides whether any
      // remaining complete object is the approved proposal.
    }
    start = -1;
  }

  return candidates;
}

export function boundedJsonObjectCandidates(rawOutput: string): string[] {
  const exact = unwrapBoundedJsonString(stripExactJsonFence(rawOutput));
  if (!exact) return [rawOutput];

  // Arrays are a different top-level contract value. Never recover objects
  // from inside an array because that would weaken the top-level shape check.
  if (exact.startsWith("[")) return [rawOutput];

  if (exact.startsWith("{") && exact.endsWith("}")) {
    try {
      const parsed = JSON.parse(exact) as unknown;
      if (isRecord(parsed)) return [exact];
    } catch {
      // Fall through to balanced extraction; a provider may have appended a
      // second fragment after an otherwise complete object.
    }
  }

  const extracted = extractBalancedJsonObjects(exact);
  return extracted.length > 0 ? extracted : [rawOutput];
}

export function normalizeBoundedSchemaRepairOutput(rawOutput: string): string {
  const candidates = boundedJsonObjectCandidates(rawOutput);
  return candidates.length === 1 ? candidates[0]! : rawOutput;
}

export async function invokeConstrainedAiProposal(input: {
  lease: ApprovedAiHandoffLease;
  adapter: ConstrainedModelInvocationAdapter;
  target: ModelTarget;
  requestId: string;
  prompt?: LocalCodingAiPrompt;
  timeoutMs?: number;
  maxOutputTokens?: number;
}): Promise<ConstrainedAiProposalResult> {
  const prompt = input.prompt ?? buildLocalCodingAiPrompt(input.lease);
  const binding = buildAiProposalBinding(input.lease);
  const maxOutputTokens = input.maxOutputTokens ?? clampOutputTokens();
  const timeoutMs = input.timeoutMs ?? clampTimeout();
  let lastValidationError = "";

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const repairSuffix = attempt === 1
      ? ""
      : "\n\nSCHEMA REPAIR REQUIRED: Your previous Proposal Contract V1 output was invalid: " +
        lastValidationError.slice(0, 700) +
        ". Return a completely corrected raw JSON object. proposal.operations MUST contain at least one real deterministic edit targeting allowedFiles. Do not return an empty operations array. Preserve all binding fields exactly.";

    const attemptPrompt: LocalCodingAiPrompt = attempt === 1
      ? prompt
      : { ...prompt, user: prompt.user + repairSuffix };

    let response;
    try {
      response = await input.adapter.invoke({
        requestId: attempt === 1 ? input.requestId : input.requestId + "-schema-repair-1",
        target: input.target,
        input: serializeBoundedModelPrompt(attemptPrompt),
        responseFormat: {
          type: "structured",
          schemaName: "coding_proposal_v1",
          jsonSchema: localCodingAiProposalV1JsonSchema,
        },
        maxOutputTokens,
        timeoutMs,
      });
    } catch (error) {
      if (!isRecoverableStructuredOutputError(error)) throw error;

      lastValidationError =
        "Provider returned malformed or ambiguous structured JSON";
      if (attempt === 2) {
        throw new LocalCodingAiExecutionGateError(
          "AI proposal failed Proposal Contract V1 validation after bounded schema repair: " +
            lastValidationError,
          "INVALID_PROPOSAL",
          { schemaRepairAttempts: 1 },
        );
      }
      continue;
    }

    try {
      if (response.output.type === "structured") {
        const proposal = validateLocalCodingAiProposalV1(
          response.output.value,
          binding,
        );
        return { proposal, metadata: response.metadata };
      }

      const candidates = boundedJsonObjectCandidates(response.output.text);
      const valid: LocalCodingAiProposalV1[] = [];
      let lastCandidateError: unknown = null;

      for (const candidate of candidates.slice(0, 8)) {
        try {
          valid.push(parseLocalCodingAiProposalV1(candidate, binding));
        } catch (error) {
          lastCandidateError = error;
        }
      }

      if (valid.length === 1) {
        return { proposal: valid[0]!, metadata: response.metadata };
      }
      if (valid.length > 1) {
        throw new Error(
          "AI proposal output contains multiple valid Proposal Contract V1 objects",
        );
      }

      if (candidates.length > 8) {
        throw new Error(
          "AI proposal output contains too many JSON object candidates",
        );
      }

      throw (
        lastCandidateError ??
        new Error("AI proposal output contains no valid Proposal Contract V1 object")
      );
    } catch (error) {
      lastValidationError =
        error instanceof Error ? error.message : String(error);
      if (attempt === 2) {
        throw new LocalCodingAiExecutionGateError(
          "AI proposal failed Proposal Contract V1 validation after bounded schema repair: " +
            lastValidationError.slice(0, 1_200),
          "INVALID_PROPOSAL",
          { schemaRepairAttempts: 1 },
        );
      }
    }
  }

  throw new LocalCodingAiExecutionGateError(
    "AI proposal failed Proposal Contract V1 validation",
    "INVALID_PROPOSAL",
  );
}

export async function invokeProductionCodingAiProposal(input: {
  lease: ApprovedAiHandoffLease;
  selection: ProductionCodingModelSelection;
  requestId: string;
  prompt?: LocalCodingAiPrompt;
  observability?: ObservabilityContext;
  env?: NodeJS.ProcessEnv;
}): Promise<ConstrainedAiProposalResult & {
  selection: ProductionCodingModelSelection;
  fallbackUsed: boolean;
}> {
  const env = input.env ?? process.env;
  const fallbackEnabled = !/^(0|false|no|off)$/i.test(
    (env["AI_CODING_FALLBACK_ENABLED"] ?? "").trim(),
  );
  // One approved proposal resolution: at most three configured targets, each
  // with the existing single schema-repair attempt. Keep one overall deadline
  // and never consume another privilege or apply an unvalidated proposal.
  const deadline = Date.now() + Math.max(120_000, input.selection.timeoutMs * 2);
  const selections = [input.selection];
  let lastError: unknown;

  for (let index = 0; index < selections.length && index < 3; index++) {
    const selection = selections[index]!;
    const providerSlug = String(selection.provider.slug ?? "").toLowerCase();
    const modelId = String(selection.model.modelId ?? "");
    const remaining = deadline - Date.now();
    if (remaining < MODEL_INVOCATION_LIMITS.minTimeoutMs * 2) break;
    const baseUrl = typeof selection.provider.baseUrl === "string"
      ? selection.provider.baseUrl : null;
    const provider = providerSlug === "ollama" && !baseUrl
      ? createScheduledOllamaProviderAdapter({ modelId })
      : createConstrainedCodingProviderAdapter({
          providerSlug,
          modelId,
          baseUrl,
          jsonOutput: true,
          ...(input.observability ? {
            observability: {
              ...input.observability,
              providerName: providerSlug,
              modelName: modelId,
              ...(index > 0 ? { requestType: "code-cloud-fallback" } : {}),
            },
          } : {}),
        });

    try {
      const result = await invokeConstrainedAiProposal({
        lease: input.lease,
        prompt: input.prompt,
        adapter: createConstrainedModelInvocationAdapter(provider),
        target: { provider: providerSlug, model: modelId },
        requestId: index === 0 ? input.requestId : input.requestId + "-fallback-" + index,
        // Both schema attempts together fit the remaining resolution budget.
        timeoutMs: Math.min(selection.timeoutMs, Math.floor(remaining / 2)),
        maxOutputTokens: selection.maxOutputTokens,
      });
      return { ...result, selection, fallbackUsed: index > 0 };
    } catch (error) {
      lastError = error;
      const canFailOver =
        (error instanceof LocalCodingAiExecutionGateError && error.kind === "INVALID_PROPOSAL") ||
        (error instanceof ModelInvocationError && [
          "TIMEOUT", "PROVIDER_AUTH", "PROVIDER_RATE_LIMIT", "PROVIDER_UNAVAILABLE",
          "PROVIDER_BAD_REQUEST", "PROVIDER_ERROR", "MALFORMED_RESPONSE",
          "OUTPUT_LIMIT_EXCEEDED",
        ].includes(error.code));
      if (!fallbackEnabled || !canFailOver) throw error;
      if (deadline - Date.now() < MODEL_INVOCATION_LIMITS.minTimeoutMs * 2) throw error;

      if (index === 0) {
        const alternatives = await resolveAlternativeCloudCodingModels({
          excludeTargets: [{ provider: providerSlug, model: modelId }],
          config: readProductionCodingModelConfig(env),
          limit: 2,
        }).catch(() => null);
        if (alternatives?.ok) selections.push(...alternatives.selections.slice(0, 2));
      }
    }
  }

  throw lastError ?? new LocalCodingAiExecutionGateError(
    "Constrained coding proposal exceeded its model execution budget.",
    "MODEL_FAILED",
  );
}

export function buildAiProposalPolicyEnvelope(
  proposal: LocalCodingAiProposalV1,
  lease: ApprovedAiHandoffLease,
): Record<string, unknown> {
  return {
    taskId: proposal.taskId,
    packageHash: proposal.packageHash,
    repositoryHash: computeAiProposalRepositoryHash(lease.package.repository),
    repository: {
      repository: lease.package.repository.repository,
      branch: lease.package.repository.branch,
      baseHeadSha: lease.package.repository.baseHeadSha,
    },
    patchSha256: proposal.currentPatchSha256,
    operations: proposal.proposal.operations.map((operation) => ({
      kind: "patch_file",
      path: operation.file,
      payload: operation,
    })),
  };
}

export function buildAiPatchApplierProposal(
  proposal: LocalCodingAiProposalV1,
): { operations: Array<Record<string, unknown>> } {
  return {
    operations: proposal.proposal.operations.map((operation) => {
      if (operation.type === "create_file") {
        return {
          kind: "create_file",
          path: operation.file,
          content: operation.content,
        };
      }
      if (operation.type === "replace_text") {
        return {
          kind: "replace_text",
          path: operation.file,
          search: operation.oldText,
          replacement: operation.newText,
          expectedOccurrences: operation.expectedOccurrences,
        };
      }
      if (operation.type === "delete_text") {
        return {
          kind: "delete_text",
          path: operation.file,
          search: operation.text,
          expectedOccurrences: operation.expectedOccurrences,
        };
      }
      if (operation.type === "insert_before") {
        return {
          kind: "replace_text",
          path: operation.file,
          search: operation.anchor,
          replacement: operation.content + operation.anchor,
          expectedOccurrences: operation.expectedOccurrences,
        };
      }
      return {
        kind: "replace_text",
        path: operation.file,
        search: operation.anchor,
        replacement: operation.anchor + operation.content,
        expectedOccurrences: operation.expectedOccurrences,
      };
    }),
  };
}

export async function validateAndApplyAiProposal(input: {
  lease: ApprovedAiHandoffLease;
  proposal: LocalCodingAiProposalV1;
  repositoryRoot: string;
  currentRepositoryHeadSha: string;
}): Promise<ValidatedAiCandidatePatch> {
  const policy = await validateAiProposalPolicy({
    proposal: buildAiProposalPolicyEnvelope(input.proposal, input.lease),
    handoff: input.lease,
    repositoryRoot: input.repositoryRoot,
    currentRepositoryHeadSha: input.currentRepositoryHeadSha,
    currentPatchSha256: input.lease.package.currentPatch.sha256,
  });

  if (!policy.ok) {
    throw new LocalCodingAiExecutionGateError(
      "AI proposal policy rejected: " +
        policy.errors.map((item) => item.code).join(", "),
      "POLICY_REJECTED",
      { errors: policy.errors },
    );
  }

  const applyResult = await applyAiProposalPatch(
    input.repositoryRoot,
    buildAiPatchApplierProposal(input.proposal),
    {
      isolatedWorkspace: true,
      expectedHeadSha: input.lease.package.repository.baseHeadSha,
      allowedFiles: input.lease.package.allowedFiles,
    },
  );

  if (applyResult.status !== "APPLIED") {
    throw new LocalCodingAiExecutionGateError(
      "Deterministic AI proposal application failed: " + applyResult.reason,
      "APPLY_FAILED",
      {
        status: applyResult.status,
        code: applyResult.code,
        rolledBack: applyResult.rolledBack,
      },
    );
  }

  return {
    proposal: input.proposal,
    applyResult,
    policyFiles: policy.files,
  };
}

async function loadSnapshot(taskId: string): Promise<AiExecutionSnapshot> {
  const [task] = await withTransientDatabaseRetry(
    () => db
      .select()
      .from(aiCodingTasksTable)
      .where(eq(aiCodingTasksTable.id, taskId)),
    { attempts: 5, baseDelayMs: 250 },
  );
  if (!task) {
    throw new LocalCodingAiExecutionGateError("Coding task not found", "NOT_FOUND");
  }

  const runs = await withTransientDatabaseRetry(
    () => db
      .select()
      .from(aiCodingRunsTable)
      .where(eq(aiCodingRunsTable.taskId, taskId))
      .orderBy(desc(aiCodingRunsTable.startedAt)),
    { attempts: 5, baseDelayMs: 250 },
  );

  const orchestratorRun = runs.find(
    (run) =>
      run.agentName === "Coding Orchestrator" &&
      run.status === "COMPLETED" &&
      typeof run.logs === "string" &&
      run.logs.length > 0,
  );
  const payload = orchestratorRun ? parsePayload(orchestratorRun.logs) : null;
  if (!orchestratorRun || !payload) {
    throw new LocalCodingAiExecutionGateError(
      "Completed Coding Orchestrator payload was not found",
      "INVALID_CONTEXT",
    );
  }
  return { task, orchestratorRun, payload, runs };
}

function existingExecutionFromSnapshot(
  snapshot: AiExecutionSnapshot,
): AiCodingRun | null {
  const orchestration = isRecord(snapshot.payload.orchestration)
    ? snapshot.payload.orchestration
    : null;
  const execution = isRecord(snapshot.payload.aiExecution)
    ? snapshot.payload.aiExecution
    : null;
  const executionId =
    execution && typeof execution.executionId === "string"
      ? execution.executionId
      : "";
  if (
    !executionId ||
    !orchestration ||
    !["AI_EXECUTION_RUNNING", "REVIEW_AI_PATCH"].includes(
      typeof orchestration.nextAction === "string"
        ? orchestration.nextAction
        : "",
    )
  ) {
    return null;
  }

  return snapshot.runs.find(
    (run) =>
      run.id === executionId &&
      run.agentName === "AI Execution Gate" &&
      (run.status === "RUNNING" || run.status === "COMPLETED"),
  ) ?? null;
}

async function reserveExecution(
  taskId: string,
  lease: ApprovedAiHandoffLease,
): Promise<ReservedAiExecution> {
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(aiCodingTasksTable)
      .where(eq(aiCodingTasksTable.id, taskId))
      .for("update");
    if (!task) {
      throw new LocalCodingAiExecutionGateError("Coding task not found", "NOT_FOUND");
    }
    if (task.status !== "READY_REVIEW" || task.commitSha) {
      throw new LocalCodingAiExecutionGateError(
        "Coding task is not awaiting constrained AI execution",
        "NOT_READY",
      );
    }

    const runs = await tx
      .select()
      .from(aiCodingRunsTable)
      .where(eq(aiCodingRunsTable.taskId, taskId))
      .orderBy(desc(aiCodingRunsTable.startedAt));

    const orchestratorRun = runs.find(
      (run) =>
        run.agentName === "Coding Orchestrator" &&
        run.status === "COMPLETED" &&
        typeof run.logs === "string" &&
        run.logs.length > 0,
    );
    const payload = orchestratorRun ? parsePayload(orchestratorRun.logs) : null;
    if (!orchestratorRun || !payload) {
      throw new LocalCodingAiExecutionGateError(
        "Completed Coding Orchestrator payload was not found",
        "INVALID_CONTEXT",
      );
    }

    const snapshot: AiExecutionSnapshot = {
      task,
      orchestratorRun,
      payload,
      runs,
    };
    const existing = existingExecutionFromSnapshot(snapshot);
    if (existing) {
      return {
        task,
        orchestratorRunId: orchestratorRun.id,
        run: existing,
        created: false,
      };
    }

    const activeRun = runs.find((run) => run.status === "RUNNING");
    if (activeRun) {
      throw new LocalCodingAiExecutionGateError(
        "Coding task already has an active run",
        "NOT_READY",
      );
    }

    const orchestration = isRecord(payload.orchestration)
      ? payload.orchestration
      : null;
    const aiHandoff = isRecord(payload.aiHandoff)
      ? payload.aiHandoff
      : null;

    if (
      orchestration?.nextAction !== "AI_HANDOFF_APPROVED" ||
      !aiHandoff ||
      aiHandoff.status !== "APPROVED" ||
      aiHandoff.gateStatus !== "EXPLICITLY_APPROVED" ||
      aiHandoff.modelInvoked === true ||
      aiHandoff.packageHash !== lease.packageHash ||
      aiHandoff.approvedAt !== lease.approvedAt ||
      aiHandoff.expiresAt !== lease.expiresAt ||
      Date.parse(lease.expiresAt) <= Date.now()
    ) {
      throw new LocalCodingAiExecutionGateError(
        "Approved AI handoff changed before execution reservation",
        "NOT_READY",
      );
    }

    const [created] = await tx
      .insert(aiCodingRunsTable)
      .values({
        taskId,
        agentName: "AI Execution Gate",
        status: "RUNNING",
        startedAt: new Date(),
      })
      .returning();

    const reservedAt = new Date().toISOString();
    const reservedPayload = {
      ...payload,
      aiExecution: {
        status: "RESERVED",
        executionId: created.id,
        packageHash: lease.packageHash,
        reservedAt,
        modelInvoked: false,
        privilegeEnded: false,
      },
      orchestration: {
        ...orchestration,
        status: "READY_REVIEW",
        nextAction: "AI_EXECUTION_RUNNING",
      },
    };

    await tx
      .update(aiCodingRunsTable)
      .set({ logs: JSON.stringify(reservedPayload, null, 2) })
      .where(eq(aiCodingRunsTable.id, orchestratorRun.id));

    await tx
      .update(aiCodingTasksTable)
      .set({
        resultSummary:
          "Constrained AI execution reserved. The approved lease will be consumed exactly once before model invocation.",
      })
      .where(eq(aiCodingTasksTable.id, taskId));

    return {
      task,
      orchestratorRunId: orchestratorRun.id,
      run: created,
      created: true,
    };
  });
}

async function consumePrivilege(
  taskId: string,
  orchestratorRunId: string,
  executionRunId: string,
  lease: ApprovedAiHandoffLease,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(aiCodingTasksTable)
      .where(eq(aiCodingTasksTable.id, taskId))
      .for("update");
    if (!task) {
      throw new LocalCodingAiExecutionGateError("Coding task not found", "NOT_FOUND");
    }

    const [orchestratorRun] = await tx
      .select()
      .from(aiCodingRunsTable)
      .where(eq(aiCodingRunsTable.id, orchestratorRunId));
    const payload = orchestratorRun ? parsePayload(orchestratorRun.logs) : null;
    const orchestration = payload && isRecord(payload.orchestration)
      ? payload.orchestration
      : null;
    const execution = payload && isRecord(payload.aiExecution)
      ? payload.aiExecution
      : null;
    const handoff = payload && isRecord(payload.aiHandoff)
      ? payload.aiHandoff
      : null;

    if (
      !payload ||
      orchestration?.nextAction !== "AI_EXECUTION_RUNNING" ||
      execution?.status !== "RESERVED" ||
      execution.executionId !== executionRunId ||
      execution.packageHash !== lease.packageHash ||
      !handoff ||
      handoff.status !== "APPROVED" ||
      handoff.gateStatus !== "EXPLICITLY_APPROVED" ||
      handoff.modelInvoked === true ||
      Date.parse(lease.expiresAt) <= Date.now()
    ) {
      throw new LocalCodingAiExecutionGateError(
        "AI execution privilege is no longer valid",
        "NOT_READY",
      );
    }

    const consumedAt = new Date().toISOString();
    const consumedPayload = {
      ...payload,
      aiHandoff: {
        ...handoff,
        status: "CONSUMED",
        gateStatus: "MODEL_INVOCATION_CONSUMED",
        modelInvoked: true,
        consumedAt,
      },
      aiExecution: {
        ...execution,
        status: "MODEL_INVOKING",
        modelInvoked: true,
        privilegeEnded: true,
        consumedAt,
      },
    };

    await tx
      .update(aiCodingRunsTable)
      .set({ logs: JSON.stringify(consumedPayload, null, 2) })
      .where(eq(aiCodingRunsTable.id, orchestratorRunId));

    await tx
      .update(aiCodingRunsTable)
      .set({
        logs: JSON.stringify({
          executionStatus: "RUNNING",
          phase: "MODEL_INVOCATION",
          modelInvoked: true,
          privilegeEnded: true,
        }, null, 2),
      })
      .where(eq(aiCodingRunsTable.id, executionRunId));
  });
}

async function completeExecution(input: {
  reserved: ReservedAiExecution;
  lease: ApprovedAiHandoffLease;
  model: { provider: string; model: string };
  metadata: ModelInvocationMetadata;
  candidate: ValidatedAiCandidatePatch;
}): Promise<void> {
  const completedAt = new Date();
  const proposalHash = sha256Json(input.candidate.proposal);

  await db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(aiCodingTasksTable)
      .where(eq(aiCodingTasksTable.id, input.reserved.task.id))
      .for("update");
    if (!task) {
      throw new LocalCodingAiExecutionGateError("Coding task not found", "NOT_FOUND");
    }

    const [orchestratorRun] = await tx
      .select()
      .from(aiCodingRunsTable)
      .where(eq(aiCodingRunsTable.id, input.reserved.orchestratorRunId));
    const payload = orchestratorRun ? parsePayload(orchestratorRun.logs) : null;
    const execution = payload && isRecord(payload.aiExecution)
      ? payload.aiExecution
      : null;
    const handoff = payload && isRecord(payload.aiHandoff)
      ? payload.aiHandoff
      : null;
    const orchestration = payload && isRecord(payload.orchestration)
      ? payload.orchestration
      : {};

    if (
      !payload ||
      execution?.executionId !== input.reserved.run.id ||
      !handoff ||
      handoff.modelInvoked !== true
    ) {
      throw new LocalCodingAiExecutionGateError(
        "AI execution completion no longer matches its reserved run",
        "NOT_READY",
      );
    }

    const patch = input.candidate.applyResult;
    const completedPayload = {
      ...payload,
      aiHandoff: {
        ...handoff,
        status: "CONSUMED",
        gateStatus: "PRIVILEGE_ENDED",
        modelInvoked: true,
        privilegeEndedAt: completedAt.toISOString(),
      },
      aiExecution: {
        ...execution,
        status: "PROPOSAL_APPLIED",
        proposalVersion: 1,
        proposalHash,
        proposalSummary: input.candidate.proposal.proposal.summary,
        proposalRationale: input.candidate.proposal.proposal.rationale,
        provider: input.model.provider,
        model: input.model.model,
        metadata: input.metadata,
        policyStatus: "PASSED",
        candidatePatchSha256: patch.patchSha256,
        resultSha256: patch.resultSha256,
        changedFiles: patch.changedFiles,
        completedAt: completedAt.toISOString(),
        modelInvoked: true,
        privilegeEnded: true,
      },
      localExecution: {
        status: "APPLIED",
        reason: "Validated AI Proposal Contract V1 applied deterministically in an isolated workspace.",
        source: "AI_PROPOSAL",
        changedFiles: patch.changedFiles,
        patch: patch.patch,
        patchSha256: patch.patchSha256,
        resultSha256: patch.resultSha256,
        scriptsExecuted: false,
        networkUsed: false,
        commitCreated: false,
        pushed: false,
        rolledBack: false,
        warnings: patch.warnings,
      },
      orchestration: {
        ...orchestration,
        status: "READY_REVIEW",
        nextAction: "REVIEW_AI_PATCH",
      },
    };

    await tx
      .update(aiCodingRunsTable)
      .set({
        status: "COMPLETED",
        finishedAt: completedAt,
        errorMessage: null,
        logs: JSON.stringify({
          executionStatus: "COMPLETED",
          proposalVersion: 1,
          proposalHash,
          provider: input.model.provider,
          model: input.model.model,
          metadata: input.metadata,
          candidatePatchSha256: patch.patchSha256,
          resultSha256: patch.resultSha256,
          changedFiles: patch.changedFiles,
          scriptsExecuted: false,
          commitCreated: false,
          pushed: false,
          privilegeEnded: true,
          nextAction: "REVIEW_AI_PATCH",
        }, null, 2),
      })
      .where(eq(aiCodingRunsTable.id, input.reserved.run.id));

    await tx
      .update(aiCodingRunsTable)
      .set({ logs: JSON.stringify(completedPayload, null, 2) })
      .where(eq(aiCodingRunsTable.id, input.reserved.orchestratorRunId));

    await tx
      .update(aiCodingTasksTable)
      .set({
        status: "READY_REVIEW",
        resultSummary:
          "Constrained AI proposal produced a deterministic candidate patch. The autonomous runtime will approve and continue automatically when policy checks are safe; manual REVIEW_AI_PATCH is only required when the patch is explicitly flagged for manual review. No commit, push, merge, or repository script was executed.",
      })
      .where(eq(aiCodingTasksTable.id, input.reserved.task.id));
  });
}

async function failExecution(
  reserved: ReservedAiExecution,
  error: LocalCodingAiExecutionGateError,
  consumed: boolean,
): Promise<void> {
  const completedAt = new Date();
  await db.transaction(async (tx) => {
    const [orchestratorRun] = await tx
      .select()
      .from(aiCodingRunsTable)
      .where(eq(aiCodingRunsTable.id, reserved.orchestratorRunId));
    const payload = orchestratorRun ? parsePayload(orchestratorRun.logs) : null;
    if (!payload) return;

    const execution = isRecord(payload.aiExecution) ? payload.aiExecution : {};
    const handoff = isRecord(payload.aiHandoff) ? payload.aiHandoff : {};
    const orchestration = isRecord(payload.orchestration) ? payload.orchestration : {};

    const failedPayload = {
      ...payload,
      aiHandoff: consumed
        ? {
            ...handoff,
            status: "CONSUMED",
            gateStatus: "PRIVILEGE_ENDED",
            modelInvoked: true,
            privilegeEndedAt: completedAt.toISOString(),
          }
        : handoff,
      aiExecution: {
        ...execution,
        status: "FAILED",
        errorKind: error.kind,
        error: error.message.slice(0, 1_200),
        completedAt: completedAt.toISOString(),
        modelInvoked: consumed,
        privilegeEnded: consumed,
      },
      orchestration: {
        ...orchestration,
        status: "READY_REVIEW",
        nextAction: consumed ? "AI_REQUIRED" : "AI_HANDOFF_APPROVED",
      },
    };

    await tx
      .update(aiCodingRunsTable)
      .set({
        status: "FAILED",
        finishedAt: completedAt,
        errorMessage: error.message.slice(0, 2_000),
        logs: JSON.stringify({
          executionStatus: "FAILED",
          kind: error.kind,
          error: error.message.slice(0, 1_200),
          modelInvoked: consumed,
          privilegeEnded: consumed,
          nextAction: consumed ? "AI_REQUIRED" : "AI_HANDOFF_APPROVED",
        }, null, 2),
      })
      .where(eq(aiCodingRunsTable.id, reserved.run.id));

    await tx
      .update(aiCodingRunsTable)
      .set({ logs: JSON.stringify(failedPayload, null, 2) })
      .where(eq(aiCodingRunsTable.id, reserved.orchestratorRunId));

    await tx
      .update(aiCodingTasksTable)
      .set({
        status: "READY_REVIEW",
        resultSummary: consumed
          ? "Constrained AI execution failed after the one-shot model privilege was consumed. A fresh AI handoff is required. " +
            error.message.slice(0, 500)
          : "Constrained AI execution failed before model privilege consumption; the approved lease remains retryable while fresh. " +
            error.message.slice(0, 500),
      })
      .where(eq(aiCodingTasksTable.id, reserved.task.id));
  }).catch(() => undefined);
}

async function executeReserved(
  reserved: ReservedAiExecution,
  lease: ApprovedAiHandoffLease,
): Promise<void> {
  let consumed = false;
  let workspacePath: string | null = null;
  let phase = "BUILD_PROMPT";

  try {
    const prompt = buildLocalCodingAiPrompt(lease);
    phase = "RESOLVE_MODEL";
    const resolvedModel = await resolvePreferredCodingModel();
    if (!resolvedModel.ok) {
      throw new LocalCodingAiExecutionGateError(
        resolvedModel.message,
        "MODEL_UNAVAILABLE",
        {
          reason: resolvedModel.reason,
          primaryFailure: resolvedModel.primaryFailure,
          fallbackFailure: resolvedModel.fallbackFailure,
        },
      );
    }

    const selected = resolvedModel.selection;
    const modelRoute = resolvedModel.route;
    const providerSlug = String(selected.provider.slug ?? "").toLowerCase();
    const modelId = String(selected.model.modelId ?? "");
    if (!providerSlug || !modelId) {
      throw new LocalCodingAiExecutionGateError(
        "Production coding model resolver returned an invalid provider/model",
        "MODEL_UNAVAILABLE",
      );
    }

    const observability: ObservabilityContext = {
      conversationId: reserved.task.id,
      agentName: "AI Execution Gate",
      providerName: providerSlug,
      modelName: modelId,
      requestType: modelRoute === "PRIMARY" ? "code-primary" : "code-fallback",
      createdBy: `coding-run:${reserved.run.id}`,
    };
    phase = "CONSUME_PRIVILEGE";
    await consumePrivilege(
      reserved.task.id,
      reserved.orchestratorRunId,
      reserved.run.id,
      lease,
    );
    consumed = true;

    phase = "INVOKE_MODEL";
    const modelResult = await invokeProductionCodingAiProposal({
      lease,
      selection: selected,
      requestId: reserved.run.id,
      prompt,
      observability,
    });

    phase = "PREPARE_WORKSPACE";
    const workspace = await prepareRepositoryWorkspace(
      reserved.task.repository,
      reserved.task.branch,
    );
    if (!workspace.cleanup) {
      throw new LocalCodingAiExecutionGateError(
        "AI proposal application requires an isolated remote clone",
        "INVALID_CONTEXT",
      );
    }
    workspacePath = workspace.path;

    phase = "READ_WORKSPACE_HEAD";
    const actualHead = await gitHead(workspacePath);
    if (actualHead !== lease.package.repository.baseHeadSha.toLowerCase()) {
      throw new LocalCodingAiExecutionGateError(
        "Repository HEAD changed after AI handoff approval; candidate proposal was not applied",
        "STALE_HEAD",
      );
    }

    phase = "VALIDATE_AND_APPLY_PROPOSAL";
    const candidate = await validateAndApplyAiProposal({
      lease,
      proposal: modelResult.proposal,
      repositoryRoot: workspacePath,
      currentRepositoryHeadSha: actualHead,
    });

    phase = "COMPLETE_EXECUTION";
    await completeExecution({
      reserved,
      lease,
      model: { provider: modelResult.metadata.provider, model: modelResult.metadata.model },
      metadata: modelResult.metadata,
      candidate,
    });

    phase = "AUDIT_CANDIDATE_READY";
    await logAudit(
      "coding-orchestrator",
      "ai_execution_candidate_ready",
      reserved.task.id,
      "coding_task",
      "success",
      {
        codingRunId: reserved.run.id,
        packageHash: lease.packageHash,
        provider: modelResult.metadata.provider,
        model: modelResult.metadata.model,
        selectionReason: modelResult.selection.selectionReason,
        timeoutMs: modelResult.metadata.timeoutMs,
        maxOutputTokens: modelResult.metadata.maxOutputTokens,
        fallbackUsed: modelRoute === "FALLBACK" || modelResult.fallbackUsed,
        changedFiles: candidate.applyResult.changedFiles.length,
        candidatePatchSha256: candidate.applyResult.patchSha256,
        modelInvoked: true,
        privilegeEnded: true,
        commitCreated: false,
        pushed: false,
        nextAction: "REVIEW_AI_PATCH",
      },
    );
  } catch (rawError) {
    const rawMessage = rawError instanceof Error ? rawError.message : String(rawError);
    const error =
      rawError instanceof LocalCodingAiExecutionGateError
        ? rawError
        : new LocalCodingAiExecutionGateError(
            `Unexpected constrained AI execution error during ${phase}: ${rawMessage}`,
            consumed ? "MODEL_FAILED" : "INVALID_CONTEXT",
            { phase },
          );
    const stack =
      rawError instanceof Error && typeof rawError.stack === "string"
        ? rawError.stack.split("\n").slice(0, 8).join("\n").slice(0, 2_000)
        : null;

    await failExecution(reserved, error, consumed);
    await logAudit(
      "coding-orchestrator",
      "ai_execution_failed",
      reserved.task.id,
      "coding_task",
      "failure",
      {
        codingRunId: reserved.run.id,
        kind: error.kind,
        phase,
        error: error.message.slice(0, 700),
        ...(stack ? { stack } : {}),
        modelInvoked: consumed,
        privilegeEnded: consumed,
      },
    ).catch(() => undefined);
  } finally {
    if (workspacePath) {
      await rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

interface PreparedAiExecution {
  run: AiCodingRun;
  execution: Promise<void> | null;
}

async function prepareAiExecution(taskId: string): Promise<PreparedAiExecution> {
  const snapshot = await loadSnapshot(taskId);
  const existing = existingExecutionFromSnapshot(snapshot);
  if (existing) {
    return { run: existing, execution: null };
  }

  let lease: ApprovedAiHandoffLease;
  try {
    lease = await assertApprovedAiHandoffFresh(taskId);
  } catch (error) {
    if (error instanceof LocalAiHandoffError) throw mapHandoffError(error);
    throw error;
  }

  const reserved = await reserveExecution(taskId, lease);
  if (!reserved.created) {
    return { run: reserved.run, execution: null };
  }

  await logAudit(
    "coding-orchestrator",
    "ai_execution_reserved",
    taskId,
    "coding_task",
    "success",
    {
      codingRunId: reserved.run.id,
      packageHash: lease.packageHash,
      modelInvoked: false,
      nextAction: "AI_EXECUTION_RUNNING",
    },
  );

  return {
    run: reserved.run,
    execution: executeReserved(reserved, lease),
  };
}

export async function startAiExecution(taskId: string): Promise<AiCodingRun> {
  const prepared = await prepareAiExecution(taskId);
  if (prepared.execution) {
    void prepared.execution;
  }
  return prepared.run;
}

export async function runAiExecutionToCompletion(
  taskId: string,
): Promise<AiCodingRun> {
  const prepared = await prepareAiExecution(taskId);

  if (!prepared.execution) {
    if (prepared.run.status === "COMPLETED" || prepared.run.status === "FAILED") {
      return prepared.run;
    }
    throw new LocalCodingAiExecutionGateError(
      "Constrained AI execution is already running in another execution context",
      "NOT_READY",
    );
  }

  await prepared.execution;

  const [finalRun] = await db
    .select()
    .from(aiCodingRunsTable)
    .where(eq(aiCodingRunsTable.id, prepared.run.id));

  if (!finalRun) {
    throw new LocalCodingAiExecutionGateError(
      "Constrained AI execution run disappeared before completion",
      "INVALID_CONTEXT",
    );
  }

  return finalRun;
}
