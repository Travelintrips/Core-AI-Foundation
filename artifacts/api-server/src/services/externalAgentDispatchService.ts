import { randomUUID } from "node:crypto";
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
export const OPENCLAW_PC_DEV_CLIENT_ID = "openclaw-pc-worker-dev" as const;
export const OPENCLAW_PC_CLIENT_ID = "openclaw-pc-worker" as const;
export const OPENCLAW_PC2_CLIENT_ID = "openclaw-pc-worker-2" as const;
export const OPENCLAW_PC3_CLIENT_ID = "openclaw-pc-worker-3" as const;
export const OPENHANDS_AGENT_CLIENT_ID = "gcp-openhands-coder" as const;
export const N8N_AGENT_CLIENT_ID = "gcp-n8n-automation" as const;

const REQUIRED_CAPABILITY: Record<ExternalAgentClientId, string> = {
  [OPENCLAW_AGENT_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_VPS_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_PC_DEV_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_PC_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_PC2_CLIENT_ID]: "tools:bounded",
  [OPENCLAW_PC3_CLIENT_ID]: "tools:bounded",
  [OPENHANDS_AGENT_CLIENT_ID]: "coding:workspace",
  [N8N_AGENT_CLIENT_ID]: "workflow:automation",
};

const EXPLICIT_AGENT_PATTERNS: Array<{
  clientId: ExternalAgentClientId;
  agent: RegExp;
}> = [
  // Host-specific requests must take precedence over the generic OpenClaw alias.
  { clientId: OPENCLAW_PC_CLIENT_ID, agent: /\bopen\s*claw[\s-]*(?:pc|windows)\b|\b(?:pc|windows)[\s-]*open\s*claw\b/i },
  { clientId: OPENCLAW_VPS_CLIENT_ID, agent: /\bopen\s*claw[\s-]*vps\b|\bvps[\s-]*open\s*claw\b/i },
  { clientId: OPENCLAW_AGENT_CLIENT_ID, agent: /\bopen\s*claw\b|\bopenclaw\b/i },
  { clientId: OPENHANDS_AGENT_CLIENT_ID, agent: /\bopen\s*hands\b|\bopenhands\b/i },
  { clientId: N8N_AGENT_CLIENT_ID, agent: /\bn8n\b/i },
];

const DELEGATION_VERB =
  /\b(gunakan|pakai|gunakanlah|jalankan|suruh|minta|delegasikan|delegate|route|rutekan|via|melalui|dengan)\b/i;

const EXTERNAL_AGENT_SOURCE_CHANGE =
  /\b(?:fix|perbaiki|ubah|change|modify|alter|revise|rewrite|replace|edit|patch|implement(?:asikan)?|refactor|tambah(?:kan)?|add|hapus|delete|remove|create|buat|update|write|tulis|generate|bangun)\b.{0,120}\b(?:kode|code|codebase|source|repository|repo|script|migration|powershell|bash|shell|typescript|javascript|python|golang|rust|java|csharp|api|endpoint|function|fungsi|class|module|modul|routing|intent|logic|alur|behavior|behaviour|bug|fitur|feature|test|tests|regression|src\/|artifacts\/|lib\/|routes\/|\.tsx?\b|\.jsx?\b|\.py\b|\.go\b|\.rs\b|\.java\b|\.cs\b|\.php\b)|\b(?:kode|code|codebase|source|repository|repo|script|migration|powershell|bash|shell|typescript|javascript|python|golang|rust|java|csharp|api|endpoint|function|fungsi|class|module|modul|routing|intent|logic|alur|behavior|behaviour|bug|fitur|feature|test|tests|regression|src\/|artifacts\/|lib\/|routes\/|\.tsx?\b|\.jsx?\b|\.py\b|\.go\b|\.rs\b|\.java\b|\.cs\b|\.php\b).{0,120}\b(?:fix|perbaiki|ubah|change|modify|alter|revise|rewrite|replace|edit|patch|implement(?:asikan)?|refactor|tambah(?:kan)?|add|hapus|delete|remove|create|buat|update|write|tulis|generate|bangun)\b/i;

const OPERATIONAL_STATUS_ONLY =
  /\b(?:status|health|heartbeat|presence|availability|uptime|metrics|logs?|results?|summary|report)\b/i;

