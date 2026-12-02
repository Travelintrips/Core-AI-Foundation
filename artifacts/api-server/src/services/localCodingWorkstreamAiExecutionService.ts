import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  aiCodingCiBindingsTable,
  aiCodingRunsTable,
  aiCodingTaskGraphsTable,
  aiCodingTasksTable,
  aiCodingWorkstreamAiHandoffsTable,
  aiCodingWorkstreamsTable,
  aiJobsTable,
  db,
  type AiCodingWorkstream,
  type AiJob,
} from "@workspace/db";
import { logAudit } from "./aiAuditService.js";
import { computePriorityScore } from "./priorityEngine.js";
import {
  type AiHandoffPackage,
  type ApprovedAiHandoffLease,
  type AiHandoffSnippet,
} from "./localCodingAiHandoffService.js";
import {
  approveWorkstreamAiHandoff,
  assertApprovedWorkstreamAiHandoffFresh,
  consumeApprovedWorkstreamAiHandoff,
  LocalCodingWorkstreamAiHandoffError,
  prepareWorkstreamAiHandoff,
  revokeWorkstreamAiHandoff,
  type ApprovedWorkstreamAiHandoffLease,
} from "./localCodingWorkstreamAiHandoffService.js";
import {
  buildCodingWorkstreamBranchName,
  completeReviewedCodingWorkstream,
  heartbeatCodingWorkstreamClaim,
  startCodingWorkstreamClaim,
} from "./localCodingMultiWorkerOrchestratorService.js";
import { codingWorkstreamOwnsFile } from "./localCodingMultiWorkerExecutionService.js";
import {
  invokeProductionCodingAiProposal,
  LocalCodingAiExecutionGateError,
  validateAndApplyAiProposal,
} from "./localCodingAiExecutionGateService.js";
import { resolvePreferredCodingModel } from "./localCodingAiPreferredModelService.js";
import { buildLocalCodingAiPrompt } from "./localCodingAiPromptBuilderService.js";
import { computeAiHandoffPackageHash } from "./localCodingAiProposalPolicyService.js";
import {
  isSensitiveRepositoryPath,
  type GitCommitContext,
  type ImportReference,
  type LocalSymbol,
} from "./localCodingEngineService.js";
import {
  buildRepositoryCloneEnvironment,
  prepareRepositoryWorkspace,
} from "./repositoryAnalyzerService.js";
import { verifyChangedFilesStatically } from "./localCodingVerificationService.js";
import { upsertIncident } from "./incidentAutoRepairService.js";
import {
  advisoryLockAcquired,
  withNonBlockingAdvisoryRetry,
} from "./nonBlockingAdvisoryLockRetryService.js";

const execFileAsync = promisify(execFile);

export const CODING_WORKSTREAM_AI_JOB_TYPE = "coding_workstream_ai_execution";
export const CODING_WORKSTREAM_AI_CAPABILITY = "coding_ai_execution";
const AI_PHASE_WORKER_ID = "coding-workstream-ai-control";
const AI_PHASE_LEASE_MS = 60 * 60 * 1_000;
const AI_PHASE_HEARTBEAT_MS = 30_000;
const MAX_ALLOWED_FILES = 12;
const MAX_SNIPPETS = 5;
const MAX_FILE_BYTES = 250_000;
const MAX_SNIPPET_CHARS = 6_000;
const MAX_AUTOMATIC_WORKSTREAM_AI_REPAIRS = 3;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const SHA64_RE = /^[0-9a-f]{64}$/i;

export type WorkstreamAiExecutionErrorCode =
  | "NOT_FOUND"
  | "NOT_READY"
  | "INVALID_CONTEXT"
  | "STALE_CONTEXT"
  | "LEASE_LOST"
  | "MODEL_UNAVAILABLE"
  | "MODEL_FAILED"
  | "POLICY_REJECTED"
  | "MATERIALIZATION_FAILED";

export class LocalCodingWorkstreamAiExecutionError extends Error {
  constructor(
    message: string,
    readonly code: WorkstreamAiExecutionErrorCode,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LocalCodingWorkstreamAiExecutionError";
  }
}

export interface WorkstreamAiAutoRepairDecision {
  recoverable: boolean;
  shouldRetry: boolean;
  previousRepairAttempts: number;
  nextRepairAttempt: number;
  maxRepairAttempts: number;
  reason: string;
  concurrentAdvance?: boolean;
}

export function decideWorkstreamAiAutoRepair(
  error: unknown,
  sourceResult: Record<string, unknown> | null,
): WorkstreamAiAutoRepairDecision {
  const priorExecution =
    sourceResult &&
    isRecord(sourceResult.workstreamAiExecution)
      ? sourceResult.workstreamAiExecution
      : null;
  const previousRepairAttempts =
    typeof priorExecution?.autoRepairAttempt === "number" &&
    Number.isInteger(priorExecution.autoRepairAttempt) &&
    priorExecution.autoRepairAttempt >= 0
      ? priorExecution.autoRepairAttempt
      : 0;

  const message = error instanceof Error ? error.message : String(error);
  const gateKind =
    error instanceof LocalCodingAiExecutionGateError ? error.kind : null;
  const workstreamCode =
    error instanceof LocalCodingWorkstreamAiExecutionError ? error.code : null;
  const handoffCode =
    error instanceof LocalCodingWorkstreamAiHandoffError ? error.code : null;

  const recoverable =
    gateKind === "INVALID_PROPOSAL" ||
    gateKind === "MODEL_FAILED" ||
    gateKind === "APPLY_FAILED" ||
    gateKind === "STALE_HEAD" ||
    workstreamCode === "MODEL_UNAVAILABLE" ||
    workstreamCode === "MODEL_FAILED" ||
    workstreamCode === "STALE_CONTEXT" ||
    workstreamCode === "MATERIALIZATION_FAILED" ||
    handoffCode === "NOT_READY" ||
    handoffCode === "STALE_CLAIM" ||
    handoffCode === "STALE_CONTEXT" ||
    handoffCode === "EXPIRED" ||
    handoffCode === "REVOKED" ||
    handoffCode === "CONSUMED" ||
    /Proposal Contract V1 validation|raw JSON only|not valid JSON|provider (?:is )?unavailable|rate limit|timeout|Exact replacement expected .* found \d+|patch does not apply|does not match the reviewed AI candidate|one-shot privilege is not available|Approved workstream AI handoff was not found|EXPIRED_HANDOFF|QC review requested revision:/i.test(
      message,
    );

  const nextRepairAttempt = previousRepairAttempts + 1;
  const shouldRetry =
    recoverable &&
    previousRepairAttempts < MAX_AUTOMATIC_WORKSTREAM_AI_REPAIRS;

  return {
    recoverable,
    shouldRetry,
    previousRepairAttempts,
    nextRepairAttempt,
    maxRepairAttempts: MAX_AUTOMATIC_WORKSTREAM_AI_REPAIRS,
    reason: recoverable
      ? shouldRetry
        ? "SAFE_AUTOMATIC_REPAIR"
        : "AUTOMATIC_REPAIR_BUDGET_EXHAUSTED"
      : "NON_RETRYABLE_FAILURE",
  };
}

export async function resetApprovedWorkstreamAiCandidateForAutoRepair(
  workstreamId: string,
  error: unknown,
): Promise<WorkstreamAiAutoRepairDecision> {
  const [current] = await db
    .select()
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, workstreamId));

  if (!current) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Coding workstream not found.",
      "NOT_FOUND",
    );
  }
  if (current.status !== "REVIEW_REQUIRED") {
    if (["CLAIMED", "RUNNING", "COMPLETED"].includes(current.status)) {
      return {
        recoverable: true,
        shouldRetry: false,
        previousRepairAttempts: 0,
        nextRepairAttempt: 0,
        maxRepairAttempts: MAX_AUTOMATIC_WORKSTREAM_AI_REPAIRS,
        reason: "CONCURRENT_ADVANCE",
        concurrentAdvance: true,
      };
    }
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream is not in a recoverable AI review state.",
      "NOT_READY",
      { status: current.status },
    );
  }
  if (!isRecord(current.resultJson)) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream review state does not contain recoverable AI execution metadata.",
      "NOT_READY",
      { status: current.status },
    );
  }

  const decision = decideWorkstreamAiAutoRepair(error, current.resultJson);
  if (!decision.shouldRetry) return decision;

  const now = new Date();
  const message = error instanceof Error ? error.message : String(error);
  const nextResult: Record<string, unknown> = {
    ...current.resultJson,
    workstreamAiExecution: {
      version: 1,
      status: "FAILED",
      nextAction: "AI_REQUIRED",
      error: message.slice(0, 1_200),
      modelInvoked: true,
      privilegeEnded: true,
      autoRepairAttempt: decision.nextRepairAttempt,
      autoRepairMaxAttempts: decision.maxRepairAttempts,
      autoRepairStatus: "RETRY_PENDING",
      failedAt: now.toISOString(),
    },
  };

  const [updated] = await db
    .update(aiCodingWorkstreamsTable)
    .set({
      resultJson: nextResult,
      errorMessage: null,
      heartbeatAt: now,
    })
    .where(
      and(
        eq(aiCodingWorkstreamsTable.id, workstreamId),
        eq(aiCodingWorkstreamsTable.status, "REVIEW_REQUIRED"),
      ),
    )
    .returning({ id: aiCodingWorkstreamsTable.id });

  if (!updated) {
    const [advanced] = await db
      .select({ status: aiCodingWorkstreamsTable.status })
      .from(aiCodingWorkstreamsTable)
      .where(eq(aiCodingWorkstreamsTable.id, workstreamId))
      .limit(1)
      .catch(() => []);
    if (advanced && ["CLAIMED", "RUNNING", "COMPLETED"].includes(advanced.status)) {
      return {
        ...decision,
        shouldRetry: false,
        reason: "CONCURRENT_ADVANCE",
        concurrentAdvance: true,
      };
    }
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream changed before materialization auto-repair could be persisted.",
      "LEASE_LOST",
    );
  }

  if (current.childTaskId) {
    await db
      .update(aiCodingTasksTable)
      .set({
        status: "ANALYZING",
        resultSummary:
          message.startsWith("QC review requested revision:")
            ? `QC requested a bounded revision; AI Core is regenerating the workstream candidate (attempt ${decision.nextRepairAttempt}/${decision.maxRepairAttempts}).`
            : `AI Core is regenerating a bounded workstream candidate after recoverable materialization drift (attempt ${decision.nextRepairAttempt}/${decision.maxRepairAttempts}).`,
      })
      .where(eq(aiCodingTasksTable.id, current.childTaskId))
      .catch(() => undefined);
  }

  await logAudit(
    "coding-multi-worker",
    message.startsWith("QC review requested revision:")
      ? "workstream_ai_qc_revision_reset"
      : "workstream_ai_materialization_auto_repair_reset",
    workstreamId,
    "coding_workstream",
    "success",
    {
      repairAttempt: decision.nextRepairAttempt,
      maxRepairAttempts: decision.maxRepairAttempts,
      error: message.slice(0, 700),
    },
  ).catch(() => undefined);

  return decision;
}

interface WorkstreamAiJobPayload {
  graphId: string;
  workstreamId: string;
  childTaskId: string;
  claimAttempt: number;
  leaseToken: string;
  authorizationPackageHash: string;
  analyzerResultHash: string;
  requestedBy?: string;
}

