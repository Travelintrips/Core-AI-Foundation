import { isRepositoryAnalyzerVerificationOnlyInstruction } from "./repositoryAnalyzerVerificationOnlyService.js";
import { and, desc, eq, inArray } from "drizzle-orm";
import { sql } from "drizzle-orm";
import {
  aiCodingBridgeCommandsTable,
  aiCodingRunsTable,
  aiCodingTaskGraphsTable,
  aiCodingTasksTable,
  aiJobsTable,
  db,
  withTransientDatabaseRetry,
} from "@workspace/db";
import { logger } from "../lib/logger.js";
import { logAudit } from "./aiAuditService.js";
import { appendCodingBridgeResponse, getCodingBridgeAvailability } from "./localCodingControlBridgeService.js";
import {
  approveCodingTaskGraph,
  getLatestCodingTaskGraph,
} from "./localCodingTaskGraphService.js";
import {
  dispatchReadyCodingWorkstreams,
  requestCodingWorkstreamCapacity,
} from "./localCodingMultiWorkerExecutionService.js";
import { getAvailableOllamaCodingSlots } from "./ollamaWorkerRegistryService.js";
import {
  approveWorkstreamAiCandidatePatch,
  approveWorkstreamAiExecutionHandoff,
  enqueueWorkstreamAiExecution,
  manualAiPatchReviewReason,
  materializeApprovedWorkstreamAiCandidate,
  prepareWorkstreamAiExecutionHandoff,
  resetApprovedWorkstreamAiCandidateForAutoRepair,
} from "./localCodingWorkstreamAiExecutionService.js";
import {
  completeReviewedCodingWorkstream,
  MAX_CODING_WORKSTREAM_CLAIM_LIFETIME_MS,
  retryFailedCodingWorkstream,
} from "./localCodingMultiWorkerOrchestratorService.js";
import { approveAndValidateLocalPatch } from "./localCodingPatchApprovalService.js";
import { startSandboxVerification } from "./localCodingSandboxGateService.js";
import { startDeterministicLocalRecovery } from "./localCodingDeterministicRecoveryService.js";
import {
  approveAiHandoff,
  assertApprovedAiHandoffFresh,
  LocalAiHandoffError,
  revokeAiHandoff,
  startAiHandoffPreparation,
} from "./localCodingAiHandoffService.js";
import { enqueueCodingAiExecution } from "./localCodingAiQueueRuntimeService.js";
import { enqueueCodingMultiTaskPlanner } from "./localCodingPlannerQueueRuntimeService.js";
import { approveAndValidateAiPatch } from "./localCodingAiPatchApprovalService.js";
import { approveCommitAndCreatePullRequest } from "./localCodingCommitApprovalService.js";
import {
  autoMergeVerifiedPullRequest,
  startPullRequestVerification,
} from "./localCodingPullRequestGateService.js";
import { ensureCodingControlBridgeTables } from "./codingControlBridgeSchemaService.js";
import { finalizeCodingTaskGraphIntegration } from "./localCodingMultiWorkerIntegrationFinalizerService.js";
import { purgeExpiredCodingTestTasks, reconcileStaleCodingRuns } from "./localCodingRunRecoveryService.js";
import { reconcileStaleMultiWorkerRuns } from "./localCodingMultiWorkerRecoveryService.js";
import { isRetryableRepositoryCloneResourceError } from "./repositoryAnalyzerService.js";
import {
  releaseCodingFileReservations,
  reserveCodingFileSet,
} from "./codingConflictRegistryService.js";

const DEFAULT_INTERVAL_MS = 8_000;
const MIN_INTERVAL_MS = 2_000;
const MAX_INTERVAL_MS = 60_000;
const DEFAULT_MAX_CYCLES = 40;
const MAX_TASKS_PER_TICK = 8;
const WORKSTREAM_AI_AUTO_ADVANCE_GRACE_MS = 60_000;
export const TEMPORAL_CODING_ORCHESTRATOR_CLIENT_ID = "gcp-temporal-coding-orchestrator";

type AutonomousStatus =
  | "ACTIVE"
  | "WAITING"
  | "APPROVAL_REQUIRED"
  | "COMPLETED"
  | "BLOCKED"
  | "FAILED"
  | "DISABLED";

type AutonomousRow = {
  task_id: string;
  enabled: boolean;
  status: AutonomousStatus;
  cycle_count: number;
  max_cycles: number;
  last_action: string | null;
  last_error: string | null;
};

let timer: NodeJS.Timeout | null = null;
let tickRunning = false;
let lastTestTaskRetentionSweepAt = 0;
const TEST_TASK_RETENTION_SWEEP_INTERVAL_MS = 60 * 60_000;
const READY_REVIEW_RECOVERY_INTERVAL_MS = 60_000;
const READY_REVIEW_EXTENDED_MAX_CYCLES = 80;
let lastReadyReviewRecoveryAt = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseJson(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}


function validCommitSha(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}

function verificationOnlyInstruction(instruction: string | null | undefined): boolean {
  const normalized = (instruction ?? "").toLowerCase();
  return (
    /\b(jangan|tidak)\s+(ubah|mengubah)\s+file\b/.test(normalized) ||
    /\bdo not (change|modify|edit) (any )?files?\b/.test(normalized) ||
    /\bverify|verification|test lifecycle|canary\b/.test(normalized) &&
      /\bno (code )?changes?\b/.test(normalized)
  );
}

export function hasVerifiedCompletionEvidence(input: {
  nextAction: string | null;
  taskCommitSha?: string | null;
  instruction?: string | null;
  payload: Record<string, unknown>;
  runs: Array<{ agentName?: string | null; status?: string | null }>;
}): boolean {
  if (input.nextAction !== "DONE") return false;

  // A read-only analyzer smoke is a terminal deliverable when the complete
  // Coding Orchestrator run produced an explicit DONE analysis with no writes.
  // Ordinary coding jobs retain their stricter commit/merge/test gates.
  if (isRepositoryAnalyzerVerificationOnlyInstruction(input.instruction)) {
    const orchestration = isRecord(input.payload.orchestration) ? input.payload.orchestration : null;
    const localExecution = isRecord(input.payload.localExecution) ? input.payload.localExecution : null;
    return input.payload.executionStatus === "COMPLETED" &&
      orchestration?.nextAction === "DONE" &&
      localExecution?.status !== "APPLIED" &&
      input.runs.some((run) => run.agentName === "Coding Orchestrator" && run.status === "COMPLETED");
  }

  const merge = isRecord(input.payload.localMergeApproval)
    ? input.payload.localMergeApproval
    : null;
  if (merge?.status === "MERGED" && validCommitSha(merge.mergeCommitSha)) {
    return true;
  }

  if (validCommitSha(input.taskCommitSha)) {
    return true;
  }

  if (verificationOnlyInstruction(input.instruction)) {
    return input.runs.some(
      (run) =>
        run.status === "COMPLETED" &&
        /test|verification|review/i.test(run.agentName ?? ""),
    );
  }

  return false;
}

function envTrue(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? "");
}

function pollInterval(): number {
  const parsed = Number(process.env["AI_CODING_AUTONOMOUS_POLL_MS"]);
  if (!Number.isFinite(parsed)) return DEFAULT_INTERVAL_MS;
  return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, Math.floor(parsed)));
}

async function setState(
  taskId: string,
  status: AutonomousStatus,
  action: string,
  error?: string | null,
): Promise<void> {
  await db.execute(sql`
    UPDATE ai_platform.ai_coding_autonomous_tasks
    SET status = ${status},
        last_action = ${action},
        last_error = ${error ?? null},
        last_cycle_at = NOW(),
        completed_at = CASE WHEN ${status} = 'COMPLETED' THEN NOW() ELSE completed_at END,
        updated_at = NOW()
    WHERE task_id = ${taskId}::uuid
      AND enabled = TRUE
      AND status <> 'DISABLED'
  `);
}

class AutonomousCycleStopped extends Error {
  constructor(
    readonly status: AutonomousStatus,
    readonly action: string,
  ) {
    super(action);
  }
}

async function reserveActionCycle(taskId: string): Promise<void> {
  // Reserve only a mutation attempt, atomically and before invoking it. Polls,
  // race deferrals and terminal observations do not spend the repair budget.
  const result = await db.execute(sql`
    UPDATE ai_platform.ai_coding_autonomous_tasks
    SET cycle_count = cycle_count + 1, last_cycle_at = NOW(), updated_at = NOW()
    WHERE task_id = ${taskId}::uuid
      AND enabled = TRUE
      AND status IN ('ACTIVE', 'WAITING')
      AND cycle_count < max_cycles
    RETURNING task_id
  `);
  if (result.rows?.length) return;

  const current = await getAutonomousCodingTaskStatus(taskId) as AutonomousRow | null;
  if (!current || !current.enabled || current.status === "DISABLED") {
    throw new AutonomousCycleStopped("DISABLED", "NOOP");
  }
  if (!["ACTIVE", "WAITING"].includes(current.status)) {
    throw new AutonomousCycleStopped(current.status, current.last_action ?? "NOOP");
  }
  await setState(taskId, "BLOCKED", "MAX_CYCLES_REACHED", "Autonomous repair cycle limit reached.");
  await report(
    taskId,
    "BLOCKER",
    "AI Core menghentikan autonomous repair karena batas siklus tercapai.",
    { cycleCount: current.cycle_count, maxCycles: current.max_cycles },
  );
  throw new AutonomousCycleStopped("BLOCKED", "MAX_CYCLES_REACHED");
}

async function refundReservedActionCycle(taskId: string): Promise<void> {
  // Benign concurrency races can happen after a mutation slot was reserved but
  // before this controller actually owns the transition. Put that slot back so
  // polling/race deferrals cannot exhaust the autonomous repair budget.
  await db.execute(sql`
    UPDATE ai_platform.ai_coding_autonomous_tasks
    SET cycle_count = GREATEST(cycle_count - 1, 0), updated_at = NOW()
    WHERE task_id = ${taskId}::uuid
      AND enabled = TRUE
      AND status IN ('ACTIVE', 'WAITING')
  `);
}

async function commandIdForTask(taskId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: aiCodingBridgeCommandsTable.id })
    .from(aiCodingBridgeCommandsTable)
    .where(eq(aiCodingBridgeCommandsTable.taskId, taskId))
    .orderBy(
      // The lifecycle binding carries the ChatGPT conversationId. Prefer it
      // over newer worker/control commands so BLOCKER/COMPLETED/FAILED events
      // return to the conversation that originally delegated the task.
      sql`CASE
        WHEN ${aiCodingBridgeCommandsTable.source} = 'ai-core-task-lifecycle'
         AND ${aiCodingBridgeCommandsTable.commandType} = 'EVENT_BINDING'
        THEN 0
        ELSE 1
      END`,
      desc(aiCodingBridgeCommandsTable.createdAt),
    )
    .limit(1);
  return row?.id ?? null;
}

async function report(
  taskId: string,
  kind: "PROGRESS" | "CHECKPOINT" | "BLOCKER" | "COMPLETED" | "FAILED",
  message: string,
  checkpoint: Record<string, unknown> = {},
): Promise<void> {
  const commandId = await commandIdForTask(taskId);
  if (!commandId) return;
  await appendCodingBridgeResponse({
    commandId,
    taskId,
    kind,
    message,
    checkpoint,
  }).catch(() => undefined);
}

