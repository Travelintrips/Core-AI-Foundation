import { randomUUID } from "crypto";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import {
  aiCodingBridgeCommandsTable,
  aiCodingBridgePresenceTable,
  aiCodingBridgeResponsesTable,
  db,
} from "@workspace/db";
import { publishSafe } from "./aiEventBusService.js";
import { enqueueAiCoreMcpBridgeLifecycleEvent } from "./aiCoreMcpEventWebhookService.js";
import {
  notifyCodingBridgeResponse,
  waitForCodingWhatsappDelivery,
} from "./codingWhatsappNotificationService.js";
import { enqueueAiCoreChatInboxMessage } from "./aiCoreChatInboxService.js";
import { ensureCodingControlBridgeTables } from "./codingControlBridgeSchemaService.js";
import { toCodingBridgeAckReadback } from "./codingBridgeResponseAckReadback.js";
import { ensureGcpCodingWorkerStarted } from "./gcpCodingWorkerLifecycleService.js";
import { readHandshakeSopSettings } from "./handshakeSopSettingsService.js";
import { renderReplyTemplate } from "./handshakeSopConfiguration.js";
import { lifecycleEventBridgeEnabled, mapPersistedResponseToLifecycleEvent, signedPersistedCheckpointEvent } from "./jobLifecycleEventBridgeService.js";
import { notifyExternalAgentWork } from "./externalAgentWorkEventService.js";
import { devContinuityResultFromCommittedCommand, emitDevContinuityWakeResult, isDevContinuityWakeWorker } from "./devContinuityWakeEvents.js";
import { devAssistantPublicKeyForWorker } from "./devAssistantAttestation.js";
import { commandMatchesDevWakeTarget, DEV_WAKE_DEFAULT_WORKER, DEV_WAKE_DELL_WORKER, DEV_WAKE_PCHP_WORKER, DEV_WAKE_PC2_WORKER, DEV_WAKE_VMSC_WORKER, loadDevWakeRuntimeConfig, readDevWakeBinding, resolveConfiguredDevWakeTarget, type DevWakeBinding } from "./devChatGptWakeBindingService.js";
import { verifyDevWakeCommandReceipt } from "./devChatGptWakeEvidenceService.js";
import {genericClaimNotGpt02RecoverySql,genericClaimNotReservedCandidateSql,
  isQuarantinedGpt02RecoveryMetadata}
  from "./gpt02RecoveryGenericClaimQuarantine.js";
import { genericClaimNotIssue238QaSql, isReservedIssue238GenericMetadata } from "./issue238GenericBridgeQuarantine.js";
import { issueVerifiedDevSopCheckpoint, parseDevSopCheckpointIntent } from "./devSopCheckpointIssuer.js";
import { assertGpt02PartialAtomicQueueAdmission, buildGpt02PartialFromVerifiedSop, gpt02PartialFeatureAllowed, type Gpt02AtomicWakeProof } from "./gpt02PersistedPartialCheckpoint.js";
import { assertNoSelfAttestedCheckpoint } from "./devCheckpointClaimGuard.js";
import { codingBridgeTerminalEventPredicate, codingBridgeSignedCheckpointCandidatePredicate } from "./codingBridgeTerminalEventPredicate.js";

const DEFAULT_LEASE_SECONDS = 180;

function isDedicatedDeepSeekChatReview(input: {
  assignedClientId?: string | null;
  commandType?: string;
  metadata?: Record<string, unknown>;
}): boolean {
  return input.assignedClientId === "openclaw-pc-worker-dev" &&
    input.commandType === "EXTERNAL_AGENT_WORK" &&
    input.metadata?.["capability"] === "deepseek:review" &&
    input.metadata?.["devOnly"] === true &&
    input.metadata?.["reviewType"] === "ADVISORY_READ_ONLY" &&
    input.metadata?.["browserProfile"] === "deepseek-dev" &&
    input.metadata?.["noTools"] === true &&
    input.metadata?.["noApi"] === true;
}

function isDeepSeekReviewResponse(metadata?: Record<string, unknown>): boolean {
  return metadata?.["workerId"] === "openclaw-pc-worker-dev" &&
    metadata?.["capability"] === "deepseek:review" &&
    metadata?.["reviewType"] === "ADVISORY_READ_ONLY" &&
    metadata?.["apiUsed"] === false &&
    metadata?.["browserProfile"] === "deepseek-dev";
}
const MAX_LEASE_SECONDS = 300;
const DEFAULT_COMMAND_LEASE_SECONDS = 300;
const DEFAULT_CHATGPT_EVENT_LEASE_SECONDS = 24 * 60 * 60;
const MAX_CHATGPT_EVENT_LEASE_SECONDS = 7 * 24 * 60 * 60;

