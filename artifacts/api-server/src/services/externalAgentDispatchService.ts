import { randomUUID } from "node:crypto";
import { DEV_WAKE_VPS_WORKER, readDevWakeBinding, isDevWakeRuntime, loadDevWakeRuntimeConfig, resolveConfiguredDevWakeTarget } from "./devChatGptWakeBindingService.js";
import { type Gpt02AtomicWakeProof } from "./gpt02PersistedPartialCheckpoint.js";
import { AI_CORE_BLOCKER_SOP } from "./aiCoreOperationalSop.js";
import { OPENCLAW_PC_CLIENT_IDS, selectOpenClawExecutor } from "./openClawFailoverSelectionService.js";
import { chooseActivePc } from "./openClawPcLeaderService.js";
import {
  EXTERNAL_AGENT_POLICY_VERSION,
  getExternalAgentRegistrySnapshot,
  getExternalAgentRule,
  type ExternalAgentClientId,
} from "./externalAgentRegistryService.js";
import {
  getCodingBridgeCommandExecutionState,
  submitCodingBridgeCommand,
} from "./localCodingControlBridgeService.js";

export const OPENCLAW_AGENT_CLIENT_ID = "gcp-openclaw-main" as const;
export const OPENCLAW_VPS_CLIENT_ID = "openclaw-vps-main" as const;
export const OPENCLAW_TRAVELINTRIPS_DEV_CLIENT_ID = "openclaw-travelintrips-dev" as const;
export const OPENCLAW_TRAVELINTRIPS_TOOLS_DEV_CLIENT_ID = "openclaw-travelintrips-tools-dev" as const;
export const OPENCLAW_PC_DEV_CLIENT_ID = "openclaw-pc-worker-dev" as const;
export const OPENCLAW_PCHP_DEV_CLIENT_ID = "openclaw-pchp-dev" as const;
export const OPENCLAW_PC_CLIENT_ID = "openclaw-pc-worker" as const;
export const OPENCLAW_PC2_CLIENT_ID = "openclaw-pc-worker-2" as const;
export const OPENCLAW_PC3_CLIENT_ID = "openclaw-pc-worker-3" as const;
export const OPENCLAW_VMSC_CHATGPT_CLIENT_ID = "openclaw-vmsc-chatgpt-wake-dev" as const;
export const OPENHANDS_AGENT_CLIENT_ID = "gcp-openhands-coder" as const;
export const N8N_AGENT_CLIENT_ID = "gcp-n8n-automation" as const;

const REQUIRED_CAPABILITY: Record<ExternalAgentClientId, string> = {
  [OPENCLAW_AGENT_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_VPS_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_PC_DEV_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_PCHP_DEV_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_TRAVELINTRIPS_DEV_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_TRAVELINTRIPS_TOOLS_DEV_CLIENT_ID]: "device:hostname",
  [OPENCLAW_PC_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_PC2_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_PC3_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_VMSC_CHATGPT_CLIENT_ID]: "tools:bounded",
  [DEV_WAKE_VPS_WORKER]: "chatgpt:wake",
  "openclaw-dell-chatgpt-wake-dev": "tools:bounded",
  "openclaw-dell-admcst001-dev": "tools:bounded",
  "openclaw-pc-worker-dell-browser": "tools:bounded",
  "openclaw-pc-worker-dell-recovery": "tools:bounded",
  "openclaw-pc-worker-dell-verifier": "tools:bounded",
  [OPENHANDS_AGENT_CLIENT_ID]: "coding:workspace",
  [N8N_AGENT_CLIENT_ID]: "workflow:automation",
};