async function loadTaskState(taskId: string) {
  const [task] = await withTransientDatabaseRetry(
    () => db
      .select()
      .from(aiCodingTasksTable)
      .where(eq(aiCodingTasksTable.id, taskId)),
    { attempts: 3, baseDelayMs: 250 },
  );
  if (!task) throw new Error("CODING_TASK_NOT_FOUND");

  const runs = await withTransientDatabaseRetry(
    () => db
      .select()
      .from(aiCodingRunsTable)
      .where(eq(aiCodingRunsTable.taskId, taskId))
      .orderBy(desc(aiCodingRunsTable.startedAt)),
    { attempts: 3, baseDelayMs: 250 },
  );

  const activeRun = runs.find((run) => run.status === "RUNNING") ?? null;
  // Incident Auto-Repair and other bounded lifecycle agents can persist the
  // same orchestration contract as Coding Orchestrator. Prefer the newest
  // completed run that actually exposes a nextAction, rather than hard-coding
  // one agent name and leaving incident tasks orphaned in READY_REVIEW.
  const orchestrator =
    runs.find((run) => {
      if (run.status !== "COMPLETED" || !run.logs) return false;
      const candidate = parseJson(run.logs);
      const candidateOrchestration = isRecord(candidate.orchestration)
        ? candidate.orchestration
        : null;
      return typeof candidateOrchestration?.nextAction === "string";
    }) ??
    runs.find(
      (run) =>
        run.agentName === "Coding Orchestrator" &&
        run.status === "COMPLETED" &&
        Boolean(run.logs),
    ) ??
    null;
  const payload = orchestrator ? parseJson(orchestrator.logs) : {};
  const orchestration = isRecord(payload.orchestration) ? payload.orchestration : {};
  const nextAction =
    typeof orchestration.nextAction === "string" ? orchestration.nextAction : null;

  const [activeAiJob] = ["AI_HANDOFF_APPROVED", "AI_EXECUTION_RUNNING"].includes(nextAction ?? "")
    ? await withTransientDatabaseRetry(
        () => db.select({ id: aiJobsTable.id })
          .from(aiJobsTable)
          .where(and(
            eq(aiJobsTable.jobType, "coding_ai_execution"),
            inArray(aiJobsTable.status, ["queued", "waiting", "running", "retrying"]),
            sql`${aiJobsTable.payloadJson}->>'taskId' = ${taskId}`,
          ))
          .limit(1),
        { attempts: 3, baseDelayMs: 250 },
      )
    : [];

  return { task, runs, activeRun, activeAiJob, orchestrator, payload, nextAction };
}

function contextHeadSha(payload: Record<string, unknown>): string | null {
  const context = isRecord(payload.contextPackage) ? payload.contextPackage : null;
  const head = typeof context?.headSha === "string" ? context.headSha.toLowerCase() : "";
  return /^[0-9a-f]{40}$/.test(head) ? head : null;
}

function workstreamAiRequired(result: Record<string, unknown> | null): boolean {
  if (!result) return false;
  const plan = isRecord(result.localExecutionPlan) ? result.localExecutionPlan : null;
  return plan?.status === "AI_REQUIRED";
}

export function isStaleAiHandoffPreparationError(
  value: string | null | undefined,
): boolean {
  return /Repository HEAD changed from [0-9a-f]{40} to [0-9a-f]{40}; rerun Local Coding Engine before AI handoff/i.test(
    normalizeRunError(value),
  );
}

function staleAiHandoffPreparationFailure(
  state: Awaited<ReturnType<typeof loadTaskState>>,
): string | null {
  if (state.task.status !== "READY_REVIEW" || state.nextAction !== "AI_REQUIRED") return null;
  const latestHandoff = state.runs.find(
    (run) => run.agentName === "AI Handoff Gate" && run.status === "FAILED",
  );
  const error = normalizeRunError(latestHandoff?.errorMessage);
  if (!error || !isStaleAiHandoffPreparationError(error)) return null;
  return error;
}

function retryableAiHandoffCloneFailure(
  state: Awaited<ReturnType<typeof loadTaskState>>,
): string | null {
  if (state.task.status !== "READY_REVIEW" || state.nextAction !== "AI_REQUIRED") return null;
  const latestHandoff = state.runs.find(
    (run) => run.agentName === "AI Handoff Gate" && run.status === "FAILED",
  );
  const error = normalizeRunError(latestHandoff?.errorMessage);
  if (!error) return null;
  return isRetryableRepositoryCloneResourceError(error) ? error : null;
}

function retryableRepositoryAnalyzerFailure(
  state: Awaited<ReturnType<typeof loadTaskState>>,
): string | null {
  if (state.task.status !== "FAILED") return null;
  const latestOrchestrator = state.runs.find(
    (run) => run.agentName === "Coding Orchestrator" && run.status === "FAILED",
  );
  const error = normalizeRunError(latestOrchestrator?.errorMessage);
  if (!error) return null;
  return isRetryableRepositoryCloneResourceError(error) ? error : null;
}

async function restartRepositoryAnalysisAfterTransientFailure(
  taskId: string,
  resultSummary = "Retrying Repository Analyzer after transient host resource pressure.",
): Promise<void> {
  const { task, run } = await db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(aiCodingTasksTable)
      .where(eq(aiCodingTasksTable.id, taskId))
      .for("update");
    if (!task) throw new Error("CODING_TASK_NOT_FOUND");

    const [activeRun] = await tx
      .select({ id: aiCodingRunsTable.id })
      .from(aiCodingRunsTable)
      .where(
        and(
          eq(aiCodingRunsTable.taskId, taskId),
          eq(aiCodingRunsTable.status, "RUNNING"),
        ),
      )
      .limit(1);
    if (activeRun) {
      throw new Error("Coding task already has an active run");
    }

    const [run] = await tx
      .insert(aiCodingRunsTable)
      .values({
        taskId,
        agentName: "Coding Orchestrator",
        status: "RUNNING",
        startedAt: new Date(),
      })
      .returning();
    if (!run) throw new Error("Failed to create Coding Orchestrator retry run");

    await tx
      .update(aiCodingTasksTable)
      .set({
        status: "ANALYZING",
        resultSummary,
      })
      .where(eq(aiCodingTasksTable.id, taskId));

    return { task, run };
  });

  const { startCodingOrchestration } = await import("./codingOrchestratorService.js");
  await startCodingOrchestration({ task, run });
}

export function shouldDeferWorkstreamAiCandidateAutoAdvance(
  execution: Record<string, unknown> | null,
  now = Date.now(),
): boolean {
  if (!execution || execution.status !== "CANDIDATE_READY") return false;
  const createdAt =
    typeof execution.createdAt === "string"
      ? Date.parse(execution.createdAt)
      : Number.NaN;
  return (
    Number.isFinite(createdAt) &&
    now >= createdAt &&
    now - createdAt < WORKSTREAM_AI_AUTO_ADVANCE_GRACE_MS
  );
}

export function hasLiveCodingWorkstreamClaim(
  workstreams: Array<{
    status: string;
    leaseExpiresAt: Date | string | null;
    claimedAt?: Date | string | null;
  }>,
  now = new Date(),
): boolean {
  const nowMs = now.getTime();
  return workstreams.some((item) => {
    if (!["CLAIMED", "RUNNING"].includes(item.status)) return false;

    if (item.claimedAt) {
      const claimedAt = new Date(item.claimedAt).getTime();
      if (
        Number.isFinite(claimedAt) &&
        claimedAt <= nowMs - MAX_CODING_WORKSTREAM_CLAIM_LIFETIME_MS
      ) {
        return false;
      }
    }

    if (!item.leaseExpiresAt) return true;
    const expiresAt = new Date(item.leaseExpiresAt).getTime();
    return !Number.isFinite(expiresAt) || expiresAt > nowMs;
  });
}

const REPEATED_AI_PROPOSAL_FAILURE_LIMIT = 3;
const DETERMINISTIC_AI_PROPOSAL_FAILURE =
  /^AI proposal failed Proposal Contract V1 validation after bounded schema repair:/i;