function boundedLeaseSeconds(
  value: number | undefined,
  fallback: number,
  maxSeconds = MAX_LEASE_SECONDS,
): number {
  return Math.max(30, Math.min(maxSeconds, Math.floor(value ?? fallback)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isIdempotentCodingBridgeLifecycleKind(
  kind: "ACK" | "PROGRESS" | "CHECKPOINT" | "BLOCKER" | "COMPLETED" | "FAILED",
): boolean {
  return kind === "CHECKPOINT" || kind === "BLOCKER" || kind === "COMPLETED" || kind === "FAILED";
}

const GITHUB_REPOSITORY = "Travelintrips/Core-AI-Foundation";

function githubIssueNumberFromCommand(command: {
  source?: string | null;
  metadataJson?: unknown;
}): number | null {
  if (command.source !== "github-trigger" || !isRecord(command.metadataJson)) {
    return null;
  }
  const value = command.metadataJson["issueNumber"];
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null;
}

async function syncTerminalBridgeResponseToGitHub(input: {
  responseId: string;
  commandId: string;
  taskId: string | null;
  kind: "BLOCKER" | "COMPLETED" | "FAILED";
}): Promise<void> {
  const token = process.env["AI_CODING_GITHUB_TOKEN"]?.trim();
  if (!token) return;

  const [command] = await db
    .select()
    .from(aiCodingBridgeCommandsTable)
    .where(eq(aiCodingBridgeCommandsTable.id, input.commandId))
    .limit(1);
  if (!command) return;

  const issueNumber = githubIssueNumberFromCommand(command);
  if (!issueNumber) return;

  // A task may generate hundreds of terminal bridge rows as its checkpoint
  // changes. Publishing every BLOCKER as a fresh GitHub comment caused >1,000
  // comments on issue #658. A single issue/task/kind gets one summary; full
  // details remain in the durable bridge timeline. Preserve distinct kinds so
  // a later BLOCKER can contradict an earlier COMPLETED (#942).
  //
  // Correlate by issue AND task, not just command: the same task can be
  // resubmitted under several bridge command IDs.
  // Historical rows may have NULL response.task_id even when callbacks carry
  // the task UUID (#658): use this-command fallback to avoid dropping alerts.
  const earliest = input.taskId
    ? await db.execute(sql`
        SELECT response.id
        FROM ai_platform.ai_coding_bridge_responses AS response
        JOIN ai_platform.ai_coding_bridge_commands AS command
          ON command.id = response.command_id
        WHERE command.source = 'github-trigger'
          AND command.metadata_json ->> 'issueNumber' = ${String(issueNumber)}::text
          AND response.kind = ${input.kind}
          AND (
            response.task_id = ${input.taskId}::uuid
            OR (
              -- Legacy github-trigger responses often stored NULL task_id
              -- despite the callback carrying a valid task UUID. Correlate
              -- those only to this command, never unrelated issue callbacks.
              response.task_id IS NULL
              AND response.command_id = ${input.commandId}::uuid
            )
          )
        ORDER BY response.created_at ASC, response.id ASC
        LIMIT 1
      `)
    : await db.execute(sql`
        SELECT response.id
        FROM ai_platform.ai_coding_bridge_responses AS response
        WHERE response.command_id = ${input.commandId}::uuid
          AND response.task_id IS NULL
          AND response.kind = ${input.kind}
        ORDER BY response.created_at ASC, response.id ASC
        LIMIT 1
      `);
  if (String(earliest.rows?.[0]?.["id"] ?? "") !== input.responseId) {
    return;
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const terminalLabel =
    input.kind === "COMPLETED"
      ? "completed"
      : input.kind === "FAILED"
        ? "failed"
        : "blocked";
  const commentResponse = await fetch(
    `https://api.github.com/repos/${GITHUB_REPOSITORY}/issues/${issueNumber}/comments`,
    {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        body:
          `AI Core terminal callback: **${terminalLabel.toUpperCase()}**\n\n` +
          `- Task: ${input.taskId ?? "unknown"}\n` +
          `- Bridge response: ${input.responseId}\n` +
          `- Source: AI Core coding bridge\n\n` +
          (input.kind === "COMPLETED"
            ? "The originating AI Core task reached a terminal completed state."
            : "The originating AI Core task requires follow-up and remains open."),
      }),
    },
  );
  if (!commentResponse.ok) {
    throw new Error(
      `GitHub terminal callback comment failed with HTTP ${commentResponse.status}`,
    );
  }

  // A bridge COMPLETED response is not evidence that the originating work
  // is fully finished. Later BLOCKER/FAILED callbacks are possible (#942).
  // Record the callback above, but leave the issue open until an independent
  // reconciler checks authoritative task state and required PR/CI/deploy proof.
  // Never close GitHub issues from an unverified bridge callback alone.
}

export async function submitCodingBridgeCommand(input: {
  externalCommandId: string;
  instruction: string;
  taskId?: string | null;
  source?: string;
  commandType?: string;
  assignedClientId?: string | null;
  authority?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  /** Internal-only proof; never pass from request body or generic metadata. */
  gpt02AtomicProof?: Gpt02AtomicWakeProof;
}) {
  // Recovery cannot be submitted or re-notified by the generic bridge.
  // This guard runs before DB access, existing-command lookup or SSE fanout.
  if(isQuarantinedGpt02RecoveryMetadata(input.metadata))
    throw Object.assign(new Error("GPT02_RECOVERY_GENERIC_SUBMISSION_FORBIDDEN"),{
      bridgeStage:"RECOVERY_ISSUER_REQUIRED",
    });
  // The generic submission route must never mint a reserved Issue238 QA
  // marker, even when its value is null/false/empty or a command already exists.
  if (isReservedIssue238GenericMetadata(input.metadata))
    throw Object.assign(new Error("ISSUE238_QA_GENERIC_SUBMISSION_FORBIDDEN"), {
      bridgeStage: "DEDICATED_OWNER_QA_ISSUER_REQUIRED",
    });
  let stage = "SCHEMA_CHECK_FAILED";
  try {
  await ensureCodingControlBridgeTables();
  stage = "COMMAND_LOOKUP_FAILED";
  const source = input.source ?? "chatgpt";
  const [existing] = await db
    .select()
    .from(aiCodingBridgeCommandsTable)
    .where(
      and(
        eq(aiCodingBridgeCommandsTable.source, source),
        eq(aiCodingBridgeCommandsTable.externalCommandId, input.externalCommandId),
      ),
    )
    .limit(1);
  // A signed GPT02 replay cannot take the usual fast-path: a prior queued
  // command does not justify waking an obsolete checkpoint. Always revalidate
  // under the same transaction even if the command key already exists.
  if (existing && !input.gpt02AtomicProof) {
    stage = "EXISTING_COMMAND_NOTIFICATION_FAILED";
    if (input.assignedClientId) await notifyExternalAgentWork(input.assignedClientId, existing.id);
    return { command: existing, created: false };
  }

  const { operationalSop, operationalSopSource, replyTemplates } =
    await readHandshakeSopSettings();
  const bundledDevelopmentSop =
    process.env["APP_ENV"] === "development" &&
    process.env["NODE_ENV"] !== "production" &&
    input.source === "ai-core-chat" &&
    typeof input.metadata?.["chatSubmissionOwnerId"] === "string"
      ? process.env.CST_BUNDLED_DEV_SOP
      : undefined;
  const metadataJson: Record<string, unknown> = {
    ...(input.metadata ?? {}),
    operationalSop,
    operationalSopSource,
    ...(bundledDevelopmentSop ? { developmentSop: JSON.parse(bundledDevelopmentSop) } : {}),
    ...(input.assignedClientId
      ? { assignedClientId: input.assignedClientId }
      : {}),
  };

  const command = await db.transaction(async (tx) => {
  // Preserve develop's transaction-local RLS owner binding. This must occur
  // before the signed GPT02 checkpoint read and the command/ACK writes.
  const mcpChannel = typeof metadataJson["conversationId"] === "string"
    ? metadataJson["conversationId"].trim()
    : "";
  if (mcpChannel) {
    await tx.execute(sql`SELECT set_config('app.ai_core_mcp_channel', ${mcpChannel}::text, true)`);
  }
  if (input.gpt02AtomicProof) {
    if (source !== "ai-core" || input.commandType !== "EXTERNAL_AGENT_WORK" ||
        input.assignedClientId !== "openclaw-dell-chatgpt-wake-dev" ||
        input.metadata?.["capability"] !== "chatgpt:wake" ||
        input.metadata?.["devOnly"] !== true ||
        mcpChannel !== input.gpt02AtomicProof.pairing.ownerChannel) {
      throw new Error("GPT02_PARTIAL_ATOMIC_WRITER_SCOPE_DENIED");
    }
    // Under the same owner-scoped transaction, lock and verify the newest
    // signed checkpoint before INSERT + ACK. Both commit or neither does.
    stage = "GPT02_PARTIAL_ATOMIC_ADMISSION_FAILED";
    await assertGpt02PartialAtomicQueueAdmission(tx, input.gpt02AtomicProof);
  }
  stage = "COMMAND_INSERT_FAILED";
  const [command] = await tx
    .insert(aiCodingBridgeCommandsTable)
    .values({
      taskId: input.taskId ?? null,
      externalCommandId: input.externalCommandId,
      source,
      commandType: input.commandType ?? "INSTRUCTION",
      instruction: input.instruction,
      authorityJson: input.authority ?? {},
      metadataJson,
    })
    .onConflictDoNothing({
      target: [
        aiCodingBridgeCommandsTable.source,
        aiCodingBridgeCommandsTable.externalCommandId,
      ],
    })
    .returning();
  if (!command) return null;

  stage = "ACK_INSERT_FAILED";
  await tx.insert(aiCodingBridgeResponsesTable).values({
    commandId: command.id,
    taskId: command.taskId,
    kind: "ACK",
    message: renderReplyTemplate(replyTemplates,
      input.assignedClientId ? "JOB_QUEUED" : "JOB_RECEIVED", {
        job_id: String(command.id), status: String(command.status),
        worker: input.assignedClientId ?? "AI Core",
      }) ?? (input.assignedClientId
      ? `Command queued for ${input.assignedClientId} by AI Core.`
      : "Command received by AI Core."),
    checkpointJson: { status: command.status },
  });

  return command;
  });
  if (!command) {
    // A concurrent submit won the unique key. Its transaction persists the
    // command and its initial ACK together before this insert can return.
    stage = "CONCURRENT_COMMAND_LOOKUP_FAILED";
    const [winner] = await db
      .select()
      .from(aiCodingBridgeCommandsTable)
      .where(
        and(
          eq(aiCodingBridgeCommandsTable.source, source),
          eq(aiCodingBridgeCommandsTable.externalCommandId, input.externalCommandId),
        ),
      )
      .limit(1);
    if (!winner) throw new Error("Concurrent bridge command is missing");
    return { command: winner, created: false };
  }

  stage = "EVENT_PUBLISH_FAILED";
  publishSafe({
    eventType: "coding.bridge.command.received",
    sourceModule: "coding-control-bridge",
    sourceId: command.id,
    correlationId: command.id,
    payload: {
      commandId: command.id,
      taskId: command.taskId,
      commandType: command.commandType,
      assignedClientId: input.assignedClientId ?? null,
    },
  });

  stage = "WORKER_DISPATCH_FAILED";
  if (input.assignedClientId) {
    // Notification is an optimization: a persisted command must remain claimable
    // even when the external event transport is temporarily unavailable.
    try {
      await notifyExternalAgentWork(input.assignedClientId, command.id);
    } catch (error) {
      console.error("[coding-bridge] work notification failed after persistence", {
        commandId: command.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // A typed, read-only DeepSeek browser review runs on its assigned DELL worker.
    // Do not start a GCP coding VM for this bounded local reviewer command.
    if (!isDedicatedDeepSeekChatReview(input)) {
      void ensureGcpCodingWorkerStarted().catch(() => undefined);
    }
  }

  return { command, created: true };
  } catch (error) {
    console.error("[coding-bridge] submission stage failed", { stage, error: error instanceof Error ? error.message : String(error) });
    const wrapped = new Error("Coding bridge submission failed at " + stage);
    Object.assign(wrapped, { bridgeStage: stage });
    throw wrapped;
  }
}

async function deliverCodingBridgeWhatsappNotification(input: {
  responseId: string;
  commandId: string;
  taskId?: string | null;
  kind: "ACK" | "PROGRESS" | "CHECKPOINT" | "BLOCKER" | "COMPLETED" | "FAILED";
  message: string;
  checkpoint?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  eventTimestamp?: string | Date | null;
}): Promise<void> {
  const dispatch = await notifyCodingBridgeResponse({
    ...input,
    eventTimestamp: input.eventTimestamp ?? null,
  });
  const delivery =
    dispatch.status === "queued"
      ? await waitForCodingWhatsappDelivery(dispatch.messageId, {
          timeoutMs: 45_000,
          pollIntervalMs: 1_000,
        })
      : null;

  const [current] = await db
    .select({ metadataJson: aiCodingBridgeResponsesTable.metadataJson })
    .from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.id, input.responseId))
    .limit(1);

  await db
    .update(aiCodingBridgeResponsesTable)
    .set({
      metadataJson: {
        ...(isRecord(current?.metadataJson) ? current.metadataJson : {}),
        whatsappNotification: {
          dispatch,
          delivery,
          auditedAt: new Date().toISOString(),
        },
      },
    })
    .where(eq(aiCodingBridgeResponsesTable.id, input.responseId));
}

export async function appendCodingBridgeResponse(input: {
  commandId: string;
  taskId?: string | null;
  kind:
    | "ACK"
    | "PROGRESS"
    | "CHECKPOINT"
    | "BLOCKER"
    | "COMPLETED"
    | "FAILED";
  message: string;
  checkpoint?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}) {
  await ensureCodingControlBridgeTables();
  const checkpointJson = input.checkpoint ?? {};
  const metadataJson = input.metadata ?? {};
  assertNoSelfAttestedCheckpoint(input.kind, metadataJson);

  // Resolve task identity from the persisted command, never from worker metadata.
  // Reject conflicting claims, and keep unbound commands unbound.
  const [sourceCommand] = await db.select({ taskId: aiCodingBridgeCommandsTable.taskId })
    .from(aiCodingBridgeCommandsTable)
    .where(eq(aiCodingBridgeCommandsTable.id, input.commandId))
    .limit(1);
  if (!sourceCommand) throw new Error("BRIDGE_COMMAND_NOT_FOUND");
  if (input.taskId && input.taskId !== sourceCommand.taskId)
    throw new Error("BRIDGE_TASK_COMMAND_MISMATCH");
  const resolvedInput = { ...input, taskId: sourceCommand.taskId ?? null };
  input = resolvedInput;

  let created = true;
  let response;

  if (isIdempotentCodingBridgeLifecycleKind(input.kind)) {
    const persisted = await db.transaction(async (tx) => {
      // Concurrent autonomous cycles can report the same lifecycle transition
      // within milliseconds. Serialize identical lifecycle writes by
      // command/task/kind, then reuse the existing durable response when the
      // message and checkpoint are identical. Returning the existing row also
      // prevents duplicate WA, Inbox, GitHub and MCP fan-out below.
      const lockKey =
        `coding-bridge-lifecycle:${input.commandId}:${input.taskId ?? "none"}:${input.kind}`;
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0))`,
      );

      const taskPredicate = input.taskId
        ? eq(aiCodingBridgeResponsesTable.taskId, input.taskId)
        : isNull(aiCodingBridgeResponsesTable.taskId);

      const [existing] = await tx
        .select()
        .from(aiCodingBridgeResponsesTable)
        .where(
          and(
            eq(aiCodingBridgeResponsesTable.commandId, input.commandId),
            taskPredicate,
            eq(aiCodingBridgeResponsesTable.kind, input.kind),
            eq(aiCodingBridgeResponsesTable.message, input.message),
            sql`${aiCodingBridgeResponsesTable.checkpointJson} = ${JSON.stringify(checkpointJson)}::jsonb`,
          ),
        )
        .orderBy(desc(aiCodingBridgeResponsesTable.createdAt))
        .limit(1);

      if (existing) {
        return { response: existing, created: false };
      }

      const [inserted] = await tx
        .insert(aiCodingBridgeResponsesTable)
        .values({
          commandId: input.commandId,
          taskId: input.taskId ?? null,
          kind: input.kind,
          message: input.message,
          checkpointJson,
          metadataJson,
        })
        .returning();
      if (!inserted) throw new Error("Failed to persist bridge response");
      return { response: inserted, created: true };
    });

    response = persisted.response;
    created = persisted.created;
  } else {
    const [inserted] = await db
      .insert(aiCodingBridgeResponsesTable)
      .values({
        commandId: input.commandId,
        taskId: input.taskId ?? null,
        kind: input.kind,
        message: input.message,
        checkpointJson,
        metadataJson,
      })
      .returning();
    if (!inserted) throw new Error("Failed to persist bridge response");
    response = inserted;
  }

  if (!created) return response;

  return publishPersistedCodingBridgeResponse(response,input);
}

// Publish after transactional persistence. The durable response remains queryable
// for reconciliation even if a process exits before this fan-out finishes.
async function publishPersistedCodingBridgeResponse(response: typeof aiCodingBridgeResponsesTable.$inferSelect,input: {
  commandId:string; taskId?:string|null; kind:"ACK"|"PROGRESS"|"CHECKPOINT"|"BLOCKER"|"COMPLETED"|"FAILED";
  message:string; checkpoint?:Record<string,unknown>; metadata?:Record<string,unknown>;
}) {
  const [persistedCommand] = await db
    .select({
      commandType: aiCodingBridgeCommandsTable.commandType,
      metadataJson: aiCodingBridgeCommandsTable.metadataJson,
      source: aiCodingBridgeCommandsTable.source,
    })
    .from(aiCodingBridgeCommandsTable)
    .where(eq(aiCodingBridgeCommandsTable.id, input.commandId))
    .limit(1);
  if (!persistedCommand) {
    // Missing command provenance must never fall through to external fan-out.
    throw new Error("BRIDGE_RESPONSE_COMMAND_PROVENANCE_MISSING");
  }
  const persistedMetadata = persistedCommand.metadataJson;
  const responseHintsDeepSeekReview =
    input.metadata?.["capability"] === "deepseek:review" ||
    input.metadata?.["reviewType"] === "ADVISORY_READ_ONLY" ||
    input.metadata?.["browserProfile"] === "deepseek-dev" ||
    input.metadata?.["workerId"] === "openclaw-pc-worker-dev";
  const persistedRecord = typeof persistedMetadata === "object" && persistedMetadata !== null &&
    !Array.isArray(persistedMetadata) ? persistedMetadata as Record<string, unknown> : {};
  const hasPersistedDeepSeekReviewHint =
    persistedRecord["assignedClientId"] === "openclaw-pc-worker-dev" ||
    persistedRecord["capability"] === "deepseek:review" ||
    persistedRecord["reviewType"] === "ADVISORY_READ_ONLY" ||
    persistedRecord["browserProfile"] === "deepseek-dev";
  const isPersistedDeepSeekReview = persistedCommand.source === "ai-core" &&
    persistedCommand.commandType === "EXTERNAL_AGENT_WORK" &&
    persistedRecord["assignedClientId"] === "openclaw-pc-worker-dev" &&
    persistedRecord["capability"] === "deepseek:review" &&
    persistedRecord["devOnly"] === true &&
    persistedRecord["reviewType"] === "ADVISORY_READ_ONLY" &&
    persistedRecord["browserProfile"] === "deepseek-dev" &&
    persistedRecord["noTools"] === true &&
    persistedRecord["noApi"] === true;
  if (isPersistedDeepSeekReview || hasPersistedDeepSeekReviewHint || responseHintsDeepSeekReview) {
    // The persisted command identity confines valid reviewer responses. Any
    // response claiming reviewer identity but lacking that provenance is quarantined.
    return response;
  }

  publishSafe({
    eventType: "coding.bridge.response.created",
    sourceModule: "coding-control-bridge",
    sourceId: response.id,
    correlationId: input.commandId,
    payload: {
      responseId: response.id,
      commandId: input.commandId,
      kind: input.kind,
    },
  });

  // Informational lifecycle events are emitted only for newly persisted responses.
  // No worker dispatch, resume, help request, verification or closure occurs here.
  if (lifecycleEventBridgeEnabled(process.env["AI_CORE_JOB_LIFECYCLE_EVENT_BRIDGE_ENABLED"])) {
    const lifecycleEvent = mapPersistedResponseToLifecycleEvent(input.kind);
    if (lifecycleEvent) {
      publishSafe({
        eventType: `ai_core.job.lifecycle.${lifecycleEvent.toLowerCase()}`,
        sourceModule: "coding-control-bridge",
        sourceId: response.id,
        correlationId: input.commandId,
        payload: {
          lifecycleEvent,
          responseId: response.id,
          commandId: input.commandId,
          taskId: input.taskId ?? null,
        },
      });
    }
  }

  // DeepSeek review results remain inside the DEV Progress Bridge. They must not
  // fan out to WhatsApp, user inboxes, GitHub, or MCP task lifecycle channels.
  if (!isDeepSeekReviewResponse(input.metadata)) {
    void deliverCodingBridgeWhatsappNotification({
      responseId: response.id,
      commandId: input.commandId,
      taskId: input.taskId ?? null,
      kind: input.kind,
      message: input.message,
      checkpoint: input.checkpoint ?? {},
      metadata: input.metadata ?? {},
      eventTimestamp: response.createdAt,
    }).catch(() => undefined);

    void enqueueAiCoreChatInboxMessage({
      responseId: response.id,
      commandId: input.commandId,
      taskId: input.taskId ?? null,
      kind: input.kind,
      message: input.message,
      checkpoint: input.checkpoint ?? {},
      metadata: input.metadata ?? {},
    }).catch(() => undefined);

    if (
      input.kind === "COMPLETED" ||
      input.kind === "FAILED" ||
      input.kind === "BLOCKER"
    ) {
      void syncTerminalBridgeResponseToGitHub({
        responseId: response.id,
        commandId: input.commandId,
        taskId: input.taskId ?? null,
        kind: input.kind,
      }).catch(() => undefined);
      void enqueueAiCoreMcpBridgeLifecycleEvent({
        responseId: response.id,
        taskId: input.taskId ?? null,
        kind: input.kind,
        message: input.message,
        checkpoint: input.checkpoint ?? {},
        metadata: input.metadata ?? {},
        createdAt: response.createdAt,
      }).catch(() => undefined);
    }
  }

  return response;
}

export async function listPendingCodingBridgeResponses(limit = 50) {
  await ensureCodingControlBridgeTables();
  return db
    .select()
    .from(aiCodingBridgeResponsesTable)
    .where(isNull(aiCodingBridgeResponsesTable.acknowledgedAt))
    .orderBy(desc(aiCodingBridgeResponsesTable.createdAt))
    .limit(Math.max(1, Math.min(100, limit)));
}

/** DEV exact acknowledgement read-back, including already-ACKed rows.
 * This query MUST remain SELECT-only; no schema bootstrap or DDL.
 */
export async function getCodingBridgeResponseAckReadback(id: string) {
  const [row] = await db
    .select({
      id: aiCodingBridgeResponsesTable.id,
      commandId: aiCodingBridgeResponsesTable.commandId,
      kind: aiCodingBridgeResponsesTable.kind,
      acknowledgedAt: aiCodingBridgeResponsesTable.acknowledgedAt,
      metadataJson: aiCodingBridgeResponsesTable.metadataJson,
    })
    .from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.id, id))
    .limit(1);
  return row ? toCodingBridgeAckReadback(row) : null;
}

export async function acknowledgeCodingBridgeResponse(id: string) {
  await ensureCodingControlBridgeTables();

  // The browser-side DEV ACK watcher historically used this generic endpoint.
  // Promote it to the conversation-bound final ACK path only when the persisted
  // command and response already prove the exact verified ChatGPT wake.
  const eligible = await db.execute(sql`
    SELECT command.metadata_json ->> 'conversationId' AS conversation_id
    FROM ai_platform.ai_coding_bridge_responses AS response
    JOIN ai_platform.ai_coding_bridge_commands AS command
      ON command.id = response.command_id
    WHERE response.id = ${id}::uuid
      AND response.kind = 'COMPLETED'
      AND command.status = 'COMPLETED'
      AND command.source = 'ai-core'
      AND command.command_type = 'EXTERNAL_AGENT_WORK'
      AND command.metadata_json ->> 'capability' = 'chatgpt:wake'
      AND command.metadata_json ->> 'explicitWorkerTarget' = 'true'
      AND command.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
      AND command.metadata_json ->> 'e2eCode' IN ('E2E_VERIFIED','MCP_ACK_VERIFIED')
      AND command.metadata_json ->> 'completedBy' = command.metadata_json ->> 'assignedClientId'
      AND response.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
      AND response.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
      AND response.metadata_json ->> 'verifiedAssistantReply' = 'true'
      AND response.metadata_json ->> 'browserPairingVerified' = 'true'
      AND response.metadata_json ->> 'chatgptSubmitted' = 'true'
      AND response.metadata_json ->> 'exitCode' = '0'
      AND response.metadata_json ->> 'conversationId' = command.metadata_json ->> 'targetConversationId'
      AND response.metadata_json ->> 'eventId' = command.metadata_json ->> 'eventId'
      AND NULLIF(command.metadata_json ->> 'conversationId','') IS NOT NULL
    LIMIT 1
  `);
  const conversationId = eligible.rows?.[0]?.["conversation_id"];
  if (typeof conversationId === "string" && conversationId.length > 0) {
    const promoted = await acknowledgeCodingBridgeResponseForConversation({
      responseId: id,
      conversationId,
    });
    if (promoted) {
      const [row] = await db
        .select()
        .from(aiCodingBridgeResponsesTable)
        .where(eq(aiCodingBridgeResponsesTable.id, id))
        .limit(1);
      return row ?? null;
    }
  }

  // Preserve generic ACK behavior for non-ChatGPT bridge responses, but make it
  // idempotent so readback retries never rewrite the original ACK timestamp.
  const result = await db.execute(sql`
    UPDATE ai_platform.ai_coding_bridge_responses
    SET acknowledged_at = COALESCE(acknowledged_at, NOW())
    WHERE id = ${id}::uuid
    RETURNING id
  `);
  if (!result.rows?.length) return null;
  const [row] = await db
    .select()
    .from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.id, id))
    .limit(1);
  return row ?? null;
}

/** Only ACK events belonging to the explicitly addressed ChatGPT conversation.
 * A browser-visible message or a worker completion alone is not a bridge event. */
export async function acknowledgeCodingBridgeResponseForConversation(input: {
  responseId: string;
  conversationId: string;
}) {
  await ensureCodingControlBridgeTables();
  // A receiver-side MCP ACK is durable evidence of delivery to the subscribed
  // conversation. It is not proof of browser automation or other external E2E paths.
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.ai_core_mcp_channel', ${input.conversationId}, true)`);
    return tx.execute(sql`
    WITH acknowledged AS (
      UPDATE ai_platform.ai_coding_bridge_responses AS response
      SET acknowledged_at = COALESCE(response.acknowledged_at, NOW())
      FROM ai_platform.ai_coding_bridge_commands AS command
      WHERE response.command_id = command.id
        AND response.id = ${input.responseId}::uuid
        AND command.metadata_json ->> 'conversationId' = ${input.conversationId}::text
      RETURNING response.id, response.command_id, response.kind, response.acknowledged_at
    ),
    marked AS (
      UPDATE ai_platform.ai_coding_bridge_commands AS command
      SET metadata_json = COALESCE(command.metadata_json, '{}'::jsonb) ||
        jsonb_build_object(
          'deliveryCode', 'DELIVERY_CONFIRMED',
          'e2eCode', 'MCP_ACK_VERIFIED',
          'mcpAckResponseId', acknowledged.id::text,
          'mcpAckConversationId', ${input.conversationId}::text,
          'mcpAcknowledgedAt', acknowledged.acknowledged_at::text
        ),
        updated_at = NOW()
      FROM acknowledged
      WHERE command.id = acknowledged.command_id
      RETURNING command.id
    ),
    finalized AS (
      UPDATE public.ai_execution_jobs AS execution
      SET final_ack_verified = TRUE,
          status = 'completed',
          progress = 100,
          completed_at = COALESCE(execution.completed_at, NOW()),
          metadata = COALESCE(execution.metadata, '{}'::jsonb) ||
            jsonb_build_object(
              'finalAckResponseId', acknowledged.id::text,
              'finalAckConversationId', ${input.conversationId}::text,
              'finalAckAt', acknowledged.acknowledged_at::text
            ),
          updated_at = NOW()
      FROM acknowledged
      WHERE execution.command_id = acknowledged.command_id
        AND acknowledged.kind = 'COMPLETED'
        AND execution.callback_verified IS TRUE
        AND execution.attestation_verified IS TRUE
      RETURNING execution.id
    )
    SELECT marked.id FROM marked LEFT JOIN finalized ON TRUE
    `);
  });
  return (result.rows ?? []).length > 0;
}

export type VerifiedMcpHandshakeEvidence = {
  commandId: string;
  responseId: string;
  ownerChannel: string;
  targetConversationId: string;
  workerId: string;
  eventId: string;
  acknowledgedAt: string;
  browserWakeVerified: true;
  conversationAckVerified: true;
  wakeBinding?: DevWakeBinding;
};

type McpHandshakeEvidenceRow = {
  commandId: unknown;
  commandReceivedAt: unknown;
  commandMetadata: unknown;
  responseId: unknown;
  responseMetadata: unknown;
  responseCreatedAt: unknown;
  acknowledgedAt: unknown;
};

/**
 * Revalidates the durable browser receipt before surfacing global handshake state.
 * The MCP ACK marker alone is insufficient: the same row must still carry a
 * trusted worker identity, exact owner/target/event bindings and a valid
 * Ed25519 assistant attestation.
 */
export function verifyMcpHandshakeEvidenceRow(
  ownerChannel: string,
  row: McpHandshakeEvidenceRow,
  publicKeyDerBase64?: string,
): VerifiedMcpHandshakeEvidence | null {
  if (!/^ai-engine-oauth:[a-f0-9]{64}$/.test(ownerChannel) ||
      !isRecord(row.commandMetadata) || !isRecord(row.responseMetadata)) return null;
  const command = row.commandMetadata;
  const response = row.responseMetadata;
  const workerId = command["assignedClientId"];
  const targetConversationId = command["targetConversationId"];
  const eventId = command["eventId"];
  if (!isDevContinuityWakeWorker(workerId) ||
      command["completedBy"] !== workerId ||
      command["conversationId"] !== ownerChannel ||
      command["mcpAckConversationId"] !== ownerChannel ||
      command["capability"] !== "chatgpt:wake" ||
      command["explicitWorkerTarget"] !== true ||
      command["deliveryCode"] !== "DELIVERY_CONFIRMED" ||
      command["e2eCode"] !== "MCP_ACK_VERIFIED" ||
      typeof targetConversationId !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(targetConversationId) ||
      typeof eventId !== "string" || !/^[a-f0-9]{64}$/.test(eventId) ||
      response["deliveryCode"] !== "DELIVERY_CONFIRMED" ||
      response["e2eCode"] !== "E2E_VERIFIED" ||
      response["browserConfirmed"] !== true ||
      response["browserPairingVerified"] !== true ||
      response["chatgptSubmitted"] !== true ||
      response["verifiedAssistantReply"] !== true ||
      response["conversationId"] !== targetConversationId ||
      response["eventId"] !== eventId ||
      response["exitCode"] !== 0 ||
      typeof row.commandId !== "string" ||
      typeof row.responseId !== "string" ||
      command["mcpAckResponseId"] !== row.responseId) return null;

  const commandReceivedAt = row.commandReceivedAt instanceof Date
    ? row.commandReceivedAt.toISOString() : String(row.commandReceivedAt ?? "");
  const responseCreatedAt = row.responseCreatedAt instanceof Date
    ? row.responseCreatedAt.toISOString() : String(row.responseCreatedAt ?? "");
  const acknowledgedAt = row.acknowledgedAt instanceof Date
    ? row.acknowledgedAt.toISOString() : String(row.acknowledgedAt ?? "");
  if (!Number.isFinite(Date.parse(commandReceivedAt)) ||
      !Number.isFinite(Date.parse(responseCreatedAt)) ||
      !Number.isFinite(Date.parse(acknowledgedAt))) return null;

  const attestation = verifyDevWakeCommandReceipt({
    metadata: command,
    details: response,
    notBefore: commandReceivedAt,
    receivedAt: responseCreatedAt,
    publicKeyDerBase64: publicKeyDerBase64 ?? devAssistantPublicKeyForWorker(workerId),
  });
  if (!attestation.verified) return null;

  return {
    commandId: row.commandId,
    responseId: row.responseId,
    ownerChannel,
    targetConversationId,
    workerId,
    eventId,
    acknowledgedAt,
    browserWakeVerified: true,
    conversationAckVerified: true,
    ...(readDevWakeBinding(command["wakeBinding"]) ? { wakeBinding: readDevWakeBinding(command["wakeBinding"])! } : {}),
  };
}

export async function getVerifiedMcpHandshakeEvidenceForConversation(
  ownerChannel: string,
  options?: { requestHost?: string; publicKeyDerBase64?: string },
): Promise<VerifiedMcpHandshakeEvidence | null> {
  const requestHost = options?.requestHost?.trim().toLowerCase().replace(/:\d+$/, "") ?? "";
  const trustedDevHost = requestHost === "dev-aicore.cstlogistic.co.id" || requestHost === "dev.cstlogistic.co.id";
  const localDevRuntime = process.env["APP_ENV"] === "development" && process.env["NODE_ENV"] !== "production";
  if ((!localDevRuntime && !trustedDevHost) ||
      !/^ai-engine-oauth:[a-f0-9]{64}$/.test(ownerChannel)) return null;
  const config = await loadDevWakeRuntimeConfig(options?.requestHost).catch(() => null);
  if (!config?.enabled) return null;
  await ensureCodingControlBridgeTables();
  const result = await db.transaction(async tx => {
    await tx.execute(sql`SELECT set_config('app.ai_core_mcp_channel', ${ownerChannel}, true)`);
    return tx.execute(sql`
      SELECT
        command.id AS command_id,
        command.received_at AS command_received_at,
        command.metadata_json AS command_metadata_json,
        response.id AS response_id,
        response.metadata_json AS response_metadata_json,
        response.created_at AS response_created_at,
        response.acknowledged_at AS acknowledged_at
      FROM ai_platform.ai_coding_bridge_commands AS command
      JOIN ai_platform.ai_coding_bridge_responses AS response
        ON response.command_id = command.id
       AND response.id::text = command.metadata_json ->> 'mcpAckResponseId'
      WHERE command.source = 'ai-core'
        AND command.command_type = 'EXTERNAL_AGENT_WORK'
        AND command.status = 'COMPLETED'
        AND command.metadata_json ->> 'conversationId' = ${ownerChannel}::text
        AND command.metadata_json ->> 'mcpAckConversationId' = ${ownerChannel}::text
        AND command.metadata_json ->> 'e2eCode' = 'MCP_ACK_VERIFIED'
        AND response.acknowledged_at IS NOT NULL
      ORDER BY response.acknowledged_at DESC
      LIMIT 5
    `);
  });
  for (const raw of result.rows ?? []) {
    const row = raw as Record<string, unknown>;
    const metadata = row["command_metadata_json"];
    if (!isRecord(metadata) || typeof metadata["targetConversationId"] !== "string") continue;
    const target = resolveConfiguredDevWakeTarget(config, { ownerChannel, targetConversationId: metadata["targetConversationId"] });
    if (!target || !commandMatchesDevWakeTarget(metadata, target)) continue;
    const verified = verifyMcpHandshakeEvidenceRow(ownerChannel, {
      commandId: row["command_id"],
      commandReceivedAt: row["command_received_at"],
      commandMetadata: row["command_metadata_json"],
      responseId: row["response_id"],
      responseMetadata: row["response_metadata_json"],
      responseCreatedAt: row["response_created_at"],
      acknowledgedAt: row["acknowledged_at"],
    }, options?.publicKeyDerBase64 ?? devAssistantPublicKeyForWorker(target.workerId) ?? (target.workerId === DEV_WAKE_DELL_WORKER ? config.attestationPublicKeyDerB64 : undefined));
    if (verified) return verified;
  }
  return null;
}
export async function listPendingCodingBridgeResponsesForConversation(input: {
  conversationId: string;
  limit?: number;
  /** Filter before LIMIT so transport ACK rows never crowd out terminal events. */
  lifecycleOnly?: boolean;
  /** Opt-in only: active owner subscription explicitly includes CHECKPOINT. */
  includeSignedCheckpoints?: boolean;
}) {
  await ensureCodingControlBridgeTables();
  const limit = Math.max(1, Math.min(100, input.limit ?? 50));
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.ai_core_mcp_channel', ${input.conversationId}, true)`);
    return tx.execute(sql`
    SELECT
      response.id,
      response.command_id,
      response.task_id,
      response.kind,
      response.message,
      response.checkpoint_json,
      response.metadata_json,
      response.created_at
    FROM ai_platform.ai_coding_bridge_responses AS response
    JOIN ai_platform.ai_coding_bridge_commands AS command
      ON command.id = response.command_id
    WHERE response.acknowledged_at IS NULL
      AND command.metadata_json ->> 'conversationId' = ${input.conversationId}::text
      AND (${!input.lifecycleOnly}::boolean OR ${codingBridgeTerminalEventPredicate()}
        OR (${input.includeSignedCheckpoints === true}::boolean AND ${codingBridgeSignedCheckpointCandidatePredicate()}))
    ORDER BY response.created_at ASC, response.id ASC
    LIMIT ${limit}::integer
    `);
  });

  return (result.rows ?? []).map((row) => ({
    id: String(row["id"]),
    commandId: String(row["command_id"]),
    taskId: row["task_id"] ? String(row["task_id"]) : null,
    kind: String(row["kind"] ?? ""),
    message: String(row["message"] ?? ""),
    checkpoint:
      isRecord(row["checkpoint_json"]) ? row["checkpoint_json"] : {},
    metadata:
      isRecord(row["metadata_json"]) ? row["metadata_json"] : {},
    createdAt: row["created_at"] ?? null,
  }));
}

