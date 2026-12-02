/**
 * Worker Cluster Service — Phase 5.2 Distributed Worker Cluster
 *
 * registerNode()      — record a cluster node (returns node descriptor)
 * registerWorker()    — create/upsert a worker with cluster identity + lease
 * renewLease()        — extend lease TTL and increment lock_version
 * releaseLease()      — clear lease, mark worker offline
 * markStaleWorkers()  — find workers with expired leases → status "stale"
 * rebalanceJobs()     — return running jobs from stale workers to the queue
 * getClusterStatus()  — aggregate cluster health snapshot
 * getWorkerCapacity() — per-worker capacity breakdown
 */

import { eq, and, inArray, sql, ne, or } from "drizzle-orm";
import { randomUUID } from "crypto";
import { db, aiWorkersTable, aiJobsTable, aiAuditLogsTable, withTransientDatabaseRetry } from "@workspace/db";
import type { AiWorker } from "@workspace/db";
import { logAudit } from "./aiAuditService.js";
import { failRepositoryAnalyzerRun } from "./repositoryAnalyzerService.js";
import { recoverFailedCodingWorkstreamJob } from "./localCodingMultiWorkerExecutionService.js";
import {
  CODING_WORKSTREAM_AI_JOB_TYPE,
  recoverFailedCodingWorkstreamAiJob,
} from "./localCodingWorkstreamAiExecutionService.js";
import { logger } from "../lib/logger.js";

// ── Constants ─────────────────────────────────────────────────────────────────

export const DEFAULT_LEASE_TTL_MS  = 60_000;  // 60 s
export const STALE_HEARTBEAT_MS    = 90_000;  // 90 s without heartbeat → stale
export const MAX_ACTIVE_JOBS_PER_WORKER = 1;
const WORKER_CLAIM_PAYLOAD_KEY = "_claimedByWorkerId";

// ── Capability map ────────────────────────────────────────────────────────────

export const WORKER_TYPE_CAPABILITIES: Record<string, string[]> = {
  text_worker:   ["llm_inference", "creative_text", "qc_review", "creative_brief", "coding_repository_analyzer"],
  coding_worker: ["coding_ai_execution", "coding_workstream", "coding_multi_task_planner"],
  image_worker:  ["image_generation", "image_qc", "image_upscale", "universal_render"],
  "3d_worker":     ["3d_scene_build", "3d_render", "3d_turntable", "3d_export_glb", "3d_export_gltf", "3d_material_apply", "3d_camera_render"],
  export_worker: ["pdf_export", "pptx_export", "csv_export", "report_generation", "image_batch_export"],
  system_worker: ["analytics", "cleanup", "custom", "scoring", "notification"],
  // Sprint P2.1.1 — dedicated storage/archive worker so archiving/thumbnailing
  // never contends with (or blocks on) image generation slots.
  storage_worker: ["archive_asset", "optimize_asset", "generate_thumbnail"],
};

// ── Types ─────────────────────────────────────────────────────────────────────

export interface NodeDescriptor {
  clusterId: string;
  nodeId: string;
  region: string;
  version: string;
  pid: number;
}

export interface RegisterWorkerInput {
  workerName: string;
  workerType: string;
  clusterId: string;
  nodeId: string;
  region?: string;
  version?: string;
  capabilities: string[];
  maxConcurrentJobs?: number;
  leaseOwner: string;
  heartbeatToken?: string;
  /** DEV one-job model only: require worker and audit INSERT in one transaction. */
  requireAtomicRegistrationAudit?: boolean;
  leaseTtlMs?: number;
  providerSlug?: string | null;
  modelId?: string | null;
  endpointUrl?: string | null;
  runtimeKind?: string | null;
}

export interface ClusterStatus {
  clusterId: string;
  totalWorkers: number;
  onlineWorkers: number;
  idleWorkers: number;
  busyWorkers: number;
  staleWorkers: number;
  offlineWorkers: number;
  totalCapacity: number;
  usedCapacity: number;
  capacityPct: number;
  nodes: string[];
}