interface LoadedExecutionContext {
  workstream: AiCodingWorkstream;
  graphTaskId: string;
  childTask: {
    id: string;
    repository: string;
    branch: string;
    projectName: string;
    instruction: string;
  };
  analyzerResult: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return "[" + value.map((item) => stableStringify(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => JSON.stringify(key) + ":" + stableStringify(record[key]))
      .join(",") +
    "}"
  );
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hashWorkstreamAnalyzerResult(value: unknown): string {
  return sha256(stableStringify(value));
}

export function isAnalyzerBranchFromPriorWorkstreamAttempt(
  taskId: string,
  workstreamKey: string,
  analyzerBranch: string,
  currentAttempt: number,
): boolean {
  if (!Number.isInteger(currentAttempt) || currentAttempt <= 1) return false;
  for (let attempt = 1; attempt < currentAttempt; attempt += 1) {
    if (buildCodingWorkstreamBranchName(taskId, workstreamKey, attempt) === analyzerBranch) return true;
  }
  return false;
}

function normalizeRepoPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    !normalized ||
    isAbsolute(normalized) ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.includes("\0") ||
    isSensitiveRepositoryPath(normalized)
  ) {
    return null;
  }
  return normalized;
}

function insideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.includes(".." + sep));
}

function localExecutionPlanRequiresAi(result: Record<string, unknown>): boolean {
  const plan = isRecord(result.localExecutionPlan) ? result.localExecutionPlan : null;
  return plan?.status === "AI_REQUIRED";
}

function ciSelfRepairContext(result: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!result) return null;
  const repair = isRecord(result.ciSelfRepair) ? result.ciSelfRepair : null;
  return repair?.status === "REPAIR_REQUIRED" ? repair : null;
}

function pendingAiCandidate(result: Record<string, unknown>): boolean {
  const execution = isRecord(result.workstreamAiExecution)
    ? result.workstreamAiExecution
    : null;
  return (
    execution?.status === "CANDIDATE_READY" &&
    execution?.nextAction === "REVIEW_AI_PATCH" &&
    execution?.reviewStatus !== "APPROVED"
  );
}

export function manualAiPatchReviewReason(
  changedFiles: string[],
  warnings: string[],
): string | null {
  // Human review is no longer a completion gate for a warning-free candidate.
  // High-risk paths are still constrained by the existing proposal policy,
  // ownership boundaries, static verification, CI, stale-head checks, and
  // downstream critical-operation safeguards. Any emitted policy/verification
  // warning remains fail-closed and prevents autonomous advancement.
  void changedFiles;
  if (warnings.length > 0) {
    return "AI candidate contains verification/policy warnings.";
  }
  return null;
}

async function recoverExpiredAiControlClaim(workstreamId: string): Promise<void> {
  const [current] = await db
    .select()
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, workstreamId));

  if (
    !current ||
    !["CLAIMED", "RUNNING"].includes(current.status) ||
    current.workerId !== AI_PHASE_WORKER_ID ||
    !current.leaseExpiresAt ||
    current.leaseExpiresAt.getTime() > Date.now()
  ) {
    return;
  }

  await revokeWorkstreamAiHandoff(
    workstreamId,
    new Date(),
    current.attemptCount,
  ).catch((error) => {
    if (
      error instanceof LocalCodingWorkstreamAiHandoffError &&
      ["NOT_FOUND", "CONSUMED", "REVOKED"].includes(error.code)
    ) {
      return;
    }
    throw error;
  });

  await db
    .update(aiCodingWorkstreamsTable)
    .set({
      status: "REVIEW_REQUIRED",
      workerId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      heartbeatAt: new Date(),
    })
    .where(
      and(
        eq(aiCodingWorkstreamsTable.id, workstreamId),
        eq(aiCodingWorkstreamsTable.workerId, AI_PHASE_WORKER_ID),
        inArray(aiCodingWorkstreamsTable.status, ["CLAIMED", "RUNNING"]),
      ),
    );
}