export async function subscribeCodingBridgeConversation(input: {
  conversationId: string;
  eventTypes?: string[];
  leaseSeconds?: number;
}) {
  return renewCodingBridgePresence({
    clientId: `chatgpt:${input.conversationId}`,
    source: "chatgpt-mcp",
    leaseSeconds: input.leaseSeconds ?? DEFAULT_CHATGPT_EVENT_LEASE_SECONDS,
    maxLeaseSeconds: MAX_CHATGPT_EVENT_LEASE_SECONDS,
    metadata: {
      conversationId: input.conversationId,
      eventTypes: input.eventTypes ?? ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"],
      autoRenewUntilTerminal: true,
      subscriptionLifecycle: "PERSISTENT_ACTIVE",
      leasePolicy: "signed-final-ack-gated/v1",
    },
  });
}

export async function unsubscribeCodingBridgeConversation(
  conversationId: string,
): Promise<boolean> {
  await ensureCodingControlBridgeTables();
  const result = await db.execute(sql`
    UPDATE ai_platform.ai_coding_bridge_presence
    SET lease_expires_at = NOW(),
        metadata_json = metadata_json || jsonb_build_object(
          'unsubscribedAt', NOW()::text,
          'subscriptionLifecycle', 'REVOKED',
          'closedReason', 'EXPLICIT_UNSUBSCRIBE'
        ),
        updated_at = NOW()
    WHERE client_id = ${`chatgpt:${conversationId}`}::text
    RETURNING client_id
  `);
  return Boolean(result.rows?.[0]);
}

