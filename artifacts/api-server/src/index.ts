/**
 * Server entry point.
 *
 * IMPORTANT: GCP Secret Manager bootstrap MUST run before any module that
 * reads process.env at import time (DB pool, auth middleware, etc.).
 * We achieve this by:
 *   1. Statically importing only the bootstrap (it is env-neutral at init time).
 *   2. Awaiting the bootstrap (top-level await in ESM).
 *   3. Dynamically importing everything else so their module-level code runs
 *      after the env vars have been injected.
 */

import { bootstrapGcpSecrets } from "./lib/gcpSecretsBootstrap.js";

// ── Step 1: Inject secrets from GCP Secret Manager (no-op in dev) ─────────────
await bootstrapGcpSecrets();

// ── Step 2: Production database safety guard ──────────────────────────────────
// Must run after bootstrap so SUPABASE_PROD_DATABASE_URL is available.
if (process.env["NODE_ENV"] === "production") {
  const prodUrl = process.env["SUPABASE_PROD_DATABASE_URL"];
  const legacyAlias = process.env["SUPABASE_DATABASE_URL"];
  if (!prodUrl && !legacyAlias) {
    console.error(
      "[startup] FATAL: NODE_ENV=production but SUPABASE_PROD_DATABASE_URL is not set. " +
      "The application refuses to start in production without an explicit production " +
      "database URL. Set SUPABASE_PROD_DATABASE_URL (or store it in GCP Secret Manager) " +
      "before deploying.",
    );
    process.exit(1);
  }
  if (!prodUrl && legacyAlias) {
    console.warn(
      "[startup] WARNING: SUPABASE_PROD_DATABASE_URL is not set; falling back to " +
      "SUPABASE_DATABASE_URL. Set the canonical production variable to silence this warning.",
    );
  }
}

// ── Step 3: Dynamic imports — all env-dependent modules load here ─────────────
const { default: app }              = await import("./app.js");
const { logger }                    = await import("./lib/logger.js");
const { assertDevSafeRuntimeConfiguration } = await import("./services/devRuntimeSafety.js");
assertDevSafeRuntimeConfiguration();
const jobDispatcher                 = await import("./services/jobDispatcherService.js");
const scheduler                     = await import("./services/aiSchedulerService.js");
const sseManager                    = await import("./services/sseManager.js");
const healthAlerts                  = await import("./services/providerHealthAlertService.js");
const incidentWatcher                = await import("./services/incidentWatcherService.js");
const ollamaWorkerRuntime             = await import("./services/ollamaWorkerRuntimeService.js");
const { ensureObservabilityTables } = await import("./services/observabilityService.js");
const { ensureMaterialLibraryTables, seedMaterialLibraryIfEmpty } =
  await import("./domains/material-library/seed.js");
const { ensureStorageBucket }       = await import("./lib/supabaseStorage.js");
const { resumeIncompleteDesignRenderBatches } =
  await import("./services/design-recovery/startupResume.js");
const { ensureSubmitIdempotencyTable } =
  await import("./services/submitIdempotencyService.js");
const { verifyMaterialImportTables } =
  await import("./services/materialImportService.js");
const {
  cleanupStaleRepositoryAnalyzerWorkspaces,
  failStaleRepositoryAnalyzerRuns,
} = await import("./services/repositoryAnalyzerService.js");
const { reconcileStaleMultiWorkerRuns } =
  await import("./services/localCodingMultiWorkerRecoveryService.js");
const { ensureCodingControlBridgeTables } =
  await import("./services/codingControlBridgeSchemaService.js");
const { ensureAiCoreChatInboxTable } =
  await import("./services/aiCoreChatInboxService.js");
const mcpEvents =
  await import("./services/aiCoreMcpEventWebhookService.js");
const { ensureAgentServiceTokenBootstrap } =
  await import("./services/agentServiceTokenBootstrapService.js");
const codingAutonomous =
  await import("./services/localCodingAutonomousRepairService.js");
const codingOrchestrationRecovery =
  await import("./services/codingOrchestratorService.js");
const ledgerReconciliation =
  await import("./services/aiTaskLedgerReconciliationService.js");
const persistentMcpSubscriptions =
  await import("./services/persistentMcpSubscriptionRuntime.js");
const providerBilling =
  await import("./services/aiProviderBillingService.js");
const devContinuity =
  await import("./services/devContinuityWatchService.js");
const { pool, isDatabaseAuthenticationError } = await import("@workspace/db");

// ── Startup recovery idempotency guard ────────────────────────────────────────
let _designBatchRecoveryStarted = false;