function normalizeRunError(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

export function repeatedDeterministicAiProposalFailure(
  runs: Array<{
    agentName?: string | null;
    status?: string | null;
    errorMessage?: string | null;
  }>,
): { count: number; error: string } | null {
  const aiExecutionRuns = runs.filter(
    (run) => run.agentName === "AI Execution Gate",
  );
  const latest = aiExecutionRuns[0];
  const latestError = normalizeRunError(latest?.errorMessage);

  if (
    latest?.status !== "FAILED" ||
    !DETERMINISTIC_AI_PROPOSAL_FAILURE.test(latestError)
  ) {
    return null;
  }

  let count = 0;
  for (const run of aiExecutionRuns) {
    const error = normalizeRunError(run.errorMessage);
    if (
      run.status !== "FAILED" ||
      error !== latestError ||
      !DETERMINISTIC_AI_PROPOSAL_FAILURE.test(error)
    ) {
      break;
    }
    count += 1;
  }

  return count >= REPEATED_AI_PROPOSAL_FAILURE_LIMIT
    ? { count, error: latestError }
    : null;
}

const REPEATED_PROVIDER_BAD_REQUEST_LIMIT = 2;
const NON_RETRYABLE_PROVIDER_BAD_REQUEST =
  /^Constrained model provider failed with PROVIDER_BAD_REQUEST\b/i;

export function repeatedNonRetryableAiProviderFailure(
  runs: Array<{
    agentName?: string | null;
    status?: string | null;
    errorMessage?: string | null;
  }>,
): { count: number; error: string } | null {
  const aiExecutionRuns = runs.filter(
    (run) => run.agentName === "AI Execution Gate",
  );
  const latest = aiExecutionRuns[0];
  const latestError = normalizeRunError(latest?.errorMessage);

  if (
    latest?.status !== "FAILED" ||
    !NON_RETRYABLE_PROVIDER_BAD_REQUEST.test(latestError)
  ) {
    return null;
  }

  let count = 0;
  for (const run of aiExecutionRuns) {
    const error = normalizeRunError(run.errorMessage);
    if (
      run.status !== "FAILED" ||
      error !== latestError ||
      !NON_RETRYABLE_PROVIDER_BAD_REQUEST.test(error)
    ) {
      break;
    }
    count += 1;
  }

  return count >= REPEATED_PROVIDER_BAD_REQUEST_LIMIT
    ? { count, error: latestError }
    : null;
}

export function isTransientWorkstreamDatabaseFailure(message: string): boolean {
  return /Failed query:|timeout exceeded when trying to connect|connection terminated|ECONNRESET|ETIMEDOUT/i.test(
    message,
  );
}

export function isRecoverableAutonomousOperationalFailure(message: string): boolean {
  return /PROVIDER_UNAVAILABLE|MODEL_UNAVAILABLE|provider unavailable|model unavailable|ollama.{0,40}(?:unavailable|busy|offline)|worker.{0,60}(?:unavailable|busy|offline|capacity)|WAITING_FOR_CAPACITY|no healthy worker|connector.{0,50}(?:timeout|unavailable)|tool.{0,50}(?:timeout|unavailable)|ssh.{0,80}(?:timeout|unavailable|connection)|banner exchange|connection timed out|timeout|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENETUNREACH|connection terminated|socket hang up|temporarily unavailable|resource temporarily unavailable|service unavailable|gateway time-?out|HTTP\s+(?:408|425|429|5\d\d)|rate limit|quota|insufficient[_\s-]?quota|repository clone failed|No remote source branch is available to seed isolated workspace|stale claim|EXPIRED_HANDOFF|STALE_CONTEXT|Exact replacement expected/i.test(
    message,
  );
}

export function isRecoverableWorkstreamLeaseFailure(message: string): boolean {
  return /Workstream claim lease is no longer valid|claim lease (?:expired|is no longer valid)|stale workstream claim/i.test(
    message,
  );
}

export function hasDependencyReadyNonReviewWorkstream(
  workstreams: Array<{
    status: string;
    key: string;
    dependencies?: string[] | null;
  }>,
): boolean {
  const completedKeys = new Set(
    workstreams
      .filter((item) => item.status === "COMPLETED")
      .map((item) => item.key),
  );
  return workstreams.some((item) => {
    const dependencies = Array.isArray(item.dependencies) ? item.dependencies : [];
    return (
      ["PENDING", "READY", "CLAIMED", "RUNNING"].includes(item.status) &&
      dependencies.every((dependency) => completedKeys.has(dependency))
    );
  });
}

async function processTaskGraph(
  taskId: string,
  repository: string,
  branch: string,
  payload: Record<string, unknown>,
  reserveCycle: () => Promise<void>,
  recoverMissingGraph: boolean,
): Promise<{ handled: boolean; action?: string; waiting?: boolean; blocker?: string }> {
  const snapshot = await getLatestCodingTaskGraph(taskId);
  if (!snapshot) {
    if (!recoverMissingGraph) return { handled: false };
    const queued = await enqueueCodingMultiTaskPlanner(taskId);
    return {
      handled: true,
      action: queued.created
        ? `AUTO_ENQUEUE_TASK_GRAPH_PLANNER:${queued.job.jobCode}`
        : "WAIT_TASK_GRAPH_PLANNER",
      waiting: true,
    };
  }

  if (snapshot.graph.status === "PREPARED") {
    await reserveCycle();
    await approveCodingTaskGraph(taskId, snapshot.graph.id);
    return { handled: true, action: "AUTO_APPROVE_TASK_GRAPH" };
  }

  const failed = snapshot.workstreams.find((item) => item.status === "FAILED");
  if (failed) {
    const failure = failed.errorMessage ?? "";
    const missingSyntheticRemoteBranch =
      /Repository clone failed:/i.test(failure) &&
      /Remote branch ai-core\/[^\\s]+ not found in upstream origin/i.test(failure);

    if (missingSyntheticRemoteBranch && failed.attemptCount < 4) {
      await reserveCycle();
      await retryFailedCodingWorkstream(failed.id);
      return {
        handled: true,
        action: `AUTO_RECOVER_MISSING_SYNTHETIC_BRANCH:${failed.key}`,
      };
    }

    if (
      isTransientWorkstreamDatabaseFailure(failure) &&
      failed.attemptCount < 4
    ) {
      await reserveCycle();
      await retryFailedCodingWorkstream(failed.id);
      return {
        handled: true,
        action: `AUTO_RECOVER_TRANSIENT_WORKSTREAM_DB:${failed.key}`,
        waiting: true,
      };
    }

    if (
      isRecoverableWorkstreamLeaseFailure(failure) &&
      failed.attemptCount < 4
    ) {
      await reserveCycle();
      await retryFailedCodingWorkstream(failed.id);
      return {
        handled: true,
        action: `AUTO_RECOVER_EXPIRED_WORKSTREAM_LEASE:${failed.key}`,
        waiting: true,
      };
    }

    return {
      handled: true,
      blocker:
        `Workstream ${failed.key} gagal: ${failed.errorMessage ?? "unknown error"}`,
    };
  }

  // A review/QC workstream must not stall independent safe work. Let dependency-ready
  // siblings dispatch first; return to the review workstream once no safe sibling can advance.
  const review = hasDependencyReadyNonReviewWorkstream(snapshot.workstreams)
    ? undefined
    : snapshot.workstreams.find((item) => item.status === "REVIEW_REQUIRED");
  if (review) {
    const result = review.resultJson;
    const execution =
      result && isRecord(result.workstreamAiExecution)
        ? result.workstreamAiExecution
        : null;

    if (workstreamAiRequired(result)) {
      if (
        execution?.status === "CANDIDATE_READY" &&
        execution.reviewStatus === "PENDING"
      ) {
        const changedFiles = Array.isArray(execution.changedFiles)
          ? execution.changedFiles.filter(
              (item): item is string => typeof item === "string",
            )
          : [];
        const warnings = Array.isArray(execution.warnings)
          ? execution.warnings.filter(
              (item): item is string => typeof item === "string",
            )
          : [];
        const manualReviewReason = manualAiPatchReviewReason(
          changedFiles,
          warnings,
        );

        if (manualReviewReason) {
          const revision = await resetApprovedWorkstreamAiCandidateForAutoRepair(
            review.id,
            new Error(`QC review requested revision: ${manualReviewReason}`),
          );
          if (revision.concurrentAdvance) {
            return {
              handled: true,
              action: `CONTINUE_AFTER_QC_RACE:${review.key}`,
              waiting: true,
            };
          }
          if (revision.shouldRetry) {
            return {
              handled: true,
              action: `AUTO_QC_REVISION:${review.key}:${revision.nextRepairAttempt}`,
              waiting: true,
            };
          }
          return {
            handled: true,
            blocker:
              `Workstream ${review.key} exhausted bounded automated QC revisions and is blocked for alternate recovery: ${manualReviewReason}`,
          };
        }

        if (shouldDeferWorkstreamAiCandidateAutoAdvance(execution)) {
          return {
            handled: true,
            action: `WAIT_WORKSTREAM_AI_AUTO_ADVANCE:${review.key}`,
            waiting: true,
          };
        }

        await reserveCycle();
        await approveWorkstreamAiCandidatePatch(review.id);
        try {
          await materializeApprovedWorkstreamAiCandidate(review.id);
        } catch (error) {
          const repair = await resetApprovedWorkstreamAiCandidateForAutoRepair(
            review.id,
            error,
          );
          if (repair.concurrentAdvance) {
            await refundReservedActionCycle(taskId).catch(() => undefined);
            return {
              handled: true,
              action: `CONTINUE_AFTER_MATERIALIZATION_RACE:${review.key}`,
              waiting: true,
            };
          }
          if (repair.shouldRetry) {
            return {
              handled: true,
              action: `AUTO_REPAIR_MATERIALIZATION:${review.key}:${repair.nextRepairAttempt}`,
              waiting: true,
            };
          }
          throw error;
        }
        await completeReviewedCodingWorkstream(review.id, {
          completeChildTask: true,
          childTaskResultSummary:
            "Safe constrained AI candidate was recovered and completed automatically by the autonomous repair loop.",
        });
        return {
          handled: true,
          action: `AUTO_APPROVE_MATERIALIZE_WORKSTREAM:${review.key}`,
        };
      }

      if (
        execution?.status === "CANDIDATE_READY" &&
        execution.reviewStatus === "APPROVED"
      ) {
        if (shouldDeferWorkstreamAiCandidateAutoAdvance(execution)) {
          return {
            handled: true,
            action: `WAIT_WORKSTREAM_AI_AUTO_ADVANCE:${review.key}`,
            waiting: true,
          };
        }

        await reserveCycle();
        try {
          await materializeApprovedWorkstreamAiCandidate(review.id);
        } catch (error) {
          const repair = await resetApprovedWorkstreamAiCandidateForAutoRepair(
            review.id,
            error,
          );
          if (repair.concurrentAdvance) {
            await refundReservedActionCycle(taskId).catch(() => undefined);
            return {
              handled: true,
              action: `CONTINUE_AFTER_MATERIALIZATION_RACE:${review.key}`,
              waiting: true,
            };
          }
          if (repair.shouldRetry) {
            return {
              handled: true,
              action: `AUTO_REPAIR_MATERIALIZATION:${review.key}:${repair.nextRepairAttempt}`,
              waiting: true,
            };
          }
          throw error;
        }
        await completeReviewedCodingWorkstream(review.id, {
          completeChildTask: true,
          childTaskResultSummary:
            "Approved constrained AI candidate was materialized and completed by the autonomous repair loop.",
        });
        return {
          handled: true,
          action: `AUTO_MATERIALIZE_WORKSTREAM:${review.key}`,
        };
      }

      await reserveCycle();
      const prepared = await prepareWorkstreamAiExecutionHandoff(review.id);
      const approved = await approveWorkstreamAiExecutionHandoff(
        review.id,
        prepared.handoffId,
      );
      await enqueueWorkstreamAiExecution(review.id, {
        expectedPackageHash: approved.packageHash,
        requestedBy: "autonomous-repair-loop",
      });

      return {
        handled: true,
        action: `AUTO_APPROVE_RUN_WORKSTREAM_AI:${review.key}`,
        waiting: true,
      };
    }

    await reserveCycle();
    await completeReviewedCodingWorkstream(review.id, {
      completeChildTask: true,
      childTaskResultSummary:
        "Deterministic reviewed workstream completed automatically by the autonomous repair loop.",
    });
    return {
      handled: true,
      action: `AUTO_COMPLETE_DETERMINISTIC_WORKSTREAM:${review.key}`,
    };
  }

  if (snapshot.graph.status === "COMPLETED") {
    const existingFinalizer = isRecord(payload.integrationFinalizer)
      ? payload.integrationFinalizer
      : null;
    if (
      existingFinalizer &&
      typeof existingFinalizer.pullRequestNumber === "number" &&
      existingFinalizer.nextAction === "REVIEW_PR"
    ) {
      return { handled: false };
    }

    await reserveCycle();
    const finalized = await finalizeCodingTaskGraphIntegration(taskId);
    return {
      handled: true,
      action: `AUTO_PUBLISH_INTEGRATION_PR:#${finalized.pullRequestNumber}`,
      waiting: true,
    };
  }

  if (["APPROVED", "RUNNING"].includes(snapshot.graph.status)) {
    if (
      snapshot.workstreams.length > 0 &&
      snapshot.workstreams.every((item) => item.status === "COMPLETED")
    ) {
      await reserveCycle();
      await db
        .update(aiCodingTaskGraphsTable)
        .set({ status: "COMPLETED", completedAt: new Date() })
        .where(
          and(
            eq(aiCodingTaskGraphsTable.id, snapshot.graph.id),
            inArray(aiCodingTaskGraphsTable.status, ["APPROVED", "RUNNING"]),
          ),
        );
      return {
        handled: true,
        action: "AUTO_RECONCILE_TASK_GRAPH_COMPLETED",
      };
    }

    const terminalBlocker = snapshot.workstreams.find((item) =>
      ["BLOCKED", "CANCELLED"].includes(item.status),
    );
    if (terminalBlocker) {
      return {
        handled: true,
        blocker:
          `Workstream ${terminalBlocker.key} tidak dapat dilanjutkan otomatis (status=${terminalBlocker.status}).`,
      };
    }

    if (hasLiveCodingWorkstreamClaim(snapshot.workstreams)) {
      return {
        handled: true,
        action: "WAIT_WORKSTREAM_EXECUTION",
        waiting: true,
      };
    }

    const completedKeys = new Set(snapshot.workstreams
      .filter((item) => item.status === "COMPLETED")
      .map((item) => item.key));
    if (!hasDependencyReadyNonReviewWorkstream(snapshot.workstreams)) {
      return { handled: true, action: "WAIT_TASK_GRAPH", waiting: true };
    }

    const baseSha =
      contextHeadSha(payload) ??
      snapshot.workstreams
        .map((item) => item.baseSha)
        .find((value): value is string => Boolean(value && /^[0-9a-f]{40}$/i.test(value))) ??
      null;

    if (!baseSha) {
      return {
        handled: true,
        blocker: "Task graph tidak memiliki base SHA yang valid untuk dispatch.",
      };
    }

    const changeReservation = isRecord(payload.changeReservation)
      ? payload.changeReservation
      : null;
    const reservationFiles = Array.isArray(changeReservation?.files)
      ? [
          ...new Set(
            changeReservation.files.filter(
              (file): file is string =>
                typeof file === "string" && file.trim().length > 0,
            ),
          ),
        ]
      : [];
    const graphHasStartedFileWork = snapshot.workstreams.some(
      (item) =>
        Boolean(item.headSha) ||
        ["RUNNING", "REVIEW_REQUIRED", "COMPLETED"].includes(item.status),
    );

    const availableOllamaSlots = await getAvailableOllamaCodingSlots();
    if (availableOllamaSlots <= 0) {
      if (!graphHasStartedFileWork && reservationFiles.length > 0) {
        await releaseCodingFileReservations(taskId).catch(() => undefined);
        await logAudit(
          "coding-autonomous",
          "reservation_released_while_waiting_capacity",
          taskId,
          "coding_task",
          "success",
          { fileCount: reservationFiles.length },
        ).catch(() => undefined);
      }

      const gcpAutoStartRequested =
        await requestCodingWorkstreamCapacity(availableOllamaSlots);
      return {
        handled: true,
        action: gcpAutoStartRequested
          ? "WAIT_OLLAMA_CAPACITY:START_REQUESTED"
          : "WAIT_OLLAMA_CAPACITY",
        waiting: true,
      };
    }

    if (!graphHasStartedFileWork && reservationFiles.length > 0) {
      const reacquired = await reserveCodingFileSet({
        repository,
        branch,
        taskId,
        files: reservationFiles,
      });
      if (reacquired.status === "CONFLICT") {
        return {
          handled: true,
          action: "WAIT_RESERVATION_CONFLICT",
          waiting: true,
        };
      }
    }

    await reserveCycle();
    const dispatch = await dispatchReadyCodingWorkstreams(snapshot.graph.id, {
      baseSha,
      maxParallel: 8,
      workerPoolId: "autonomous-repair-loop",
    });

    if (dispatch.dispatched.length > 0) {
      return {
        handled: true,
        action: `AUTO_DISPATCH_WORKSTREAMS:${dispatch.dispatched.length}`,
        waiting: true,
      };
    }

    return {
      handled: true,
      action: "WAIT_TASK_GRAPH",
      waiting: true,
    };
  }

  return { handled: false };
}

export async function runAutonomousCodingCycle(taskId: string): Promise<{
  taskId: string;
  status: AutonomousStatus;
  action: string;
}> {
  // Defense in depth: even direct callers must respect DEV single-task scope.
  // Reject before schema initialization or any database write.
  const scopedTaskId = process.env["AI_CODING_AUTONOMOUS_ONLY_TASK_ID"]?.trim();
  if (scopedTaskId && (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scopedTaskId)
    || taskId.toLowerCase() !== scopedTaskId.toLowerCase()
  )) {
    return { taskId, status: "BLOCKED", action: "TASK_NOT_ALLOWLISTED" };
  }
  await ensureCodingControlBridgeTables();

  const rowResult = await db.execute(sql`
    SELECT task_id, enabled, status, cycle_count, max_cycles, last_action, last_error
    FROM ai_platform.ai_coding_autonomous_tasks
    WHERE task_id = ${taskId}::uuid
    LIMIT 1
  `);
  const row = rowResult.rows?.[0] as AutonomousRow | undefined;
  if (!row || !row.enabled || row.status === "DISABLED") {
    return { taskId, status: "DISABLED", action: "NOOP" };
  }
  if (["BLOCKED", "APPROVAL_REQUIRED"].includes(row.status)) {
    return { taskId, status: row.status, action: row.last_action ?? "NOOP" };
  }

  try {
    const state = await loadTaskState(taskId);

    // Reconcile terminal autonomous bookkeeping instead of trusting a stale
    // FAILED/COMPLETED marker forever. This lets a later successful retry
    // promote the task, while still requiring terminal completion evidence.
    if (row.status === "FAILED" && (state.activeRun || state.activeAiJob)) {
      await setState(taskId, "WAITING", "RECOVER_RETRY_IN_PROGRESS", null);
    }

    const completionVerified = hasVerifiedCompletionEvidence({
      nextAction: state.nextAction,
      taskCommitSha: state.task.commitSha,
      instruction: state.task.instruction,
      payload: state.payload,
      runs: state.runs,
    });

    if (state.nextAction === "DONE" && completionVerified) {
      if (state.task.status !== "COMPLETED") {
        await db
          .update(aiCodingTasksTable)
          .set({
            status: "COMPLETED",
            resultSummary: state.task.resultSummary || "Coding task selesai dan seluruh verification gate telah lulus.",
          })
          .where(eq(aiCodingTasksTable.id, taskId));
      }
      await setState(taskId, "COMPLETED", "COMPLETE");
      await report(
        taskId,
        "COMPLETED",
        state.task.resultSummary || "Coding task selesai.",
        { status: "COMPLETED", completionVerified: true },
      );
      return { taskId, status: "COMPLETED", action: "COMPLETE" };
    }

    if (state.nextAction === "DONE" && !completionVerified) {
      const message =
        "Completion ditolak karena belum ada bukti terminal: merge/commit terverifikasi atau verification-only run yang eksplisit.";
      if (state.task.status === "COMPLETED" || state.task.status === "READY_REVIEW") {
        await db
          .update(aiCodingTasksTable)
          .set({ status: "READY_REVIEW", resultSummary: message })
          .where(eq(aiCodingTasksTable.id, taskId));
      }
      await setState(taskId, "BLOCKED", "COMPLETION_EVIDENCE_MISSING", message);
      await report(taskId, "BLOCKER", message, {
        status: "BLOCKED",
        nextAction: state.nextAction,
        humanReviewRequired: false,
      });
      return { taskId, status: "BLOCKED", action: "COMPLETION_EVIDENCE_MISSING" };
    }

    if (state.task.status === "COMPLETED" && state.nextAction !== "DONE") {
      const message =
        state.task.resultSummary ||
        "Task reopened because downstream implementation gates are still pending.";
      await db
        .update(aiCodingTasksTable)
        .set({
          // BLOCKED belongs to autonomous bookkeeping, not ai_coding_tasks.
          // Keep the coding task at a valid pending-review lifecycle gate.
          status: "READY_REVIEW",
          resultSummary: message,
        })
        .where(eq(aiCodingTasksTable.id, taskId));
      await setState(taskId, "ACTIVE", "RECOVER_FALSE_COMPLETION", null);
      await report(
        taskId,
        "CHECKPOINT",
        "Task sebelumnya ditandai COMPLETED sebelum gate implementasi selesai. Pipeline dilanjutkan tanpa membuka human review.",
        {
          status: "BLOCKED",
          nextAction: state.nextAction,
          humanReviewRequired: false,
        },
      );
      return { taskId, status: "ACTIVE", action: "RECOVER_FALSE_COMPLETION" };
    }

    if (state.activeRun) {
      await setState(taskId, "WAITING", `WAIT_ACTIVE_RUN:${state.activeRun.agentName}`);
      return {
        taskId,
        status: "WAITING",
        action: `WAIT_ACTIVE_RUN:${state.activeRun.agentName}`,
      };
    }

    if (state.activeAiJob) {
      const action = `WAIT_AI_EXECUTION_JOB:${state.activeAiJob.id}`;
      await setState(taskId, "WAITING", action);
      return { taskId, status: "WAITING", action };
    }

    const repositoryAnalyzerFailure = retryableRepositoryAnalyzerFailure(state);
    if (repositoryAnalyzerFailure) {
      await reserveActionCycle(taskId);
      await restartRepositoryAnalysisAfterTransientFailure(taskId);
      await setState(taskId, "WAITING", "RETRY_REPOSITORY_ANALYZER_RESOURCE_PRESSURE", null);
      await logAudit(
        "coding-autonomous",
        "repository_analyzer_transient_failure_retried",
        taskId,
        "coding_task",
        "success",
        { error: repositoryAnalyzerFailure.slice(0, 1000) },
      ).catch(() => undefined);
      return {
        taskId,
        status: "WAITING",
        action: "RETRY_REPOSITORY_ANALYZER_RESOURCE_PRESSURE",
      };
    }

    const staleHandoffPreparation = staleAiHandoffPreparationFailure(state);
    if (staleHandoffPreparation) {
      await reserveActionCycle(taskId);
      await restartRepositoryAnalysisAfterTransientFailure(
        taskId,
        "Repository HEAD changed during AI handoff preparation. Re-running Repository Analyzer from the latest HEAD.",
      );
      await setState(taskId, "WAITING", "RETRY_STALE_AI_HANDOFF_PREPARATION", null);
      await report(
        taskId,
        "CHECKPOINT",
        "Repository HEAD berubah saat menyiapkan AI handoff. AI Core otomatis menjalankan ulang Repository Analyzer dari HEAD terbaru.",
        {
          source: "autonomous-repair-loop",
          nextAction: "AI_REQUIRED",
        },
      ).catch(() => undefined);
      await logAudit(
        "coding-autonomous",
        "stale_ai_handoff_preparation_reanalysis_started",
        taskId,
        "coding_task",
        "success",
        { error: staleHandoffPreparation.slice(0, 1000) },
      ).catch(() => undefined);
      return {
        taskId,
        status: "WAITING",
        action: "RETRY_STALE_AI_HANDOFF_PREPARATION",
      };
    }

    const aiHandoffCloneFailure = retryableAiHandoffCloneFailure(state);
    if (aiHandoffCloneFailure) {
      await reserveActionCycle(taskId);
      await db
        .update(aiCodingTasksTable)
        .set({
          status: "ANALYZING",
          resultSummary: "Retrying AI handoff preparation after transient host resource pressure.",
        })
        .where(eq(aiCodingTasksTable.id, taskId));
      await startAiHandoffPreparation(taskId);
      await setState(taskId, "WAITING", "RETRY_AI_HANDOFF_RESOURCE_PRESSURE", null);
      await logAudit(
        "coding-autonomous",
        "ai_handoff_transient_clone_failure_retried",
        taskId,
        "coding_task",
        "success",
        { error: aiHandoffCloneFailure.slice(0, 1000) },
      ).catch(() => undefined);
      return {
        taskId,
        status: "WAITING",
        action: "RETRY_AI_HANDOFF_RESOURCE_PRESSURE",
      };
    }

    const repeatedProposalFailure =
      state.task.status === "READY_REVIEW"
        ? repeatedDeterministicAiProposalFailure(state.runs)
        : null;
    if (repeatedProposalFailure) {
      const message =
        `Constrained AI proposal failed identically ${repeatedProposalFailure.count} times: ` +
        repeatedProposalFailure.error;
      await setState(taskId, "BLOCKED", "REPEATED_AI_PROPOSAL_FAILURE", message);
      await report(taskId, "BLOCKER", message, {
        source: "autonomous-repair-loop",
        repeatedFailures: repeatedProposalFailure.count,
      });
      await logAudit(
        "coding-autonomous",
        "repeated_ai_proposal_failure_blocked",
        taskId,
        "coding_task",
        "failure",
        {
          repeatedFailures: repeatedProposalFailure.count,
          error: repeatedProposalFailure.error.slice(0, 1000),
        },
      ).catch(() => undefined);
      return {
        taskId,
        status: "BLOCKED",
        action: "REPEATED_AI_PROPOSAL_FAILURE",
      };
    }

    const repeatedProviderFailure =
      state.task.status === "READY_REVIEW"
        ? repeatedNonRetryableAiProviderFailure(state.runs)
        : null;
    if (repeatedProviderFailure) {
      const message =
        `Constrained AI provider rejected the same non-retryable request ${repeatedProviderFailure.count} times: ` +
        repeatedProviderFailure.error;
      await setState(taskId, "BLOCKED", "REPEATED_PROVIDER_BAD_REQUEST", message);
      await report(taskId, "BLOCKER", message, {
        source: "autonomous-repair-loop",
        repeatedFailures: repeatedProviderFailure.count,
      });
      await logAudit(
        "coding-autonomous",
        "repeated_provider_bad_request_blocked",
        taskId,
        "coding_task",
        "failure",
        {
          repeatedFailures: repeatedProviderFailure.count,
          error: repeatedProviderFailure.error.slice(0, 1000),
        },
      ).catch(() => undefined);
      return {
        taskId,
        status: "BLOCKED",
        action: "REPEATED_PROVIDER_BAD_REQUEST",
      };
    }

    const reserveCycle = () => reserveActionCycle(taskId);
    const graphAction = await processTaskGraph(
      taskId,
      state.task.repository,
      state.task.branch,
      state.payload,
      reserveCycle,
      state.task.status === "READY_REVIEW" &&
        ["WAIT_TASK_GRAPH", "APPROVE_TASK_GRAPH"].includes(state.nextAction ?? ""),
    );
    if (graphAction.handled) {
      if (graphAction.blocker) {
        await setState(taskId, "BLOCKED", "TASK_GRAPH_BLOCKER", graphAction.blocker);
        await report(taskId, "BLOCKER", graphAction.blocker, {
          source: "autonomous-repair-loop",
        });
        return { taskId, status: "BLOCKED", action: "TASK_GRAPH_BLOCKER" };
      }
      const action = graphAction.action ?? "TASK_GRAPH_PROGRESS";
      await setState(taskId, graphAction.waiting ? "WAITING" : "ACTIVE", action);
      return {
        taskId,
        status: graphAction.waiting ? "WAITING" : "ACTIVE",
        action,
      };
    }

    switch (state.nextAction) {
      case "REVIEW_CONFLICT": {
        const changeReservation = isRecord(state.payload.changeReservation)
          ? state.payload.changeReservation
          : null;
        const files = Array.isArray(changeReservation?.files)
          ? [...new Set(
              changeReservation.files.filter(
                (file): file is string => typeof file === "string" && file.trim().length > 0,
              ),
            )]
          : [];

        if (files.length > 0) {
          const probe = await reserveCodingFileSet({
            repository: state.task.repository,
            branch: state.task.branch,
            taskId,
            files,
          });

          if (probe.status !== "CONFLICT") {
            await reserveCycle();
            await restartRepositoryAnalysisAfterTransientFailure(
              taskId,
              "Reservation conflict cleared. Re-running Repository Analyzer from the current repository state.",
            );
            await setState(taskId, "WAITING", "RETRY_RESERVATION_CONFLICT", null);
            await report(
              taskId,
              "CHECKPOINT",
              "Reservation conflict sudah bersih. AI Core otomatis menjalankan ulang analisis tanpa menunggu human review.",
              {
                source: "autonomous-repair-loop",
                previousNextAction: "REVIEW_CONFLICT",
                reservedFiles: probe.files.length,
                recoverable: true,
              },
            );
            return {
              taskId,
              status: "WAITING",
              action: "RETRY_RESERVATION_CONFLICT",
            };
          }
        }

        const message =
          "Active file reservation conflict is recoverable. AI Core will recheck it automatically; no human review is required.";
        await setState(taskId, "BLOCKED", "WAIT_RESERVATION_CONFLICT", message);
        await report(taskId, "BLOCKER", message, {
          source: "autonomous-repair-loop",
          nextAction: "REVIEW_CONFLICT",
          recoverable: true,
          automaticRetry: true,
        });
        return { taskId, status: "BLOCKED", action: "WAIT_RESERVATION_CONFLICT" };
      }

      case "APPROVE_PLAN":
        // Legacy plan-approval checkpoints are migrated onto the current
        // autonomous pipeline. Re-analyzing from HEAD is safer than executing
        // the removed manual Coding Agent path.
        await reserveCycle();
        await restartRepositoryAnalysisAfterTransientFailure(
          taskId,
          "Legacy plan approval checkpoint migrated. Re-running Repository Analyzer for autonomous continuation.",
        );
        await setState(taskId, "WAITING", "MIGRATE_LEGACY_PLAN_GATE", null);
        return {
          taskId,
          status: "WAITING",
          action: "MIGRATE_LEGACY_PLAN_GATE",
        };

      case "REVIEW_LOCAL_PATCH":
        await reserveCycle();
        await approveAndValidateLocalPatch(taskId);
        await setState(taskId, "WAITING", "AUTO_APPROVE_LOCAL_PATCH");
        return { taskId, status: "WAITING", action: "AUTO_APPROVE_LOCAL_PATCH" };

      case "RUN_SANDBOX_VERIFICATION":
        await reserveCycle();
        await startSandboxVerification(taskId);
        await setState(taskId, "WAITING", "AUTO_SANDBOX_VERIFY");
        return { taskId, status: "WAITING", action: "AUTO_SANDBOX_VERIFY" };

      case "LOCAL_RECOVERY_REQUIRED":
        await reserveCycle();
        await startDeterministicLocalRecovery(taskId);
        await setState(taskId, "WAITING", "AUTO_LOCAL_RECOVERY");
        return { taskId, status: "WAITING", action: "AUTO_LOCAL_RECOVERY" };

      case "AI_REQUIRED":
        await reserveCycle();
        await startAiHandoffPreparation(taskId);
        await setState(taskId, "WAITING", "AUTO_PREPARE_AI_HANDOFF");
        return { taskId, status: "WAITING", action: "AUTO_PREPARE_AI_HANDOFF" };

      case "APPROVE_AI_HANDOFF":
        await reserveCycle();
        await approveAiHandoff(taskId);
        await setState(taskId, "ACTIVE", "AUTO_APPROVE_AI_HANDOFF");
        return { taskId, status: "ACTIVE", action: "AUTO_APPROVE_AI_HANDOFF" };

      case "AI_HANDOFF_APPROVED": {
        await reserveCycle();
        const lease = await assertApprovedAiHandoffFresh(taskId);
        await enqueueCodingAiExecution(taskId, {
          requestedBy: "autonomous-repair-loop",
          expectedPackageHash: lease.packageHash,
        });
        await setState(taskId, "WAITING", "AUTO_RUN_CONSTRAINED_AI");
        return { taskId, status: "WAITING", action: "AUTO_RUN_CONSTRAINED_AI" };
      }

      case "REVIEW_AI_PATCH":
        await reserveCycle();
        await approveAndValidateAiPatch(taskId);
        await setState(taskId, "WAITING", "AUTO_APPROVE_AI_PATCH");
        return { taskId, status: "WAITING", action: "AUTO_APPROVE_AI_PATCH" };

      case "APPROVE_COMMIT":
        await reserveCycle();
        await approveCommitAndCreatePullRequest(taskId);
        await setState(taskId, "WAITING", "AUTO_CREATE_PR");
        return { taskId, status: "WAITING", action: "AUTO_CREATE_PR" };

      case "REVIEW_PR":
        await reserveCycle();
        await startPullRequestVerification(taskId);
        await setState(taskId, "WAITING", "AUTO_VERIFY_PR");
        return { taskId, status: "WAITING", action: "AUTO_VERIFY_PR" };

      case "APPROVE_MERGE":
        await reserveCycle();
        await autoMergeVerifiedPullRequest(taskId);
        await setState(taskId, "WAITING", "AUTO_MERGE_VERIFIED_PR");
        return {
          taskId,
          status: "WAITING",
          action: "AUTO_MERGE_VERIFIED_PR",
        };

      case "AI_EXECUTION_RUNNING": {
        // A live run/job is handled before the switch. Reaching this branch
        // means a legacy/stale orchestration checkpoint survived after its
        // execution disappeared. Re-analyze from current HEAD instead of
        // converting the stale machine checkpoint into human review.
        await reserveCycle();
        await restartRepositoryAnalysisAfterTransientFailure(
          taskId,
          "Stale AI execution checkpoint recovered. Re-running Repository Analyzer from the current repository state.",
        );
        await setState(taskId, "WAITING", "RECOVER_STALE_AI_EXECUTION", null);
        await report(
          taskId,
          "CHECKPOINT",
          "AI execution checkpoint lama ditemukan tanpa run/job aktif. AI Core otomatis menjalankan ulang analisis dari HEAD terbaru.",
          {
            source: "autonomous-repair-loop",
            previousNextAction: "AI_EXECUTION_RUNNING",
            recoverable: true,
            humanReviewRequired: false,
          },
        ).catch(() => undefined);
        return {
          taskId,
          status: "WAITING",
          action: "RECOVER_STALE_AI_EXECUTION",
        };
      }

      default: {
        const message =
          `Autonomous loop tidak memiliki action aman untuk nextAction=${state.nextAction ?? "null"}.`;
        await setState(taskId, "BLOCKED", "UNSUPPORTED_NEXT_ACTION", message);
        await report(taskId, "BLOCKER", message, {
          nextAction: state.nextAction,
          taskStatus: state.task.status,
        });
        return { taskId, status: "BLOCKED", action: "UNSUPPORTED_NEXT_ACTION" };
      }
    }
  } catch (error) {
    if (error instanceof AutonomousCycleStopped) {
      return { taskId, status: error.status, action: error.action };
    }
    const message = error instanceof Error ? error.message : String(error);
    // Log only bounded DB diagnostics, never SQL parameters or credentials.
    const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : null;
    const sqlState = cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code: unknown }).code).slice(0, 10)
      : null;
    logger.warn({
      taskId,
      sqlState,
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
      databasePermissionDenied: /permission denied/i.test(message) || sqlState === "42501",
      databaseTimeout: /timeout exceeded when trying to connect/i.test(message),
    }, "[coding-autonomous] cycle failure diagnostics");
    const state = await loadTaskState(taskId).catch(() => null);

    if (
      /Coding task already has an active run/i.test(message) &&
      state
    ) {
      const stillActive = state.activeRun;
      const action = stillActive
        ? `WAIT_ACTIVE_RUN:${stillActive.agentName}`
        : "RETRY_AFTER_ACTIVE_RUN_RACE";
      const status: AutonomousStatus = stillActive ? "WAITING" : "ACTIVE";
      await refundReservedActionCycle(taskId).catch(() => undefined);
      await setState(taskId, status, action, null);
      await logAudit(
        "coding-autonomous",
        "active_run_race_deferred",
        taskId,
        "coding_task",
        "success",
        {
          activeRunId: stillActive?.id ?? null,
          agentName: stillActive?.agentName ?? null,
          raceAlreadyCleared: !stillActive,
          nextAction: state.nextAction,
        },
      ).catch(() => undefined);
      return { taskId, status, action };
    }

    const workstreamAiClaimRace =
      /Only a REVIEW_REQUIRED workstream can enter the constrained AI phase|Workstream AI-phase claim lost a concurrent update/i.test(
        message,
      );

    if (workstreamAiClaimRace) {
      const graph = await getLatestCodingTaskGraph(taskId).catch(() => null);
      if (graph) {
        const liveClaim = hasLiveCodingWorkstreamClaim(graph.workstreams);
        const action = liveClaim
          ? "WAIT_WORKSTREAM_EXECUTION"
          : "CONTINUE_WORKSTREAM_AI_RACE";
        const status: AutonomousStatus = liveClaim ? "WAITING" : "ACTIVE";

        await refundReservedActionCycle(taskId).catch(() => undefined);
        await setState(taskId, status, action, null).catch(() => undefined);
        await logAudit(
          "coding-autonomous",
          "workstream_ai_claim_race_deferred",
          taskId,
          "coding_task",
          "success",
          {
            action,
            graphId: graph.graph.id,
            graphStatus: graph.graph.status,
            workstreamStatuses: graph.workstreams.map((item) => ({
              key: item.key,
              status: item.status,
            })),
          },
        ).catch(() => undefined);

        return { taskId, status, action };
      }
    }

    const candidateApprovalAdvanced =
      /AI candidate patch is not eligible for explicit approval/i.test(message);

    if (candidateApprovalAdvanced) {
      const graph = await getLatestCodingTaskGraph(taskId).catch(() => null);
      const review = graph?.workstreams.find((item) => item.status === "REVIEW_REQUIRED");
      const execution =
        review?.resultJson && isRecord(review.resultJson.workstreamAiExecution)
          ? review.resultJson.workstreamAiExecution
          : null;
      const alreadyAdvanced =
        execution?.status === "CANDIDATE_READY" &&
        (execution.reviewStatus === "APPROVED" ||
          execution.nextAction === "REVIEW_WORKSTREAM" ||
          execution.commitCreated === true ||
          execution.pushed === true);

      if (alreadyAdvanced) {
        const action = "CONTINUE_AFTER_AI_PATCH_APPROVAL_RACE";
        await refundReservedActionCycle(taskId).catch(() => undefined);
        await setState(taskId, "ACTIVE", action, null);
        await logAudit(
          "coding-autonomous",
          "ai_patch_approval_race_advanced",
          taskId,
          "coding_task",
          "success",
          {
            workstreamId: review?.id ?? null,
            reviewStatus: execution?.reviewStatus ?? null,
            nextAction: execution?.nextAction ?? null,
            commitCreated: execution?.commitCreated ?? null,
            pushed: execution?.pushed ?? null,
          },
        ).catch(() => undefined);
        return { taskId, status: "ACTIVE", action };
      }
    }

    const handoffApprovalAdvanced =
      /Coding task is not at the APPROVE_AI_HANDOFF gate/i.test(message) &&
      state?.task.status === "READY_REVIEW" &&
      state.nextAction === "AI_HANDOFF_APPROVED";

    if (handoffApprovalAdvanced) {
      await refundReservedActionCycle(taskId).catch(() => undefined);
      await setState(taskId, "ACTIVE", "CONTINUE_AI_HANDOFF_APPROVED", null);
      await logAudit(
        "coding-autonomous",
        "handoff_approval_race_advanced",
        taskId,
        "coding_task",
        "success",
        { nextAction: state.nextAction },
      ).catch(() => undefined);
      return {
        taskId,
        status: "ACTIVE",
        action: "CONTINUE_AI_HANDOFF_APPROVED",
      };
    }

    const handoffExecutionGateRegressed =
      /Coding task is not at the AI_HANDOFF_APPROVED gate/i.test(message) &&
      state?.task.status === "READY_REVIEW" &&
      ["AI_REQUIRED", "APPROVE_AI_HANDOFF"].includes(state.nextAction ?? "");

    if (handoffExecutionGateRegressed) {
      const action = "RECOVER_AI_HANDOFF_GATE_REGRESSION";
      await refundReservedActionCycle(taskId).catch(() => undefined);
      await setState(taskId, "ACTIVE", action, null);
      await logAudit(
        "coding-autonomous",
        "handoff_execution_gate_regression_deferred",
        taskId,
        "coding_task",
        "success",
        { nextAction: state.nextAction },
      ).catch(() => undefined);
      return { taskId, status: "ACTIVE", action };
    }

    const staleAiHandoffHead =
      error instanceof LocalAiHandoffError &&
      error.kind === "STALE_HEAD" &&
      state?.task.status === "READY_REVIEW" &&
      ["APPROVE_AI_HANDOFF", "AI_HANDOFF_APPROVED"].includes(
        state.nextAction ?? "",
      );

    if (staleAiHandoffHead) {
      await refundReservedActionCycle(taskId).catch(() => undefined);

      try {
        await revokeAiHandoff(taskId);
      } catch (revokeError) {
        const revokeMessage =
          revokeError instanceof Error ? revokeError.message : String(revokeError);
        const action = "RETRY_STALE_AI_HANDOFF_RECOVERY";
        await setState(
          taskId,
          "WAITING",
          action,
          revokeMessage.slice(0, 2000),
        ).catch(() => undefined);
        await logAudit(
          "coding-autonomous",
          "stale_ai_handoff_recovery_deferred",
          taskId,
          "coding_task",
          "success",
          {
            previousNextAction: state.nextAction,
            staleHeadError: message.slice(0, 1000),
            revokeError: revokeMessage.slice(0, 1000),
          },
        ).catch(() => undefined);
        return { taskId, status: "WAITING", action };
      }

      const action = "RECOVER_STALE_AI_HANDOFF_HEAD";
      await setState(taskId, "ACTIVE", action, message.slice(0, 2000));
      await report(
        taskId,
        "CHECKPOINT",
        "Repository HEAD berubah saat handoff. AI Core membatalkan handoff lama dan akan menyiapkan paket baru dari HEAD terbaru.",
        {
          source: "autonomous-repair-loop",
          nextAction: "AI_REQUIRED",
        },
      );
      await logAudit(
        "coding-autonomous",
        "stale_ai_handoff_head_recovery_scheduled",
        taskId,
        "coding_task",
        "success",
        {
          previousNextAction: state.nextAction,
          error: message.slice(0, 1000),
        },
      ).catch(() => undefined);
      return { taskId, status: "ACTIVE", action };
    }

    const transientDatabaseFailure =
      /timeout exceeded when trying to connect|Failed query:/i.test(message) &&
      !/CODING_TASK_NOT_FOUND/i.test(message);

    if (transientDatabaseFailure) {
      await setState(
        taskId,
        "WAITING",
        "RETRY_TRANSIENT_DATABASE",
        message.slice(0, 2000),
      ).catch(() => undefined);
      await logAudit(
        "coding-autonomous",
        "transient_database_retry_scheduled",
        taskId,
        "coding_task",
        "success",
        { error: message.slice(0, 1000) },
      ).catch(() => undefined);
      return {
        taskId,
        status: "WAITING",
        action: "RETRY_TRANSIENT_DATABASE",
      };
    }

    const freshHandoffRequired =
      state?.task.status === "READY_REVIEW" &&
      state.nextAction === "AI_REQUIRED" &&
      /one-shot model privilege was consumed|fresh AI handoff is required|Proposal Contract V1 validation/i.test(message);

    if (freshHandoffRequired) {
      await setState(
        taskId,
        "ACTIVE",
        "RECOVER_FRESH_AI_HANDOFF",
        message.slice(0, 2000),
      );
      await report(
        taskId,
        "CHECKPOINT",
        "Constrained AI proposal gagal setelah privilege dikonsumsi. AI Core akan membuat fresh AI handoff pada siklus berikutnya.",
        { source: "autonomous-repair-loop", nextAction: "AI_REQUIRED" },
      );
      await logAudit(
        "coding-autonomous",
        "fresh_ai_handoff_recovery_scheduled",
        taskId,
        "coding_task",
        "success",
        { error: message.slice(0, 1000) },
      ).catch(() => undefined);
      return { taskId, status: "ACTIVE", action: "RECOVER_FRESH_AI_HANDOFF" };
    }

    if (isRecoverableAutonomousOperationalFailure(message)) {
      const action = "RECOVERABLE_OPERATIONAL_FAILURE";
      await setState(taskId, "BLOCKED", action, message.slice(0, 2000)).catch(
        () => undefined,
      );
      await report(
        taskId,
        "BLOCKER",
        `AI Core mengalami gangguan operasional yang masih bisa dipulihkan: ${message.slice(0, 1200)}`,
        {
          source: "autonomous-repair-loop",
          recoverable: true,
          fallbackRequired: true,
          action,
        },
      ).catch(() => undefined);
      await logAudit(
        "coding-autonomous",
        "recoverable_operational_failure_blocked",
        taskId,
        "coding_task",
        "failure",
        {
          error: message.slice(0, 1000),
          fallbackRequired: true,
        },
      ).catch(() => undefined);
      return { taskId, status: "BLOCKED", action };
    }

    await setState(taskId, "FAILED", "AUTONOMOUS_CYCLE_FAILED", message.slice(0, 2000));
    await report(
      taskId,
      "FAILED",
      `Autonomous repair berhenti karena error: ${message.slice(0, 1200)}`,
      { source: "autonomous-repair-loop" },
    );
    await logAudit(
      "coding-autonomous",
      "autonomous_cycle_failed",
      taskId,
      "coding_task",
      "failure",
      { error: message.slice(0, 1000) },
    ).catch(() => undefined);
    throw error;
  }
}