export async function claimCodingBridgeCommand(input: {
  clientId: string;
  targetCommandId?: string;
  leaseSeconds?: number;
  deepSeekReviewOneShot?: boolean;
}) {
  await ensureCodingControlBridgeTables();
  const leaseSeconds = boundedLeaseSeconds(
    input.leaseSeconds,
    DEFAULT_COMMAND_LEASE_SECONDS,
  );

  const result = await db.execute(sql`
    WITH candidate AS (
      SELECT id, metadata_json ->> 'assignedClientId' AS assigned_client_id
      FROM ai_platform.ai_coding_bridge_commands
      WHERE metadata_json ->> 'assignedClientId' = ${input.clientId}::text
        AND (${input.targetCommandId ?? null}::uuid IS NULL OR id = ${input.targetCommandId ?? null}::uuid)
        AND (
          ${input.deepSeekReviewOneShot !== true}::boolean
          OR (
            source = 'ai-core-chat'
            AND command_type = 'EXTERNAL_AGENT_WORK'
            AND task_id IS NOT NULL
            AND metadata_json ->> 'assignedClientId' = 'openclaw-pc-worker-dev'
            AND metadata_json ->> 'capability' = 'deepseek:review'
            AND metadata_json ->> 'devOnly' = 'true'
            AND metadata_json ->> 'reviewType' = 'ADVISORY_READ_ONLY'
            AND metadata_json ->> 'browserProfile' = 'deepseek-dev'
            AND metadata_json ->> 'noTools' = 'true'
            AND metadata_json ->> 'noApi' = 'true'
            AND metadata_json ->> 'taskId' = task_id::text
            AND external_command_id ~ ('^deepseek-review:' || task_id::text || ':[1-2]
          )
        )
        AND command_type <> 'DEV_CONTINUITY_WATCH'
        -- A direct UUID target, SSE or expired claim cannot bypass
        -- the dedicated GPT02 recovery fencing issuer/worker protocol.
        AND ${genericClaimNotGpt02RecoverySql()}
        AND ${genericClaimNotIssue238QaSql()}
        AND ${genericClaimNotReservedCandidateSql()}
        AND CASE WHEN command_type = 'EXTERNAL_AGENT_WORK'
          AND metadata_json ->> 'capability' = 'chatgpt:wake'
          AND metadata_json ? 'devContinuity'
          THEN COALESCE(
            (metadata_json #>> '{devContinuity,expiresAt}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$'
            AND (metadata_json #>> '{devContinuity,expiresAt}') >
              to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), false)
          ELSE true END
        AND (
          status = 'RECEIVED'
          OR (
            status = 'PROCESSING'
            AND COALESCE(
              NULLIF(metadata_json ->> 'claimLeaseExpiresAt', '')::timestamptz,
              to_timestamp(0)
            ) <= NOW()
          )
        )
      ORDER BY received_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE ai_platform.ai_coding_bridge_commands AS command
    SET status = 'PROCESSING',
        processed_at = COALESCE(command.processed_at, NOW()),
        metadata_json = command.metadata_json || jsonb_build_object(
          'claimToken', gen_random_uuid()::text,
          'claimLeaseExpiresAt', (NOW() + (${leaseSeconds}::integer * INTERVAL '1 second'))::text,
          'claimedBy', candidate.assigned_client_id,
          'claimedAt', NOW()::text
        ),
        updated_at = NOW()
    FROM candidate
    WHERE command.id = candidate.id
    RETURNING
      command.id,
      command.task_id,
      command.external_command_id,
      command.command_type,
      command.source,
      command.instruction,
      command.authority_json,
      command.metadata_json,
      command.status,
      command.received_at
  `);

  const row = result.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;

  const metadata = isRecord(row["metadata_json"]) ? row["metadata_json"] : {};
  const claimToken =
    typeof metadata["claimToken"] === "string" ? metadata["claimToken"] : "";
  if (!claimToken) {
    throw new Error("Claimed bridge command did not contain a claim token");
  }

  return {
    commandId: String(row["id"]),
    taskId: row["task_id"] ? String(row["task_id"]) : null,
    externalCommandId: String(row["external_command_id"] ?? ""),
    commandType: String(row["command_type"] ?? "INSTRUCTION"),
    source: String(row["source"] ?? ""),
    instruction: String(row["instruction"] ?? ""),
    authority: isRecord(row["authority_json"]) ? row["authority_json"] : {},
    metadata,
    status: String(row["status"] ?? "PROCESSING"),
    receivedAt: row["received_at"] ?? null,
    claimToken,
    leaseSeconds,
  };
}

// Only a worker holding the active command claim may persist execution progress.
export async function recordClaimedCodingBridgeProgress(input: {
  clientId: string;
  commandId: string;
  claimToken: string;
  message: string;
}): Promise<string | null> {
  await ensureCodingControlBridgeTables();
  const result = await db.execute(sql`
    INSERT INTO ai_platform.ai_coding_bridge_responses
      (command_id, task_id, kind, message, checkpoint_json, metadata_json)
    SELECT c.id, c.task_id, 'PROGRESS', ${input.message}::text,
           '{}'::jsonb, jsonb_build_object('workerId', ${input.clientId}::text)
    FROM ai_platform.ai_coding_bridge_commands AS c
    WHERE c.id = ${input.commandId}::uuid
      AND c.status = 'PROCESSING'
      AND c.command_type <> 'DEV_CONTINUITY_WATCH'
      AND c.metadata_json ->> 'assignedClientId' = ${input.clientId}::text
      AND c.metadata_json ->> 'claimToken' = ${input.claimToken}::text
      AND (c.metadata_json ->> 'claimLeaseExpiresAt')::timestamptz > NOW()
      AND NOT EXISTS (
        SELECT 1 FROM ai_platform.ai_coding_bridge_responses AS r
        WHERE r.command_id = c.id AND r.kind = 'PROGRESS'
          AND r.message = ${input.message}::text
      )
    RETURNING id
  `);
  return (result.rows?.[0] as { id?: string } | undefined)?.id ?? null;
}

export async function renewCodingBridgeCommandClaim(input: {
  clientId: string;
  commandId: string;
  claimToken: string;
  leaseSeconds?: number;
}): Promise<boolean> {
  await ensureCodingControlBridgeTables();
  const leaseSeconds = boundedLeaseSeconds(
    input.leaseSeconds,
    DEFAULT_COMMAND_LEASE_SECONDS,
  );

  const result = await db.execute(sql`
    UPDATE ai_platform.ai_coding_bridge_commands
    SET metadata_json = metadata_json || jsonb_build_object(
          'claimLeaseExpiresAt', (NOW() + (${leaseSeconds}::integer * INTERVAL '1 second'))::text
        ),
        updated_at = NOW()
    WHERE id = ${input.commandId}::uuid
      AND status = 'PROCESSING'
      AND command_type <> 'DEV_CONTINUITY_WATCH'
      AND metadata_json ->> 'assignedClientId' = ${input.clientId}::text
      AND metadata_json ->> 'claimToken' = ${input.claimToken}::text
      AND (metadata_json ->> 'claimLeaseExpiresAt')::timestamptz > NOW()
    RETURNING id
  `);

  return Boolean(result.rows?.[0]);
}

/**
 * A worker process exit is not proof of a successful browser E2E test.
 * Only the narrow case where the worker itself explicitly reports the
 * browser/callback test could not run is downgraded, avoiding accidental
 * failure of unrelated external-agent jobs.
 */