const EXPLICIT_AGENT_PATTERNS: Array<{
  clientId: ExternalAgentClientId;
  agent: RegExp;
}> = [
  // Host-specific requests must take precedence over the generic OpenClaw alias.
  { clientId: DEV_WAKE_VPS_WORKER, agent: /\bopenclaw-vps-chatgpt-wake-dev\b/i },
  { clientId: "openclaw-dell-chatgpt-wake-dev", agent: /\bopenclaw-dell-chatgpt-wake-dev\b/i },
  { clientId: "openclaw-dell-admcst001-dev", agent: /\bopenclaw-dell-admcst001-dev\b/i },
  { clientId: OPENCLAW_TRAVELINTRIPS_TOOLS_DEV_CLIENT_ID, agent: /\bopenclaw-travelintrips-tools-dev\b/i },
  { clientId: OPENCLAW_TRAVELINTRIPS_DEV_CLIENT_ID, agent: /openclaw-travelintrips-dev|openclaw[\s-]*travelintrips[\s-]*dev|travelintrips[\s-]*dev/i },
  { clientId: OPENCLAW_VMSC_CHATGPT_CLIENT_ID, agent: /openclaw-vmsc-chatgpt-wake-dev|vmsc[\s-]*chatgpt/i },
  { clientId: "openclaw-pc-worker-dell-browser", agent: /\b(?:openclaw-pc-worker-dell-browser|dell-browser)\b/i },
  { clientId: "openclaw-pc-worker-dell-recovery", agent: /\b(?:openclaw-pc-worker-dell-recovery|dell-recovery)\b/i },
  { clientId: "openclaw-pc-worker-dell-verifier", agent: /\b(?:openclaw-pc-worker-dell-verifier|dell-verifier)\b/i },
  { clientId: OPENCLAW_PCHP_DEV_CLIENT_ID, agent: /\bopenclaw-pchp-dev\b|\bpchp\b|\bpc[\s-]*hp\b/i },
  { clientId: OPENCLAW_PC_DEV_CLIENT_ID, agent: /\bopenclaw-pc-worker-dev\b|\bopen\s*claw[\s-]*pc[\s-]*dev\b|\b(?:dell|pc\s+dell)\b/i },
  { clientId: OPENCLAW_PC_CLIENT_ID, agent: /\bopen\s*claw[\s-]*(?:pc|windows)\b|\b(?:pc|windows)[\s-]*open\s*claw\b/i },
  { clientId: OPENCLAW_VPS_CLIENT_ID, agent: /\bopen\s*claw[\s-]*vps\b|\bvps[\s-]*open\s*claw\b/i },
  { clientId: OPENCLAW_AGENT_CLIENT_ID, agent: /\bopen\s*claw\b|\bopenclaw\b/i },
  { clientId: OPENHANDS_AGENT_CLIENT_ID, agent: /\bopen\s*hands\b|\bopenhands\b/i },
  { clientId: N8N_AGENT_CLIENT_ID, agent: /\bn8n\b/i },
];

const DELEGATION_VERB =
  /\b(gunakan|pakai|gunakanlah|jalankan|suruh|minta|delegasikan|delegate|route|rutekan|via|melalui|dengan)\b/i;

export class ExternalAgentDispatchError extends Error {
  constructor(
    public readonly code:
      | "UNKNOWN_AGENT"
      | "AGENT_UNAVAILABLE"
      | "CAPABILITY_DENIED",
    message: string,
  ) {
    super(message);
    this.name = "ExternalAgentDispatchError";
  }
}

export function explainExternalAgentAvailability(
  registry: Awaited<ReturnType<typeof getExternalAgentRegistrySnapshot>>,
  candidateIds: readonly string[],
): string {
  const details = candidateIds.map((clientId) => {
    const worker = registry.find((item) => item.clientId === clientId);
    if (!worker) return `${clientId}: NOT_REGISTERED (worker tidak terdaftar dalam snapshot registry)`;
    if (worker.presenceState !== "ACTIVE") {
      return `${clientId}: OFFLINE_OR_LEASE_EXPIRED (heartbeat tidak aktif atau lease kedaluwarsa)`;
    }
    if (worker.reportedHealth !== "healthy") {
      return `${clientId}: UNHEALTHY (health=${worker.reportedHealth})`;
    }
    if (!worker.eligible) {
      return `${clientId}: INELIGIBLE (registry menolak kelayakan worker)`;
    }
    if (worker.availableSlots !== undefined && worker.availableSlots <= 0) {
      return `${clientId}: AT_CAPACITY (slot eksekusi habis)`;
    }
    return `${clientId}: ELIGIBLE (worker tersedia; periksa pemilihan routing atau izin tugas)`;
  });
  return details.join("; ");
}