export async function enableAutonomousCodingTask(
  taskId: string,
  maxCycles = DEFAULT_MAX_CYCLES,
  options: { forceDisabled?: boolean } = {},
): Promise<void> {
  await ensureCodingControlBridgeTables();
  const bounded = Math.max(5, Math.min(100, Math.floor(maxCycles)));
  const forceDisabled = options.forceDisabled === true;

  const query = forceDisabled
    ? sql`
        INSERT INTO ai_platform.ai_coding_autonomous_tasks (
          task_id, enabled, status, max_cycles, updated_at
        )
        VALUES (${taskId}::uuid, TRUE, 'ACTIVE', ${bounded}, NOW())
        ON CONFLICT (task_id) DO UPDATE
        SET enabled = TRUE,
            status = CASE
              WHEN ai_platform.ai_coding_autonomous_tasks.status = 'COMPLETED'
                THEN 'COMPLETED'
              ELSE 'ACTIVE'
            END,
            cycle_count = CASE
              WHEN ai_platform.ai_coding_autonomous_tasks.status IN ('BLOCKED', 'FAILED', 'DISABLED')
                THEN 0
              ELSE ai_platform.ai_coding_autonomous_tasks.cycle_count
            END,
            max_cycles = CASE
              WHEN ai_platform.ai_coding_autonomous_tasks.status = 'COMPLETED'
                THEN ai_platform.ai_coding_autonomous_tasks.max_cycles
              ELSE GREATEST(
                ai_platform.ai_coding_autonomous_tasks.max_cycles,
                EXCLUDED.max_cycles
              )
            END,
            last_error = NULL,
            updated_at = NOW()
      `
    : sql`
        INSERT INTO ai_platform.ai_coding_autonomous_tasks (
          task_id, enabled, status, max_cycles, updated_at
        )
        VALUES (${taskId}::uuid, TRUE, 'ACTIVE', ${bounded}, NOW())
        ON CONFLICT (task_id) DO UPDATE
        SET enabled = TRUE,
            status = CASE
              WHEN ai_platform.ai_coding_autonomous_tasks.status = 'COMPLETED'
                THEN 'COMPLETED'
              ELSE 'ACTIVE'
            END,
            max_cycles = LEAST(
              ai_platform.ai_coding_autonomous_tasks.max_cycles,
              EXCLUDED.max_cycles
            ),
            last_error = NULL,
            updated_at = NOW()
        WHERE ai_platform.ai_coding_autonomous_tasks.status <> 'DISABLED'
      `;

  await withTransientDatabaseRetry(
    () => db.execute(query),
    { attempts: 3, baseDelayMs: 250 },
  );
}