async function claimWorkstreamForAi(
  workstreamId: string,
): Promise<AiCodingWorkstream> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + AI_PHASE_LEASE_MS);
  const lockKey = "coding-workstream-ai-claim:" + workstreamId;

  return withNonBlockingAdvisoryRetry(() =>
    db.transaction(async (tx) => {
      const lockResult = await tx.execute(
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS acquired`,
      );
      if (!advisoryLockAcquired(lockResult)) {
        return { acquired: false };
      }

    const [workstream] = await tx
      .select()
      .from(aiCodingWorkstreamsTable)
      .where(eq(aiCodingWorkstreamsTable.id, workstreamId))
      .for("update");
    if (!workstream) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Coding workstream not found.",
        "NOT_FOUND",
      );
    }
    if (workstream.status !== "REVIEW_REQUIRED") {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Only a REVIEW_REQUIRED workstream can enter the constrained AI phase.",
        "NOT_READY",
        { status: workstream.status },
      );
    }
    if (!workstream.childTaskId || !workstream.childRunId) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Workstream is missing its child coding task/run binding.",
        "INVALID_CONTEXT",
      );
    }
    if (!SHA40_RE.test(workstream.baseSha ?? "")) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Workstream is missing the analyzer base Git SHA.",
        "INVALID_CONTEXT",
      );
    }

    const result = isRecord(workstream.resultJson)
      ? workstream.resultJson
      : null;
    if (!result || !localExecutionPlanRequiresAi(result)) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Workstream analyzer did not classify this task as AI_REQUIRED.",
        "NOT_READY",
      );
    }
    if (pendingAiCandidate(result)) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Workstream already has an AI candidate patch awaiting explicit review.",
        "NOT_READY",
      );
    }

    const [graph] = await tx
      .select()
      .from(aiCodingTaskGraphsTable)
      .where(eq(aiCodingTaskGraphsTable.id, workstream.graphId));
    if (!graph) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Coding task graph not found.",
        "NOT_FOUND",
      );
    }

    // A graph can be marked COMPLETED by a stale finalization race while an
    // AI_REQUIRED workstream is still REVIEW_REQUIRED. That state is
    // internally inconsistent: constrained AI must be allowed to finish the
    // unresolved workstream before integration can be considered complete.
    // Recover the graph transactionally instead of failing forever with
    // "task graph is not active".
    let graphStatus = graph.status;
    if (graphStatus === "COMPLETED") {
      const [reopened] = await tx
        .update(aiCodingTaskGraphsTable)
        .set({
          status: "RUNNING",
          completedAt: null,
          startedAt: graph.startedAt ?? now,
        })
        .where(
          and(
            eq(aiCodingTaskGraphsTable.id, graph.id),
            eq(aiCodingTaskGraphsTable.status, "COMPLETED"),
          ),
        )
        .returning();

      if (reopened) {
        graphStatus = reopened.status;
      }
    }

    if (!["APPROVED", "RUNNING"].includes(graphStatus)) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Coding task graph is not active for constrained AI work.",
        "NOT_READY",
        { graphStatus },
      );
    }

    const attempt = workstream.attemptCount + 1;
    const leaseToken = randomUUID();
    const ciRepair = ciSelfRepairContext(result);
    const repairBranch =
      typeof ciRepair?.headBranch === "string" ? ciRepair.headBranch.trim() : "";
    const branchName =
      repairBranch &&
      /^[A-Za-z0-9._/-]+$/.test(repairBranch) &&
      !repairBranch.startsWith("-")
        ? repairBranch
        : buildCodingWorkstreamBranchName(
            graph.taskId,
            workstream.workstreamKey,
            attempt,
          );

    const [claimed] = await tx
      .update(aiCodingWorkstreamsTable)
      .set({
        status: "CLAIMED",
        workerId: AI_PHASE_WORKER_ID,
        leaseToken,
        leaseExpiresAt: expiresAt,
        heartbeatAt: now,
        claimedAt: now,
        branchName,
        attemptCount: attempt,
        errorMessage: null,
      })
      .where(
        and(
          eq(aiCodingWorkstreamsTable.id, workstream.id),
          eq(aiCodingWorkstreamsTable.status, "REVIEW_REQUIRED"),
        ),
      )
      .returning();

    if (!claimed) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Workstream AI-phase claim lost a concurrent update.",
        "LEASE_LOST",
      );
    }
      return {
        acquired: true,
        value: claimed,
      };
    }),
  );
}

async function releaseAiClaim(
  workstreamId: string,
  leaseToken: string | null,
  resultJson?: Record<string, unknown>,
  errorMessage?: string | null,
): Promise<void> {
  const now = new Date();
  const conditions = [
    eq(aiCodingWorkstreamsTable.id, workstreamId),
    inArray(aiCodingWorkstreamsTable.status, ["CLAIMED", "RUNNING"]),
  ];
  if (leaseToken) {
    conditions.push(eq(aiCodingWorkstreamsTable.leaseToken, leaseToken));
  }

  await db
    .update(aiCodingWorkstreamsTable)
    .set({
      status: "REVIEW_REQUIRED",
      workerId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      heartbeatAt: now,
      ...(resultJson ? { resultJson } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    })
    .where(and(...conditions));
}

export async function prepareWorkstreamAiExecutionHandoff(
  workstreamId: string,
): Promise<{
  handoffId: string;
  packageHash: string;
  status: string;
  claimAttempt: number;
  branchName: string;
  leaseExpiresAt: string;
  package: unknown;
}> {
  await recoverExpiredAiControlClaim(workstreamId);
  const claimed = await claimWorkstreamForAi(workstreamId);

  try {
    const prepared = await prepareWorkstreamAiHandoff(workstreamId);
    await logAudit(
      "coding-multi-worker",
      "workstream_ai_handoff_prepared",
      workstreamId,
      "coding_workstream",
      "success",
      {
        graphId: claimed.graphId,
        claimAttempt: claimed.attemptCount,
        packageHash: prepared.handoff.packageHash,
        modelInvoked: false,
      },
    ).catch(() => undefined);

    return {
      handoffId: prepared.handoff.id,
      packageHash: prepared.handoff.packageHash,
      status: prepared.handoff.status,
      claimAttempt: claimed.attemptCount,
      branchName: claimed.branchName ?? "",
      leaseExpiresAt: claimed.leaseExpiresAt!.toISOString(),
      package: prepared.handoff.packageJson,
    };
  } catch (error) {
    await releaseAiClaim(
      workstreamId,
      claimed.leaseToken,
      undefined,
      error instanceof Error ? error.message.slice(0, 2_000) : String(error),
    ).catch(() => undefined);
    throw error;
  }
}

export async function approveWorkstreamAiExecutionHandoff(
  workstreamId: string,
  handoffId: string,
): Promise<ApprovedWorkstreamAiHandoffLease> {
  const lease = await approveWorkstreamAiHandoff(workstreamId, handoffId);
  const now = new Date();
  const extension = new Date(Date.parse(lease.expiresAt) + 30_000);

  const [current] = await db
    .select()
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, workstreamId));
  const leaseToken = current?.leaseToken ?? null;

  const [extended] = leaseToken
    ? await db
        .update(aiCodingWorkstreamsTable)
        .set({ leaseExpiresAt: extension, heartbeatAt: now })
        .where(
          and(
            eq(aiCodingWorkstreamsTable.id, workstreamId),
            eq(aiCodingWorkstreamsTable.attemptCount, lease.claimAttempt),
            eq(aiCodingWorkstreamsTable.leaseToken, leaseToken),
            inArray(aiCodingWorkstreamsTable.status, ["CLAIMED", "RUNNING"]),
            sql`${aiCodingWorkstreamsTable.leaseExpiresAt} > ${now}`,
          ),
        )
        .returning()
    : [];

  if (!extended) {
    await revokeWorkstreamAiHandoff(
      workstreamId,
      new Date(),
      lease.claimAttempt,
    ).catch(() => undefined);
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream claim expired while the AI handoff was being approved.",
      "LEASE_LOST",
    );
  }

  await logAudit(
    "coding-multi-worker",
    "workstream_ai_handoff_approved",
    workstreamId,
    "coding_workstream",
    "success",
    {
      handoffId: lease.handoffId,
      claimAttempt: lease.claimAttempt,
      packageHash: lease.packageHash,
      expiresAt: lease.expiresAt,
      modelInvoked: false,
    },
  ).catch(() => undefined);

  return lease;
}

export async function revokeWorkstreamAiExecutionHandoff(
  workstreamId: string,
): Promise<{ status: string; revokedAt: string | null }> {
  const revoked = await revokeWorkstreamAiHandoff(workstreamId);
  const [current] = await db
    .select()
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, workstreamId));

  if (
    current &&
    ["CLAIMED", "RUNNING"].includes(current.status) &&
    current.workerId === AI_PHASE_WORKER_ID
  ) {
    await releaseAiClaim(workstreamId, current.leaseToken, undefined, null);
  }

  return {
    status: revoked.status,
    revokedAt: revoked.revokedAt?.toISOString() ?? null,
  };
}

export interface EnqueueWorkstreamAiExecutionOptions {
  expectedPackageHash: string;
  requestedBy?: string;
  tenantId?: string;
}

export function parseWorkstreamAiJobPayload(
  value: unknown,
): WorkstreamAiJobPayload {
  if (!isRecord(value)) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "coding_workstream_ai_execution payload must be an object.",
      "INVALID_CONTEXT",
    );
  }

  const uuid = (key: string): string => {
    const current = typeof value[key] === "string" ? value[key].trim() : "";
    if (!UUID_RE.test(current)) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Invalid UUID in workstream AI job payload: " + key,
        "INVALID_CONTEXT",
      );
    }
    return current;
  };
  const text = (key: string): string => {
    const current = typeof value[key] === "string" ? value[key].trim() : "";
    if (!current) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Missing workstream AI job payload field: " + key,
        "INVALID_CONTEXT",
      );
    }
    return current;
  };

  const claimAttempt = Number(value.claimAttempt);
  if (!Number.isInteger(claimAttempt) || claimAttempt < 1) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "workstream AI job claimAttempt must be a positive integer.",
      "INVALID_CONTEXT",
    );
  }

  const authorizationPackageHash = text("authorizationPackageHash").toLowerCase();
  const analyzerResultHash = text("analyzerResultHash").toLowerCase();
  if (!SHA64_RE.test(authorizationPackageHash) || !SHA64_RE.test(analyzerResultHash)) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream AI job hashes must be SHA-256.",
      "INVALID_CONTEXT",
    );
  }

  const requestedBy =
    typeof value.requestedBy === "string" && value.requestedBy.trim()
      ? value.requestedBy.trim().slice(0, 200)
      : undefined;

  return {
    graphId: uuid("graphId"),
    workstreamId: uuid("workstreamId"),
    childTaskId: uuid("childTaskId"),
    claimAttempt,
    leaseToken: text("leaseToken"),
    authorizationPackageHash,
    analyzerResultHash,
    ...(requestedBy ? { requestedBy } : {}),
  };
}

async function loadExecutionContext(
  payload: WorkstreamAiJobPayload,
): Promise<LoadedExecutionContext> {
  const [workstream] = await db
    .select()
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, payload.workstreamId));
  if (!workstream) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Coding workstream not found.",
      "NOT_FOUND",
    );
  }
  if (
    workstream.graphId !== payload.graphId ||
    workstream.childTaskId !== payload.childTaskId ||
    workstream.attemptCount !== payload.claimAttempt ||
    workstream.leaseToken !== payload.leaseToken ||
    !["CLAIMED", "RUNNING"].includes(workstream.status) ||
    !workstream.leaseExpiresAt ||
    workstream.leaseExpiresAt.getTime() <= Date.now()
  ) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Queued workstream AI execution no longer matches its active claim.",
      "STALE_CONTEXT",
    );
  }

  const [graph] = await db
    .select()
    .from(aiCodingTaskGraphsTable)
    .where(eq(aiCodingTaskGraphsTable.id, workstream.graphId));
  if (!graph || !["APPROVED", "RUNNING"].includes(graph.status)) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Coding task graph is no longer active.",
      "STALE_CONTEXT",
    );
  }

  const [childTask] = await db
    .select()
    .from(aiCodingTasksTable)
    .where(eq(aiCodingTasksTable.id, payload.childTaskId));
  if (!childTask) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Child coding task not found.",
      "NOT_FOUND",
    );
  }

  const [parentTask] = await db
    .select()
    .from(aiCodingTasksTable)
    .where(eq(aiCodingTasksTable.id, graph.taskId));
  if (
    !parentTask ||
    childTask.repository !== parentTask.repository ||
    childTask.branch !== parentTask.branch
  ) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Child coding task repository binding no longer matches its parent graph task.",
      "STALE_CONTEXT",
    );
  }

  const analyzerResult = isRecord(workstream.resultJson)
    ? workstream.resultJson
    : null;
  if (
    !analyzerResult ||
    !localExecutionPlanRequiresAi(analyzerResult) ||
    hashWorkstreamAnalyzerResult(analyzerResult) !== payload.analyzerResultHash
  ) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Analyzer result changed after workstream AI execution was queued.",
      "STALE_CONTEXT",
    );
  }
  const analyzerContext = isRecord(analyzerResult.contextPackage)
    ? analyzerResult.contextPackage
    : null;
  const expectedAnalyzerBranch =
    typeof workstream.branchName === "string" && workstream.branchName.trim()
      ? workstream.branchName
      : childTask.branch;
  const ciRepair = ciSelfRepairContext(analyzerResult);
  const analyzerBranch = String(analyzerResult.branch ?? "");
  const ciRepairBranch =
    typeof ciRepair?.headBranch === "string" ? ciRepair.headBranch : "";
  const analyzerBranchIsAllowed =
    (ciRepairBranch && analyzerBranch === ciRepairBranch) ||
    isAnalyzerBranchFromPriorWorkstreamAttempt(
      graph.taskId,
      workstream.workstreamKey,
      analyzerBranch,
      payload.claimAttempt,
    );
  if (
    analyzerResult.codingTaskId !== childTask.id ||
    analyzerResult.sourceTarget !== childTask.repository ||
    !analyzerBranchIsAllowed ||
    !analyzerContext ||
    analyzerContext.repository !== childTask.repository ||
    analyzerContext.branch !== analyzerResult.branch
  ) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Analyzer result no longer matches the bound child task repository/isolated branch.",
      "STALE_CONTEXT",
      {
        childTaskBranch: childTask.branch,
        expectedAnalyzerBranch,
        analyzerResultBranch: analyzerResult.branch,
        analyzerContextBranch: analyzerContext?.branch,
      },
    );
  }

  return {
    workstream,
    graphTaskId: graph.taskId,
    childTask: {
      id: childTask.id,
      repository: childTask.repository,
      branch: childTask.branch,
      projectName: childTask.projectName,
      instruction: childTask.instruction,
    },
    analyzerResult,
  };
}

async function findActiveWorkstreamAiJob(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  workstreamId: string,
  claimAttempt: number,
): Promise<AiJob | null> {
  const [existing] = await tx
    .select()
    .from(aiJobsTable)
    .where(
      and(
        eq(aiJobsTable.jobType, CODING_WORKSTREAM_AI_JOB_TYPE),
        inArray(aiJobsTable.status, ["queued", "waiting", "running", "retrying"]),
        sql`${aiJobsTable.payloadJson}->>'workstreamId' = ${workstreamId}`,
        sql`(${aiJobsTable.payloadJson}->>'claimAttempt')::int = ${claimAttempt}`,
      ),
    )
    .orderBy(desc(aiJobsTable.id))
    .limit(1);
  return existing ?? null;
}

export async function enqueueWorkstreamAiExecution(
  workstreamId: string,
  options: EnqueueWorkstreamAiExecutionOptions,
): Promise<AiJob> {
  const expectedPackageHash = options.expectedPackageHash.trim().toLowerCase();
  if (!SHA64_RE.test(expectedPackageHash)) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "expectedPackageHash must be a SHA-256 hash.",
      "INVALID_CONTEXT",
    );
  }

  const authorization = await assertApprovedWorkstreamAiHandoffFresh(workstreamId);
  if (authorization.packageHash.toLowerCase() !== expectedPackageHash) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Approved workstream AI handoff changed before enqueue.",
      "STALE_CONTEXT",
    );
  }

  const [workstream] = await db
    .select()
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, workstreamId));
  if (
    !workstream ||
    !workstream.childTaskId ||
    !workstream.leaseToken ||
    workstream.attemptCount !== authorization.claimAttempt ||
    !isRecord(workstream.resultJson)
  ) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream execution binding is incomplete.",
      "INVALID_CONTEXT",
    );
  }

  const analyzerResultHash = hashWorkstreamAnalyzerResult(workstream.resultJson);
  const payload: WorkstreamAiJobPayload = {
    graphId: workstream.graphId,
    workstreamId: workstream.id,
    childTaskId: workstream.childTaskId,
    claimAttempt: workstream.attemptCount,
    leaseToken: workstream.leaseToken,
    authorizationPackageHash: authorization.packageHash.toLowerCase(),
    analyzerResultHash,
    ...(options.requestedBy
      ? { requestedBy: options.requestedBy.trim().slice(0, 200) }
      : {}),
  };
  const priority = Math.max(0, Math.min(100, workstream.priority));
  const lockKey =
    CODING_WORKSTREAM_AI_JOB_TYPE +
    ":" +
    workstream.id +
    ":" +
    String(workstream.attemptCount);

  const result = await withNonBlockingAdvisoryRetry(() =>
    db.transaction(async (tx) => {
      const lockResult = await tx.execute(
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS acquired`,
      );
      if (!advisoryLockAcquired(lockResult)) {
        return { acquired: false };
      }
      const existing = await findActiveWorkstreamAiJob(
        tx,
        workstream.id,
        workstream.attemptCount,
      );
      if (existing) {
        return {
          acquired: true,
          value: existing,
        };
      }

    const now = new Date();
    const [job] = await tx
      .insert(aiJobsTable)
      .values({
        jobCode: "JOB-" + randomUUID().slice(0, 8).toUpperCase(),
        jobType: CODING_WORKSTREAM_AI_JOB_TYPE,
        requiredCapability: CODING_WORKSTREAM_AI_CAPABILITY,
        payloadJson: {
          ...payload,
          ...(options.tenantId ? { _tenantId: options.tenantId } : {}),
        },
        priority,
        priorityScore: String(
          computePriorityScore({
            basePriority: priority,
            createdAt: now,
            retryCount: 0,
          }),
        ),
        maxRetry: 0,
        retryStrategy: "manual",
        status: "queued",
        retryCount: 0,
      })
      .returning();
    if (!job) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Failed to queue constrained workstream AI execution.",
        "INVALID_CONTEXT",
      );
    }
      return {
        acquired: true,
        value: job,
      };
    }),
  );

  await logAudit(
    "coding-multi-worker",
    "workstream_ai_execution_enqueued",
    workstreamId,
    "coding_workstream",
    "success",
    {
      jobId: result.id,
      claimAttempt: workstream.attemptCount,
      authorizationPackageHash: payload.authorizationPackageHash,
      analyzerResultHash,
      maxRetry: 0,
    },
  ).catch(() => undefined);

  return result;
}

export function selectWorkstreamAiAllowedFiles(
  result: Record<string, unknown>,
  ownershipPaths: string[],
): string[] {
  const context = isRecord(result.contextPackage) ? result.contextPackage : {};
  const plan = isRecord(result.localExecutionPlan) ? result.localExecutionPlan : {};
  const candidates: string[] = [];

  // Exact ownership paths may intentionally point at files that do not exist yet.
  // Include those first so create-file workstreams stay bounded to the approved path.
  for (const raw of ownershipPaths) {
    const portable = normalizeRepoPath(raw);
    if (
      portable &&
      !portable.endsWith("/") &&
      !/[?*\[\]{}]/.test(portable)
    ) {
      candidates.push(portable);
    }
  }

  candidates.push(...strings(context.affectedFiles));
  const relevant = Array.isArray(context.relevantFiles) ? context.relevantFiles : [];
  for (const item of relevant) {
    if (isRecord(item) && typeof item.path === "string") candidates.push(item.path);
  }
  candidates.push(...strings(plan.targetFiles));

  const symbols = Array.isArray(context.symbols) ? context.symbols : [];
  for (const item of symbols) {
    if (isRecord(item) && typeof item.file === "string") candidates.push(item.file);
  }
  const dependencies = Array.isArray(context.dependencies)
    ? context.dependencies
    : [];
  for (const item of dependencies) {
    if (isRecord(item) && typeof item.file === "string") candidates.push(item.file);
  }
  candidates.push(...strings(context.relatedTests));

  const unique: string[] = [];
  for (const raw of candidates) {
    const file = normalizeRepoPath(raw);
    if (
      file &&
      codingWorkstreamOwnsFile(file, ownershipPaths) &&
      !unique.includes(file)
    ) {
      unique.push(file);
    }
    if (unique.length >= MAX_ALLOWED_FILES) break;
  }
  return unique;
}