export function hasUnverifiedExternalBrowserCompletion(input: {
  message: string;
  details?: Record<string, unknown>;
}): boolean {
  const details = input.details ?? {};
  const text = input.message;
  const terminalReply = isRecord(details["terminalReply"])
    ? String(details["terminalReply"]["text"] ?? "")
    : "";
  const combined = [text, terminalReply].join("\n");
  const mentionsBrowserTest = /(?:chatgpt|browser)/i.test(combined);
  const explicitlyUnable = /(?:unable to perform|cannot perform|could not perform|do not support direct interaction|tidak dapat menjalankan|tidak bisa menjalankan)/i.test(combined);
  const deliveryMissing =
    details["sourceReplyDeliveryState"] === "missing" ||
    /["']?sourceReplyDeliveryState["']?\s*:\s*["']missing["']/i.test(text);
  return mentionsBrowserTest && explicitlyUnable && deliveryMissing;
}

export type EvidenceStatusCode =
  | "JOB_COMPLETED" | "RESULT_VERIFIED" | "DELIVERY_SUBMITTED"
  | "DELIVERY_CONFIRMED" | "CALLBACK_RECEIVED" | "E2E_VERIFIED"
  | "FAILED" | "UNKNOWN_UNVERIFIED";

/** A worker's own narrative is never a destination receipt. */
export function classifyBridgeCompletion(input: {
  status: "COMPLETED" | "FAILED";
  details?: Record<string, unknown>;
}): { statusCode: EvidenceStatusCode; deliveryCode: EvidenceStatusCode; e2eCode: EvidenceStatusCode } {
  if (input.status === "FAILED") {
    return { statusCode: "FAILED", deliveryCode: "UNKNOWN_UNVERIFIED", e2eCode: "UNKNOWN_UNVERIFIED" };
  }
  const details = input.details ?? {};
  // A direct, bounded read-only check can prove the result, but not callback delivery.
  const verifiedHostingerSsh = details["sshVerified"] === true &&
    details["mode"] === "ssh-readonly-hostinger" && details["exitCode"] === 0;
  // A bounded Windows hostname proof is local execution evidence only.
  // Callback delivery and chat reception still need independent ACKs.
  const verifiedPcHostname =
    details["mode"] === "model-free-hostname" &&
    details["runtime"] === "openclaw-pc" &&
    details["workerId"] === "openclaw-pc-worker" &&
    details["hostname"] === "Travelintrips" &&
    details["verified"] === true &&
    details["modelInvoked"] === false &&
    details["exitCode"] === 0;
  const verifiedResult = verifiedHostingerSsh || verifiedPcHostname;
  // The PC browser worker supplies a bounded proof of the ChatGPT reply,
  // not just a narrative or successful process exit. Keep unrelated jobs unverified.
  const verifiedBrowserReply =
    details["chatgptSubmitted"] === true &&
    details["verifiedAssistantReply"] === true &&
    details["exitCode"] === 0 &&
    typeof details["eventId"] === "string" &&
    /^[a-zA-Z0-9:_-]{8,160}$/.test(details["eventId"]) &&
    typeof details["conversationId"] === "string" &&
    /^[a-zA-Z0-9-]{30,64}$/.test(details["conversationId"]) &&
    typeof details["evidenceFingerprint"] === "string" &&
    /^[a-f0-9]{64}$/.test(details["evidenceFingerprint"]) &&
    typeof details["verifiedAt"] === "string" &&
    !Number.isNaN(Date.parse(details["verifiedAt"]));
  return {
    statusCode: verifiedResult ? "RESULT_VERIFIED" : "JOB_COMPLETED",
    deliveryCode: verifiedBrowserReply ? "DELIVERY_CONFIRMED" : "UNKNOWN_UNVERIFIED",
    e2eCode: verifiedBrowserReply ? "E2E_VERIFIED" : "UNKNOWN_UNVERIFIED",
  };
}

export async function completeCodingBridgeCommand(input: {
  clientId: string;
  commandId: string;
  claimToken: string;
  status: "COMPLETED" | "FAILED";
  message: string;
  details?: Record<string, unknown>;
  requestHost?: string;
}) {
  await ensureCodingControlBridgeTables();
  const details = input.details ?? {};
  const sopCheckpointIntent = input.status === "FAILED" ? parseDevSopCheckpointIntent(input.message) : null;
  // Prevent a successful process exit from masquerading as a passed E2E.
  const verifiedStatus = input.status === "COMPLETED" &&
    hasUnverifiedExternalBrowserCompletion({ message: input.message, details })
    ? "FAILED"
    : input.status;
  const evidence = classifyBridgeCompletion({ status: verifiedStatus, details });
  const encoded = JSON.stringify(details);
  if (encoded.length > 64_000) {
    throw new Error("Bridge command result details exceed 64000 bytes");
  }
  const wakeConfig = (input.clientId === DEV_WAKE_DELL_WORKER || input.clientId === DEV_WAKE_DEFAULT_WORKER || input.clientId === DEV_WAKE_PCHP_WORKER || input.clientId === DEV_WAKE_PC2_WORKER || input.clientId === DEV_WAKE_VMSC_WORKER)
    ? await loadDevWakeRuntimeConfig(input.requestHost).catch(() => null) : null;

  // Command terminal status and durable response must commit together.
  // If insert fails, the PROCESSING claim remains retryable after rollback.
  const persisted = await db.transaction(async (tx) => {
  const result = await tx.execute(sql`
    UPDATE ai_platform.ai_coding_bridge_commands
    SET status = ${verifiedStatus},
        processed_at = NOW(),
        metadata_json = (
          metadata_json - 'claimToken' - 'claimLeaseExpiresAt'
        ) || jsonb_build_object(
          'completedBy', ${input.clientId}::text,
          'completedAt', NOW()::text,
          'statusCode', ${evidence.statusCode}::text,
          'deliveryCode', ${evidence.deliveryCode}::text,
          'e2eCode', ${evidence.e2eCode}::text
        ),
        updated_at = NOW()
    WHERE id = ${input.commandId}::uuid
      AND status = 'PROCESSING'
      AND command_type <> 'DEV_CONTINUITY_WATCH'
      AND metadata_json ->> 'assignedClientId' = ${input.clientId}::text
      AND metadata_json ->> 'claimToken' = ${input.claimToken}::text
      AND (metadata_json ->> 'claimLeaseExpiresAt')::timestamptz > NOW()
    RETURNING id, task_id, source, command_type, metadata_json, received_at
  `);
    const row = result.rows?.[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    // The terminal UPDATE holds the claim row lock. Reject a forged or downgraded
    // browser receipt inside this transaction, before either completion can commit.
    let verifiedCheckpointWake = false;
    if (input.status === "COMPLETED" || sopCheckpointIntent !== null) {
      const metadata = row["metadata_json"];
      const wakeBinding = isRecord(metadata) ? readDevWakeBinding(metadata["wakeBinding"]) : null;
      const mustVerifyWake = input.clientId === DEV_WAKE_DELL_WORKER || wakeBinding !== null;
      if (sopCheckpointIntent && !mustVerifyWake) throw new Error("DEV_SOP_CHECKPOINT_WORKER_BINDING_REQUIRED");
      if (mustVerifyWake) {
        const targetId = isRecord(metadata) ? metadata["targetConversationId"] : null;
        const owner = isRecord(metadata) ? metadata["conversationId"] : null;
        const target = wakeConfig && typeof targetId === "string" && typeof owner === "string"
          ? resolveConfiguredDevWakeTarget(wakeConfig, {
              ownerChannel: owner,
              targetConversationId: targetId,
              ...(wakeBinding ? { bindingFingerprint: wakeBinding.bindingFingerprint } : {}),
            })
          : null;
        if (row["source"] !== "ai-core" || row["command_type"] !== "EXTERNAL_AGENT_WORK" ||
            !target || !commandMatchesDevWakeTarget(metadata, target)) {
          throw new Error("DEV_CHATGPT_WAKE_CALLBACK_BINDING_INVALID");
        }
        const receivedAt = row["received_at"] instanceof Date ? row["received_at"].toISOString() : String(row["received_at"] ?? "");
        const publicKeyDerBase64 = devAssistantPublicKeyForWorker(input.clientId) ||
          (input.clientId === DEV_WAKE_DELL_WORKER ? wakeConfig?.attestationPublicKeyDerB64 : undefined);
        const receipt = verifyDevWakeCommandReceipt({ metadata, details, notBefore: receivedAt,
          receivedAt: new Date().toISOString(), publicKeyDerBase64 });
        if (!receipt.verified) throw new Error("DEV_CHATGPT_WAKE_CALLBACK_ATTESTATION_INVALID");
        verifiedCheckpointWake = true;
      }
    }
    const taskId=row["task_id"] ? String(row["task_id"]) : null;
    let verifiedCheckpointResponse: typeof aiCodingBridgeResponsesTable.$inferSelect | null = null;
    if (sopCheckpointIntent) {
      const commandMeta = isRecord(row["metadata_json"]) ? row["metadata_json"] as Record<string, unknown> : {};
      if (row["source"] !== "ai-core" || row["command_type"] !== "EXTERNAL_AGENT_WORK" ||
          commandMeta["devOnly"] !== true || commandMeta["capability"] !== "chatgpt:wake" ||
          typeof commandMeta["correlationId"] !== "string") {
        throw new Error("DEV_SOP_CHECKPOINT_SOURCE_NOT_AUTHORIZED");
      }
      // Only an authenticated, attested PAUSED SOP callback can issue a
      // signed GPT02 PARTIAL. An ordinary FAILED command is never enough.
      const partialClaimed = sopCheckpointIntent["action"] !== undefined ||
        sopCheckpointIntent["reportStatus"] !== undefined ||
        sopCheckpointIntent["checkpointRevision"] !== undefined;
      let partialCheckpoint: Record<string, unknown> | null = null;
      if (partialClaimed) {
        const wakeBinding = readDevWakeBinding(commandMeta["wakeBinding"]);
        if (!gpt02PartialFeatureAllowed() || !verifiedCheckpointWake ||
            input.clientId !== DEV_WAKE_DELL_WORKER || !wakeBinding ||
            typeof commandMeta["conversationId"] !== "string" ||
            typeof commandMeta["targetConversationId"] !== "string" ||
            commandMeta["assignedClientId"] !== input.clientId) {
          throw new Error("GPT02_PARTIAL_SOP_ISSUER_SCOPE_DENIED");
        }
        partialCheckpoint = buildGpt02PartialFromVerifiedSop(sopCheckpointIntent, {
          ownerChannel:commandMeta["conversationId"],
          targetConversationId:commandMeta["targetConversationId"],
          workerId:input.clientId,
          bindingFingerprint:wakeBinding.bindingFingerprint,
        });
        if (!partialCheckpoint) throw new Error("GPT02_PARTIAL_SOP_INTENT_INVALID");
      }
      const assistantAttestation = isRecord(details["attestation"]) ? details["attestation"] : {};
      const checkpointReceipt = issueVerifiedDevSopCheckpoint({
        message: input.message, intent: sopCheckpointIntent, verifiedAssistantReceipt: verifiedCheckpointWake,
        assistantResponseHash: assistantAttestation["assistantResponseHash"],
        commandId: input.commandId, correlationId: commandMeta["correlationId"],
        privateKeyPkcs8DerBase64: process.env["AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64"],
      });
      // One parent command update, checkpoint insert, and terminal insert share this transaction.
      // A concurrent duplicate callback cannot claim the same PROCESSING command twice.
      const [checkpointInserted] = await tx.insert(aiCodingBridgeResponsesTable).values({
        commandId: input.commandId, taskId, kind: "CHECKPOINT", message: "Verified DEV SOP checkpoint",
        checkpointJson: partialCheckpoint ?? {
          jobId: checkpointReceipt.jobId, checkpointId: checkpointReceipt.checkpointId,
          nextStepId: checkpointReceipt.nextStepId, sopVersion: checkpointReceipt.sopVersion,
        },
        metadataJson: {
          verified: true, checkpointVerified: true, verifiedAssistantReply: true,
          jobId: checkpointReceipt.jobId, sopVersion: checkpointReceipt.sopVersion,
          attestation: { algorithm: "Ed25519", signature: checkpointReceipt.signature },
          checkpointReceipt,
        },
      }).returning();
      if (!checkpointInserted) throw new Error("Failed to persist verified checkpoint");
      verifiedCheckpointResponse = checkpointInserted;
    }
    const [response]=await tx.insert(aiCodingBridgeResponsesTable).values({
      commandId:input.commandId,taskId,kind:verifiedStatus,message:input.message,
      checkpointJson:{status:verifiedStatus,statusCode:evidence.statusCode,deliveryCode:evidence.deliveryCode,e2eCode:evidence.e2eCode,clientId:input.clientId},
      metadataJson:{...details,...evidence},
    }).returning();
    if(!response)throw new Error("Failed to persist terminal bridge response");

    const commandMetadata = isRecord(row["metadata_json"]) ? row["metadata_json"] : {};
    const executionJobId = typeof commandMetadata["executionJobId"] === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(commandMetadata["executionJobId"])
      ? commandMetadata["executionJobId"] : null;
    if (executionJobId) {
      const executionStatus = verifiedStatus === "FAILED" ? "failed" : "verifying";
      const executionProgress = verifiedStatus === "FAILED" ? 100 : 90;
      const executionAttested = verifiedStatus === "COMPLETED" && verifiedCheckpointWake &&
        evidence.e2eCode === "E2E_VERIFIED";
      await tx.execute(sql`
        UPDATE public.ai_execution_jobs
        SET command_id = ${input.commandId}::uuid,
            assigned_client_id = ${input.clientId},
            worker_id = ${input.clientId},
            worker_type = 'chatgpt_browser',
            status = ${executionStatus},
            progress = ${executionProgress},
            result_summary = CASE WHEN ${verifiedStatus} = 'COMPLETED' THEN ${input.message} ELSE result_summary END,
            error_message = CASE WHEN ${verifiedStatus} = 'FAILED' THEN ${input.message} ELSE NULL END,
            callback_verified = TRUE,
            attestation_verified = CASE WHEN ${executionAttested} THEN TRUE ELSE attestation_verified END,
            completed_at = CASE WHEN ${verifiedStatus} = 'FAILED' THEN COALESCE(completed_at,NOW()) ELSE completed_at END,
            metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
              'statusCode',${evidence.statusCode}::text,
              'deliveryCode',${evidence.deliveryCode}::text,
              'e2eCode',${evidence.e2eCode}::text,
              'callbackAt',NOW()::text
            ),
            updated_at = NOW()
        WHERE id = ${executionJobId}::uuid
          AND (command_id IS NULL OR command_id = ${input.commandId}::uuid)
          AND status <> 'cancelled'
      `);
    }
    return {response,taskId,command:row,verifiedCheckpointResponse};
  });
  if(!persisted)return null;
  // This checkpoint was issued by the trusted server inside the same committed
  // worker callback. Emit only its passive lifecycle event, and only when the
  // DEV feature flag is on. Do not send another WhatsApp, Inbox or worker command.
  const checkpointEvent = signedPersistedCheckpointEvent({
    enabled: lifecycleEventBridgeEnabled(process.env["AI_CORE_JOB_LIFECYCLE_EVENT_BRIDGE_ENABLED"]),
    checkpoint: persisted.verifiedCheckpointResponse,
  });
  if (checkpointEvent) publishSafe(checkpointEvent);
  const continuityResult = devContinuityResultFromCommittedCommand({
    id: persisted.command["id"], source: persisted.command["source"],
    commandType: persisted.command["command_type"], metadata: persisted.command["metadata_json"],
    authenticatedWorkerId: input.clientId, status: verifiedStatus, details,
  });
  if (continuityResult) await emitDevContinuityWakeResult(continuityResult);
  const response=await publishPersistedCodingBridgeResponse(persisted.response,{
    commandId:input.commandId,taskId:persisted.taskId,kind:verifiedStatus,message:input.message,
    checkpoint:{status:verifiedStatus,statusCode:evidence.statusCode,deliveryCode:evidence.deliveryCode,e2eCode:evidence.e2eCode,clientId:input.clientId},
    metadata:{...details,...evidence},
  });

  return { commandId: input.commandId, status: verifiedStatus, ...evidence, response };
}

export async function getExternalAgentDiagnostic(input: {
  commandId?: string | null;
  clientIdContains?: string | null;
} = {}) {
  await ensureCodingControlBridgeTables();

  const commandId = input.commandId?.trim() || null;
  const clientIdContains = (input.clientIdContains?.trim() || "openclaw").toLowerCase();

  const result = commandId
    ? await db.execute(sql`
        SELECT
          command.id,
          command.external_command_id,
          command.status,
          command.metadata_json,
          command.updated_at,
          response.id AS response_id,
          response.kind AS response_kind,
          response.message AS response_message,
          response.checkpoint_json AS response_checkpoint_json,
          response.metadata_json AS response_metadata_json,
          response.created_at AS response_created_at
        FROM ai_platform.ai_coding_bridge_commands AS command
        LEFT JOIN LATERAL (
          SELECT *
          FROM ai_platform.ai_coding_bridge_responses AS response
          WHERE response.command_id = command.id
          ORDER BY response.created_at DESC
          LIMIT 1
        ) AS response ON TRUE
        WHERE command.id = ${commandId}::uuid
        LIMIT 1
      `)
    : await db.execute(sql`
        SELECT
          command.id,
          command.external_command_id,
          command.status,
          command.metadata_json,
          command.updated_at,
          response.id AS response_id,
          response.kind AS response_kind,
          response.message AS response_message,
          response.checkpoint_json AS response_checkpoint_json,
          response.metadata_json AS response_metadata_json,
          response.created_at AS response_created_at
        FROM ai_platform.ai_coding_bridge_commands AS command
        LEFT JOIN LATERAL (
          SELECT *
          FROM ai_platform.ai_coding_bridge_responses AS response
          WHERE response.command_id = command.id
          ORDER BY response.created_at DESC
          LIMIT 1
        ) AS response ON TRUE
        WHERE command.status = 'FAILED'
          AND LOWER(COALESCE(command.metadata_json ->> 'assignedClientId', ''))
              LIKE '%' || ${clientIdContains}::text || '%'
        ORDER BY command.updated_at DESC
        LIMIT 1
      `);

  const row = result.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;

  return {
    commandId: String(row["id"]),
    externalCommandId: String(row["external_command_id"] ?? ""),
    status: String(row["status"] ?? ""),
    assignedClientId:
      isRecord(row["metadata_json"]) &&
      typeof row["metadata_json"]["assignedClientId"] === "string"
        ? row["metadata_json"]["assignedClientId"]
        : null,
    updatedAt: row["updated_at"] ?? null,
    latestResponse: row["response_id"]
      ? {
          id: String(row["response_id"]),
          kind: String(row["response_kind"] ?? ""),
          message: String(row["response_message"] ?? ""),
          checkpoint: isRecord(row["response_checkpoint_json"])
            ? row["response_checkpoint_json"]
            : {},
          metadata: isRecord(row["response_metadata_json"])
            ? row["response_metadata_json"]
            : {},
          createdAt: row["response_created_at"] ?? null,
        }
      : null,
  };
}

/** Nonterminal callbacks remain visible while awaiting a worker or verified reply. */
export function classifyCallbackProcessingState(input: {
  status: string;
  metadata?: Record<string, unknown> | null;
}): "QUEUED" | "PROCESSING" | "COMPLETED" | "FAILED" {
  if (input.status === "COMPLETED") return "COMPLETED";
  if (input.status === "FAILED" || input.status === "CANCELLED") return "FAILED";
  if (input.status === "PROCESSING" || input.status === "RUNNING") return "PROCESSING";
  return "QUEUED";
}

export async function getCodingBridgeCommandExecutionState(commandId: string) {
  await ensureCodingControlBridgeTables();
  const [command] = await db
    .select()
    .from(aiCodingBridgeCommandsTable)
    .where(eq(aiCodingBridgeCommandsTable.id, commandId))
    .limit(1);
  if (!command) return null;

  const [latestResponse] = await db
    .select()
    .from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.commandId, commandId))
    .orderBy(desc(aiCodingBridgeResponsesTable.createdAt))
    .limit(1);

  return {
    command,
    latestResponse: latestResponse ?? null,
    // Derived only from durable command state, never assumed from a green CI.
    callbackProcessingState: classifyCallbackProcessingState({ status: command.status }),
  };
}

