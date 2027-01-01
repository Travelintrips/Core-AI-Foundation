import { configuredDeepSeekOneShotWorkerId, DEEPSEEK_PCHP_WORKER_ID } from "./deepSeekReviewAttestation.js";
import { eq } from "drizzle-orm";
import { aiCodingBridgePresenceTable, db } from "@workspace/db";
import { ensureCodingControlBridgeTables } from "./codingControlBridgeSchemaService.js";
import { renewCodingBridgePresence } from "./localCodingControlBridgeService.js";

export const EXTERNAL_AGENT_POLICY_VERSION = 1;
export const EXTERNAL_AGENT_LEASE_SECONDS = 90;

export const EXTERNAL_AGENT_RULES = {
  "gcp-openclaw-main": {
    source: "openclaw",
    role: "bounded_orchestration_agent",
    capabilities: ["model:chat", "tools:bounded", "task:coordinate"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-vps-main": {
    source: "openclaw",
    role: "bounded_orchestration_agent",
    // Owner appointment: GPT02 CST-DEV dedicated reader custody coordination.
    // Not DB ALTER ROLE, password access, signing, dispatch or PROD authority.
    capabilities: ["model:chat", "tools:bounded", "task:coordinate", "gpt02:reader-custody:coordinate:dev"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-dell-chatgpt-wake-dev": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
    permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
  },
  "openclaw-dell-admcst001-dev": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
    permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
  },
  // Isolated DEV read-only device worker. Do not reuse the browser-wake identity.
  "openclaw-travelintrips-tools-dev": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname"],
    permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
  },
  "openclaw-travelintrips-dev": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
    permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
  },
  "openclaw-vps-chatgpt-wake-dev": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["chatgpt:wake"],
    permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
  },
  "openclaw-vmsc-chatgpt-wake-dev": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
    permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
  },
  "openclaw-pc-worker-dev": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname", "deepseek:review"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-pchp-dev": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-pc-worker": {
    source: "openclaw",
    role: "bounded_orchestration_agent",
    capabilities: ["model:chat", "tools:bounded", "task:coordinate"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-pc-worker-2": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-pc-worker-3": {
    source: "openclaw",
    role: "bounded_orchestration_agent",
    capabilities: ["model:chat", "tools:bounded", "task:coordinate"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-pc-worker-dell-browser": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-pc-worker-dell-recovery": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "openclaw-pc-worker-dell-verifier": {
    source: "openclaw",
    role: "bounded_device_executor",
    capabilities: ["tools:bounded", "device:hostname"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
  "gcp-openhands-coder": {
    source: "openhands",
    role: "coding_executor",
    capabilities: ["model:chat", "coding:workspace", "coding:test", "git:branch", "git:commit", "git:push"],
    permissions: {
      codingWorkspaceWrite: true,
      gitCommit: true,
      gitPush: true,
      productionDeploy: false,
    },
  },
  "gcp-n8n-automation": {
    source: "n8n",
    role: "integration_automation_agent",
    capabilities: ["workflow:automation", "webhook:integration"],
    permissions: {
      codingWorkspaceWrite: false,
      gitCommit: false,
      gitPush: false,
      productionDeploy: false,
    },
  },
} as const;

export type ExternalAgentClientId = keyof typeof EXTERNAL_AGENT_RULES;
export type ExternalAgentHealth = "healthy" | "degraded";

export class ExternalAgentRegistryError extends Error {
  constructor(
    public readonly code: "UNKNOWN_AGENT" | "INVALID_DETAILS",
    message: string,
  ) {
    super(message);
    this.name = "ExternalAgentRegistryError";
  }
}

export function getExternalAgentRule(clientId: string) {
  const rule = EXTERNAL_AGENT_RULES[clientId as ExternalAgentClientId] ?? null;
  if (!rule) return null;
  if (clientId === DEEPSEEK_PCHP_WORKER_ID &&
      process.env["APP_ENV"] === "development" &&
      configuredDeepSeekOneShotWorkerId() === DEEPSEEK_PCHP_WORKER_ID &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(process.env["AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"]?.trim() ?? "")) {
    return { ...rule, capabilities: [...rule.capabilities, "deepseek:review" as const] };
  }
  return rule;
}

function safeDetails(details: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!details) return {};
  const encoded = JSON.stringify(details);
  if (encoded.length > 4096) {
    throw new ExternalAgentRegistryError(
      "INVALID_DETAILS",
      "External agent heartbeat details exceed 4096 bytes.",
    );
  }
  return details;
}

export async function heartbeatExternalAgent(input: {
  clientId: string;
  health: ExternalAgentHealth;
  version?: string | null;
  details?: Record<string, unknown>;
}) {
  const rule = getExternalAgentRule(input.clientId);
  if (!rule) {
    throw new ExternalAgentRegistryError(
      "UNKNOWN_AGENT",
      "External agent client ID is not registered in AI Core policy.",
    );
  }

  const metadata = {
    authority: "ai-core",
    policyVersion: EXTERNAL_AGENT_POLICY_VERSION,
    role: rule.role,
    capabilities: [...rule.capabilities],
    permissions: { ...rule.permissions },
    reportedHealth: input.health,
    version: input.version?.trim() || null,
    details: safeDetails(input.details),
  };

  const row = await renewCodingBridgePresence({
    clientId: input.clientId,
    source: rule.source,
    leaseSeconds: EXTERNAL_AGENT_LEASE_SECONDS,
    metadata,
  });

  return {
    clientId: row.clientId,
    source: row.source,
    leaseExpiresAt: row.leaseExpiresAt,
    lastSeenAt: row.lastSeenAt,
    policy: metadata,
    eligible: input.health === "healthy",
  };
}

export async function getExternalAgentRegistrySnapshot(options: { skipSchemaEnsure?: boolean } = {}) {
  // Diagnostic-only callers must not create/alter schema. Missing tables fail closed on SELECT.
  if (!options.skipSchemaEnsure) await ensureCodingControlBridgeTables();
  const now = Date.now();

  return Promise.all(
    Object.entries(EXTERNAL_AGENT_RULES).map(async ([clientId, baseRule]) => {
      const rule = getExternalAgentRule(clientId) ?? baseRule;
      const [row] = await db
        .select()
        .from(aiCodingBridgePresenceTable)
        .where(eq(aiCodingBridgePresenceTable.clientId, clientId))
        .limit(1);

      const metadata = (row?.metadataJson ?? {}) as Record<string, unknown>;
      const presenceState =
        row && row.leaseExpiresAt.getTime() > now ? "ACTIVE" : "UNAVAILABLE";
      const reportedHealth =
        metadata["reportedHealth"] === "healthy" ||
        metadata["reportedHealth"] === "degraded"
          ? metadata["reportedHealth"]
          : "unknown";
      const eligible = presenceState === "ACTIVE" && reportedHealth === "healthy";

      return {
        clientId,
        source: rule.source,
        role: rule.role,
        capabilities: [...rule.capabilities],
        permissions: { ...rule.permissions },
        presenceState,
        reportedHealth,
        eligible,
        lastSeenAt: row?.lastSeenAt ?? null,
        leaseExpiresAt: row?.leaseExpiresAt ?? null,
        version: typeof metadata["version"] === "string" ? metadata["version"] : null,
        availableSlots: typeof (metadata["details"] as Record<string, unknown> | undefined)?.availableSlots === "number"
          ? Math.max(0, (metadata["details"] as Record<string, number>).availableSlots) : undefined,
        activeJobs: typeof (metadata["details"] as Record<string, unknown> | undefined)?.activeJobs === "number"
          ? Math.max(0, (metadata["details"] as Record<string, number>).activeJobs) : undefined,
      };
    }),
  );
}

/** Presence-only DEV diagnostic for the existing Travelintrips tools heartbeat.
 * This ID is deliberately not in EXTERNAL_AGENT_RULES and gains NO dispatch,
 * registry capability, token, write permission, or worker authorization.
 * A healthy heartbeat here is not evidence of execution eligibility.
 */
export async function getCstTeamPresenceOnlyWorkerReadback() {
  const clientId = "openclaw-travelintrips-tools-dev" as const;
  const [row] = await db.select({
    clientId: aiCodingBridgePresenceTable.clientId,
    leaseExpiresAt: aiCodingBridgePresenceTable.leaseExpiresAt,
    lastSeenAt: aiCodingBridgePresenceTable.lastSeenAt,
    metadataJson: aiCodingBridgePresenceTable.metadataJson,
  }).from(aiCodingBridgePresenceTable)
    .where(eq(aiCodingBridgePresenceTable.clientId, clientId)).limit(1);
  if (!row) return null;
  const metadata = (row.metadataJson ?? {}) as Record<string, unknown>;
  const reportedHealth =
    metadata["reportedHealth"] === "healthy" || metadata["reportedHealth"] === "degraded"
      ? metadata["reportedHealth"] as "healthy" | "degraded" : "unknown" as const;
  return {
    clientId,
    eligible: false as const, // Not registered for dispatch; intentionally never eligible.
    presenceState: row.leaseExpiresAt.getTime() > Date.now() ? "ACTIVE" as const : "UNAVAILABLE" as const,
    reportedHealth,
    lastSeenAt: row.lastSeenAt,
    leaseExpiresAt: row.leaseExpiresAt,
  };
}