async function safeSnippet(
  repositoryRoot: string,
  file: string,
): Promise<AiHandoffSnippet | null> {
  const root = await realpath(resolve(repositoryRoot)).catch(() => null);
  if (!root) return null;
  const candidate = resolve(root, file);
  if (!insideRoot(root, candidate)) return null;

  const info = await lstat(candidate).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) {
    return null;
  }
  const resolvedFile = await realpath(candidate).catch(() => null);
  if (!resolvedFile || !insideRoot(root, resolvedFile)) return null;

  const content = await readFile(resolvedFile, "utf8").catch(() => null);
  if (content == null) return null;
  const bounded = content.slice(0, MAX_SNIPPET_CHARS);
  return {
    file,
    startLine: 1,
    endLine: Math.max(1, bounded.split("\n").length),
    content: bounded,
    reason: "focus",
  };
}

function boundedSymbols(
  value: unknown,
  allowed: Set<string>,
): LocalSymbol[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is LocalSymbol => {
      if (!isRecord(item) || typeof item.file !== "string") return false;
      const file = normalizeRepoPath(item.file);
      return Boolean(file && allowed.has(file));
    })
    .slice(0, 40);
}

function boundedDependencies(
  value: unknown,
  allowed: Set<string>,
): ImportReference[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is ImportReference => {
      if (!isRecord(item) || typeof item.file !== "string") return false;
      const file = normalizeRepoPath(item.file);
      return Boolean(file && allowed.has(file));
    })
    .slice(0, 40);
}

function boundedCommits(value: unknown): GitCommitContext[] {
  return Array.isArray(value)
    ? (value.filter((item) => isRecord(item)).slice(0, 6) as unknown as GitCommitContext[])
    : [];
}

async function buildSyntheticContextLease(
  context: LoadedExecutionContext,
  authorization: ApprovedWorkstreamAiHandoffLease,
  repositoryRoot: string,
): Promise<ApprovedAiHandoffLease> {
  const analyzer = context.analyzerResult;
  const contextPackage = isRecord(analyzer.contextPackage)
    ? analyzer.contextPackage
    : null;
  if (!contextPackage) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Analyzer context package is missing.",
      "INVALID_CONTEXT",
    );
  }

  const expectedHead = authorization.package.workstream.baseSha.toLowerCase();
  const analyzerHead =
    typeof contextPackage.headSha === "string"
      ? contextPackage.headSha.toLowerCase()
      : "";
  if (analyzerHead !== expectedHead) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Analyzer context HEAD no longer matches the approved workstream base SHA.",
      "STALE_CONTEXT",
    );
  }

  const ownershipPaths = authorization.package.workstream.ownershipPaths;
  const allowedFiles = selectWorkstreamAiAllowedFiles(analyzer, ownershipPaths);
  if (allowedFiles.length === 0) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "No concrete non-sensitive files inside the workstream ownership boundary are available for AI.",
      "INVALID_CONTEXT",
    );
  }

  const snippets: AiHandoffSnippet[] = [];
  const newAuthorizedTargets: string[] = [];
  for (const file of allowedFiles.slice(0, MAX_SNIPPETS)) {
    const snippet = await safeSnippet(repositoryRoot, file);
    if (snippet) {
      snippets.push(snippet);
      continue;
    }
    const entry = await lstat(resolve(repositoryRoot, file)).catch(() => null);
    if (!entry) newAuthorizedTargets.push(file);
  }
  if (snippets.length === 0 && newAuthorizedTargets.length === 0) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "No safe source snippets could be prepared for the workstream AI context.",
      "INVALID_CONTEXT",
    );
  }

  const allowed = new Set(allowedFiles);
  const findings = Array.isArray(analyzer.findings) ? analyzer.findings : [];
  const ciRepair = ciSelfRepairContext(analyzer);
  const priorAiExecution =
    isRecord(analyzer.workstreamAiExecution) &&
    analyzer.workstreamAiExecution.status === "FAILED"
      ? analyzer.workstreamAiExecution
      : null;
  const priorAiFailure =
    priorAiExecution && typeof priorAiExecution.error === "string"
      ? priorAiExecution.error.trim()
      : "";
  const priorAiRepairAttempt =
    priorAiExecution &&
    typeof priorAiExecution.autoRepairAttempt === "number" &&
    Number.isInteger(priorAiExecution.autoRepairAttempt)
      ? priorAiExecution.autoRepairAttempt
      : 0;
  const diagnostics = [
    ...(priorAiFailure
      ? [{
          command: "workstream-ai-auto-repair",
          kind: "previous_ai_failure",
          message:
            `Previous constrained AI attempt ${Math.max(1, priorAiRepairAttempt)} failed and MUST NOT be repeated verbatim: ${priorAiFailure.slice(0, 1_200)}. Re-read the current snippets below and generate exact search text that exists in the approved base SHA. If an exact replacement anchor is not present, choose a different bounded operation rather than inventing stale text.`,
        }]
      : []),
    ...(ciRepair
      ? [{
          command: "github-ci",
          kind: "ci_failure",
          message:
            typeof ciRepair.failureSummary === "string"
              ? ciRepair.failureSummary.slice(0, 1_000)
              : "GitHub CI failed on the current pull-request head.",
        }]
      : []),
    ...newAuthorizedTargets.map((file) => ({
      command: "repository-analyzer",
      kind: "info",
      file,
      message:
        "Authorized target does not exist at the approved base SHA; create_file is permitted only for this exact allowed path.",
    })),
    ...findings
      .filter((item) => isRecord(item))
      .slice(0, Math.max(0, 24 - newAuthorizedTargets.length))
      .map((item) => ({
      command: "repository-analyzer",
      kind: typeof item.severity === "string" ? item.severity : "info",
      ...(typeof item.file === "string" && allowed.has(item.file)
        ? { file: item.file }
        : {}),
      message:
        typeof item.detail === "string"
          ? item.detail.slice(0, 1_000)
          : typeof item.title === "string"
            ? item.title.slice(0, 1_000)
            : "Analyzer finding",
      })),
  ];

  const pkg: AiHandoffPackage = {
    version: 1,
    task: {
      id: context.childTask.id,
      projectName: context.childTask.projectName,
      instruction: authorization.package.workstream.instruction,
    },
    repository: {
      repository: context.childTask.repository,
      branch: authorization.package.workstream.branchName,
      baseHeadSha: expectedHead,
    },
    reason:
      "Workstream analyzer classified the bounded task as AI_REQUIRED. " +
      "This context is subordinate to the explicitly approved per-workstream authorization lease.",
    allowedFiles,
    diagnostics,
    snippets,
    symbols: boundedSymbols(contextPackage.symbols, allowed),
    dependencies: boundedDependencies(contextPackage.dependencies, allowed),
    relatedTests: strings(contextPackage.relatedTests)
      .map((item) => normalizeRepoPath(item))
      .filter(
        (item): item is string =>
          Boolean(item && codingWorkstreamOwnsFile(item, ownershipPaths)),
      )
      .slice(0, 12),
    recentCommits: boundedCommits(contextPackage.recentCommits),
    verificationCommands: strings(contextPackage.verificationCommands).slice(0, 8),
    currentPatch: {
      sha256: sha256(""),
      excerpt: "",
      truncated: false,
    },
    policy: {
      readOnlyContext: true,
      repositoryAccess: false,
      networkAccess: false,
      shellAccess: false,
      secretAccess: false,
      sourceWrite: false,
      commitPushMerge: false,
      modelInvoked: false,
      requiresExplicitApprovalBeforeModel: true,
      allowedFilesOnly: true,
    },
  };

  return {
    package: pkg,
    packageHash: computeAiHandoffPackageHash(pkg),
    approvedAt: authorization.approvedAt,
    expiresAt: authorization.expiresAt,
  };
}

export function normalizeWorkstreamGitHeadOutput(value: unknown): string {
  const text =
    typeof value === "string"
      ? value
      : Buffer.isBuffer(value)
        ? value.toString("utf8")
        : "";
  const head = text.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(head)) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Repository HEAD could not be resolved for workstream AI execution.",
      "INVALID_CONTEXT",
    );
  }
  return head;
}

async function gitHead(root: string): Promise<string> {
  const result = await execFileAsync("git", ["rev-parse", "HEAD"], {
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
  const raw =
    typeof result === "string" || Buffer.isBuffer(result)
      ? result
      : (result as { stdout?: unknown } | null | undefined)?.stdout;
  return normalizeWorkstreamGitHeadOutput(raw);
}

async function persistCandidate(input: {
  payload: WorkstreamAiJobPayload;
  sourceResult: Record<string, unknown>;
  authorization: ApprovedWorkstreamAiHandoffLease;
  contextLease: ApprovedAiHandoffLease;
  provider: string;
  model: string;
  metadata: Record<string, unknown>;
  proposal: {
    proposal: { summary: string; rationale: string };
  };
  candidate: {
    applyResult: {
      patch: string;
      patchSha256: string | null;
      resultSha256: string | null;
      changedFiles: string[];
      warnings: string[];
    };
  };
  executionId: string;
}): Promise<void> {
  const now = new Date();
  const patchSha256 = input.candidate.applyResult.patchSha256;
  const resultSha256 = input.candidate.applyResult.resultSha256;
  if (!patchSha256 || !resultSha256) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Applied AI candidate is missing deterministic patch/result hashes.",
      "POLICY_REJECTED",
    );
  }

  const execution = {
    version: 1,
    status: "CANDIDATE_READY",
    nextAction: "REVIEW_AI_PATCH",
    reviewStatus: "PENDING",
    executionId: input.executionId,
    claimAttempt: input.payload.claimAttempt,
    authorizationHandoffId: input.authorization.handoffId,
    authorizationPackageHash: input.authorization.packageHash,
    contextPackageHash: input.contextLease.packageHash,
    proposalSummary: input.proposal.proposal.summary,
    proposalRationale: input.proposal.proposal.rationale,
    provider: input.provider,
    model: input.model,
    metadata: input.metadata,
    policyStatus: "PASSED",
    changedFiles: input.candidate.applyResult.changedFiles,
    patch: input.candidate.applyResult.patch,
    patchSha256,
    resultSha256,
    warnings: input.candidate.applyResult.warnings,
    scriptsExecuted: false,
    networkUsed: false,
    commitCreated: false,
    pushed: false,
    rolledBack: false,
    modelInvoked: true,
    privilegeEnded: true,
    createdAt: now.toISOString(),
  };

  const resultJson = {
    ...input.sourceResult,
    workstreamAiExecution: execution,
  };

  const [updated] = await db
    .update(aiCodingWorkstreamsTable)
    .set({
      status: "REVIEW_REQUIRED",
      workerId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      heartbeatAt: now,
      resultJson,
      errorMessage: null,
    })
    .where(
      and(
        eq(aiCodingWorkstreamsTable.id, input.payload.workstreamId),
        eq(aiCodingWorkstreamsTable.attemptCount, input.payload.claimAttempt),
        eq(aiCodingWorkstreamsTable.leaseToken, input.payload.leaseToken),
        eq(aiCodingWorkstreamsTable.status, "RUNNING"),
      ),
    )
    .returning();

  if (!updated) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream lease was lost before the AI candidate patch could be persisted.",
      "LEASE_LOST",
    );
  }

  await db
    .update(aiCodingTasksTable)
    .set({
      status: "TESTING",
      resultSummary:
        "Per-workstream constrained AI produced a deterministic candidate patch. Automated QC will validate and continue it when policy checks are safe. No scripts, network, commit, push, or merge were executed.",
    })
    .where(eq(aiCodingTasksTable.id, input.payload.childTaskId));
}