export function detectExplicitExternalAgentClientId(
  message: string,
): ExternalAgentClientId | null {
  const text = message.trim();
  if (!text || !DELEGATION_VERB.test(text)) return null;

  // Merely mentioning OpenClaw while asking for repository changes must not
  // hijack the coding route. Explicit delegation to OpenClaw is still allowed.
  if (/\b(?:perbaiki|implementasikan|buat|patch|ubah|fix|coding)\b/i.test(text) &&
      /\b(?:github|repo(?:sitory)?|pull request|\bpr\b)\b/i.test(text) &&
      !/\b(?:suruh|delegasikan|delegate|gunakan|pakai)\s+(?:agent\s+)?open\s*claw\b/i.test(text)) {
    return null;
  }

  for (const candidate of EXPLICIT_AGENT_PATTERNS) {
    if (candidate.agent.test(text)) return candidate.clientId;
  }
  return null;
}

export function requiredCapabilityForExternalAgent(
  clientId: ExternalAgentClientId,
): string {
  return REQUIRED_CAPABILITY[clientId];
}

export function isDevChatGptWakeInstruction(instruction: string): boolean {
  return /^DEV_CHATGPT_WAKE_V1 conversation=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12} event=[a-f0-9]{64} challenge=[a-f0-9]{64}$/i.test(instruction)
    || /^DEV_CHATGPT_WAKE_V2 conversation=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12} event=[a-f0-9]{64} challenge=[a-f0-9]{64} task=[A-Za-z0-9_-]{1,4096}$/i.test(instruction);
}