export async function renewCodingBridgePresence(input: {
  clientId: string;
  source?: string;
  leaseSeconds?: number;
  maxLeaseSeconds?: number;
  metadata?: Record<string, unknown>;
}) {
  await ensureCodingControlBridgeTables();
  const seconds = boundedLeaseSeconds(
    input.leaseSeconds,
    DEFAULT_LEASE_SECONDS,
    input.maxLeaseSeconds ?? MAX_LEASE_SECONDS,
  );
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + seconds * 1000);
  const leaseToken = randomUUID();
  const insertValues = {
    clientId: input.clientId,
    source: input.source ?? "chatgpt",
    leaseToken,
    leaseExpiresAt,
    lastSeenAt: now,
    metadataJson: input.metadata ?? {},
  };
  const updateValues = {
    source: input.source ?? "chatgpt",
    leaseToken,
    leaseExpiresAt,
    lastSeenAt: now,
    metadataJson: input.metadata ?? {},
    updatedAt: now,
  };
  const [row] = await db
    .insert(aiCodingBridgePresenceTable)
    .values(insertValues)
    .onConflictDoUpdate({
      target: aiCodingBridgePresenceTable.clientId,
      set: updateValues,
    })
    .returning();
  if (!row) throw new Error("Failed to renew bridge presence");
  return row;
}

export async function getCodingBridgeAvailability(clientId: string) {
  await ensureCodingControlBridgeTables();
  const [row] = await db
    .select()
    .from(aiCodingBridgePresenceTable)
    .where(eq(aiCodingBridgePresenceTable.clientId, clientId))
    .limit(1);
  if (!row) {
    return {
      clientId,
      state: "UNAVAILABLE" as const,
      leaseExpiresAt: null,
      lastSeenAt: null,
    };
  }
  return {
    clientId,
    state:
      row.leaseExpiresAt.getTime() > Date.now()
        ? ("ACTIVE" as const)
        : ("UNAVAILABLE" as const),
    leaseExpiresAt: row.leaseExpiresAt,
    lastSeenAt: row.lastSeenAt,
  };
}

/** Read-only correlated timeline; never exposes other bridge sources or tenants. */
export async function getAiTaskBridgeTimeline(externalCommandId: string) {
  await ensureCodingControlBridgeTables();
  const [command] = await db.select().from(aiCodingBridgeCommandsTable).where(
    and(eq(aiCodingBridgeCommandsTable.source, "ai-task-hub"), eq(aiCodingBridgeCommandsTable.externalCommandId, externalCommandId))
  ).limit(1);
  if (!command) return null;
  const responses = await db.select({
    id: aiCodingBridgeResponsesTable.id,
    kind: aiCodingBridgeResponsesTable.kind,
    message: aiCodingBridgeResponsesTable.message,
    checkpoint: aiCodingBridgeResponsesTable.checkpointJson,
    metadata: aiCodingBridgeResponsesTable.metadataJson,
    createdAt: aiCodingBridgeResponsesTable.createdAt,
  }).from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.commandId, command.id))
    .orderBy(asc(aiCodingBridgeResponsesTable.createdAt)).limit(100);
  return {
    commandId: command.id,
    status: command.status,
    commandMetadata: command.metadataJson,
    responses,
  };
}