export async function disableAutonomousCodingTask(taskId: string): Promise<void> {
  await ensureCodingControlBridgeTables();
  await db.execute(sql`
    INSERT INTO ai_platform.ai_coding_autonomous_tasks (
      task_id, enabled, status, max_cycles, updated_at
    )
    VALUES (${taskId}::uuid, FALSE, 'DISABLED', ${DEFAULT_MAX_CYCLES}, NOW())
    ON CONFLICT (task_id) DO UPDATE
    SET enabled = FALSE,
        status = 'DISABLED',
        last_action = 'MANUAL_STOP',
        last_error = NULL,
        updated_at = NOW()
  `);
}

export async function getAutonomousCodingTaskStatus(taskId: string) {
  await ensureCodingControlBridgeTables();
  const result = await db.execute(sql`
    SELECT *
    FROM ai_platform.ai_coding_autonomous_tasks
    WHERE task_id = ${taskId}::uuid
    LIMIT 1
  `);
  return result.rows?.[0] ?? null;
}

export async function listActiveAutonomousCodingTasks(limit = MAX_TASKS_PER_TICK) {
  await ensureCodingControlBridgeTables();

  // Temporal owns cycle execution while its lease is active, so the local tick
  // intentionally stops dispatching. Keep READY_REVIEW recovery independent
  // from that local timer: every Temporal polling path performs the same
  // bounded/throttled recovery sweep before listing ACTIVE/WAITING work.
  await maybeRecoverOrphanedReadyReviewTasks();

  const bounded = Math.max(1, Math.min(50, Math.floor(limit)));
  const result = await withTransientDatabaseRetry(() => db.execute(sql`
    SELECT task_id, enabled, status, cycle_count, max_cycles, last_action, last_error, updated_at
    FROM ai_platform.ai_coding_autonomous_tasks
    WHERE enabled = TRUE
      AND status IN ('ACTIVE','WAITING')
    ORDER BY updated_at ASC
    LIMIT ${bounded}
  `), { attempts: 3, baseDelayMs: 250 });
  return result.rows ?? [];
}

