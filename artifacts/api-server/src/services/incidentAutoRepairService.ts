import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { aiCodingRunsTable, aiCodingTasksTable, aiIncidentsTable, db } from "@workspace/db";
import { startCodingOrchestration } from "./codingOrchestratorService.js";
import { publishSafe } from "./aiEventBusService.js";
import { logger } from "../lib/logger.js";
import { codingTaskPresentationStatus } from "./codingTaskPresentationService.js";

export type IncidentSource = "github" | "supabase" | "hostinger" | "system";
export type IncidentRisk = "SAFE" | "GUARDED" | "OWNER_APPROVAL";

const MAX_AUTOMATIC_INCIDENT_REPAIR_FAILURES = 3;

export interface IncidentInput {
  source: IncidentSource;
  kind: string;
  title: string;
  summary: string;
  severity?: "info" | "warning" | "critical";
  riskClass?: IncidentRisk;
  repository?: string | null;
  branch?: string | null;
  headSha?: string | null;
  environment?: string;
  fingerprint?: string;
  metadata?: Record<string, unknown>;
}

function stableFingerprint(input: IncidentInput): string {
  if (input.fingerprint?.trim()) return input.fingerprint.trim();
  return createHash("sha256").update([
    input.source,
    input.kind,
    input.repository ?? "",
    input.branch ?? "",
    input.headSha ?? "",
    input.environment ?? "production",
    input.title,
  ].join("|")).digest("hex");
}

export function classifyIncidentRisk(source: IncidentSource, kind: string): IncidentRisk {
  const normalized = kind.toLowerCase();
  if (source === "supabase" && /(ddl|schema|migration|constraint|rls|data|trigger|function)/.test(normalized)) {
    return "OWNER_APPROVAL";
  }
  if (source === "system" && /(stale|timeout|retryable)/.test(normalized)) return "SAFE";
  return "GUARDED";
}

const RISK_RANK: Record<IncidentRisk, number> = {
  SAFE: 0,
  GUARDED: 1,
  OWNER_APPROVAL: 2,
};

export function resolveIncidentRisk(
  source: IncidentSource,
  kind: string,
  requested?: IncidentRisk,
): IncidentRisk {
  const classified = classifyIncidentRisk(source, kind);
  if (!requested) return classified;
  return RISK_RANK[requested] > RISK_RANK[classified] ? requested : classified;
}

export async function upsertIncident(input: IncidentInput) {
  const fingerprint = stableFingerprint(input);
  const riskClass = resolveIncidentRisk(input.source, input.kind, input.riskClass);
  const now = new Date();
  const [existing] = await db.select().from(aiIncidentsTable)
    .where(eq(aiIncidentsTable.fingerprint, fingerprint)).limit(1);

  if (existing) {
    const escalated = RISK_RANK[riskClass] > RISK_RANK[existing.riskClass as IncidentRisk];
    const nextStatus = riskClass === "OWNER_APPROVAL"
      ? "BLOCKED"
      : existing.status === "RESOLVED"
        ? "OPEN"
        : existing.status;

    const [updated] = await db.update(aiIncidentsTable).set({
      lastSeenAt: now,
      severity: input.severity ?? existing.severity,
      summary: input.summary,
      metadataJson: { ...(existing.metadataJson as Record<string, unknown> ?? {}), ...(input.metadata ?? {}) },
      ...(escalated ? { riskClass } : {}),
      ...(nextStatus !== existing.status ? { status: nextStatus } : {}),
      ...(existing.status === "RESOLVED" && nextStatus === "OPEN" ? { resolvedAt: null } : {}),
    }).where(eq(aiIncidentsTable.id, existing.id)).returning();
    return updated ?? existing;
  }

  const [row] = await db.insert(aiIncidentsTable).values({
    fingerprint,
    source: input.source,
    kind: input.kind,
    title: input.title,
    summary: input.summary,
    severity: input.severity ?? "warning",
    riskClass,
    repository: input.repository ?? null,
    branch: input.branch ?? null,
    headSha: input.headSha ?? null,
    environment: input.environment ?? "production",
    metadataJson: input.metadata ?? {},
    status: riskClass === "OWNER_APPROVAL" ? "BLOCKED" : "OPEN",
  }).returning();
  if (!row) throw new Error("Failed to persist incident");
  publishSafe({eventType:"incident.created",sourceModule:"incident-auto-repair",sourceId:row.id,payload:{source:row.source,kind:row.kind,riskClass:row.riskClass}});
  return row;
}