export interface WorkerCapacityItem {
  id: number;
  workerName: string;
  workerType: string;
  status: string;
  clusterId: string;
  nodeId: string;
  region: string;
  capabilities: string[];
  maxConcurrentJobs: number;
  runningJobs: number;
  availableSlots: number;
  providerSlug: string | null;
  modelId: string | null;
  endpointUrl: string | null;
  runtimeKind: string | null;
  leaseValid: boolean;
  leaseExpiresAt: string | null;
  lastHeartbeat: string;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Record a cluster node descriptor (informational — no DB row for nodes).
 */
export function registerNode(input: {
  clusterId?: string;
  region?: string;
  version?: string;
}): NodeDescriptor {
  return {
    clusterId: input.clusterId ?? "default",
    nodeId: `node-${randomUUID().slice(0, 8)}`,
    region: input.region ?? "local",
    version: input.version ?? "1.0.0",
    pid: process.pid,
  };
}

/**
 * Create or upsert a worker with cluster identity and fresh lease.
 */
export async function registerWorker(input: RegisterWorkerInput): Promise<AiWorker> {
  const atomicPilotAudit = input.requireAtomicRegistrationAudit === true;
  if (atomicPilotAudit &&
      (process.env.APP_ENV !== "development" ||
       process.env.NODE_ENV !== "development" ||
       process.env.CST_TEAM_DEV_SCOPED_MODEL_CLAIM_ENABLED !== "true" ||
       !process.env.CST_TEAM_DEV_APPROVED_WORKER_NAME ||
       input.workerName !== process.env.CST_TEAM_DEV_APPROVED_WORKER_NAME ||
       input.nodeId !== input.workerName ||
       input.leaseOwner !== "ollama-remote:" + input.workerName ||
       input.workerType !== "coding_worker" ||
       input.providerSlug !== "ollama" ||
       input.runtimeKind !== "ollama_remote_pull" ||
       input.modelId !== "qwen2.5:3b" ||
       input.endpointUrl != null ||
       input.capabilities.length !== 1 ||
       input.capabilities[0] !== "ollama_inference" ||
       (input.maxConcurrentJobs ?? 1) !== 1)) {
    throw new Error("CST_DEV_MODEL_WORKER_ATOMIC_AUDIT_SCOPE_DENIED");
  }
  const now = new Date();
  const token = input.heartbeatToken ?? randomUUID();
  const leaseExpires = new Date(
    now.getTime() + (input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS),
  );
  const lockKey = `worker-register:${input.workerName}`;

  const registration = await withTransientDatabaseRetry(
    () =>
      db.transaction(async (tx) => {
        // Serialize registration for one logical worker name so overlapping
        // rolling-deploy instances cannot overwrite each other's heartbeat
        // token between SELECT and UPDATE.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`,
        );

        const [existing] = await tx
          .select()
          .from(aiWorkersTable)
          .where(eq(aiWorkersTable.workerName, input.workerName))
          .for("update");

        const heldByAnotherLiveOwner =
          Boolean(existing) &&
          existing!.leaseOwner !== input.leaseOwner &&
          existing!.leaseExpiresAt !== null &&
          existing!.leaseExpiresAt > now &&
          !["offline", "stale"].includes(existing!.status);

        if (existing && heldByAnotherLiveOwner) {
          if (atomicPilotAudit) throw new Error("CST_DEV_MODEL_WORKER_LEASE_CONFLICT");
          return { worker: existing, acquired: false };
        }

        const workerValues = {
          workerType: input.workerType,
          clusterId: input.clusterId,
          nodeId: input.nodeId,
          region: input.region ?? "local",
          version: input.version ?? "1.0.0",
          capabilities: input.capabilities,
          maxConcurrentJobs: MAX_ACTIVE_JOBS_PER_WORKER,
          providerSlug: input.providerSlug ?? null,
          modelId: input.modelId ?? null,
          endpointUrl: input.endpointUrl ?? null,
          runtimeKind: input.runtimeKind ?? null,
          status: "online" as const,
          leaseOwner: input.leaseOwner,
          leaseExpiresAt: leaseExpires,
          heartbeatToken: token,
          lastHeartbeat: now,
          updatedAt: now,
        };

        // For the exact one-job DEV pilot, any failed audit RLS must undo
        // the worker/heartbeat lease write as well. The global/PROD path
        // retains its previous best-effort logAudit behavior.
        const auditPilotWorker = async (worker: AiWorker | undefined) => {
          if (!atomicPilotAudit) return;
          if (!worker) throw new Error("CST_DEV_MODEL_WORKER_REGISTRATION_ROW_MISSING");
          await tx.insert(aiAuditLogsTable).values({
            module: "worker-cluster", action: "worker_registered",
            resourceId: String(worker.id), resourceType: "ai_worker",
            status: "success",
            details: {
              workerName: worker.workerName, workerType: worker.workerType,
              capabilities: input.capabilities, leaseOwner: input.leaseOwner,
            },
          });
        };
        if (existing) {
          const [worker] = await tx
            .update(aiWorkersTable)
            .set({
              ...workerValues,
              lockVersion: sql`lock_version + 1`,
            })
            .where(eq(aiWorkersTable.id, existing.id))
            .returning();
          await auditPilotWorker(worker);
          return { worker, acquired: true };
        }

        const [worker] = await tx
          .insert(aiWorkersTable)
          .values({
            workerName: input.workerName,
            ...workerValues,
            lockVersion: 0,
          })
          .returning();
        await auditPilotWorker(worker);
        return { worker, acquired: true };
      }),
    { attempts: 3, baseDelayMs: 250 },
  );