// Hostinger may not expose PORT to the Node process even though its reverse proxy
// expects the application on the platform's conventional application port.
const rawPort = process.env["PORT"] ?? "3000";
if (!process.env["PORT"]) {
  console.warn("[startup] PORT was not provided; defaulting to 3000.");
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

function isProductionRuntime(): boolean {
  return process.env["NODE_ENV"] === "production";
}

async function runStartupStep(
  label: string,
  task: () => Promise<unknown>,
): Promise<void> {
  try {
    await task();
  } catch (err) {
    logger.warn({ err }, `${label} failed (non-blocking)`);
  }
}

async function initializeRuntimeServices(): Promise<void> {
  const devBackgroundRuntimeDisabled =
    !isProductionRuntime() &&
    process.env["AI_DEV_BACKGROUND_RUNTIME_ENABLED"] === "false";

  if (devBackgroundRuntimeDisabled) {
    try {
      await pool.query("SELECT 1");
      // This narrowly authorized DEV deadline service has its own explicit
      // feature gate; it does not enable coding workers or general schedulers.
      await runStartupStep("[dev-continuity] Restore deadlines", () =>
        devContinuity.startDevContinuityWatchRuntime());
      logger.info(
        "[startup] DEV background runtime disabled; HTTP/API remains available without autonomous workers or schedulers",
      );
    } catch (err) {
      logger.error({ err }, "[startup] DEV database connectivity check failed");
    }
    return;
  }

  // The container keeps /tmp across application process restarts. Remove only
  // our disposable analyzer workspaces before any queued analyzer work resumes.
  await runStartupStep("[coding-analyzer] Temporary workspace cleanup", async () => {
    const removed = await cleanupStaleRepositoryAnalyzerWorkspaces();
    if (removed > 0) {
      logger.warn(
        { removed },
        "[coding-analyzer] Removed stale temporary workspaces from the previous process lifetime",
      );
    }
  });

  // A bad production database credential is not transient. Starting every
  // database-backed poller in that state creates a retry storm that can keep
  // Supavisor's authentication circuit breaker open. Keep HTTP liveness and
  // readiness diagnostics available, but leave all DB-dependent runtimes
  // stopped until the process is restarted with corrected credentials.
  if (isProductionRuntime()) {
    try {
      await pool.query("SELECT 1");
    } catch (err) {
      if (isDatabaseAuthenticationError(err)) {
        logger.error(
          {
            errorName: err instanceof Error ? err.name : "Error",
            errorCode:
              typeof (err as { code?: unknown } | null)?.code === "string"
                ? (err as { code: string }).code
                : undefined,
          },
          "[startup] Database authentication failed; DB-dependent runtimes remain stopped until credentials are corrected and the process is restarted",
        );
        return;
      }
    }
  }

  // Start the autonomous timer before slower sequential startup initializers.
  // The runtime registers its timer before its own schema recovery, so readiness
  // remains accurate during Hostinger rolling deploys while DB work stays bounded.
  await runStartupStep(
    "[coding-autonomous] Runtime start",
    () => codingAutonomous.startAutonomousCodingRuntime(),
  );

  // Run startup DB work sequentially. Hostinger performs rolling deploys and
  // can overlap processes briefly; firing every initializer concurrently caused
  // Supabase session-pool exhaustion during deploys.
  await runStartupStep("[observability] Table init", () => ensureObservabilityTables());
  await runStartupStep("[submit-idempotency] Table init", () => ensureSubmitIdempotencyTable());
  await runStartupStep("[coding-bridge] Table init", () => ensureCodingControlBridgeTables());
  await runStartupStep("[dev-continuity] Restore deadlines", () =>
    devContinuity.startDevContinuityWatchRuntime());
  await runStartupStep("[ai-core-chat-inbox] Table init", () => ensureAiCoreChatInboxTable());
  await runStartupStep("[mcp-events] Table init", () => mcpEvents.ensureAiCoreMcpEventTables());
  await runStartupStep("[agent-runtime] Scoped token bootstrap", () => ensureAgentServiceTokenBootstrap());
  await runStartupStep("[material-library] Table/seed init", async () => {
    await ensureMaterialLibraryTables();
    await seedMaterialLibraryIfEmpty();
  });
  await runStartupStep("[material-import] Phase 5 table verification", () => verifyMaterialImportTables());
  await runStartupStep("[coding-analyzer] Stale run recovery", async () => {
    const recovered = await failStaleRepositoryAnalyzerRuns();
    if (recovered > 0) {
      logger.warn({ recovered }, "[coding-analyzer] Recovered stale RUNNING analyzer rows");
    }
  });
  await runStartupStep("[coding-multi-worker] Stale run recovery", async () => {
    // Isolated DEV validation must not run a global startup reconciliation.
    const scopedTaskId = process.env["AI_CODING_AUTONOMOUS_ONLY_TASK_ID"]?.trim();
    if (scopedTaskId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scopedTaskId)) {
      logger.warn("[coding-multi-worker] Invalid startup task allowlist; skipping recovery");
      return;
    }
    const recovered = await reconcileStaleMultiWorkerRuns(scopedTaskId ? { taskId: scopedTaskId } : {});
    if (
      recovered.recoveredRuns > 0 ||
      recovered.recoveredWorkstreams > 0 ||
      recovered.recoveredTasks > 0 ||
      recovered.recoveredJobs > 0
    ) {
      logger.warn(recovered, "[coding-multi-worker] Recovered stale multi-worker lifecycle rows");
    }
  });
  // Production storage buckets are infrastructure and already provisioned.
  // Do not consume a privileged Storage API call on every rolling deployment.
  // Development still self-provisions for convenience.
  if (!isProductionRuntime()) {
    await runStartupStep("[supabaseStorage] Bucket init", () => ensureStorageBucket());
  }

  const isProduction = process.env["NODE_ENV"] === "production";

  if (process.env["OLLAMA_WORKER_RUNTIME_ENABLED"] === "true") {
    await runStartupStep(
      "[ollama-worker] Runtime start",
      () => ollamaWorkerRuntime.startOllamaWorkerRuntime(),
    );
  }

  await runStartupStep(
    "[mcp-events] Delivery runtime start",
    () => mcpEvents.startAiCoreMcpEventDeliveryRuntime(),
  );
  await runStartupStep(
    "[provider-billing] Monitor start",
    async () => providerBilling.startAiProviderBillingMonitor(),
  );

  // Resume only repository-analysis runs already requested by a user. This
  // continuation also serves tasks whose autonomous approval/dispatch is off.
  codingOrchestrationRecovery.startCodingOrchestrationRecoveryRuntime();
  // Source-backed retries recover missed terminal notifications after crashes.
  // No effect unless the existing AI_TASK_LEDGER_SYNC_ENABLED flag is on.
  ledgerReconciliation.startAiTaskLedgerReconciliationRuntime();
  // DEV-only durable MCP leases. The authenticated owner can still revoke;
  // no OAuth token is renewed and no event is ACKed by this runtime.
  persistentMcpSubscriptions.startPersistentMcpSubscriptionRuntime();

  // Production workers fail closed: they only auto-start when explicitly enabled.
  // Development keeps the existing auto-start behavior for local workflows.
  const productionWorkersAllowed = process.env["AI_PRODUCTION_WORKERS_ALLOWED"] === "true";
  const dispatcherFlag = process.env["AI_DISPATCHER_ENABLED"];
  const dispatcherEnabled = isProduction
    ? productionWorkersAllowed && dispatcherFlag === "true"
    : dispatcherFlag !== "false";

  if (dispatcherEnabled) {
    try {
      await jobDispatcher.start();
    } catch (err) {
      logger.error({ err }, "[dispatcher] Failed to auto-start");
    }

    if (!_designBatchRecoveryStarted) {
      _designBatchRecoveryStarted = true;
      await runStartupStep("[design-batch-recovery] Startup recovery", async () => {
        const result = await resumeIncompleteDesignRenderBatches();
        if (result.batchesResumed > 0 || result.batchesCancelled > 0 || result.staleRecovery.scannedCount > 0) {
          logger.info(result, "[design-batch-recovery] Startup recovery complete");
        }
      });
    }
  } else {
    logger.info("[dispatcher] Auto-start disabled (production requires AI_PRODUCTION_WORKERS_ALLOWED=true and AI_DISPATCHER_ENABLED=true)");
  }

  const schedulerFlag = process.env["AI_SCHEDULER_ENABLED"];
  const schedulerEnabled = isProduction
    ? productionWorkersAllowed && schedulerFlag === "true"
    : schedulerFlag !== "false";

  const pollIntervalMs = Number(process.env["AI_SCHEDULER_POLL_INTERVAL_MS"]);
  const timezone = process.env["AI_SCHEDULER_TIMEZONE"];
  scheduler.updateSettings({
    schedulerEnabled,
    ...(Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? { pollIntervalMs } : {}),
    ...(timezone ? { timezone } : {}),
  });

  if (schedulerEnabled) {
    try {
      await scheduler.start();
    } catch (err) {
      logger.error({ err }, "[scheduler] Failed to auto-start");
    }
  } else {
    logger.info("[scheduler] Auto-start disabled (production requires AI_PRODUCTION_WORKERS_ALLOWED=true and AI_SCHEDULER_ENABLED=true)");
  }

  try {
    await healthAlerts.start();
  } catch (err) {
    logger.error({ err }, "[health-alerts] Failed to auto-start");
  }

  const incidentWatcherEnabled = process.env["AI_INCIDENT_WATCHER_ENABLED"] !== "false";
  if (incidentWatcherEnabled) {
    await runStartupStep("[incident] Watcher start", () => incidentWatcher.start());
  } else {
    logger.info("[incident] Watcher disabled by AI_INCIDENT_WATCHER_ENABLED=false");
  }
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  void initializeRuntimeServices();
});

// ── Graceful shutdown ──────────────────────────────────────────────────────
function shutdown(signal: string): void {
  logger.info(`${signal} received — shutting down dispatcher, scheduler, health alerts, and SSE`);
  sseManager.shutdown();
  healthAlerts.shutdown();
  incidentWatcher.shutdown();
  providerBilling.stopAiProviderBillingMonitor();
  devContinuity.stopDevContinuityWatchRuntime();
  Promise.all([
    scheduler.shutdown(),
    jobDispatcher.shutdown(),
    ollamaWorkerRuntime.shutdownOllamaWorkerRuntime(),
    Promise.resolve(codingAutonomous.stopAutonomousCodingRuntime()),
    Promise.resolve(codingOrchestrationRecovery.stopCodingOrchestrationRecoveryRuntime()),
  ])
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