async function temporalOrchestratorActive(): Promise<boolean> {
  const availability = await getCodingBridgeAvailability(
    TEMPORAL_CODING_ORCHESTRATOR_CLIENT_ID,
  ).catch(() => null);
  return availability?.state === "ACTIVE";
}


export function readyReviewAutonomousRecoveryDecision(input: {
  status?: string | null;
  cycleCount: number;
  maxCycles: number;
  lastAction?: string | null;
  lastError?: string | null;
}): {
  reactivate: boolean;
  extendBudget: boolean;
  reason: string;
} {
  const status = String(input.status ?? "");
  const cycleCount = Math.max(0, Math.floor(input.cycleCount));
  const maxCycles = Math.max(1, Math.floor(input.maxCycles));
  const lastAction = String(input.lastAction ?? "");
  const lastError = String(input.lastError ?? "");

  if (status === "FAILED" && cycleCount < maxCycles) {
    return {
      reactivate: true,
      extendBudget: false,
      reason: "FAILED_WITH_REMAINING_BUDGET",
    };
  }

  if (status === "DISABLED") {
    if (lastAction === "MANUAL_STOP") {
      return {
        reactivate: false,
        extendBudget: false,
        reason: "MANUAL_STOP",
      };
    }
    if (
      /^WAIT_ACTIVE_RUN:/.test(lastAction) &&
      !lastError &&
      cycleCount < maxCycles
    ) {
      return {
        reactivate: true,
        extendBudget: false,
        reason: "DISABLED_WAIT_RACE",
      };
    }
    return {
      reactivate: false,
      extendBudget: false,
      reason: "DISABLED_NOT_SAFE_TO_RECOVER",
    };
  }

  if (status !== "BLOCKED") {
    return { reactivate: false, extendBudget: false, reason: "NOT_BLOCKED" };
  }

  // Security/policy blockers must never be auto-reopened by lifecycle cleanup.
  if (
    /FORBIDDEN_GIT_ACTION|manual review|required manual review|membutuhkan review manual/i.test(
      lastError,
    ) ||
    [
      "REPEATED_AI_PROPOSAL_FAILURE",
      "REPEATED_PROVIDER_BAD_REQUEST",
      "COMPLETION_EVIDENCE_MISSING",
      "APPROVAL_REQUIRED",
    ].includes(lastAction)
  ) {
    return {
      reactivate: false,
      extendBudget: false,
      reason: "POLICY_OR_MANUAL_REVIEW_BLOCKER",
    };
  }

  const recoverableTechnicalBlocker =
    lastAction === "WAIT_RESERVATION_CONFLICT" ||
    (lastAction === "UNSUPPORTED_NEXT_ACTION" &&
      /nextAction=(?:REVIEW_CONFLICT|AI_EXECUTION_RUNNING)/i.test(lastError)) ||
    (lastAction === "TASK_GRAPH_BLOCKER" &&
      /EXPIRED_HANDOFF|Failed query:|timeout exceeded when trying to connect|connection terminated|ECONNRESET|ETIMEDOUT|Exact replacement expected|STALE_CONTEXT|stale claim|repository clone failed/i.test(
        lastError,
      )) ||
    (lastAction === "RECOVERABLE_OPERATIONAL_FAILURE" &&
      isRecoverableAutonomousOperationalFailure(lastError));

  if (recoverableTechnicalBlocker && cycleCount < maxCycles) {
    return {
      reactivate: true,
      extendBudget: false,
      reason: "RECOVERABLE_TECHNICAL_BLOCKER",
    };
  }

  // Older rows can be BLOCKED without a persisted blocker reason. Preserve the
  // pre-existing recovery behavior only for this reasonless legacy state and
  // only while bounded action budget remains. Explicit policy/manual blockers
  // were fenced above and are never reopened automatically.
  if (!lastAction && !lastError && cycleCount < maxCycles) {
    return {
      reactivate: true,
      extendBudget: false,
      reason: "LEGACY_REASONLESS_BLOCKED",
    };
  }

  // Legacy tasks often spent their original 40-cycle budget on polling/races
  // before those accounting bugs were fixed. Give those tasks one bounded
  // second budget, but never extend beyond 80 cycles automatically.
  if (
    lastAction === "MAX_CYCLES_REACHED" &&
    maxCycles <= DEFAULT_MAX_CYCLES
  ) {
    return {
      reactivate: true,
      extendBudget: true,
      reason: "ONE_TIME_LEGACY_BUDGET_EXTENSION",
    };
  }

  return {
    reactivate: false,
    extendBudget: false,
    reason: "NO_SAFE_AUTOMATIC_RECOVERY",
  };
}