  const worker = registration.worker;
  if (!worker) {
    throw new Error(`Failed to register worker ${input.workerName}`);
  }

  if (!registration.acquired) {
    logger.info(
      {
        workerId: worker.id,
        workerName: worker.workerName,
        leaseOwner: worker.leaseOwner,
        requestedLeaseOwner: input.leaseOwner,
        leaseExpiresAt: worker.leaseExpiresAt,
      },
      "[cluster] Worker registration deferred; live lease is owned by another dispatcher instance",
    );
    return worker;
  }

  if (!atomicPilotAudit) {
    await logAudit(
      "worker-cluster",
      "worker_registered",
      String(worker.id),
      "ai_worker",
      "success",
      {
        workerName: worker.workerName,
        workerType: worker.workerType,
        capabilities: input.capabilities,
        leaseOwner: input.leaseOwner,
      },
    );
  }

  logger.info(
    {
      workerId: worker.id,
      workerName: worker.workerName,
      workerType: worker.workerType,
      leaseOwner: input.leaseOwner,
    },
    "[cluster] Worker registered",
  );

  return worker;
}

/**
 * Extend a worker's lease TTL and bump lock_version.
 */
export async function renewLease(
  workerId: number,
  heartbeatToken: string,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
): Promise<AiWorker | null> {
  const now = new Date();
  const expires = new Date(now.getTime() + leaseTtlMs);

  const [worker] = await withTransientDatabaseRetry(() => db
    .update(aiWorkersTable)
    .set({
      leaseExpiresAt: expires,
      lockVersion:    sql`lock_version + 1`,
      lastHeartbeat:  now,
      maxConcurrentJobs: MAX_ACTIVE_JOBS_PER_WORKER,
      // Keep updated_at as a state-transition/reservation timestamp. If a
      // heartbeat refreshed it every few seconds, stale hosted-Ollama
      // reservations could never age out in recoverStaleOllamaReservations().
      updatedAt:      sql`updated_at`,
    })
    .where(
      and(
        eq(aiWorkersTable.id, workerId),
        eq(aiWorkersTable.heartbeatToken, heartbeatToken),
      ),
    )
    .returning(), { attempts: 3, baseDelayMs: 200 });

  // Successful lease heartbeats are high-frequency state maintenance, not
  // business events. Do not emit an audit INSERT every 10 seconds per worker;
  // that extra write amplified DB pressure and could destabilize the very lease
  // we are trying to keep alive. Registration/stale/recovery events remain audited.
  return worker ?? null;
}

/**
 * Release a worker's lease. An idle worker becomes offline, while a worker
 * that still owns active work becomes stale so the recovery loop can reclaim
 * that work immediately after a rolling shutdown.
 */
export async function releaseLease(workerId: number, heartbeatToken: string): Promise<void> {
  await db
    .update(aiWorkersTable)
    .set({
      status: sql`CASE
        WHEN running_jobs > 0 OR current_job IS NOT NULL THEN 'stale'
        ELSE 'offline'
      END`,
      leaseOwner:     null,
      leaseExpiresAt: null,
      heartbeatToken: null,
      updatedAt:      new Date(),
    })
    .where(
      and(
        eq(aiWorkersTable.id, workerId),
        eq(aiWorkersTable.heartbeatToken, heartbeatToken),
      ),
    );

  await logAudit("worker-cluster", "worker_shutdown", String(workerId), "ai_worker", "success", {});
}

/**
 * Mark workers with expired leases (or stale heartbeats) as "stale".
 * Returns the list of stale worker IDs.
 */