export async function dispatchExternalAgentWork(input: {
  clientId: string;
  instruction: string;
  taskId?: string | null;
  source?: string;
  metadata?: Record<string, unknown>;
  /** Stable server-derived ID; ensures each browser wake event is queued at most once. */
  externalCommandId?: string;
  /** Server-side atomic GPT02 proof, never taken from metadata_json. */
  gpt02AtomicProof?: Gpt02AtomicWakeProof;
}) {
  // Preserve the public legacy OpenClaw alias while routing new work to a
  // healthy, host-specific executor. Only new jobs are redirected here;
  // already claimed jobs require separate lease/idempotency handling.
  const registry = await getExternalAgentRegistrySnapshot();
  let resolvedClientId = input.clientId;
  // MCP adapters may pass the generic OpenClaw alias even when the actual
  // instruction names a concrete DEV executor. Respect that explicit target
  // before any sticky-leader or failover selection. Never silently substitute
  // an unrelated PC or legacy GCP worker.
  const pinnedDevWorker = input.metadata?.explicitWorkerTarget === true &&
    (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(input.clientId);
  const explicitlyNamesDellWakeDev = /\bopenclaw-dell-chatgpt-wake-dev\b/i.test(input.instruction);
  if (!pinnedDevWorker && explicitlyNamesDellWakeDev &&
      (input.clientId === OPENCLAW_AGENT_CLIENT_ID ||
       (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(input.clientId))) {
    resolvedClientId = "openclaw-dell-chatgpt-wake-dev";
  }
  const explicitlyNamesTravelintripsDev =
    /\bopenclaw-travelintrips-dev\b|\bopenclaw[\s-]*travelintrips[\s-]*dev\b/i.test(input.instruction);
  if (!pinnedDevWorker && explicitlyNamesTravelintripsDev &&
      (input.clientId === OPENCLAW_AGENT_CLIENT_ID ||
       (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(input.clientId))) {
    resolvedClientId = OPENCLAW_TRAVELINTRIPS_DEV_CLIENT_ID;
  }
  if (resolvedClientId === OPENCLAW_AGENT_CLIENT_ID ||
      (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(resolvedClientId)) {
    const serverMonitor = input.clientId === OPENCLAW_AGENT_CLIENT_ID &&
      input.metadata?.openClawExecutionProfile === "monitor-direct";
    // A specifically requested, healthy PC must not be silently replaced by
    // the sticky chat leader. Generic OpenClaw requests retain sticky routing.
    const explicitlyNamesPrimary =
      /\b(?:pc\s+travelintrips|travelintrips[ -]pc|clientid\s*[:=]\s*openclaw-pc-worker\b)/i.test(input.instruction);
    const explicitPc = (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(input.clientId)
      && input.metadata?.explicitWorkerTarget === true;
    // The public generic OpenClaw alias is used by MCP even for a named PC.
    // Do not let the sticky leader silently override a requested physical PC.
    // A physical PC name identifies the destination machine, not a requirement
    // to use worker-1. When worker-1 is offline, an eligible sibling PC worker
    // must be allowed to execute the command on the same PC.
    const explicitlyNamesDevPc = /\bopenclaw-pc-worker-dev\b|\bopen\s*claw[\s-]*pc[\s-]*dev\b|\b(?:dell|pc\s+dell)\b/i.test(input.instruction);
    const targetPc = (explicitPc || explicitlyNamesDevPc) && (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(input.clientId)
      ? input.clientId
      : explicitlyNamesDevPc ? OPENCLAW_PC_DEV_CLIENT_ID : null;
    if (pinnedDevWorker && !registry.some((worker) => worker.clientId === input.clientId && worker.eligible)) {
      throw new ExternalAgentDispatchError("AGENT_UNAVAILABLE", `Explicit DEV worker ${input.clientId} is not eligible. Dispatch rejected without fallback.`);
    }
    const preferred = pinnedDevWorker ? input.clientId : serverMonitor
      ? selectOpenClawExecutor(registry, { preferServer: true })
      : targetPc && registry.some((worker) => worker.clientId === targetPc && worker.eligible)
        ? targetPc
        : explicitlyNamesPrimary || !targetPc
          ? await chooseActivePc(registry)
          : null;
    // Do not route server-only monitoring to a PC that cannot execute it.
    if (serverMonitor && !preferred) {
      throw new ExternalAgentDispatchError(
        "AGENT_UNAVAILABLE",
        "No eligible VPS OpenClaw worker for direct API monitoring.",
      );
    }
    if (!preferred) {
      throw new ExternalAgentDispatchError("AGENT_UNAVAILABLE", "Tidak ada worker OpenClaw yang dapat dipilih. " + explainExternalAgentAvailability(registry, OPENCLAW_PC_CLIENT_IDS) + ". Perintah tidak dieksekusi.");
    }
    resolvedClientId = preferred;
  }
  const rule = getExternalAgentRule(resolvedClientId);
  if (!rule) {
    throw new ExternalAgentDispatchError(
      "UNKNOWN_AGENT",
      "External agent is not registered in AI Core policy.",
    );
  }

  // Separate fixed-grammar read-only hostname lane. Never reinterpret a browser
  // wake, general shell request, or caller-supplied capability as this lane.
  if (resolvedClientId === OPENCLAW_TRAVELINTRIPS_TOOLS_DEV_CLIENT_ID) {
    if (input.source !== "ai-core-chat" ||
        !/^@?\s*cek hostname pc travelintrips$/i.test(input.instruction.trim()) ||
        input.metadata?.["capability"] === "chatgpt:wake") {
      throw new ExternalAgentDispatchError(
        "CAPABILITY_DENIED", "DEV_HOSTNAME_PREFLIGHT_REQUIRED: only the exact read-only hostname command is permitted.",
      );
    }
  }
  const requiredCapability = requiredCapabilityForExternalAgent(
    resolvedClientId as ExternalAgentClientId,
  );
  const routingDecision = resolvedClientId === input.clientId ? "requested" : "redirected";
  const routeAudit = { requestedClientId: input.clientId, resolvedClientId, requiredCapability, routingDecision };
  console.info("AI_CORE_DEV_DISPATCH_ROUTE", JSON.stringify({ ...routeAudit, denialCode: null }));
  if (!rule.capabilities.some((capability) => capability === requiredCapability)) {
    console.warn("AI_CORE_DEV_DISPATCH_DENIED", JSON.stringify({ ...routeAudit, denialCode: "CAPABILITY_DENIED" }));
    throw new ExternalAgentDispatchError(
      "CAPABILITY_DENIED",
      `SOP/CAPABILITY_DENIED: worker ${resolvedClientId} tidak diizinkan menggunakan capability ${requiredCapability}. Perintah tidak dieksekusi.`,
    );
  }

  // This model-free worker only accepts a server-authorized, challenge-bound
  // browser wake. V2 may carry a base64url-encoded operator task, but it remains
  // structurally bound to the exact conversation, event and server challenge.
  const isDevChatGptWake = isDevChatGptWakeInstruction(input.instruction);
  const isDedicatedDevWakeWorker =
    resolvedClientId === OPENCLAW_TRAVELINTRIPS_DEV_CLIENT_ID ||
    resolvedClientId === "openclaw-dell-chatgpt-wake-dev" ||
    resolvedClientId === OPENCLAW_PC2_CLIENT_ID ||
    resolvedClientId === OPENCLAW_VMSC_CHATGPT_CLIENT_ID ||
    resolvedClientId === DEV_WAKE_VPS_WORKER ||
    // PCHP also runs bounded tools: make it a dedicated browser worker only for signed DEV wake.
    (resolvedClientId === OPENCLAW_PCHP_DEV_CLIENT_ID && isDevChatGptWake);
  if (isDedicatedDevWakeWorker &&
      (!isDevChatGptWake || input.source !== "ai-core" ||
       input.metadata?.["capability"] !== "chatgpt:wake" ||
       !rule.capabilities.some((capability: string) => capability === "chatgpt:wake"))) {
    console.warn("AI_CORE_DEV_DISPATCH_DENIED", JSON.stringify({ ...routeAudit, denialCode: "DEV_CHATGPT_WAKE_PREFLIGHT_REQUIRED" }));
    throw new ExternalAgentDispatchError(
      "CAPABILITY_DENIED",
      "DEV_CHATGPT_WAKE_PREFLIGHT_REQUIRED: issue a server-authorized challenge-bound DEV_CHATGPT_WAKE_V1/V2 command; do not queue natural language on a model-free worker.",
    );
  }

  if (resolvedClientId === DEV_WAKE_VPS_WORKER) {
    const binding = readDevWakeBinding(input.metadata?.["wakeBinding"]);
    if (!isDevWakeRuntime() || !binding || binding.workerId !== DEV_WAKE_VPS_WORKER ||
        input.metadata?.["conversationId"] !== binding.ownerChannel ||
        input.metadata?.["targetConversationId"] !== binding.targetConversationId ||
        input.metadata?.["explicitWorkerTarget"] !== true || input.metadata?.["devOnly"] !== true) {
      throw new ExternalAgentDispatchError("CAPABILITY_DENIED", "VPS_DEV_WAKE_EXACT_BINDING_REQUIRED");
    }
    const config = await loadDevWakeRuntimeConfig().catch(() => null);
    const target = config && resolveConfiguredDevWakeTarget(config, binding);
    if (!target?.wakeBinding || target.workerId !== DEV_WAKE_VPS_WORKER ||
        target.wakeBinding.browserProfile !== binding.browserProfile ||
        target.wakeBinding.bindingFingerprint !== binding.bindingFingerprint) {
      throw new ExternalAgentDispatchError("CAPABILITY_DENIED", "VPS_DEV_WAKE_ACTIVE_BINDING_REQUIRED");
    }
  }

  // A browser-write capability must be explicitly granted to one of the isolated
  // DEV wake workers. Generic bounded tools never imply typing rights.
  if (input.metadata?.["capability"] === "chatgpt:wake" && (
      !isDedicatedDevWakeWorker ||
      input.source !== "ai-core" ||
      !rule.capabilities.some(capability => capability === "chatgpt:wake") ||
      !isDevChatGptWake)) {
    throw new ExternalAgentDispatchError("CAPABILITY_DENIED", "DEV browser wake permission denied");
  }

  const agent = registry.find((item) => item.clientId === resolvedClientId);
  const selectedIsPc = (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(resolvedClientId);
  if (rule.source === "openclaw" && (!agent?.eligible ||
    (!selectedIsPc && agent.availableSlots !== undefined && agent.availableSlots <= 0))) {
    throw new ExternalAgentDispatchError("AGENT_UNAVAILABLE", "Worker yang dipilih tidak dapat menjalankan tugas. " + explainExternalAgentAvailability(registry, [resolvedClientId]) + ". Perintah tidak dieksekusi.");
  }
  const coldStart = !agent?.eligible;

  // Defend against an unrelated internal caller giving the atomic proof to a
  // generic worker; proof cannot elevate worker capability or authority.
  if (input.gpt02AtomicProof && (
      resolvedClientId !== "openclaw-dell-chatgpt-wake-dev" ||
      input.source !== "ai-core" ||
      input.metadata?.["capability"] !== "chatgpt:wake" ||
      input.metadata?.["conversationId"] !== input.gpt02AtomicProof.pairing.ownerChannel ||
      input.metadata?.["targetConversationId"] !== input.gpt02AtomicProof.pairing.targetConversationId ||
      input.metadata?.["wakeBinding"] == null)) {
    throw new ExternalAgentDispatchError("CAPABILITY_DENIED", "GPT02_PARTIAL_ATOMIC_DISPATCH_SCOPE_INVALID");
  }
  const externalCommandId = input.externalCommandId ?? `ai-core-agent-${randomUUID()}`;
  const submitted = await submitCodingBridgeCommand({
    externalCommandId,
    instruction: input.instruction,
    ...(input.gpt02AtomicProof ? {gpt02AtomicProof:input.gpt02AtomicProof} : {}),
    taskId: input.taskId ?? null,
    source: input.source ?? "ai-core",
    commandType: "EXTERNAL_AGENT_WORK",
    assignedClientId: resolvedClientId,
    authority: {
      authority: "ai-core",
      policyVersion: EXTERNAL_AGENT_POLICY_VERSION,
      clientId: resolvedClientId,
      role: rule.role,
      capabilities: [...rule.capabilities],
      permissions: { ...rule.permissions },
    },
    metadata: {
      ...(input.metadata ?? {}),
      // Server-owned DEV SOP accompanies the direct OpenClaw command; never trust
      // a caller-supplied SOP, and never treat it as additional authorization.
      ...(resolvedClientId.startsWith("openclaw-") &&
          (input.metadata?.["environment"] === "development" ||
           resolvedClientId.endsWith("-dev"))
        ? { operationalSop: AI_CORE_BLOCKER_SOP, operationalSopSource: "ai-core-server" }
        : {}),
      requestedAt: new Date().toISOString(),
      executionBoundary: "role-scoped",
      requiredCapability,
      coldStart,
      criticalActionsRequireAiCoreApproval: true,
    },
  });

  return {
    clientId: resolvedClientId,
    command: submitted.command,
    created: submitted.created,
  };
}

export async function getExternalAgentWorkState(commandId: string) {
  return getCodingBridgeCommandExecutionState(commandId);
}