async function persistExecutionFailure(
  payload: WorkstreamAiJobPayload,
  sourceResult: Record<string, unknown> | null,
  error: unknown,
  consumed: boolean,
  repairDecision?: WorkstreamAiAutoRepairDecision,
): Promise<boolean> {
  const now = new Date();
  const message = error instanceof Error ? error.message : String(error);
  const prior = sourceResult ?? {};
  const resultJson = {
    ...prior,
    workstreamAiExecution: {
      version: 1,
      status: "FAILED",
      nextAction: "AI_REQUIRED",
      claimAttempt: payload.claimAttempt,
      authorizationPackageHash: payload.authorizationPackageHash,
      error: message.slice(0, 1_200),
      modelInvoked: consumed,
      privilegeEnded: consumed,
      autoRepairAttempt: repairDecision?.shouldRetry
        ? repairDecision.nextRepairAttempt
        : repairDecision?.previousRepairAttempts ?? 0,
      autoRepairMaxAttempts:
        repairDecision?.maxRepairAttempts ??
        MAX_AUTOMATIC_WORKSTREAM_AI_REPAIRS,
      autoRepairStatus: repairDecision?.shouldRetry
        ? "RETRY_PENDING"
        : repairDecision?.recoverable
          ? "EXHAUSTED"
          : "NOT_RETRYABLE",
      failedAt: now.toISOString(),
    },
  };

  const [updatedWorkstream] = await db
    .update(aiCodingWorkstreamsTable)
    .set({
      status: "REVIEW_REQUIRED",
      workerId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      heartbeatAt: now,
      resultJson,
      errorMessage: message.slice(0, 2_000),
    })
    .where(
      and(
        eq(aiCodingWorkstreamsTable.id, payload.workstreamId),
        eq(aiCodingWorkstreamsTable.attemptCount, payload.claimAttempt),
        eq(aiCodingWorkstreamsTable.leaseToken, payload.leaseToken),
        inArray(aiCodingWorkstreamsTable.status, ["CLAIMED", "RUNNING"]),
      ),
    )
    .returning({ id: aiCodingWorkstreamsTable.id });

  // A newer recovery attempt may already own this workstream. In that case
  // the exhausted/stale job must not push the shared child task back to a
  // stale review state and hide the active repair attempt.
  if (!updatedWorkstream) return false;

  await db
    .update(aiCodingTasksTable)
    .set({
      status: repairDecision?.shouldRetry ? "TESTING" : "BLOCKED",
      resultSummary: repairDecision?.shouldRetry
        ? "Constrained AI attempt failed but bounded automatic repair is pending."
        : consumed
          ? "Constrained AI failed after the one-shot authorization was consumed; automatic recovery was exhausted."
          : "Constrained AI failed before model invocation; automatic recovery was exhausted.",
    })
    .where(eq(aiCodingTasksTable.id, payload.childTaskId))
    .catch(() => undefined);

  return true;
}

async function scheduleAutomaticWorkstreamAiRepair(
  payload: WorkstreamAiJobPayload,
  decision: WorkstreamAiAutoRepairDecision,
): Promise<AiJob> {
  const prepared = await prepareWorkstreamAiExecutionHandoff(
    payload.workstreamId,
  );
  const lease = await approveWorkstreamAiExecutionHandoff(
    payload.workstreamId,
    prepared.handoffId,
  );
  const retryJob = await enqueueWorkstreamAiExecution(payload.workstreamId, {
    expectedPackageHash: lease.packageHash,
    requestedBy: "workstream-ai-auto-repair",
  });

  await db
    .update(aiCodingTasksTable)
    .set({
      status: "ANALYZING",
      resultSummary:
        `AI Core auto-repair ${decision.nextRepairAttempt}/${decision.maxRepairAttempts} dijadwalkan setelah kegagalan constrained AI yang masih dapat dipulihkan.`,
    })
    .where(eq(aiCodingTasksTable.id, payload.childTaskId));

  await logAudit(
    "coding-multi-worker",
    "workstream_ai_auto_repair_scheduled",
    payload.workstreamId,
    "coding_workstream",
    "success",
    {
      failedJobClaimAttempt: payload.claimAttempt,
      retryJobId: retryJob.id,
      nextRepairAttempt: decision.nextRepairAttempt,
      maxRepairAttempts: decision.maxRepairAttempts,
    },
  ).catch(() => undefined);

  return retryJob;
}

async function moveWorkstreamFailureToRepairInbox(input: {
  payload: WorkstreamAiJobPayload;
  parentTaskId: string;
  error: unknown;
  decision: WorkstreamAiAutoRepairDecision;
  repository: string;
  branch: string;
  schedulingError?: unknown;
}): Promise<boolean> {
  const now = new Date();
  const primaryMessage =
    input.error instanceof Error ? input.error.message : String(input.error);
  const schedulingMessage =
    input.schedulingError instanceof Error
      ? input.schedulingError.message
      : input.schedulingError
        ? String(input.schedulingError)
        : "";
  const combinedMessage = [
    primaryMessage,
    schedulingMessage ? "Auto-repair scheduling failed: " + schedulingMessage : "",
  ]
    .filter(Boolean)
    .join(" | ")
    .slice(0, 2_000);

  const [failedWorkstream] = await db
    .update(aiCodingWorkstreamsTable)
    .set({
      status: "FAILED",
      workerId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      heartbeatAt: now,
      completedAt: now,
      errorMessage: combinedMessage,
    })
    .where(
      and(
        eq(aiCodingWorkstreamsTable.id, input.payload.workstreamId),
        eq(aiCodingWorkstreamsTable.status, "REVIEW_REQUIRED"),
      ),
    )
    .returning({
      id: aiCodingWorkstreamsTable.id,
      childRunId: aiCodingWorkstreamsTable.childRunId,
    });

  // Fail closed only if this exact REVIEW_REQUIRED state was ours to
  // transition. If another actor already claimed/completed the workstream,
  // never overwrite its child task or create a stale repair incident.
  if (!failedWorkstream) return false;

  // A terminal workstream failure makes the parent task graph terminal too.
  // Leaving the graph RUNNING after all execution has stopped keeps its file
  // reservations alive and blocks unrelated follow-up tasks until TTL expiry.
  // Only transition still-active graph states so a concurrent successful
  // finalization can never be overwritten.
  await db
    .update(aiCodingTaskGraphsTable)
    .set({
      status: "FAILED",
      completedAt: now,
    })
    .where(
      and(
        eq(aiCodingTaskGraphsTable.id, input.payload.graphId),
        inArray(aiCodingTaskGraphsTable.status, ["APPROVED", "RUNNING"]),
      ),
    )
    .catch(() => undefined);

  if (failedWorkstream.childRunId) {
    await db
      .update(aiCodingRunsTable)
      .set({
        status: "FAILED",
        finishedAt: now,
        errorMessage: combinedMessage,
      })
      .where(eq(aiCodingRunsTable.id, failedWorkstream.childRunId))
      .catch(() => undefined);
  }

  await db
    .update(aiCodingTasksTable)
    .set({
      status: "FAILED",
      resultSummary:
        "AI Core tidak dapat memulihkan kegagalan ini secara aman. Diagnostik sudah dimasukkan ke Incident Inbox untuk auto-repair/inspection.",
    })
    .where(eq(aiCodingTasksTable.id, input.payload.childTaskId))
    .catch(() => undefined);

  await upsertIncident({
    source: "system",
    kind: input.decision.recoverable
      ? "coding_workstream_ai_auto_repair_exhausted"
      : "coding_workstream_ai_non_retryable_failure",
    title: "Coding Workspace workstream requires repair",
    summary: combinedMessage,
    severity: "critical",
    riskClass: "GUARDED",
    repository: input.repository,
    branch: input.branch,
    fingerprint:
      "coding-workstream-ai:" +
      input.payload.workstreamId +
      ":" +
      input.decision.reason,
    metadata: {
      source: "workstream-ai-execution",
      parentTaskId: input.parentTaskId,
      workstreamId: input.payload.workstreamId,
      graphId: input.payload.graphId,
      childTaskId: input.payload.childTaskId,
      recoverable: input.decision.recoverable,
      repairDecision: input.decision.reason,
      repairAttempt: input.decision.previousRepairAttempts,
      maxRepairAttempts: input.decision.maxRepairAttempts,
      failedClaimAttempt: input.payload.claimAttempt,
    },
  }).catch(() => undefined);

  await logAudit(
    "coding-multi-worker",
    "workstream_ai_sent_to_repair_inbox",
    input.payload.workstreamId,
    "coding_workstream",
    "failure",
    {
      graphId: input.payload.graphId,
      childTaskId: input.payload.childTaskId,
      repairAttempt: input.decision.previousRepairAttempts,
      maxRepairAttempts: input.decision.maxRepairAttempts,
      repairDecision: input.decision.reason,
      error: combinedMessage.slice(0, 1_000),
    },
  ).catch(() => undefined);

  return true;
}