export async function markStaleWorkers(): Promise<number[]> {
  const now = new Date();
  const staleHeartbeatCutoff = new Date(now.getTime() - STALE_HEARTBEAT_MS);

  const stale = await db
    .update(aiWorkersTable)
    .set({ status: "stale", updatedAt: now })
    .where(
      and(
        ne(aiWorkersTable.status, "offline"),
        ne(aiWorkersTable.status, "stale"),
        sql`(
          (lease_expires_at IS NOT NULL AND lease_expires_at < ${now})
          OR
          last_heartbeat < ${staleHeartbeatCutoff}
        )`,
      ),
    )
    .returning({ id: aiWorkersTable.id, workerName: aiWorkersTable.workerName });

  for (const w of stale) {
    // Emit lease_expired when the stale condition is lease-driven
    await logAudit("worker-cluster", "lease_expired", String(w.id), "ai_worker", "failure", {
      workerName: w.workerName,
    });
    await logAudit("worker-cluster", "worker_stale", String(w.id), "ai_worker", "failure", {
      workerName: w.workerName,
    });
    logger.warn({ workerId: w.id, workerName: w.workerName }, "[cluster] Worker marked stale");
  }

  return stale.map((w) => w.id);
}

/**
 * Recover running jobs owned by stale workers, plus legacy/offline workers
 * that still advertise active occupancy. The latter closes the rolling-deploy
 * gap where shutdown cleared a lease before an in-flight job was recovered.
 * Returns count of recovered jobs.
 */
export async function rebalanceJobs(): Promise<number> {
  const recovery = await db.transaction(async (tx) => {
    const recoverableWorkers = await tx
      .select({ id: aiWorkersTable.id, currentJob: aiWorkersTable.currentJob })
      .from(aiWorkersTable)
      .where(
        or(
          eq(aiWorkersTable.status, "stale"),
          and(
            eq(aiWorkersTable.status, "offline"),
            sql`(${aiWorkersTable.runningJobs} > 0 OR ${aiWorkersTable.currentJob} IS NOT NULL)`,
          ),
        ),
      );

    if (recoverableWorkers.length === 0) {
      return { staleIds: [], recovered: [] as Record<string, unknown>[] };
    }

    const staleIds = recoverableWorkers.map((worker) => worker.id);
    const currentJobIds = recoverableWorkers
      .map((worker) => worker.currentJob)
      .filter((jobId): jobId is number => jobId != null);
    const ownershipClauses = [
      ...(currentJobIds.length > 0
        ? [sql`j.id IN (${sql.join(currentJobIds.map((id) => sql`${id}`), sql`, `)})`]
        : []),
      sql`j.payload_json->>${WORKER_CLAIM_PAYLOAD_KEY} IN (${sql.join(
        staleIds.map((id) => sql`${String(id)}`),
        sql`, `,
      )})`,
    ];
    const now = new Date();
    const ownership = sql.join(ownershipClauses, sql` OR `);

    const rawRecovered = await tx.execute(sql`
      UPDATE ai_platform.ai_jobs AS j
      SET
        status = CASE WHEN j.retry_count + 1 > j.max_retry THEN 'failed' ELSE 'retrying' END,
        retry_count = j.retry_count + 1,
        next_retry_at = CASE WHEN j.retry_count + 1 > j.max_retry THEN NULL ELSE ${now}::timestamptz END,
        started_at = NULL,
        completed_at = CASE WHEN j.retry_count + 1 > j.max_retry THEN ${now}::timestamptz ELSE j.completed_at END,
        error_message = 'Worker lease expired before completion',
        payload_json = COALESCE(j.payload_json, '{}'::jsonb) - ${WORKER_CLAIM_PAYLOAD_KEY},
        updated_at = ${now}::timestamptz
      WHERE j.status = 'running'
        AND (${ownership})
      RETURNING j.id, j.status, j.job_type, j.payload_json
    `);
    const recovered =
      (rawRecovered as unknown as { rows: Record<string, unknown>[] }).rows ?? [];

    await tx
      .update(aiWorkersTable)
      .set({
        status: "offline",
        currentJob: null,
        runningJobs: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
        heartbeatToken: null,
        updatedAt: now,
      })
      .where(inArray(aiWorkersTable.id, staleIds));

    return { staleIds, recovered };
  });

  for (const row of recovery.recovered) {
    if (row["status"] !== "failed") continue;
    if (row["job_type"] === "coding_repository_analyzer") {
      await failRepositoryAnalyzerRun(
        (row["payload_json"] ?? {}) as Record<string, unknown>,
        "Worker lease expired before completion",
      );
    }
    if (row["job_type"] === "coding_workstream_execution") {
      await recoverFailedCodingWorkstreamJob(
        (row["payload_json"] ?? {}) as Record<string, unknown>,
        "Worker lease expired before completion",
      );
    }
    if (row["job_type"] === CODING_WORKSTREAM_AI_JOB_TYPE) {
      await recoverFailedCodingWorkstreamAiJob(
        (row["payload_json"] ?? {}) as Record<string, unknown>,
        "Worker lease expired before completion",
      );
    }
  }

  if (recovery.recovered.length > 0) {
    await logAudit("worker-cluster", "job_rebalanced", "cluster", "ai_cluster", "success", {
      recoveredJobs: recovery.recovered.length,
      staleWorkers: recovery.staleIds,
    });
    logger.info(
      { recoveredJobs: recovery.recovered.length, staleWorkers: recovery.staleIds },
      "[cluster] Jobs rebalanced",
    );
  }

  for (const row of recovery.recovered) {
    await logAudit("worker-cluster", "stale_job_recovered", String(row["id"]), "ai_job", "success", {
      terminal: row["status"] === "failed",
    });
  }

  return recovery.recovered.length;
}