async function maybeRecoverOrphanedReadyReviewTasks(): Promise<void> {
  const scopedTaskId = process.env["AI_CODING_AUTONOMOUS_ONLY_TASK_ID"]?.trim();
  if (scopedTaskId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scopedTaskId)) return;
  const nowMs = Date.now();
  if (
    nowMs - lastReadyReviewRecoveryAt <
    READY_REVIEW_RECOVERY_INTERVAL_MS
  ) {
    return;
  }

  // Reserve the interval before the DB sweep so concurrent local/Temporal polls
  // cannot stampede the same recovery scan.
  lastReadyReviewRecoveryAt = nowMs;
  // Multi-worker REVIEW_REQUIRED is an automated QC state. Sweep it on the
  // same bounded cadence as legacy READY_REVIEW recovery so an APPROVED
  // candidate missed during a rolling-deploy startup cannot remain parked.
  await reconcileStaleMultiWorkerRuns(scopedTaskId ? { taskId: scopedTaskId } : {}).catch((error) => {
    logger.warn(
      { err: error },
      "[coding-autonomous] periodic multi-worker recovery failed",
    );
  });
  await recoverOrphanedReadyReviewTasks().catch((error) => {
    logger.warn(
      { err: error },
      "[coding-autonomous] periodic READY_REVIEW recovery failed",
    );
  });
}