export async function executeCodingWorkstreamAiJob(
  job: AiJob,
): Promise<Record<string, unknown>> {
  const payload = parseWorkstreamAiJobPayload(job.payloadJson);
  const [initialWorkstream] = await db
    .select({ resultJson: aiCodingWorkstreamsTable.resultJson })
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, payload.workstreamId));
  const failureSourceResult = isRecord(initialWorkstream?.resultJson)
    ? initialWorkstream.resultJson
    : null;
  let loaded: LoadedExecutionContext | null = null;
  let consumed = false;
  let workspacePath: string | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let phase = "load_execution_context";

  try {
    loaded = await loadExecutionContext(payload);
    phase = "start_claim";
    await startCodingWorkstreamClaim(payload.workstreamId, payload.leaseToken);

    let heartbeatError: Error | null = null;
    heartbeatTimer = setInterval(() => {
      void heartbeatCodingWorkstreamClaim(
        payload.workstreamId,
        payload.leaseToken,
      ).catch((error: unknown) => {
        heartbeatError =
          error instanceof Error ? error : new Error(String(error));
      });
    }, AI_PHASE_HEARTBEAT_MS);
    heartbeatTimer.unref?.();

    phase = "assert_authorization";
    const authorization =
      await assertApprovedWorkstreamAiHandoffFresh(payload.workstreamId);
    if (
      authorization.packageHash.toLowerCase() !==
        payload.authorizationPackageHash ||
      authorization.claimAttempt !== payload.claimAttempt
    ) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Approved workstream authorization changed before model execution.",
        "STALE_CONTEXT",
      );
    }

    const ciRepair = ciSelfRepairContext(loaded.analyzerResult);
    const sourceBranch =
      typeof ciRepair?.headBranch === "string" && ciRepair.headBranch.trim()
        ? ciRepair.headBranch.trim()
        : loaded.childTask.branch;
    const authorizedBranch = authorization.package.workstream.branchName;
    const localIsolatedBranch =
      sourceBranch === authorizedBranch
        ? `${authorizedBranch}-local-${payload.claimAttempt}`
        : authorizedBranch;
    phase = "prepare_repository_workspace";
    const workspace = await prepareRepositoryWorkspace(
      loaded.childTask.repository,
      sourceBranch,
      {
        isolatedBranchName: localIsolatedBranch,
        expectedBaseSha: authorization.package.workstream.baseSha,
      },
    );
    if (!workspace.cleanup) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Workstream AI execution requires an isolated remote clone.",
        "INVALID_CONTEXT",
      );
    }
    workspacePath = workspace.path;

    phase = "resolve_workspace_head";
    const actualHead = await gitHead(workspacePath);
    if (
      actualHead !== authorization.package.workstream.baseSha.toLowerCase()
    ) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Repository HEAD changed after workstream authorization approval.",
        "STALE_CONTEXT",
        { expected: authorization.package.workstream.baseSha, actual: actualHead },
      );
    }

    phase = "build_synthetic_context";
    const contextLease = await buildSyntheticContextLease(
      loaded,
      authorization,
      workspacePath,
    );
    phase = "build_prompt";
    const prompt = buildLocalCodingAiPrompt(contextLease);

    phase = "resolve_model";
    const resolved = await resolvePreferredCodingModel();
    if (!resolved.ok) {
      throw new LocalCodingWorkstreamAiExecutionError(
        resolved.message,
        "MODEL_UNAVAILABLE",
        {
          reason: resolved.reason,
          primaryFailure: resolved.primaryFailure,
          fallbackFailure: resolved.fallbackFailure ?? null,
        },
      );
    }

    if (heartbeatError) throw heartbeatError;

    const selected = resolved.selection;
    const providerSlug = String(selected.provider.slug ?? "").toLowerCase();
    const modelId = String(selected.model.modelId ?? "");
    if (!providerSlug || !modelId) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Production coding model resolver returned an invalid provider/model.",
        "MODEL_UNAVAILABLE",
      );
    }

    const executionId =
      "workstream-ai:" + payload.workstreamId + ":" + String(job.id);
    phase = "consume_authorization";
    await consumeApprovedWorkstreamAiHandoff(
      payload.workstreamId,
      payload.authorizationPackageHash,
      executionId,
    );
    consumed = true;

    phase = "invoke_model";
    const modelResult = await invokeProductionCodingAiProposal({
      lease: contextLease,
      selection: selected,
      requestId: executionId,
      prompt,
      observability: {
        conversationId: loaded.graphTaskId,
        agentName: "Workstream AI Execution Gate",
        providerName: providerSlug,
        modelName: modelId,
        requestType: "code",
        createdBy: "workstream-ai-job:" + String(job.id),
      },
    });

    if (heartbeatError) throw heartbeatError;

    phase = "validate_proposal";
    const candidate = await validateAndApplyAiProposal({
      lease: contextLease,
      proposal: modelResult.proposal,
      repositoryRoot: workspacePath,
      currentRepositoryHeadSha: actualHead,
    });
    const ownershipPaths = authorization.package.workstream.ownershipPaths;
    const outsideOwnership = candidate.applyResult.changedFiles.filter(
      (file) => !codingWorkstreamOwnsFile(file, ownershipPaths),
    );
    if (outsideOwnership.length > 0) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "AI candidate patch escaped its workstream ownership boundary.",
        "POLICY_REJECTED",
        { outsideOwnership, ownershipPaths },
      );
    }

    phase = "persist_candidate";
    await persistCandidate({
      payload,
      sourceResult: loaded.analyzerResult,
      authorization,
      contextLease,
      provider: modelResult.metadata.provider,
      model: modelResult.metadata.model,
      metadata: modelResult.metadata as unknown as Record<string, unknown>,
      proposal: modelResult.proposal,
      candidate,
      executionId,
    });

    const manualReviewReason = manualAiPatchReviewReason(
      candidate.applyResult.changedFiles,
      candidate.applyResult.warnings,
    );
    let nextAction = "REVIEW_AI_PATCH";
    let autoAdvanced = false;

    if (!manualReviewReason) {
      try {
        await approveWorkstreamAiCandidatePatch(payload.workstreamId);
        await materializeApprovedWorkstreamAiCandidate(payload.workstreamId);
        await completeReviewedCodingWorkstream(payload.workstreamId, {
          completeChildTask: true,
          childTaskResultSummary:
            "Constrained AI patch passed policy and bounded static verification, was auto-approved, committed, pushed, and completed without a manual review gate.",
        });
        nextAction = "COMPLETED";
        autoAdvanced = true;
      } catch (autoAdvanceError) {
        const materializationContextFailure =
          autoAdvanceError instanceof LocalCodingWorkstreamAiExecutionError &&
          ["STALE_CONTEXT", "MATERIALIZATION_FAILED"].includes(autoAdvanceError.code);
        if (materializationContextFailure) {
          throw autoAdvanceError;
        }

        nextAction = "REVIEW_AI_PATCH";
        await logAudit(
          "coding-multi-worker",
          "workstream_ai_auto_advance_failed",
          payload.workstreamId,
          "coding_workstream",
          "failure",
          {
            jobId: job.id,
            graphId: payload.graphId,
            claimAttempt: payload.claimAttempt,
            error:
              autoAdvanceError instanceof Error
                ? autoAdvanceError.message.slice(0, 700)
                : String(autoAdvanceError),
          },
        ).catch(() => undefined);
      }
    }

    await logAudit(
      "coding-multi-worker",
      "workstream_ai_candidate_ready",
      payload.workstreamId,
      "coding_workstream",
      "success",
      {
        jobId: job.id,
        graphId: payload.graphId,
        childTaskId: payload.childTaskId,
        claimAttempt: payload.claimAttempt,
        authorizationPackageHash: authorization.packageHash,
        contextPackageHash: contextLease.packageHash,
        provider: modelResult.metadata.provider,
        model: modelResult.metadata.model,
        fallbackUsed: resolved.route === "FALLBACK" || modelResult.fallbackUsed,
        changedFiles: candidate.applyResult.changedFiles.length,
        patchSha256: candidate.applyResult.patchSha256,
        modelInvoked: true,
        privilegeEnded: true,
        nextAction,
        autoAdvanced,
        manualReviewReason,
      },
    ).catch(() => undefined);

    return {
      jobId: job.id,
      graphId: payload.graphId,
      workstreamId: payload.workstreamId,
      childTaskId: payload.childTaskId,
      claimAttempt: payload.claimAttempt,
      authorizationPackageHash: authorization.packageHash,
      contextPackageHash: contextLease.packageHash,
      provider: modelResult.metadata.provider,
      model: modelResult.metadata.model,
      fallbackUsed: resolved.route === "FALLBACK" || modelResult.fallbackUsed,
      changedFiles: candidate.applyResult.changedFiles,
      patchSha256: candidate.applyResult.patchSha256,
      modelInvoked: true,
      privilegeEnded: true,
      nextAction,
      autoAdvanced,
      manualReviewReason,
    };
  } catch (error) {
    const diagnosticError = new Error(
      `Workstream AI phase '${phase}' failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
    const sourceResult = loaded?.analyzerResult ?? failureSourceResult;
    const repairDecision = decideWorkstreamAiAutoRepair(error, sourceResult);

    if (!consumed) {
      await revokeWorkstreamAiHandoff(
        payload.workstreamId,
        new Date(),
        payload.claimAttempt,
      ).catch(() => undefined);
    }
    const failurePersisted = await persistExecutionFailure(
      payload,
      sourceResult,
      diagnosticError,
      consumed,
      repairDecision,
    ).catch(() => false);

    let autoRepairScheduled = false;
    let autoRepairSchedulingError: unknown = null;

    if (failurePersisted && repairDecision.shouldRetry) {
      try {
        await scheduleAutomaticWorkstreamAiRepair(payload, repairDecision);
        autoRepairScheduled = true;
      } catch (repairError) {
        autoRepairSchedulingError = repairError;

        const [current] = await db
          .select({ status: aiCodingWorkstreamsTable.status })
          .from(aiCodingWorkstreamsTable)
          .where(eq(aiCodingWorkstreamsTable.id, payload.workstreamId))
          .limit(1)
          .catch(() => []);

        // Another autonomous actor may have won the recovery race. Treat an
        // active replacement claim as recovered rather than opening an inbox
        // incident or forcing the child task back to a terminal state.
        if (current && ["CLAIMED", "RUNNING"].includes(current.status)) {
          autoRepairScheduled = true;
          autoRepairSchedulingError = null;
        }
      }
    }

    if (
      failurePersisted &&
      !autoRepairScheduled &&
      (!repairDecision.shouldRetry || autoRepairSchedulingError)
    ) {
      await moveWorkstreamFailureToRepairInbox({
        payload,
        parentTaskId: loaded?.graphTaskId ?? payload.childTaskId,
        error: diagnosticError,
        decision: repairDecision,
        repository: loaded?.childTask.repository ?? "",
        branch: loaded?.childTask.branch ?? "main",
        ...(autoRepairSchedulingError
          ? { schedulingError: autoRepairSchedulingError }
          : {}),
      }).catch(() => undefined);
    }

    await logAudit(
      "coding-multi-worker",
      "workstream_ai_execution_failed",
      payload.workstreamId,
      "coding_workstream",
      "failure",
      {
        jobId: job.id,
        claimAttempt: payload.claimAttempt,
        modelInvoked: consumed,
        privilegeEnded: consumed,
        phase,
        recoverable: repairDecision.recoverable,
        autoRepairScheduled,
        autoRepairAttempt: repairDecision.shouldRetry
          ? repairDecision.nextRepairAttempt
          : repairDecision.previousRepairAttempts,
        maxAutoRepairAttempts: repairDecision.maxRepairAttempts,
        repairDecision: repairDecision.reason,
        error: diagnosticError.message.slice(0, 700),
      },
    ).catch(() => undefined);
    throw error;
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (workspacePath) {
      await rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function recoverFailedCodingWorkstreamAiJob(
  payloadValue: Record<string, unknown>,
  errorMessage: string,
): Promise<void> {
  let payload: WorkstreamAiJobPayload;
  try {
    payload = parseWorkstreamAiJobPayload(payloadValue);
  } catch {
    return;
  }

  const [handoff] = await db
    .select()
    .from(aiCodingWorkstreamAiHandoffsTable)
    .where(
      and(
        eq(aiCodingWorkstreamAiHandoffsTable.workstreamId, payload.workstreamId),
        eq(aiCodingWorkstreamAiHandoffsTable.claimAttempt, payload.claimAttempt),
      ),
    )
    .limit(1);
  const consumed = handoff?.status === "CONSUMED";

  if (!consumed) {
    await revokeWorkstreamAiHandoff(
      payload.workstreamId,
      new Date(),
      payload.claimAttempt,
    ).catch(() => undefined);
  }

  const [workstream] = await db
    .select()
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, payload.workstreamId));
  const sourceResult = isRecord(workstream?.resultJson)
    ? workstream!.resultJson
    : null;

  await persistExecutionFailure(
    payload,
    sourceResult,
    new Error(errorMessage),
    consumed,
  );
}

export function shouldContinueApprovedWorkstreamAiCandidate(
  workstream: Pick<AiCodingWorkstream, "status" | "resultJson">,
): boolean {
  if (workstream.status !== "REVIEW_REQUIRED" || !isRecord(workstream.resultJson)) {
    return false;
  }
  const execution = isRecord(workstream.resultJson.workstreamAiExecution)
    ? workstream.resultJson.workstreamAiExecution
    : null;
  return Boolean(
    execution &&
      execution.status === "CANDIDATE_READY" &&
      execution.reviewStatus === "APPROVED" &&
      execution.commitCreated !== true &&
      execution.pushed !== true,
  );
}

export async function approveWorkstreamAiCandidatePatch(
  workstreamId: string,
): Promise<AiCodingWorkstream> {
  const now = new Date();

  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(aiCodingWorkstreamsTable)
      .where(eq(aiCodingWorkstreamsTable.id, workstreamId))
      .for("update");
    if (!current) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Coding workstream not found.",
        "NOT_FOUND",
      );
    }
    if (current.status !== "REVIEW_REQUIRED" || !isRecord(current.resultJson)) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Workstream is not awaiting an AI candidate review.",
        "NOT_READY",
      );
    }

    const execution = isRecord(current.resultJson.workstreamAiExecution)
      ? current.resultJson.workstreamAiExecution
      : null;
    if (
      !execution ||
      execution.status !== "CANDIDATE_READY" ||
      execution.nextAction !== "REVIEW_AI_PATCH" ||
      execution.reviewStatus !== "PENDING" ||
      execution.policyStatus !== "PASSED" ||
      execution.scriptsExecuted !== false ||
      execution.networkUsed !== false ||
      execution.commitCreated !== false ||
      execution.pushed !== false
    ) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "AI candidate patch is not eligible for explicit approval.",
        "NOT_READY",
      );
    }

    const [updated] = await tx
      .update(aiCodingWorkstreamsTable)
      .set({
        resultJson: {
          ...current.resultJson,
          workstreamAiExecution: {
            ...execution,
            reviewStatus: "APPROVED",
            reviewedAt: now.toISOString(),
            nextAction: "REVIEW_WORKSTREAM",
          },
        },
        errorMessage: null,
      })
      .where(
        and(
          eq(aiCodingWorkstreamsTable.id, workstreamId),
          eq(aiCodingWorkstreamsTable.status, "REVIEW_REQUIRED"),
        ),
      )
      .returning();

    if (!updated) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "AI candidate approval lost a concurrent update.",
        "LEASE_LOST",
      );
    }

    return updated;
  });
}

function normalizedChangedFiles(value: unknown): string[] {
  return [...new Set(strings(value).map((file) => file.replace(/\\/g, "/").replace(/^\.\//, "")))].sort();
}

function gitCommandEnvironment(repository: string): NodeJS.ProcessEnv {
  // Workstream metadata stores GitHub repositories as owner/name, while the
  // shared Git authentication helper expects a URL. Without normalization it
  // silently omits the configured token for ls-remote and git push.
  const normalizedRemote = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:\.git)?$/.test(repository)
    ? `https://github.com/${repository.replace(/\.git$/, "")}.git`
    : repository;
  return {
    ...buildRepositoryCloneEnvironment(normalizedRemote),
    LANG: "C",
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
  };
}

async function runGit(
  root: string,
  args: string[],
  repository: string,
  timeout = 30_000,
  preserveOutput = false,
): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd: root,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    env: gitCommandEnvironment(repository),
  });
  const raw =
    typeof result === "string" || Buffer.isBuffer(result)
      ? result
      : (result as { stdout?: unknown } | null | undefined)?.stdout;
  const stdout = Buffer.isBuffer(raw)
    ? raw.toString("utf8")
    : raw instanceof Uint8Array
      ? Buffer.from(raw).toString("utf8")
      : typeof raw === "string"
        ? raw
        : "";
  // Porcelain -z status is a byte-structured protocol. Its first byte may be
  // a significant space (for example " M path"), so trimming corrupts the
  // first record and makes a valid changed file appear missing.
  return preserveOutput ? stdout : stdout.trim();
}