/** Read-only AI Task ChatGPT wake timeline, scoped to the exact DEV correlation. */
export async function getAiTaskChatGptBridgeTimeline(commandId: string, correlationId: string) {
  await ensureCodingControlBridgeTables();
  const [command] = await db.select().from(aiCodingBridgeCommandsTable).where(and(
    eq(aiCodingBridgeCommandsTable.id, commandId),
    eq(aiCodingBridgeCommandsTable.source, "ai-core"),
    eq(aiCodingBridgeCommandsTable.commandType, "EXTERNAL_AGENT_WORK"),
    sql`${aiCodingBridgeCommandsTable.metadataJson} ->> 'correlationId' = ${correlationId}::text`,
    sql`${aiCodingBridgeCommandsTable.metadataJson} ->> 'capability' = 'chatgpt:wake'`,
    sql`COALESCE((${aiCodingBridgeCommandsTable.metadataJson} ->> 'devOnly')::boolean, false) = true`,
  )).limit(1);
  if (!command) return null;
  const responses = await db.select({
    id: aiCodingBridgeResponsesTable.id,
    kind: aiCodingBridgeResponsesTable.kind,
    message: aiCodingBridgeResponsesTable.message,
    checkpoint: aiCodingBridgeResponsesTable.checkpointJson,
    metadata: aiCodingBridgeResponsesTable.metadataJson,
    createdAt: aiCodingBridgeResponsesTable.createdAt,
  }).from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.commandId, command.id))
    .orderBy(
      asc(aiCodingBridgeResponsesTable.createdAt),
      // Same-transaction checkpoint and terminal failure share the database NOW().
      // The checkpoint must precede the FAILED response in AI Task's reducer.
      sql`CASE WHEN ${aiCodingBridgeResponsesTable.kind} = 'CHECKPOINT' THEN 0
               WHEN ${aiCodingBridgeResponsesTable.kind} IN ('FAILED','BLOCKER','COMPLETED') THEN 2
               ELSE 1 END`,
      asc(aiCodingBridgeResponsesTable.id),
    ).limit(100);
  return {
    commandId: command.id,
    status: command.status,
    commandMetadata: command.metadataJson,
    responses,
  };
}
)
          )
        )
        AND command_type <> 'DEV_CONTINUITY_WATCH'
        -- A direct UUID target, SSE or expired claim cannot bypass
        -- the dedicated GPT02 recovery fencing issuer/worker protocol.
        AND ${genericClaimNotGpt02RecoverySql()}
        AND ${genericClaimNotIssue238QaSql()}
        AND ${genericClaimNotReservedCandidateSql()}
        AND CASE WHEN command_type = 'EXTERNAL_AGENT_WORK'
          AND metadata_json ->> 'capability' = 'chatgpt:wake'
          AND metadata_json ? 'devContinuity'
          THEN COALESCE(
            (metadata_json #>> '{devContinuity,expiresAt}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$'
            AND (metadata_json #>> '{devContinuity,expiresAt}') >
              to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), false)
          ELSE true END
        AND (
          status = 'RECEIVED'
          OR (
            status = 'PROCESSING'
            AND COALESCE(
              NULLIF(metadata_json ->> 'claimLeaseExpiresAt', '')::timestamptz,
              to_timestamp(0)
            ) <= NOW()
          )
        )
      ORDER BY received_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE ai_platform.ai_coding_bridge_commands AS command
    SET status = 'PROCESSING',
        processed_at = COALESCE(command.processed_at, NOW()),
        metadata_json = command.metadata_json || jsonb_build_object(
          'claimToken', gen_random_uuid()::text,
          'claimLeaseExpiresAt', (NOW() + (${leaseSeconds}::integer * INTERVAL '1 second'))::text,
          'claimedBy', candidate.assigned_client_id,
          'claimedAt', NOW()::text
        ),
        updated_at = NOW()
    FROM candidate
    WHERE command.id = candidate.id
    RETURNING
      command.id,
      command.task_id,
      command.external_command_id,
      command.command_type,
      command.source,
      command.instruction,
      command.authority_json,
      command.metadata_json,
      command.status,
      command.received_at
  `);

  const row = result.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;

  const metadata = isRecord(row["metadata_json"]) ? row["metadata_json"] : {};
  const claimToken =
    typeof metadata["claimToken"] === "string" ? metadata["claimToken"] : "";
  if (!claimToken) {
    throw new Error("Claimed bridge command did not contain a claim token");
  }

  return {
    commandId: String(row["id"]),
    taskId: row["task_id"] ? String(row["task_id"]) : null,
    externalCommandId: String(row["external_command_id"] ?? ""),
    commandType: String(row["command_type"] ?? "INSTRUCTION"),
    source: String(row["source"] ?? ""),
    instruction: String(row["instruction"] ?? ""),
    authority: isRecord(row["authority_json"]) ? row["authority_json"] : {},
    metadata,
    status: String(row["status"] ?? "PROCESSING"),
    receivedAt: row["received_at"] ?? null,
    claimToken,
    leaseSeconds,
  };
}

// Only a worker holding the active command claim may persist execution progress.
export async function recordClaimedCodingBridgeProgress(input: {
  clientId: string;
  commandId: string;
  claimToken: string;
  message: string;
}): Promise<string | null> {
  await ensureCodingControlBridgeTables();
  const result = await db.execute(sql`
    INSERT INTO ai_platform.ai_coding_bridge_responses
      (command_id, task_id, kind, message, checkpoint_json, metadata_json)
    SELECT c.id, c.task_id, 'PROGRESS', ${input.message}::text,
           '{}'::jsonb, jsonb_build_object('workerId', ${input.clientId}::text)
    FROM ai_platform.ai_coding_bridge_commands AS c
    WHERE c.id = ${input.commandId}::uuid
      AND c.status = 'PROCESSING'
      AND c.command_type <> 'DEV_CONTINUITY_WATCH'
      AND c.metadata_json ->> 'assignedClientId' = ${input.clientId}::text
      AND c.metadata_json ->> 'claimToken' = ${input.claimToken}::text
      AND (c.metadata_json ->> 'claimLeaseExpiresAt')::timestamptz > NOW()
      AND NOT EXISTS (
        SELECT 1 FROM ai_platform.ai_coding_bridge_responses AS r
        WHERE r.command_id = c.id AND r.kind = 'PROGRESS'
          AND r.message = ${input.message}::text
      )
    RETURNING id
  `);
  return (result.rows?.[0] as { id?: string } | undefined)?.id ?? null;
}

export async function renewCodingBridgeCommandClaim(input: {
  clientId: string;
  commandId: string;
  claimToken: string;
  leaseSeconds?: number;
}): Promise<boolean> {
  await ensureCodingControlBridgeTables();
  const leaseSeconds = boundedLeaseSeconds(
    input.leaseSeconds,
    DEFAULT_COMMAND_LEASE_SECONDS,
  );

  const result = await db.execute(sql`
    UPDATE ai_platform.ai_coding_bridge_commands
    SET metadata_json = metadata_json || jsonb_build_object(
          'claimLeaseExpiresAt', (NOW() + (${leaseSeconds}::integer * INTERVAL '1 second'))::text
        ),
        updated_at = NOW()
    WHERE id = ${input.commandId}::uuid
      AND status = 'PROCESSING'
      AND command_type <> 'DEV_CONTINUITY_WATCH'
      AND metadata_json ->> 'assignedClientId' = ${input.clientId}::text
      AND metadata_json ->> 'claimToken' = ${input.claimToken}::text
      AND (metadata_json ->> 'claimLeaseExpiresAt')::timestamptz > NOW()
    RETURNING id
  `);

  return Boolean(result.rows?.[0]);
}

/**
 * A worker process exit is not proof of a successful browser E2E test.
 * Only the narrow case where the worker itself explicitly reports the
 * browser/callback test could not run is downgraded, avoiding accidental
 * failure of unrelated external-agent jobs.
 */
export function hasUnverifiedExternalBrowserCompletion(input: {
  message: string;
  details?: Record<string, unknown>;
}): boolean {
  const details = input.details ?? {};
  const text = input.message;
  const terminalReply = isRecord(details["terminalReply"])
    ? String(details["terminalReply"]["text"] ?? "")
    : "";
  const combined = [text, terminalReply].join("\n");
  const mentionsBrowserTest = /(?:chatgpt|browser)/i.test(combined);
  const explicitlyUnable = /(?:unable to perform|cannot perform|could not perform|do not support direct interaction|tidak dapat menjalankan|tidak bisa menjalankan)/i.test(combined);
  const deliveryMissing =
    details["sourceReplyDeliveryState"] === "missing" ||
    /["']?sourceReplyDeliveryState["']?\s*:\s*["']missing["']/i.test(text);
  return mentionsBrowserTest && explicitlyUnable && deliveryMissing;
}

export type EvidenceStatusCode =
  | "JOB_COMPLETED" | "RESULT_VERIFIED" | "DELIVERY_SUBMITTED"
  | "DELIVERY_CONFIRMED" | "CALLBACK_RECEIVED" | "E2E_VERIFIED"
  | "FAILED" | "UNKNOWN_UNVERIFIED";

/** A worker's own narrative is never a destination receipt. */
export function classifyBridgeCompletion(input: {
  status: "COMPLETED" | "FAILED";
  details?: Record<string, unknown>;
}): { statusCode: EvidenceStatusCode; deliveryCode: EvidenceStatusCode; e2eCode: EvidenceStatusCode } {
  if (input.status === "FAILED") {
    return { statusCode: "FAILED", deliveryCode: "UNKNOWN_UNVERIFIED", e2eCode: "UNKNOWN_UNVERIFIED" };
  }
  const details = input.details ?? {};
  // A direct, bounded read-only check can prove the result, but not callback delivery.
  const verifiedHostingerSsh = details["sshVerified"] === true &&
    details["mode"] === "ssh-readonly-hostinger" && details["exitCode"] === 0;
  // A bounded Windows hostname proof is local execution evidence only.
  // Callback delivery and chat reception still need independent ACKs.
  const verifiedPcHostname =
    details["mode"] === "model-free-hostname" &&
    details["runtime"] === "openclaw-pc" &&
    details["workerId"] === "openclaw-pc-worker" &&
    details["hostname"] === "Travelintrips" &&
    details["verified"] === true &&
    details["modelInvoked"] === false &&
    details["exitCode"] === 0;
  const verifiedResult = verifiedHostingerSsh || verifiedPcHostname;
  // The PC browser worker supplies a bounded proof of the ChatGPT reply,
  // not just a narrative or successful process exit. Keep unrelated jobs unverified.
  const verifiedBrowserReply =
    details["chatgptSubmitted"] === true &&
    details["verifiedAssistantReply"] === true &&
    details["exitCode"] === 0 &&
    typeof details["eventId"] === "string" &&
    /^[a-zA-Z0-9:_-]{8,160}$/.test(details["eventId"]) &&
    typeof details["conversationId"] === "string" &&
    /^[a-zA-Z0-9-]{30,64}$/.test(details["conversationId"]) &&
    typeof details["evidenceFingerprint"] === "string" &&
    /^[a-f0-9]{64}$/.test(details["evidenceFingerprint"]) &&
    typeof details["verifiedAt"] === "string" &&
    !Number.isNaN(Date.parse(details["verifiedAt"]));
  return {
    statusCode: verifiedResult ? "RESULT_VERIFIED" : "JOB_COMPLETED",
    deliveryCode: verifiedBrowserReply ? "DELIVERY_CONFIRMED" : "UNKNOWN_UNVERIFIED",
    e2eCode: verifiedBrowserReply ? "E2E_VERIFIED" : "UNKNOWN_UNVERIFIED",
  };
}

export async function completeCodingBridgeCommand(input: {
  clientId: string;
  commandId: string;
  claimToken: string;
  status: "COMPLETED" | "FAILED";
  message: string;
  details?: Record<string, unknown>;
  requestHost?: string;
}) {
  await ensureCodingControlBridgeTables();
  const details = input.details ?? {};
  const sopCheckpointIntent = input.status === "FAILED" ? parseDevSopCheckpointIntent(input.message) : null;
  // Prevent a successful process exit from masquerading as a passed E2E.
  const verifiedStatus = input.status === "COMPLETED" &&
    hasUnverifiedExternalBrowserCompletion({ message: input.message, details })
    ? "FAILED"
    : input.status;
  const evidence = classifyBridgeCompletion({ status: verifiedStatus, details });
  const encoded = JSON.stringify(details);
  if (encoded.length > 64_000) {
    throw new Error("Bridge command result details exceed 64000 bytes");
  }
  const wakeConfig = (input.clientId === DEV_WAKE_DELL_WORKER || input.clientId === DEV_WAKE_DEFAULT_WORKER || input.clientId === DEV_WAKE_PCHP_WORKER || input.clientId === DEV_WAKE_PC2_WORKER || input.clientId === DEV_WAKE_VMSC_WORKER)
    ? await loadDevWakeRuntimeConfig(input.requestHost).catch(() => null) : null;

  // Command terminal status and durable response must commit together.
  // If insert fails, the PROCESSING claim remains retryable after rollback.
  const persisted = await db.transaction(async (tx) => {
  const result = await tx.execute(sql`
    UPDATE ai_platform.ai_coding_bridge_commands
    SET status = ${verifiedStatus},
        processed_at = NOW(),
        metadata_json = (
          metadata_json - 'claimToken' - 'claimLeaseExpiresAt'
        ) || jsonb_build_object(
          'completedBy', ${input.clientId}::text,
          'completedAt', NOW()::text,
          'statusCode', ${evidence.statusCode}::text,
          'deliveryCode', ${evidence.deliveryCode}::text,
          'e2eCode', ${evidence.e2eCode}::text
        ),
        updated_at = NOW()
    WHERE id = ${input.commandId}::uuid
      AND status = 'PROCESSING'
      AND command_type <> 'DEV_CONTINUITY_WATCH'
      AND metadata_json ->> 'assignedClientId' = ${input.clientId}::text
      AND metadata_json ->> 'claimToken' = ${input.claimToken}::text
      AND (metadata_json ->> 'claimLeaseExpiresAt')::timestamptz > NOW()
    RETURNING id, task_id, source, command_type, metadata_json, received_at
  `);
    const row = result.rows?.[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    // The terminal UPDATE holds the claim row lock. Reject a forged or downgraded
    // browser receipt inside this transaction, before either completion can commit.
    let verifiedCheckpointWake = false;
    if (input.status === "COMPLETED" || sopCheckpointIntent !== null) {
      const metadata = row["metadata_json"];
      const wakeBinding = isRecord(metadata) ? readDevWakeBinding(metadata["wakeBinding"]) : null;
      const mustVerifyWake = input.clientId === DEV_WAKE_DELL_WORKER || wakeBinding !== null;
      if (sopCheckpointIntent && !mustVerifyWake) throw new Error("DEV_SOP_CHECKPOINT_WORKER_BINDING_REQUIRED");
      if (mustVerifyWake) {
        const targetId = isRecord(metadata) ? metadata["targetConversationId"] : null;
        const owner = isRecord(metadata) ? metadata["conversationId"] : null;
        const target = wakeConfig && typeof targetId === "string" && typeof owner === "string"
          ? resolveConfiguredDevWakeTarget(wakeConfig, {
              ownerChannel: owner,
              targetConversationId: targetId,
              ...(wakeBinding ? { bindingFingerprint: wakeBinding.bindingFingerprint } : {}),
            })
          : null;
        if (row["source"] !== "ai-core" || row["command_type"] !== "EXTERNAL_AGENT_WORK" ||
            !target || !commandMatchesDevWakeTarget(metadata, target)) {
          throw new Error("DEV_CHATGPT_WAKE_CALLBACK_BINDING_INVALID");
        }
        const receivedAt = row["received_at"] instanceof Date ? row["received_at"].toISOString() : String(row["received_at"] ?? "");
        const publicKeyDerBase64 = devAssistantPublicKeyForWorker(input.clientId) ||
          (input.clientId === DEV_WAKE_DELL_WORKER ? wakeConfig?.attestationPublicKeyDerB64 : undefined);
        const receipt = verifyDevWakeCommandReceipt({ metadata, details, notBefore: receivedAt,
          receivedAt: new Date().toISOString(), publicKeyDerBase64 });
        if (!receipt.verified) throw new Error("DEV_CHATGPT_WAKE_CALLBACK_ATTESTATION_INVALID");
        verifiedCheckpointWake = true;
      }
    }
    const taskId=row["task_id"] ? String(row["task_id"]) : null;
    let verifiedCheckpointResponse: typeof aiCodingBridgeResponsesTable.$inferSelect | null = null;
    if (sopCheckpointIntent) {
      const commandMeta = isRecord(row["metadata_json"]) ? row["metadata_json"] as Record<string, unknown> : {};
      if (row["source"] !== "ai-core" || row["command_type"] !== "EXTERNAL_AGENT_WORK" ||
          commandMeta["devOnly"] !== true || commandMeta["capability"] !== "chatgpt:wake" ||
          typeof commandMeta["correlationId"] !== "string") {
        throw new Error("DEV_SOP_CHECKPOINT_SOURCE_NOT_AUTHORIZED");
      }
      // Only an authenticated, attested PAUSED SOP callback can issue a
      // signed GPT02 PARTIAL. An ordinary FAILED command is never enough.
      const partialClaimed = sopCheckpointIntent["action"] !== undefined ||
        sopCheckpointIntent["reportStatus"] !== undefined ||
        sopCheckpointIntent["checkpointRevision"] !== undefined;
      let partialCheckpoint: Record<string, unknown> | null = null;
      if (partialClaimed) {
        const wakeBinding = readDevWakeBinding(commandMeta["wakeBinding"]);
        if (!gpt02PartialFeatureAllowed() || !verifiedCheckpointWake ||
            input.clientId !== DEV_WAKE_DELL_WORKER || !wakeBinding ||
            typeof commandMeta["conversationId"] !== "string" ||
            typeof commandMeta["targetConversationId"] !== "string" ||
            commandMeta["assignedClientId"] !== input.clientId) {
          throw new Error("GPT02_PARTIAL_SOP_ISSUER_SCOPE_DENIED");
        }
        partialCheckpoint = buildGpt02PartialFromVerifiedSop(sopCheckpointIntent, {
          ownerChannel:commandMeta["conversationId"],
          targetConversationId:commandMeta["targetConversationId"],
          workerId:input.clientId,
          bindingFingerprint:wakeBinding.bindingFingerprint,
        });
        if (!partialCheckpoint) throw new Error("GPT02_PARTIAL_SOP_INTENT_INVALID");
      }
      const assistantAttestation = isRecord(details["attestation"]) ? details["attestation"] : {};
      const checkpointReceipt = issueVerifiedDevSopCheckpoint({
        message: input.message, intent: sopCheckpointIntent, verifiedAssistantReceipt: verifiedCheckpointWake,
        assistantResponseHash: assistantAttestation["assistantResponseHash"],
        commandId: input.commandId, correlationId: commandMeta["correlationId"],
        privateKeyPkcs8DerBase64: process.env["AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64"],
      });
      // One parent command update, checkpoint insert, and terminal insert share this transaction.
      // A concurrent duplicate callback cannot claim the same PROCESSING command twice.
      const [checkpointInserted] = await tx.insert(aiCodingBridgeResponsesTable).values({
        commandId: input.commandId, taskId, kind: "CHECKPOINT", message: "Verified DEV SOP checkpoint",
        checkpointJson: partialCheckpoint ?? {
          jobId: checkpointReceipt.jobId, checkpointId: checkpointReceipt.checkpointId,
          nextStepId: checkpointReceipt.nextStepId, sopVersion: checkpointReceipt.sopVersion,
        },
        metadataJson: {
          verified: true, checkpointVerified: true, verifiedAssistantReply: true,
          jobId: checkpointReceipt.jobId, sopVersion: checkpointReceipt.sopVersion,
          attestation: { algorithm: "Ed25519", signature: checkpointReceipt.signature },
          checkpointReceipt,
        },
      }).returning();
      if (!checkpointInserted) throw new Error("Failed to persist verified checkpoint");
      verifiedCheckpointResponse = checkpointInserted;
    }
    const [response]=await tx.insert(aiCodingBridgeResponsesTable).values({
      commandId:input.commandId,taskId,kind:verifiedStatus,message:input.message,
      checkpointJson:{status:verifiedStatus,statusCode:evidence.statusCode,deliveryCode:evidence.deliveryCode,e2eCode:evidence.e2eCode,clientId:input.clientId},
      metadataJson:{...details,...evidence},
    }).returning();
    if(!response)throw new Error("Failed to persist terminal bridge response");

    const commandMetadata = isRecord(row["metadata_json"]) ? row["metadata_json"] : {};
    const executionJobId = typeof commandMetadata["executionJobId"] === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(commandMetadata["executionJobId"])
      ? commandMetadata["executionJobId"] : null;
    if (executionJobId) {
      const executionStatus = verifiedStatus === "FAILED" ? "failed" : "verifying";
      const executionProgress = verifiedStatus === "FAILED" ? 100 : 90;
      const executionAttested = verifiedStatus === "COMPLETED" && verifiedCheckpointWake &&
        evidence.e2eCode === "E2E_VERIFIED";
      await tx.execute(sql`
        UPDATE public.ai_execution_jobs
        SET command_id = ${input.commandId}::uuid,
            assigned_client_id = ${input.clientId},
            worker_id = ${input.clientId},
            worker_type = 'chatgpt_browser',
            status = ${executionStatus},
            progress = ${executionProgress},
            result_summary = CASE WHEN ${verifiedStatus} = 'COMPLETED' THEN ${input.message} ELSE result_summary END,
            error_message = CASE WHEN ${verifiedStatus} = 'FAILED' THEN ${input.message} ELSE NULL END,
            callback_verified = TRUE,
            attestation_verified = CASE WHEN ${executionAttested} THEN TRUE ELSE attestation_verified END,
            completed_at = CASE WHEN ${verifiedStatus} = 'FAILED' THEN COALESCE(completed_at,NOW()) ELSE completed_at END,
            metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
              'statusCode',${evidence.statusCode}::text,
              'deliveryCode',${evidence.deliveryCode}::text,
              'e2eCode',${evidence.e2eCode}::text,
              'callbackAt',NOW()::text
            ),
            updated_at = NOW()
        WHERE id = ${executionJobId}::uuid
          AND (command_id IS NULL OR command_id = ${input.commandId}::uuid)
          AND status <> 'cancelled'
      `);
    }
    return {response,taskId,command:row,verifiedCheckpointResponse};
  });
  if(!persisted)return null;
  // This checkpoint was issued by the trusted server inside the same committed
  // worker callback. Emit only its passive lifecycle event, and only when the
  // DEV feature flag is on. Do not send another WhatsApp, Inbox or worker command.
  const checkpointEvent = signedPersistedCheckpointEvent({
    enabled: lifecycleEventBridgeEnabled(process.env["AI_CORE_JOB_LIFECYCLE_EVENT_BRIDGE_ENABLED"]),
    checkpoint: persisted.verifiedCheckpointResponse,
  });
  if (checkpointEvent) publishSafe(checkpointEvent);
  const continuityResult = devContinuityResultFromCommittedCommand({
    id: persisted.command["id"], source: persisted.command["source"],
    commandType: persisted.command["command_type"], metadata: persisted.command["metadata_json"],
    authenticatedWorkerId: input.clientId, status: verifiedStatus, details,
  });
  if (continuityResult) await emitDevContinuityWakeResult(continuityResult);
  const response=await publishPersistedCodingBridgeResponse(persisted.response,{
    commandId:input.commandId,taskId:persisted.taskId,kind:verifiedStatus,message:input.message,
    checkpoint:{status:verifiedStatus,statusCode:evidence.statusCode,deliveryCode:evidence.deliveryCode,e2eCode:evidence.e2eCode,clientId:input.clientId},
    metadata:{...details,...evidence},
  });

  return { commandId: input.commandId, status: verifiedStatus, ...evidence, response };
}

export async function getExternalAgentDiagnostic(input: {
  commandId?: string | null;
  clientIdContains?: string | null;
} = {}) {
  await ensureCodingControlBridgeTables();

  const commandId = input.commandId?.trim() || null;
  const clientIdContains = (input.clientIdContains?.trim() || "openclaw").toLowerCase();

  const result = commandId
    ? await db.execute(sql`
        SELECT
          command.id,
          command.external_command_id,
          command.status,
          command.metadata_json,
          command.updated_at,
          response.id AS response_id,
          response.kind AS response_kind,
          response.message AS response_message,
          response.checkpoint_json AS response_checkpoint_json,
          response.metadata_json AS response_metadata_json,
          response.created_at AS response_created_at
        FROM ai_platform.ai_coding_bridge_commands AS command
        LEFT JOIN LATERAL (
          SELECT *
          FROM ai_platform.ai_coding_bridge_responses AS response
          WHERE response.command_id = command.id
          ORDER BY response.created_at DESC
          LIMIT 1
        ) AS response ON TRUE
        WHERE command.id = ${commandId}::uuid
        LIMIT 1
      `)
    : await db.execute(sql`
        SELECT
          command.id,
          command.external_command_id,
          command.status,
          command.metadata_json,
          command.updated_at,
          response.id AS response_id,
          response.kind AS response_kind,
          response.message AS response_message,
          response.checkpoint_json AS response_checkpoint_json,
          response.metadata_json AS response_metadata_json,
          response.created_at AS response_created_at
        FROM ai_platform.ai_coding_bridge_commands AS command
        LEFT JOIN LATERAL (
          SELECT *
          FROM ai_platform.ai_coding_bridge_responses AS response
          WHERE response.command_id = command.id
          ORDER BY response.created_at DESC
          LIMIT 1
        ) AS response ON TRUE
        WHERE command.status = 'FAILED'
          AND LOWER(COALESCE(command.metadata_json ->> 'assignedClientId', ''))
              LIKE '%' || ${clientIdContains}::text || '%'
        ORDER BY command.updated_at DESC
        LIMIT 1
      `);

  const row = result.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;

  return {
    commandId: String(row["id"]),
    externalCommandId: String(row["external_command_id"] ?? ""),
    status: String(row["status"] ?? ""),
    assignedClientId:
      isRecord(row["metadata_json"]) &&
      typeof row["metadata_json"]["assignedClientId"] === "string"
        ? row["metadata_json"]["assignedClientId"]
        : null,
    updatedAt: row["updated_at"] ?? null,
    latestResponse: row["response_id"]
      ? {
          id: String(row["response_id"]),
          kind: String(row["response_kind"] ?? ""),
          message: String(row["response_message"] ?? ""),
          checkpoint: isRecord(row["response_checkpoint_json"])
            ? row["response_checkpoint_json"]
            : {},
          metadata: isRecord(row["response_metadata_json"])
            ? row["response_metadata_json"]
            : {},
          createdAt: row["response_created_at"] ?? null,
        }
      : null,
  };
}

/** Nonterminal callbacks remain visible while awaiting a worker or verified reply. */
export function classifyCallbackProcessingState(input: {
  status: string;
  metadata?: Record<string, unknown> | null;
}): "QUEUED" | "PROCESSING" | "COMPLETED" | "FAILED" {
  if (input.status === "COMPLETED") return "COMPLETED";
  if (input.status === "FAILED" || input.status === "CANCELLED") return "FAILED";
  if (input.status === "PROCESSING" || input.status === "RUNNING") return "PROCESSING";
  return "QUEUED";
}

export async function getCodingBridgeCommandExecutionState(commandId: string) {
  await ensureCodingControlBridgeTables();
  const [command] = await db
    .select()
    .from(aiCodingBridgeCommandsTable)
    .where(eq(aiCodingBridgeCommandsTable.id, commandId))
    .limit(1);
  if (!command) return null;

  const [latestResponse] = await db
    .select()
    .from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.commandId, commandId))
    .orderBy(desc(aiCodingBridgeResponsesTable.createdAt))
    .limit(1);

  return {
    command,
    latestResponse: latestResponse ?? null,
    // Derived only from durable command state, never assumed from a green CI.
    callbackProcessingState: classifyCallbackProcessingState({ status: command.status }),
  };
}

export async function renewCodingBridgePresence(input: {
  clientId: string;
  source?: string;
  leaseSeconds?: number;
  maxLeaseSeconds?: number;
  metadata?: Record<string, unknown>;
}) {
  await ensureCodingControlBridgeTables();
  const seconds = boundedLeaseSeconds(
    input.leaseSeconds,
    DEFAULT_LEASE_SECONDS,
    input.maxLeaseSeconds ?? MAX_LEASE_SECONDS,
  );
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + seconds * 1000);
  const leaseToken = randomUUID();
  const insertValues = {
    clientId: input.clientId,
    source: input.source ?? "chatgpt",
    leaseToken,
    leaseExpiresAt,
    lastSeenAt: now,
    metadataJson: input.metadata ?? {},
  };
  const updateValues = {
    source: input.source ?? "chatgpt",
    leaseToken,
    leaseExpiresAt,
    lastSeenAt: now,
    metadataJson: input.metadata ?? {},
    updatedAt: now,
  };
  const [row] = await db
    .insert(aiCodingBridgePresenceTable)
    .values(insertValues)
    .onConflictDoUpdate({
      target: aiCodingBridgePresenceTable.clientId,
      set: updateValues,
    })
    .returning();
  if (!row) throw new Error("Failed to renew bridge presence");
  return row;
}

export async function getCodingBridgeAvailability(clientId: string) {
  await ensureCodingControlBridgeTables();
  const [row] = await db
    .select()
    .from(aiCodingBridgePresenceTable)
    .where(eq(aiCodingBridgePresenceTable.clientId, clientId))
    .limit(1);
  if (!row) {
    return {
      clientId,
      state: "UNAVAILABLE" as const,
      leaseExpiresAt: null,
      lastSeenAt: null,
    };
  }
  return {
    clientId,
    state:
      row.leaseExpiresAt.getTime() > Date.now()
        ? ("ACTIVE" as const)
        : ("UNAVAILABLE" as const),
    leaseExpiresAt: row.leaseExpiresAt,
    lastSeenAt: row.lastSeenAt,
  };
}

/** Read-only correlated timeline; never exposes other bridge sources or tenants. */
export async function getAiTaskBridgeTimeline(externalCommandId: string) {
  await ensureCodingControlBridgeTables();
  const [command] = await db.select().from(aiCodingBridgeCommandsTable).where(
    and(eq(aiCodingBridgeCommandsTable.source, "ai-task-hub"), eq(aiCodingBridgeCommandsTable.externalCommandId, externalCommandId))
  ).limit(1);
  if (!command) return null;
  const responses = await db.select({
    id: aiCodingBridgeResponsesTable.id,
    kind: aiCodingBridgeResponsesTable.kind,
    message: aiCodingBridgeResponsesTable.message,
    checkpoint: aiCodingBridgeResponsesTable.checkpointJson,
    metadata: aiCodingBridgeResponsesTable.metadataJson,
    createdAt: aiCodingBridgeResponsesTable.createdAt,
  }).from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.commandId, command.id))
    .orderBy(asc(aiCodingBridgeResponsesTable.createdAt)).limit(100);
  return {
    commandId: command.id,
    status: command.status,
    commandMetadata: command.metadataJson,
    responses,
  };
}


/** Read-only AI Task ChatGPT wake timeline, scoped to the exact DEV correlation. */
export async function getAiTaskChatGptBridgeTimeline(commandId: string, correlationId: string) {
  await ensureCodingControlBridgeTables();
  const [command] = await db.select().from(aiCodingBridgeCommandsTable).where(and(
    eq(aiCodingBridgeCommandsTable.id, commandId),
    eq(aiCodingBridgeCommandsTable.source, "ai-core"),
    eq(aiCodingBridgeCommandsTable.commandType, "EXTERNAL_AGENT_WORK"),
    sql`${aiCodingBridgeCommandsTable.metadataJson} ->> 'correlationId' = ${correlationId}::text`,
    sql`${aiCodingBridgeCommandsTable.metadataJson} ->> 'capability' = 'chatgpt:wake'`,
    sql`COALESCE((${aiCodingBridgeCommandsTable.metadataJson} ->> 'devOnly')::boolean, false) = true`,
  )).limit(1);
  if (!command) return null;
  const responses = await db.select({
    id: aiCodingBridgeResponsesTable.id,
    kind: aiCodingBridgeResponsesTable.kind,
    message: aiCodingBridgeResponsesTable.message,
    checkpoint: aiCodingBridgeResponsesTable.checkpointJson,
    metadata: aiCodingBridgeResponsesTable.metadataJson,
    createdAt: aiCodingBridgeResponsesTable.createdAt,
  }).from(aiCodingBridgeResponsesTable)
    .where(eq(aiCodingBridgeResponsesTable.commandId, command.id))
    .orderBy(
      asc(aiCodingBridgeResponsesTable.createdAt),
      // Same-transaction checkpoint and terminal failure share the database NOW().
      // The checkpoint must precede the FAILED response in AI Task's reducer.
      sql`CASE WHEN ${aiCodingBridgeResponsesTable.kind} = 'CHECKPOINT' THEN 0
               WHEN ${aiCodingBridgeResponsesTable.kind} IN ('FAILED','BLOCKER','COMPLETED') THEN 2
               ELSE 1 END`,
      asc(aiCodingBridgeResponsesTable.id),
    ).limit(100);
  return {
    commandId: command.id,
    status: command.status,
    commandMetadata: command.metadataJson,
    responses,
  };
}