/**
 * Return an aggregate snapshot of the cluster.
 */
export async function getClusterStatus(): Promise<ClusterStatus[]> {
  const workers = await db.select().from(aiWorkersTable);

  // Group by cluster
  const byCluster: Record<string, typeof workers> = {};
  for (const w of workers) {
    const c = w.clusterId;
    if (!byCluster[c]) byCluster[c] = [];
    byCluster[c].push(w);
  }

  const now = new Date();

  return Object.entries(byCluster).map(([clusterId, wlist]) => {
    const healthyWorkers = wlist.filter(
      (w) =>
        ["online", "idle", "busy"].includes(w.status) &&
        w.leaseExpiresAt !== null &&
        w.leaseExpiresAt > now,
    );
    const totalCapacity = healthyWorkers.length * MAX_ACTIVE_JOBS_PER_WORKER;
    const usedCapacity  = healthyWorkers.reduce(
      (s, w) => s + Math.min(MAX_ACTIVE_JOBS_PER_WORKER, Math.max(0, w.runningJobs)),
      0,
    );
    const nodes = [...new Set(wlist.map((w) => w.nodeId))];

    return {
      clusterId,
      totalWorkers:   wlist.length,
      onlineWorkers:  healthyWorkers.filter((w) => w.status === "online" || w.status === "idle").length,
      idleWorkers:    healthyWorkers.filter((w) => w.status === "idle").length,
      busyWorkers:    healthyWorkers.filter((w) => w.status === "busy").length,
      staleWorkers:   wlist.filter((w) => w.status === "stale").length,
      offlineWorkers: wlist.filter((w) => w.status === "offline").length,
      totalCapacity,
      usedCapacity,
      capacityPct: totalCapacity > 0 ? Math.round((usedCapacity / totalCapacity) * 100) : 0,
      nodes,
    };
  });
}

/**
 * Return per-worker capacity and lease details.
 */
export async function getWorkerCapacity(): Promise<WorkerCapacityItem[]> {
  const workers = await db.select().from(aiWorkersTable);
  const now = new Date();

  return workers.map((w) => {
    const leaseValid = !!(w.leaseExpiresAt && w.leaseExpiresAt > now);
    const schedulable =
      leaseValid && ["online", "idle", "busy"].includes(w.status);
    return {
      id:                w.id,
      workerName:        w.workerName,
      workerType:        w.workerType,
      status:            w.status,
      clusterId:         w.clusterId,
      nodeId:            w.nodeId,
      region:            w.region,
      capabilities:      (w.capabilities as string[]) ?? [],
      maxConcurrentJobs: MAX_ACTIVE_JOBS_PER_WORKER,
      runningJobs:       w.runningJobs,
      availableSlots:    schedulable
        ? Math.max(0, MAX_ACTIVE_JOBS_PER_WORKER - w.runningJobs)
        : 0,
      providerSlug:      w.providerSlug ?? null,
      modelId:           w.modelId ?? null,
      endpointUrl:       w.endpointUrl ?? null,
      runtimeKind:       w.runtimeKind ?? null,
      leaseValid,
      leaseExpiresAt:    w.leaseExpiresAt?.toISOString() ?? null,
      lastHeartbeat:     w.lastHeartbeat.toISOString(),
    };
  });
}