export async function recoverOrphanedReadyReviewTasks(): Promise<void> {
  const scopedTaskId = process.env["AI_CODING_AUTONOMOUS_ONLY_TASK_ID"]?.trim();
  if (scopedTaskId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scopedTaskId)) return;
  const readyReviewCandidates = await db
    .select({ id: aiCodingTasksTable.id })
    .from(aiCodingTasksTable)
    .where(eq(aiCodingTasksTable.status, "READY_REVIEW"))
    .orderBy(aiCodingTasksTable.updatedAt)
    .limit(50);

  // Legacy rows created before AI_EXECUTION_RUNNING recovery shipped can be
  // persisted as FAILED while the autonomous row is still a recoverable
  // UNSUPPORTED_NEXT_ACTION blocker. Include only this exact technical case;
  // do not reopen arbitrary FAILED tasks or policy/security failures.
  const staleAiExecutionCandidates = await db.execute(sql`
    SELECT t.id
    FROM ai_platform.ai_coding_tasks t
    JOIN ai_platform.ai_coding_autonomous_tasks a
      ON a.task_id = t.id
    WHERE t.status = 'FAILED'
      AND a.enabled = TRUE
      AND a.status = 'BLOCKED'
      AND a.last_action = 'UNSUPPORTED_NEXT_ACTION'
      AND COALESCE(a.last_error, '') ILIKE '%nextAction=AI_EXECUTION_RUNNING%'
    ORDER BY t.updated_at ASC
    LIMIT 50
  `);

  const candidates = [
    ...readyReviewCandidates,
    ...(staleAiExecutionCandidates.rows ?? [])
      .map((row) => ({
        id: String((row as Record<string, unknown>)["id"] ?? ""),
      }))
      .filter((row) => row.id),
  ]
    .filter(
      (candidate, index, all) =>
        all.findIndex((item) => item.id === candidate.id) === index,
    )
    .slice(0, 50);

  const recoverable = new Set([
    "APPROVE_PLAN",
    "REVIEW_LOCAL_PATCH",
    "RUN_SANDBOX_VERIFICATION",
    "LOCAL_RECOVERY_REQUIRED",
    "AI_REQUIRED",
    "APPROVE_TASK_GRAPH",
    "APPROVE_AI_HANDOFF",
    "AI_HANDOFF_APPROVED",
    "REVIEW_AI_PATCH",
    "APPROVE_COMMIT",
    "REVIEW_PR",
    "APPROVE_MERGE",
    "REVIEW_CONFLICT",
    "AI_EXECUTION_RUNNING",
  ]);

  for (const candidate of candidates) {
    if (scopedTaskId && candidate.id.toLowerCase() !== scopedTaskId.toLowerCase()) continue;
    const state = await loadTaskState(candidate.id).catch(() => null);
    if (!state || !state.nextAction || !recoverable.has(state.nextAction)) continue;

    const existing = await db.execute(sql`
      SELECT task_id, enabled, status, cycle_count, max_cycles, last_action, last_error
      FROM ai_platform.ai_coding_autonomous_tasks
      WHERE task_id = ${candidate.id}::uuid
      LIMIT 1
    `);
    const row = existing.rows?.[0] as
      | {
          status?: string;
          cycle_count?: number;
          max_cycles?: number;
          last_action?: string | null;
          last_error?: string | null;
        }
      | undefined;

    if (row) {
      const cycleCount = Number(row.cycle_count ?? 0);
      const maxCycles = Number(row.max_cycles ?? DEFAULT_MAX_CYCLES);
      const decision = readyReviewAutonomousRecoveryDecision({
        status: row.status,
        cycleCount,
        maxCycles,
        lastAction: row.last_action,
        lastError: row.last_error,
      });

      if (decision.reactivate) {
        const reactivated =
          decision.reason === "DISABLED_WAIT_RACE"
            ? await db.execute(sql`
                UPDATE ai_platform.ai_coding_autonomous_tasks
                SET enabled = TRUE,
                    status = 'ACTIVE',
                    last_error = NULL,
                    last_action = 'RECOVER_READY_REVIEW_DISABLED_WAIT',
                    updated_at = NOW()
                WHERE task_id = ${candidate.id}::uuid
                  AND enabled = FALSE
                  AND status = 'DISABLED'
                  AND last_action LIKE 'WAIT_ACTIVE_RUN:%'
                  AND COALESCE(last_error, '') = ''
                  AND cycle_count < max_cycles
                RETURNING task_id
              `)
            : decision.extendBudget
              ? await db.execute(sql`
                  UPDATE ai_platform.ai_coding_autonomous_tasks
                  SET enabled = TRUE,
                      status = 'ACTIVE',
                      cycle_count = 0,
                      max_cycles = GREATEST(max_cycles, ${READY_REVIEW_EXTENDED_MAX_CYCLES}),
                      last_error = NULL,
                      last_action = 'RECOVER_READY_REVIEW_MAX_CYCLES',
                      updated_at = NOW()
                  WHERE task_id = ${candidate.id}::uuid
                    AND status = 'BLOCKED'
                    AND last_action = 'MAX_CYCLES_REACHED'
                    AND max_cycles <= ${DEFAULT_MAX_CYCLES}
                  RETURNING task_id
                `)
              : await db.execute(sql`
                  UPDATE ai_platform.ai_coding_autonomous_tasks
                  SET enabled = TRUE,
                      status = 'ACTIVE',
                      last_error = NULL,
                      last_action = 'RECOVER_READY_REVIEW',
                      updated_at = NOW()
                  WHERE task_id = ${candidate.id}::uuid
                    AND status IN ('FAILED', 'BLOCKED')
                    AND cycle_count < max_cycles
                  RETURNING task_id
                `);

        // A concurrent stop or changed blocker overrides the earlier read.
        if (!reactivated.rows?.length) continue;

        logger.info(
          {
            taskId: candidate.id,
            nextAction: state.nextAction,
            previousStatus: row.status,
            recoveryReason: decision.reason,
            extendedBudget: decision.extendBudget,
          },
          "[coding-autonomous] reactivated recoverable READY_REVIEW task",
        );
      }
      continue;
    }

    await db.execute(sql`
      INSERT INTO ai_platform.ai_coding_autonomous_tasks (
        task_id, enabled, status, max_cycles, updated_at
      )
      VALUES (${candidate.id}::uuid, TRUE, 'ACTIVE', ${DEFAULT_MAX_CYCLES}, NOW())
      ON CONFLICT (task_id) DO NOTHING
    `);

    logger.info(
      { taskId: candidate.id, nextAction: state.nextAction },
      "[coding-autonomous] recovered orphaned READY_REVIEW task",
    );
  }
}

async function autonomousTick(): Promise<void> {
  if (tickRunning) return;
  tickRunning = true;
  try {
    const scopedTaskId = process.env["AI_CODING_AUTONOMOUS_ONLY_TASK_ID"]?.trim();
    if (scopedTaskId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scopedTaskId)) return;
    const recovery = scopedTaskId ? null : await reconcileStaleCodingRuns().catch((error) => {
      logger.warn({ err: error }, "[coding-autonomous] stale coding-run reconciliation failed");
      return null;
    });
    if (recovery && (recovery.recoveredRuns > 0 || recovery.recoveredTasks > 0)) {
      logger.warn({ recovery }, "[coding-autonomous] recovered stale coding-run lifecycle");
    }

    const nowMs = Date.now();

    await maybeRecoverOrphanedReadyReviewTasks();

    if (!scopedTaskId && nowMs - lastTestTaskRetentionSweepAt >= TEST_TASK_RETENTION_SWEEP_INTERVAL_MS) {
      lastTestTaskRetentionSweepAt = nowMs;
      const retention = await purgeExpiredCodingTestTasks().catch((error) => {
        logger.warn({ err: error }, "[coding-autonomous] coding test-task retention sweep failed");
        return null;
      });
      if (retention && retention.purgedTasks > 0) {
        logger.info({ retention }, "[coding-autonomous] purged expired coding smoke/canary tasks");
      }
    }

    const temporalActive = await temporalOrchestratorActive();
    // Temporal's presence heartbeat proves the process is alive, not that it is
    // scheduling cycles. Recover only capacity-waiting tasks with no progress
    // for at least three minutes; all other work remains owned by Temporal.
    // Workstream dispatch retains its atomic claim/deduplication safeguards.
    if (temporalActive && (await getAvailableOllamaCodingSlots()) <= 0) {
      logger.debug("[coding-autonomous] Temporal active; no Ollama capacity for recovery");
      return;
    }

    // Optional single-task guard for isolated DEV validation. Fail closed on
    // malformed configuration rather than unintentionally running every task.
    const rows = await withTransientDatabaseRetry(() => db.execute(sql`
      SELECT task_id
      FROM ai_platform.ai_coding_autonomous_tasks
      WHERE enabled = TRUE
        AND status IN ('ACTIVE','WAITING')
        AND (${scopedTaskId ? sql`task_id = ${scopedTaskId}::uuid` : sql`TRUE`})
        AND (
          ${!temporalActive}
          OR (
            status = 'WAITING'
            AND last_action LIKE 'WAIT_OLLAMA_CAPACITY%'
            AND last_cycle_at < NOW() - INTERVAL '3 minutes'
          )
        )
      ORDER BY updated_at ASC
      LIMIT ${MAX_TASKS_PER_TICK}
    `), { attempts: 3, baseDelayMs: 250 });

    for (const item of rows.rows ?? []) {
      const taskId = String((item as Record<string, unknown>)["task_id"] ?? "");
      if (!taskId) continue;
      await runAutonomousCodingCycle(taskId).catch((error) => {
        logger.warn({ err: error, taskId }, "[coding-autonomous] cycle failed");
      });
    }
  } finally {
    tickRunning = false;
  }
}


const AUTONOMOUS_RUNTIME_SELF_HEAL_COOLDOWN_MS = 30_000;
let lastAutonomousRuntimeSelfHealAt = 0;

export function getAutonomousRuntimeStatus() {
  return {
    configured: envTrue(process.env["AI_CODING_AUTONOMOUS_ENABLED"]),
    running: Boolean(timer),
    pollIntervalMs: pollInterval(),
    tickRunning,
    maxTasksPerTick: MAX_TASKS_PER_TICK,
    defaultMaxCycles: DEFAULT_MAX_CYCLES,
  };
}

export function autonomousRuntimeSelfHealDecision(input: {
  configured: boolean;
  running: boolean;
  nowMs: number;
  lastAttemptAtMs: number;
  cooldownMs?: number;
}): "NOT_CONFIGURED" | "ALREADY_RUNNING" | "COOLDOWN" | "ATTEMPT" {
  if (!input.configured) return "NOT_CONFIGURED";
  if (input.running) return "ALREADY_RUNNING";
  const cooldownMs = Math.max(
    1_000,
    input.cooldownMs ?? AUTONOMOUS_RUNTIME_SELF_HEAL_COOLDOWN_MS,
  );
  if (
    input.lastAttemptAtMs > 0 &&
    input.nowMs - input.lastAttemptAtMs < cooldownMs
  ) {
    return "COOLDOWN";
  }
  return "ATTEMPT";
}

export async function recoverAutonomousCodingRuntimeIfDatabaseReady(): Promise<{
  attempted: boolean;
  databaseReachable: boolean | null;
  recovered: boolean;
  reason: string;
}> {
  const before = getAutonomousRuntimeStatus();
  const nowMs = Date.now();
  const decision = autonomousRuntimeSelfHealDecision({
    configured: before.configured,
    running: before.running,
    nowMs,
    lastAttemptAtMs: lastAutonomousRuntimeSelfHealAt,
  });

  if (decision !== "ATTEMPT") {
    return {
      attempted: false,
      databaseReachable: null,
      recovered: before.running,
      reason: decision,
    };
  }

  lastAutonomousRuntimeSelfHealAt = nowMs;

  try {
    // A startup-time Supabase/Supavisor authentication circuit breaker can
    // recover without a process restart. Probe the DB first so we never start
    // the autonomous poller while database access is still unhealthy.
    await withTransientDatabaseRetry(
      () => db.execute(sql`SELECT 1`),
      { attempts: 2, baseDelayMs: 250 },
    );
    await startAutonomousCodingRuntime();
    const after = getAutonomousRuntimeStatus();
    return {
      attempted: true,
      databaseReachable: true,
      recovered: after.running,
      reason: after.running ? "RECOVERED" : "START_DID_NOT_ACTIVATE",
    };
  } catch (error) {
    logger.warn(
      { err: error },
      "[coding-autonomous] Protected runtime-status self-heal deferred because DB is unavailable",
    );
    return {
      attempted: true,
      databaseReachable: false,
      recovered: false,
      reason: "DATABASE_UNAVAILABLE",
    };
  }
}

export async function startAutonomousCodingRuntime(): Promise<void> {
  if (timer) return;
  if (!envTrue(process.env["AI_CODING_AUTONOMOUS_ENABLED"])) {
    logger.info("[coding-autonomous] Runtime disabled");
    return;
  }

  const interval = pollInterval();

  // Register the timer before startup DB work. Hostinger rolling deploys can
  // temporarily exhaust the Supabase session pool; a transient schema/init
  // failure must not leave the autonomous runtime permanently disabled until
  // the next deployment.
  timer = setInterval(() => void autonomousTick(), interval);
  timer.unref();

  try {
    await withTransientDatabaseRetry(
      () => ensureCodingControlBridgeTables(),
      { attempts: 5, baseDelayMs: 500 },
    );
  } catch (error) {
    logger.warn(
      { err: error },
      "[coding-autonomous] Startup schema ensure failed; periodic tick will retry",
    );
  }

  await recoverOrphanedReadyReviewTasks().catch((error) => {
    logger.warn({ err: error }, "[coding-autonomous] orphan recovery failed");
  });

  logger.info({ interval }, "[coding-autonomous] Runtime started");
  void autonomousTick();
}

export function stopAutonomousCodingRuntime(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