export function incidentRepairFailureDisposition(previousFailures: number) {
  const failures = Math.max(0, Number.isFinite(previousFailures) ? Math.trunc(previousFailures) : 0) + 1;
  return {
    failures,
    retryable: failures < MAX_AUTOMATIC_INCIDENT_REPAIR_FAILURES,
    incidentStatus: failures < MAX_AUTOMATIC_INCIDENT_REPAIR_FAILURES ? "OPEN" as const : "BLOCKED" as const,
  };
}

function repairInstruction(incident: typeof aiIncidentsTable.$inferSelect): string {
  return [
    "INCIDENT AUTO-REPAIR",
    "Source: " + incident.source,
    "Kind: " + incident.kind,
    "Environment: " + incident.environment,
    "Summary: " + incident.summary,
    "",
    "Rules:",
    "- Analyze the failure and prepare the smallest safe fix.",
    "- Preserve existing approval, sandbox, CI, commit and merge gates.",
    "- Never expose secrets.",
    "- Never force push or bypass branch protection.",
    "- Never execute destructive database DDL/DML automatically.",
    "- If a database/schema change is required, prepare it for explicit owner approval.",
  ].join("\n");
}

export async function processOpenIncidents(limit = 5) {
  const rows = await db.select().from(aiIncidentsTable)
    .where(and(
      inArray(aiIncidentsTable.status, ["OPEN", "TRIAGED"]),
      inArray(aiIncidentsTable.riskClass, ["SAFE", "GUARDED"]),
    ))
    .orderBy(asc(aiIncidentsTable.firstSeenAt))
    .limit(Math.max(1, Math.min(20, limit)));

  let queued = 0;
  for (const incident of rows) {
    let dispatchedRepairTaskId: string | null = null;
    let dispatchedRepairRunId: string | null = null;
    if (!incident.repository) {
      await db.update(aiIncidentsTable).set({
        status: "BLOCKED",
        lastError: "Automatic code repair requires a repository binding.",
      }).where(eq(aiIncidentsTable.id, incident.id));
      continue;
    }

    try {
      const result = await db.transaction(async tx => {
        const [locked] = await tx.select().from(aiIncidentsTable)
          .where(eq(aiIncidentsTable.id, incident.id)).for("update");
        if (!locked || !["OPEN","TRIAGED"].includes(locked.status) || locked.repairTaskId) return null;

        const [task] = await tx.insert(aiCodingTasksTable).values({
          taskNumber: "INC-" + randomUUID().slice(0, 8).toUpperCase(),
          projectName: "[Incident] " + locked.title.slice(0, 120),
          repository: locked.repository!,
          branch: locked.branch ?? "main",
          instruction: repairInstruction(locked),
          priority: locked.severity === "critical" ? 100 : 80,
          status: "ANALYZING",
        }).returning();
        if (!task) throw new Error("Failed to create incident repair task");

        const [run] = await tx.insert(aiCodingRunsTable).values({
          taskId: task.id,
          agentName: "Incident Auto-Repair",
          status: "RUNNING",
          startedAt: new Date(),
        }).returning();
        if (!run) throw new Error("Failed to create incident repair run");

        await tx.update(aiIncidentsTable).set({
          status: "REPAIRING",
          repairTaskId: task.id,
          lastError: null,
        }).where(eq(aiIncidentsTable.id, locked.id));

        return { task, run };
      });

      if (!result) continue;
      dispatchedRepairTaskId = result.task.id;
      dispatchedRepairRunId = result.run.id;
      await startCodingOrchestration(result);
      queued += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const metadata = (incident.metadataJson as Record<string, unknown> | null) ?? {};
      const previousFailures = Number(metadata.autoRepairDispatchFailures ?? 0);
      const disposition = incidentRepairFailureDisposition(previousFailures);
      logger.warn(
        { err: error, incidentId: incident.id, failures: disposition.failures, retryable: disposition.retryable },
        "[incident] auto-repair dispatch failed",
      );
      if (dispatchedRepairRunId) {
        await db.update(aiCodingRunsTable).set({
          status: "FAILED",
          finishedAt: new Date(),
          errorMessage: ("Incident repair dispatch failed before orchestration started: " + message).slice(0, 2000),
        }).where(and(
          eq(aiCodingRunsTable.id, dispatchedRepairRunId),
          eq(aiCodingRunsTable.status, "RUNNING"),
        ));
      }
      if (dispatchedRepairTaskId) {
        await db.update(aiCodingTasksTable).set({
          status: "FAILED",
          resultSummary: ("Repair attempt could not be dispatched and will be retried automatically: " + message).slice(0, 500),
          updatedAt: new Date(),
        }).where(and(
          eq(aiCodingTasksTable.id, dispatchedRepairTaskId),
          eq(aiCodingTasksTable.status, "ANALYZING"),
        ));
      }

      await db.update(aiIncidentsTable).set({
        status: disposition.incidentStatus,
        repairTaskId: disposition.retryable ? null : dispatchedRepairTaskId ?? incident.repairTaskId,
        lastError: message.slice(0, 2000),
        metadataJson: {
          ...metadata,
          autoRepairDispatchFailures: disposition.failures,
          lastAutoRepairDispatchFailureAt: new Date().toISOString(),
        },
      }).where(eq(aiIncidentsTable.id, incident.id));
      publishSafe({
        eventType: disposition.retryable ? "incident.repair_retry_scheduled" : "incident.repair_blocked",
        sourceModule: "incident-auto-repair",
        sourceId: incident.id,
        payload: {
          source: incident.source,
          kind: incident.kind,
          riskClass: incident.riskClass,
          repairFailures: disposition.failures,
          retryable: disposition.retryable,
        },
      });
    }
  }
  return { scanned: rows.length, queued };
}