function patchTargetFiles(patch: string): string[] {
  const structuralPatch = patch.replace(/\r\n/g, "\n");
  const files = [...structuralPatch.matchAll(/^diff --git a\/(.+?) b\/([^\n]+)$/gm)]
    .map((match) => (match[2] ?? "").trim())
    .filter(Boolean);
  return normalizedChangedFiles(files);
}

function patchContainsOnlyNewFiles(patch: string, changedFiles: string[]): boolean {
  // Persisted legacy candidates may contain CRLF diff metadata even though Git
  // materializes the file content with LF. Normalize only for structural
  // inspection; the original patch bytes remain protected by patchSha256.
  const structuralPatch = patch.replace(/\r\n/g, "\n");
  const headers = [...structuralPatch.matchAll(/^diff --git a\/(.+?) b\/([^\n]+)$/gm)];
  if (headers.length !== changedFiles.length) return false;
  const patchFiles = headers.map((match) => (match[2] ?? "").trim()).sort();
  if (patchFiles.some((file, index) => file !== changedFiles[index])) return false;
  const newFileMarkers = structuralPatch.match(/^new file mode /gm) ?? [];
  const deletedMarkers = structuralPatch.match(/^deleted file mode /gm) ?? [];
  return newFileMarkers.length === changedFiles.length && deletedMarkers.length === 0;
}

async function legacyCreateFileResultHash(
  root: string,
  changedFiles: string[],
): Promise<string | null> {
  const digests: string[] = [];
  for (const file of changedFiles) {
    const content = await readFile(resolve(root, file));
    if (content.length === 0 || content[content.length - 1] !== 0x0a) return null;
    const legacyContent = content.subarray(0, content.length - 1);
    digests.push(`${file}\0${sha256(legacyContent)}`);
  }
  return sha256(digests.join("\n"));
}

function parseGitStatusPaths(raw: string): string[] {
  const paths: string[] = [];

  // Porcelain -z is the only unambiguous form for filenames containing
  // whitespace, quotes, backslashes, or non-ASCII characters. For rename/copy
  // records Git emits the destination path first and the source path as the
  // following NUL-delimited field; candidate validation cares about the
  // destination/current path.
  if (raw.includes("\0")) {
    const records = raw.split("\0");
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index] ?? "";
      if (!record) continue;
      const status = record.slice(0, 2);
      const path = record.length >= 4 ? record.slice(3) : "";
      if (path) paths.push(path.replace(/\\/g, "/"));
      if (/[RC]/.test(status)) {
        index += 1;
      }
    }
    return [...new Set(paths)].sort();
  }

  // Keep legacy line parsing for persisted/test inputs that predate -z.
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const value = line.length >= 4 ? line.slice(3).trim() : "";
    const path = value.includes(" -> ") ? value.split(" -> ").at(-1)!.trim() : value;
    if (path) paths.push(path.replace(/\\/g, "/"));
  }
  return [...new Set(paths)].sort();
}