const EXPLICIT_SOURCE_TARGET =
  /\b(?:kode|code|codebase|source(?:\s+code)?|file|script|migration|powershell|bash|shell|function|fungsi|class|module|modul|typescript|javascript|python|golang|rust|java|csharp|routing|intent|logic|alur|behavior|behaviour|bug|fitur|feature|src\/|artifacts\/|lib\/|routes\/|test\s+(?:file|case|suite|coverage|assertion))\b|\.(?:tsx?|jsx?|py|go|rs|java|cs|cpp|c|h|php)\b/i;

const NEGATED_SOURCE_CHANGE =
  /\b(?:jangan|tanpa|do\s+not|don't|never)\b[^.!?;\n]{0,180}|\bno\s+(?:need|reason|requirement)\s+to\b[^.!?;\n]{0,180}|\bno\s+(?:code|source(?:\s+code)?|repository|repo|file|script|migration|powershell|bash|shell|function|class|module|endpoint|api|changes?|edits?|patch(?:es)?|modifications?)\b[^.!?;\n]{0,180}/gi;

/** OpenClaw may review and execute checks, but may not author source code. */
export function isExternalAgentSourceCodeMutation(instruction: string): boolean {
  const affirmative = instruction
    .replace(NEGATED_SOURCE_CHANGE, " ")
    .trim();
  // Operational status/report updates may mention API, repository, or test
  // context without changing source. Do not mistake those for code authoring.
  if (
    OPERATIONAL_STATUS_ONLY.test(affirmative) &&
    !EXPLICIT_SOURCE_TARGET.test(affirmative)
  ) {
    return false;
  }
  return EXTERNAL_AGENT_SOURCE_CHANGE.test(affirmative);
}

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

export async function dispatchExternalAgentWork(input: {
  clientId: string;
  instruction: string;
  taskId?: string | null;
  externalCommandId?: string;
  source?: string;
  metadata?: Record<string, unknown>;
}) {
  if (isExternalAgentSourceCodeMutation(input.instruction)) {
    throw new ExternalAgentDispatchError(
      "CAPABILITY_DENIED",
      "POLICY_DENIED: OpenClaw is a reviewer/execution worker, not a source-code author. ChatGPT must prepare the code change through GitHub.",
    );
  }

  // Preserve the public legacy OpenClaw alias while routing new work to a
  // healthy, host-specific executor. Only new jobs are redirected here;
  // already claimed jobs require separate lease/idempotency handling.
  const registry = await getExternalAgentRegistrySnapshot();
  let resolvedClientId = input.clientId;
  if (input.clientId === OPENCLAW_AGENT_CLIENT_ID ||
      (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(input.clientId)) {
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
    const targetPc = explicitPc ? input.clientId : null;
    const preferred = serverMonitor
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

  const requiredCapability = requiredCapabilityForExternalAgent(
    resolvedClientId as ExternalAgentClientId,
  );
  if (!rule.capabilities.some((capability) => capability === requiredCapability)) {
    throw new ExternalAgentDispatchError(
      "CAPABILITY_DENIED",
      `SOP/CAPABILITY_DENIED: worker ${resolvedClientId} tidak diizinkan menggunakan capability ${requiredCapability}. Perintah tidak dieksekusi.`,
    );
  }

  const agent = registry.find((item) => item.clientId === resolvedClientId);
  const selectedIsPc = (OPENCLAW_PC_CLIENT_IDS as readonly string[]).includes(resolvedClientId);
  if (rule.source === "openclaw" && (!agent?.eligible ||
    (!selectedIsPc && agent.availableSlots !== undefined && agent.availableSlots <= 0))) {
    throw new ExternalAgentDispatchError("AGENT_UNAVAILABLE", "Worker yang dipilih tidak dapat menjalankan tugas. " + explainExternalAgentAvailability(registry, [resolvedClientId]) + ". Perintah tidak dieksekusi.");
  }
  const coldStart = !agent?.eligible;

  const externalCommandId = input.externalCommandId ?? `ai-core-agent-${randomUUID()}`;
  const submitted = await submitCodingBridgeCommand({
    externalCommandId,
    instruction: input.instruction,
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