export async function syncIncidentRepairStatuses(limit = 50) {
  const incidents = await db.select().from(aiIncidentsTable)
    .where(inArray(aiIncidentsTable.status, ["REPAIRING", "VERIFYING"]))
    .orderBy(asc(aiIncidentsTable.firstSeenAt))
    .limit(Math.max(1, Math.min(200, limit)));

  let updated = 0;
  for (const incident of incidents) {
    if (!incident.repairTaskId) continue;
    const [task] = await db.select().from(aiCodingTasksTable)
      .where(eq(aiCodingTasksTable.id, incident.repairTaskId))
      .limit(1);
    if (!task) continue;

    const lifecycle = await db.execute(sql`
      SELECT
        a.status AS autonomous_status,
        EXISTS (
          SELECT 1
          FROM ai_platform.ai_coding_runs AS active_run
          WHERE active_run.task_id = ${task.id}::uuid
            AND active_run.status = 'RUNNING'
        ) AS has_active_run,
        EXISTS (
          SELECT 1
          FROM ai_platform.ai_coding_critical_approvals AS approval
          WHERE approval.task_id = ${task.id}::uuid
            AND approval.status IN ('PENDING', 'REQUESTED', 'AWAITING_APPROVAL')
        ) AS has_pending_critical_approval
      FROM ai_platform.ai_coding_tasks AS t
      LEFT JOIN ai_platform.ai_coding_autonomous_tasks AS a
        ON a.task_id = t.id
       AND a.enabled = TRUE
      WHERE t.id = ${task.id}::uuid
      LIMIT 1
    `);
    const row = lifecycle.rows?.[0] as {
      autonomous_status?: string | null;
      has_active_run?: boolean;
      has_pending_critical_approval?: boolean;
    } | undefined;
    const presentedStatus = codingTaskPresentationStatus({
      taskStatus: task.status,
      autonomousStatus: row?.autonomous_status ?? null,
      hasActiveRun: row?.has_active_run === true,
      hasPendingCriticalApproval: row?.has_pending_critical_approval === true,
    });

    if (presentedStatus === "FAILED") {
      const metadata = (incident.metadataJson as Record<string, unknown> | null) ?? {};
      const previousFailures = Number(metadata.autoRepairTaskFailures ?? 0);
      const disposition = incidentRepairFailureDisposition(previousFailures);

      await db.update(aiIncidentsTable).set({
        status: disposition.incidentStatus,
        repairTaskId: disposition.retryable ? null : incident.repairTaskId,
        lastError: disposition.retryable
          ? "Associated repair task failed; automatic recovery will create a fresh repair attempt."
          : "Associated repair task exhausted bounded automatic recovery and requires intervention.",
        metadataJson: {
          ...metadata,
          autoRepairTaskFailures: disposition.failures,
          lastAutoRepairTaskFailureAt: new Date().toISOString(),
          lastFailedRepairTaskId: incident.repairTaskId,
        },
      }).where(eq(aiIncidentsTable.id, incident.id));

      publishSafe({
        eventType: disposition.retryable ? "incident.repair_retry_scheduled" : "incident.repair_blocked",
        sourceModule: "incident-auto-repair",
        sourceId: incident.id,
        payload: {
          source: incident.source,
          kind: incident.kind,
          riskClass: incident.riskClass,
          repairFailures: disposition.failures,
          retryable: disposition.retryable,
          failedRepairTaskId: incident.repairTaskId,
        },
      });
      updated += 1;
      continue;
    }

    if (presentedStatus === "READY_REVIEW") {
      if (incident.status !== "BLOCKED") {
        await db.update(aiIncidentsTable).set({
          status: "BLOCKED",
          lastError: "Critical owner approval is required before the repair can continue.",
        }).where(eq(aiIncidentsTable.id, incident.id));
        updated += 1;
      }
      continue;
    }

    if (presentedStatus === "COMPLETED" && incident.status !== "VERIFYING") {
      await db.update(aiIncidentsTable).set({
        status: "VERIFYING",
        lastError: null,
      }).where(eq(aiIncidentsTable.id, incident.id));
      updated += 1;
    }
  }

  return { scanned: incidents.length, updated };
}