export async function materializeApprovedWorkstreamAiCandidate(
  workstreamId: string,
): Promise<AiCodingWorkstream> {
  const [current] = await db
    .select()
    .from(aiCodingWorkstreamsTable)
    .where(eq(aiCodingWorkstreamsTable.id, workstreamId));
  if (!current) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Coding workstream not found.",
      "NOT_FOUND",
    );
  }
  if (current.status !== "REVIEW_REQUIRED" || !isRecord(current.resultJson)) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream is not awaiting approved AI patch materialization.",
      "NOT_READY",
    );
  }

  const execution = isRecord(current.resultJson.workstreamAiExecution)
    ? current.resultJson.workstreamAiExecution
    : null;
  if (
    !execution ||
    execution.status !== "CANDIDATE_READY" ||
    execution.reviewStatus !== "APPROVED"
  ) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "AI candidate must receive explicit REVIEW_AI_PATCH approval before materialization.",
      "NOT_READY",
    );
  }

  if (
    execution.commitCreated === true &&
    execution.pushed === true &&
    typeof execution.headSha === "string" &&
    SHA40_RE.test(execution.headSha)
  ) {
    return current;
  }

  const patch = typeof execution.patch === "string" ? execution.patch : "";
  const patchSha256 =
    typeof execution.patchSha256 === "string" ? execution.patchSha256.toLowerCase() : "";
  const resultSha256 =
    typeof execution.resultSha256 === "string" ? execution.resultSha256.toLowerCase() : "";
  const changedFiles = normalizedChangedFiles(execution.changedFiles);
  const ownershipPaths = strings(current.ownershipPaths);
  const branchName = current.branchName?.trim() ?? "";
  const baseSha = current.baseSha?.trim().toLowerCase() ?? "";

  if (
    !patch ||
    !SHA64_RE.test(patchSha256) ||
    sha256(patch) !== patchSha256 ||
    !SHA64_RE.test(resultSha256) ||
    changedFiles.length === 0 ||
    !SHA40_RE.test(baseSha) ||
    !branchName ||
    !/^[A-Za-z0-9._/-]+$/.test(branchName) ||
    branchName.startsWith("-")
  ) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Approved AI candidate materialization metadata is incomplete or invalid.",
      "INVALID_CONTEXT",
    );
  }
  const outsideOwnership = changedFiles.filter(
    (file) => !codingWorkstreamOwnsFile(file, ownershipPaths),
  );
  if (outsideOwnership.length > 0) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Approved AI candidate contains files outside the workstream ownership boundary.",
      "POLICY_REJECTED",
      { outsideOwnership },
    );
  }
  if (!current.childTaskId) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Workstream is missing its child coding task binding.",
      "INVALID_CONTEXT",
    );
  }

  const [childTask] = await db
    .select()
    .from(aiCodingTasksTable)
    .where(eq(aiCodingTasksTable.id, current.childTaskId));
  if (!childTask) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Child coding task not found.",
      "NOT_FOUND",
    );
  }

  const workspace = await prepareRepositoryWorkspace(
    childTask.repository,
    branchName,
    {
      isolatedBranchName: branchName,
      expectedBaseSha: baseSha,
    },
  );
  if (!workspace.cleanup) {
    throw new LocalCodingWorkstreamAiExecutionError(
      "Approved AI candidate materialization requires an isolated cloned workspace.",
      "INVALID_CONTEXT",
    );
  }
  const workspaceHead = await gitHead(workspace.path);
  if (workspaceHead !== baseSha) {
    await rm(workspace.path, { recursive: true, force: true }).catch(() => undefined);
    throw new LocalCodingWorkstreamAiExecutionError(
      "Authorized workstream branch HEAD changed before candidate materialization.",
      "STALE_CONTEXT",
      { expected: baseSha, actual: workspaceHead },
    );
  }

  const patchFile = join(
    tmpdir(),
    `coding-ai-approved-${workstreamId}-${randomUUID()}.patch`,
  );

  try {
    await writeFile(patchFile, patch, { encoding: "utf8", flag: "wx" });

    // The materialization workspace is disposable and cryptographically bound
    // to baseSha. Normalize it back to that exact commit before replaying the
    // reviewed patch so stale/untracked clone artifacts cannot be mistaken for
    // candidate changes.
    await runGit(workspace.path, ["reset", "--hard", baseSha], childTask.repository);
    await runGit(workspace.path, ["clean", "-fd"], childTask.repository);

    const cleanStatusPaths = normalizedChangedFiles(
      parseGitStatusPaths(
        await runGit(
          workspace.path,
          ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
          childTask.repository,
          30_000,
          true,
        ),
      ),
    );
    if (cleanStatusPaths.length > 0) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Isolated materialization workspace could not be normalized to a clean base.",
        "MATERIALIZATION_FAILED",
        { baseSha, remainingStatusPaths: cleanStatusPaths },
      );
    }

    const normalizedCandidateFiles = normalizedChangedFiles(changedFiles);
    const reviewedPatchFiles = patchTargetFiles(patch);
    const patchSetMismatch =
      reviewedPatchFiles.length !== normalizedCandidateFiles.length ||
      reviewedPatchFiles.some((file, index) => file !== normalizedCandidateFiles[index]);
    if (patchSetMismatch) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Reviewed patch file set no longer matches the stored candidate set.",
        "STALE_CONTEXT",
        {
          expected: normalizedCandidateFiles,
          patchFiles: reviewedPatchFiles,
        },
      );
    }

    await runGit(workspace.path, ["apply", "--check", "--whitespace=nowarn", patchFile], childTask.repository);
    await runGit(workspace.path, ["apply", "--whitespace=nowarn", patchFile], childTask.repository);

    const statusPaths = parseGitStatusPaths(
      await runGit(
        workspace.path,
        ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
        childTask.repository,
        30_000,
        true,
      ),
    );
    const normalizedStatusPaths = normalizedChangedFiles(statusPaths);
    const unexpectedStatusPaths = normalizedStatusPaths.filter(
      (file) => !normalizedCandidateFiles.includes(file),
    );
    const missingCandidatePaths = normalizedCandidateFiles.filter(
      (file) => !normalizedStatusPaths.includes(file),
    );
    if (unexpectedStatusPaths.length > 0) {
      await logAudit(
        "coding-workstream-ai",
        "materialization_workspace_extra_status_ignored",
        workstreamId,
        "coding_workstream",
        "success",
        {
          expected: normalizedCandidateFiles,
          actual: normalizedStatusPaths,
          ignored: unexpectedStatusPaths,
          reason:
            "The reviewed patch header set exactly matched the stored candidate set; git apply cannot execute side effects, so unrelated disposable-workspace status is excluded from candidate validation.",
        },
      ).catch(() => undefined);
    }
    if (missingCandidatePaths.length > 0) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Materialized patch no longer matches the stored candidate file set.",
        "STALE_CONTEXT",
        {
          expected: normalizedCandidateFiles,
          actual: normalizedStatusPaths,
          missing: missingCandidatePaths,
        },
      );
    }

    const staticIssues = await verifyChangedFilesStatically(
      workspace.path,
      changedFiles,
    );
    if (staticIssues.length > 0) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Materialized patch failed bounded static verification.",
        "MATERIALIZATION_FAILED",
        { staticIssues },
      );
    }

    const digests = await Promise.all(
      changedFiles.map(async (file) => {
        const content = await readFile(resolve(workspace.path, file));
        return `${file}\0${sha256(content)}`;
      }),
    );
    const materializedResultSha256 = sha256(digests.join("\n"));
    let legacyResultHashNormalized = false;
    if (materializedResultSha256 !== resultSha256) {
      const legacyHash = patchContainsOnlyNewFiles(patch, changedFiles)
        ? await legacyCreateFileResultHash(workspace.path, changedFiles)
        : null;
      if (legacyHash !== resultSha256) {
        throw new LocalCodingWorkstreamAiExecutionError(
          "Materialized patch result hash does not match the reviewed AI candidate.",
          "STALE_CONTEXT",
        );
      }
      legacyResultHashNormalized = true;
    }

    await runGit(workspace.path, ["add", "--", ...changedFiles], childTask.repository);
    const stagedFiles = normalizedChangedFiles(
      (
        await runGit(
          workspace.path,
          ["diff", "--cached", "--name-only", "--", ...changedFiles],
          childTask.repository,
        )
      ).split(/\r?\n/),
    );
    const normalizedStagedFiles = normalizedChangedFiles(stagedFiles);
    const normalizedReviewedFiles = normalizedChangedFiles(changedFiles);
    const unexpectedStagedFiles = normalizedStagedFiles.filter(
      (file) => !normalizedReviewedFiles.includes(file),
    );
    const missingStagedFiles = normalizedReviewedFiles.filter(
      (file) => !normalizedStagedFiles.includes(file),
    );
    if (unexpectedStagedFiles.length > 0) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Staged candidate contains files outside the reviewed changed-file set.",
        "POLICY_REJECTED",
        {
          expected: normalizedReviewedFiles,
          actual: normalizedStagedFiles,
          unexpected: unexpectedStagedFiles,
        },
      );
    }
    if (missingStagedFiles.length > 0) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Staged candidate no longer matches the reviewed changed-file set.",
        "STALE_CONTEXT",
        {
          expected: normalizedReviewedFiles,
          actual: normalizedStagedFiles,
          missing: missingStagedFiles,
        },
      );
    }

    await runGit(workspace.path, ["config", "user.name", "CST AI Core"], childTask.repository);
    await runGit(workspace.path, ["config", "user.email", "ai-core@cstlogistic.co.id"], childTask.repository);
    await runGit(
      workspace.path,
      ["commit", "-m", `chore(coding): materialize approved ${current.workstreamKey} patch`],
      childTask.repository,
    );
    const headSha = (await runGit(workspace.path, ["rev-parse", "HEAD"], childTask.repository)).toLowerCase();
    if (!SHA40_RE.test(headSha)) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Materialized candidate commit SHA is invalid.",
        "MATERIALIZATION_FAILED",
      );
    }

    const remoteRef = `refs/heads/${branchName}`;
    const remoteLine = await runGit(
      workspace.path,
      ["ls-remote", "--heads", "origin", remoteRef],
      childTask.repository,
    );
    const remoteHead = remoteLine ? remoteLine.split(/\s+/)[0]?.toLowerCase() ?? "" : "";
    if (remoteHead && remoteHead !== baseSha) {
      throw new LocalCodingWorkstreamAiExecutionError(
        "Remote workstream branch changed after candidate review.",
        "STALE_CONTEXT",
        { expected: baseSha, actual: remoteHead },
      );
    }

    const pushArgs = remoteHead
      ? [
          "push",
          `--force-with-lease=${remoteRef}:${remoteHead}`,
          "origin",
          `HEAD:${remoteRef}`,
        ]
      : ["push", "origin", `HEAD:${remoteRef}`];
    await runGit(workspace.path, pushArgs, childTask.repository, 120_000);

    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(aiCodingWorkstreamsTable)
        .where(eq(aiCodingWorkstreamsTable.id, workstreamId))
        .for("update");
      const lockedResult = isRecord(locked?.resultJson) ? locked!.resultJson : null;
      const lockedExecution = isRecord(lockedResult?.workstreamAiExecution)
        ? lockedResult!.workstreamAiExecution
        : null;
      if (
        !locked ||
        locked.status !== "REVIEW_REQUIRED" ||
        !lockedResult ||
        !lockedExecution ||
        lockedExecution.reviewStatus !== "APPROVED" ||
        lockedExecution.patchSha256 !== patchSha256
      ) {
        throw new LocalCodingWorkstreamAiExecutionError(
          "Approved AI candidate changed before materialization could be persisted.",
          "STALE_CONTEXT",
        );
      }

      const [saved] = await tx
        .update(aiCodingWorkstreamsTable)
        .set({
          headSha,
          heartbeatAt: now,
          resultJson: {
            ...lockedResult,
            workstreamAiExecution: {
              ...lockedExecution,
              nextAction: "REVIEW_WORKSTREAM",
              materializationStatus: "PUSHED",
              materializedAt: now.toISOString(),
              staticVerification: "PASSED",
              ...(legacyResultHashNormalized
                ? {
                    legacyResultHashNormalized: true,
                    materializedResultSha256,
                  }
                : {}),
              commitCreated: true,
              pushed: true,
              headSha,
            },
          },
          errorMessage: null,
        })
        .where(
          and(
            eq(aiCodingWorkstreamsTable.id, workstreamId),
            eq(aiCodingWorkstreamsTable.status, "REVIEW_REQUIRED"),
          ),
        )
        .returning();

      if (!saved) {
        throw new LocalCodingWorkstreamAiExecutionError(
          "Materialized AI candidate persistence lost a concurrent update.",
          "LEASE_LOST",
        );
      }

      await tx
        .update(aiCodingTasksTable)
        .set({
          commitSha: headSha,
          resultSummary:
            "Approved constrained AI candidate was materialized, statically verified, committed, and pushed.",
        })
        .where(eq(aiCodingTasksTable.id, current.childTaskId!));

      const ciRepair = ciSelfRepairContext(lockedResult);
      if (ciRepair) {
        const [binding] = await tx
          .select()
          .from(aiCodingCiBindingsTable)
          .where(eq(aiCodingCiBindingsTable.workstreamId, workstreamId))
          .for("update");

        if (binding) {
          const priorCheckpoint = isRecord(binding.lastCheckpointJson)
            ? binding.lastCheckpointJson
            : {};
          const priorRepair = isRecord(priorCheckpoint.ciSelfRepair)
            ? priorCheckpoint.ciSelfRepair
            : {};
          await tx
            .update(aiCodingCiBindingsTable)
            .set({
              headSha,
              state: "WAITING",
              lastCheckpointJson: {
                ...priorCheckpoint,
                nextAction: "WAIT_FOR_REQUIRED_CHECKS",
                ciSelfRepair: {
                  ...priorRepair,
                  status: "WAITING_CI",
                  repairCommitSha: headSha,
                  pushedAt: now.toISOString(),
                },
              },
            })
            .where(eq(aiCodingCiBindingsTable.id, binding.id));
        }

        const [graph] = await tx
          .select()
          .from(aiCodingTaskGraphsTable)
          .where(eq(aiCodingTaskGraphsTable.id, current.graphId));
        if (graph) {
          const parentRuns = await tx
            .select()
            .from(aiCodingRunsTable)
            .where(eq(aiCodingRunsTable.taskId, graph.taskId))
            .orderBy(desc(aiCodingRunsTable.startedAt));
          const orchestratorRun = parentRuns.find(
            (run) =>
              run.agentName === "Coding Orchestrator" &&
              run.status === "COMPLETED" &&
              typeof run.logs === "string" &&
              run.logs.length > 0,
          );
          if (orchestratorRun?.logs) {
            try {
              const payload = JSON.parse(orchestratorRun.logs) as Record<string, unknown>;
              const commit = isRecord(payload.localCommitApproval)
                ? payload.localCommitApproval
                : {};
              const finalizer = isRecord(payload.integrationFinalizer)
                ? payload.integrationFinalizer
                : {};
              const patchApproval = isRecord(payload.localPatchApproval)
                ? payload.localPatchApproval
                : {};
              const integrationManifest = isRecord(payload.integrationManifest)
                ? payload.integrationManifest
                : {};
              const orchestration = isRecord(payload.orchestration)
                ? payload.orchestration
                : {};
              const unionFiles = [
                ...new Set([
                  ...strings(patchApproval.changedFiles),
                  ...strings(integrationManifest.changedFiles),
                  ...changedFiles,
                ]),
              ].sort();
              const nextPayload = {
                ...payload,
                localPatchApproval: {
                  ...patchApproval,
                  changedFiles: unionFiles,
                },
                integrationManifest: {
                  ...integrationManifest,
                  changedFiles: unionFiles,
                },
                localCommitApproval: {
                  ...commit,
                  commitSha: headSha,
                },
                integrationFinalizer: {
                  ...finalizer,
                  commitSha: headSha,
                  changedFiles: unionFiles,
                },
                prVerification: null,
                ciSelfRepair: {
                  ...ciRepair,
                  status: "WAITING_CI",
                  repairCommitSha: headSha,
                  pushedAt: now.toISOString(),
                },
                orchestration: {
                  ...orchestration,
                  status: "PR_CREATED",
                  nextAction: "REVIEW_PR",
                },
              };
              await tx
                .update(aiCodingRunsTable)
                .set({ logs: JSON.stringify(nextPayload, null, 2) })
                .where(eq(aiCodingRunsTable.id, orchestratorRun.id));
              await tx
                .update(aiCodingTasksTable)
                .set({
                  status: "PR_CREATED",
                  commitSha: headSha,
                  resultSummary:
                    "CI self-repair commit pushed to the existing pull-request branch. Waiting for CI to run again.",
                })
                .where(eq(aiCodingTasksTable.id, graph.taskId));
            } catch {
              // Fail closed: CI binding still points at the new head; PR verification
              // will remain locked if parent metadata cannot be refreshed.
            }
          }
        }
      }

      return saved;
    });

    await logAudit(
      "coding-multi-worker",
      "workstream_ai_candidate_materialized",
      workstreamId,
      "coding_workstream",
      "success",
      {
        graphId: current.graphId,
        claimAttempt: current.attemptCount,
        branchName,
        baseSha,
        headSha,
        changedFiles,
        patchSha256,
        commitCreated: true,
        pushed: true,
      },
    ).catch(() => undefined);

    return updated;
  } catch (error) {
    if (error instanceof LocalCodingWorkstreamAiExecutionError) throw error;
    throw new LocalCodingWorkstreamAiExecutionError(
      "Approved AI candidate materialization failed: " +
        (error instanceof Error ? error.message.slice(0, 1_000) : String(error)),
      "MATERIALIZATION_FAILED",
    );
  } finally {
    await unlink(patchFile).catch(() => undefined);
    await rm(workspace.path, { recursive: true, force: true }).catch(() => undefined);
  }
}