export interface SupersededIncidentResolutionInput {
  source: IncidentSource;
  kind: string;
  environment?: string;
  successfulHeadSha?: string | null;
  successfulRunId?: string | number | null;
  resolvedBefore?: Date;
}

export async function resolveSupersededIncidents(input: SupersededIncidentResolutionInput) {
  const environment = input.environment ?? "production";
  const resolvedAt = new Date();
  const resolvedBefore = input.resolvedBefore ?? resolvedAt;
  const completionSummary = [
    "Superseded by a later successful production verification.",
    input.successfulRunId ? "Successful verify run: " + String(input.successfulRunId) + "." : null,
    input.successfulHeadSha ? "Verified commit: " + input.successfulHeadSha + "." : null,
    "No further repair or human review is required.",
  ].filter(Boolean).join(" ");

  const result = await db.transaction(async tx => {
    const incidents = await tx.select().from(aiIncidentsTable)
      .where(and(
        eq(aiIncidentsTable.source, input.source),
        eq(aiIncidentsTable.kind, input.kind),
        eq(aiIncidentsTable.environment, environment),
        ne(aiIncidentsTable.status, "RESOLVED"),
        lte(aiIncidentsTable.lastSeenAt, resolvedBefore),
      ))
      .orderBy(asc(aiIncidentsTable.firstSeenAt))
      .for("update");

    let repairTasksCompleted = 0;
    let activeRepairTasksSkipped = 0;
    let resolvedIncidents = 0;

    for (const incident of incidents) {
      if (incident.repairTaskId) {
        const [activeRun] = await tx.select({ id: aiCodingRunsTable.id })
          .from(aiCodingRunsTable)
          .where(and(
            eq(aiCodingRunsTable.taskId, incident.repairTaskId),
            eq(aiCodingRunsTable.status, "RUNNING"),
          ))
          .limit(1);

        if (activeRun) {
          activeRepairTasksSkipped += 1;
          // Do not resolve the incident while its linked repair task is still
          // running. Leaving it open makes the next successful production
          // verification retry resolution after the repair run becomes idle.
          continue;
        } else {
          const [task] = await tx.select({
            id: aiCodingTasksTable.id,
            taskNumber: aiCodingTasksTable.taskNumber,
            status: aiCodingTasksTable.status,
          }).from(aiCodingTasksTable)
            .where(eq(aiCodingTasksTable.id, incident.repairTaskId))
            .limit(1);

          if (task?.taskNumber.startsWith("INC-")) {
            await tx.execute(sql`
              UPDATE ai_platform.ai_coding_tasks
              SET status = 'COMPLETED',
                  coding_status = 'COMPLETED',
                  result_summary = ${completionSummary},
                  updated_at = NOW()
              WHERE id = ${task.id}::uuid
                AND task_number LIKE 'INC-%'
                AND status <> 'COMPLETED'
            `);
            await tx.execute(sql`
              UPDATE ai_platform.ai_coding_autonomous_tasks
              SET enabled = FALSE,
                  status = 'COMPLETED',
                  last_action = 'SUPERSEDED_BY_SUCCESSFUL_PRODUCTION_VERIFY',
                  last_error = NULL,
                  completed_at = COALESCE(completed_at, NOW()),
                  updated_at = NOW()
              WHERE task_id = ${task.id}::uuid
                AND status <> 'DISABLED'
            `);
            await tx.execute(sql`
              DELETE FROM ai_platform.ai_coding_active_file_reservations
              WHERE task_id = ${task.id}::text
            `);
            if (task.status !== "COMPLETED") repairTasksCompleted += 1;
          }
        }
      }

      const metadata = incident.metadataJson as Record<string, unknown> | null;
      await tx.update(aiIncidentsTable).set({
        status: "RESOLVED",
        resolvedAt,
        lastError: null,
        metadataJson: {
          ...(metadata ?? {}),
          resolvedBy: "successful_production_verify",
          successfulVerifyRunId: input.successfulRunId ?? null,
          successfulVerifyHeadSha: input.successfulHeadSha ?? null,
        },
      }).where(eq(aiIncidentsTable.id, incident.id));
      resolvedIncidents += 1;
    }

    return {
      resolved: resolvedIncidents,
      repairTasksCompleted,
      activeRepairTasksSkipped,
    };
  });

  if (result.resolved > 0) {
    publishSafe({
      eventType: "incident.superseded",
      sourceModule: "incident-auto-repair",
      payload: {
        source: input.source,
        kind: input.kind,
        environment,
        successfulVerifyRunId: input.successfulRunId ?? null,
        successfulVerifyHeadSha: input.successfulHeadSha ?? null,
        ...result,
      },
    });
  }

  return result;
}

export async function listIncidents(limit = 100) {
  return db.select().from(aiIncidentsTable).orderBy(asc(aiIncidentsTable.firstSeenAt)).limit(Math.max(1, Math.min(200, limit)));
}
