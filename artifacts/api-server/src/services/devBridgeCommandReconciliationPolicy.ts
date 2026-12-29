import { createHash } from "node:crypto";

export const DEV_BRIDGE_RECONCILIATION_WORKER = "openclaw-dell-chatgpt-wake-dev";
export const DEV_BRIDGE_RECONCILIATION_MIN_AGE_MS = 24 * 60 * 60 * 1000;

const EXPECTED_CAPABILITIES = ["chatgpt:wake", "device:hostname", "tools:bounded"] as const;
const EXPECTED_PERMISSION_KEYS = [
  "codingWorkspaceWrite",
  "gitCommit",
  "gitPush",
  "productionDeploy",
] as const;

export type BridgeReconciliationResponse = {
  id?: string;
  kind: string;
  acknowledgedAt?: string | Date | null;
};

export type BridgeReconciliationCommandSnapshot = {
  id: string;
  externalCommandId: string;
  source: string;
  commandType: string;
  status: string;
  taskId: string | null;
  instruction: string;
  createdAt: string | Date;
  metadata: Record<string, unknown>;
  authority: Record<string, unknown>;
  responses: BridgeReconciliationResponse[];
};

export type BridgeReconciliationDecision =
  | { eligible: true; outcome: "CANCELLED_NOT_EXECUTED"; fingerprint: string; reasonCode: "STALE_UNCLAIMED_DEV_WAKE" }
  | { eligible: false; outcome: "HOLD"; fingerprint: string; reasonCode: string };

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const digest = /^[a-f0-9]{64}$/i;
const worker = DEV_BRIDGE_RECONCILIATION_WORKER;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validTimestamp(value: string | Date): number | null {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function canonicalTimestamp(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  const time = validTimestamp(value);
  return time === null ? String(value) : new Date(time).toISOString();
}

function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value).sort().map(key => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

function stableSnapshot(command: BridgeReconciliationCommandSnapshot): string {
  return JSON.stringify(canonicalize({
    id: command.id,
    externalCommandId: command.externalCommandId,
    source: command.source,
    commandType: command.commandType,
    status: command.status,
    taskId: command.taskId,
    instruction: command.instruction,
    createdAt: canonicalTimestamp(command.createdAt),
    metadata: command.metadata,
    authority: command.authority,
    responses: command.responses.map(response => ({
      id: response.id ?? null,
      kind: response.kind,
      acknowledgedAt: canonicalTimestamp(response.acknowledgedAt),
    })),
  }));
}

export function fingerprintDevBridgeReconciliationSnapshot(
  command: BridgeReconciliationCommandSnapshot,
): string {
  return createHash("sha256").update(stableSnapshot(command)).digest("hex");
}

function hasExactStringSet(value: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(value) || value.length !== expected.length ||
      !value.every(item => typeof item === "string")) return false;
  const actual = value as string[];
  return new Set(actual).size === actual.length &&
    expected.every(item => actual.includes(item));
}

function hasExactWakeBinding(metadata: Record<string, unknown>): boolean {
  const binding = metadata["wakeBinding"];
  return isRecord(binding) &&
    binding["version"] === 1 &&
    binding["accountAlias"] === "GPT02" &&
    binding["ownerChannel"] === metadata["conversationId"] &&
    binding["targetConversationId"] === metadata["targetConversationId"] &&
    binding["workerId"] === worker &&
    binding["browserProfile"] === "gpt02-dell-dev" &&
    typeof binding["bindingFingerprint"] === "string" &&
    digest.test(binding["bindingFingerprint"]);
}

function hasExactInstruction(command: BridgeReconciliationCommandSnapshot): boolean {
  const metadata = command.metadata;
  const target = metadata["targetConversationId"];
  const eventId = metadata["eventId"];
  const challenge = metadata["assistantAttestationChallenge"];
  const requestedHash = metadata["requestedInstructionHash"];
  const correlationId = metadata["correlationId"];
  if (typeof target !== "string" || typeof eventId !== "string" ||
      typeof challenge !== "string" || typeof requestedHash !== "string" ||
      typeof correlationId !== "string" ||
      !digest.test(eventId) || !digest.test(challenge) || !digest.test(requestedHash) ||
      correlationId !== "gpt02-partial:" + eventId.slice(0, 48)) return false;

  const match = new RegExp(
    "^DEV_CHATGPT_WAKE_V2 conversation=" + target +
    " event=" + eventId + " challenge=" + challenge + " task=([A-Za-z0-9_-]{1,5462})$",
  ).exec(command.instruction);
  if (!match) return false;
  try {
    const encoded = match[1]!;
    const decoded = Buffer.from(encoded, "base64url");
    if (decoded.length < 1 || decoded.length > 4096 || decoded.toString("base64url") !== encoded) return false;
    return createHash("sha256").update(decoded).digest("hex") === requestedHash;
  } catch {
    return false;
  }
}

/**
 * Pure fail-closed eligibility check. It never changes command or response state.
 * A preview can only recommend an administrative tombstone; it cannot complete,
 * acknowledge, replay, or rewrite the historical command.
 */
export function assessDevBridgeCommandReconciliation(input: {
  command: BridgeReconciliationCommandSnapshot;
  now?: number;
  minimumAgeMs?: number;
}): BridgeReconciliationDecision {
  const command = input.command;
  const metadata = command.metadata;
  const authority = command.authority;
  const createdAt = validTimestamp(command.createdAt);
  const now = input.now ?? Date.now();
  const minimumAgeMs = input.minimumAgeMs ?? DEV_BRIDGE_RECONCILIATION_MIN_AGE_MS;

  const fingerprint = fingerprintDevBridgeReconciliationSnapshot(command);
  const hold = (reasonCode: string): BridgeReconciliationDecision => ({
    eligible: false, outcome: "HOLD", fingerprint, reasonCode,
  });

  if (!uuid.test(command.id)) return hold("COMMAND_ID_INVALID");
  if (!command.externalCommandId.startsWith("dev-chatgpt-wake:") ||
      !digest.test(command.externalCommandId.slice("dev-chatgpt-wake:".length))) return hold("EXTERNAL_ID_INVALID");
  if (command.source !== "ai-core" || command.commandType !== "EXTERNAL_AGENT_WORK") return hold("SOURCE_OR_TYPE_MISMATCH");
  if (command.status !== "RECEIVED") return hold("COMMAND_NOT_RECEIVED");
  if (command.taskId !== null) return hold("TASK_LINKED_COMMAND_DENIED");
  if (metadata["assignedClientId"] !== worker) return hold("WORKER_MISMATCH");
  if (metadata["capability"] !== "chatgpt:wake" || metadata["devOnly"] !== true ||
      metadata["explicitWorkerTarget"] !== true) return hold("DEV_WAKE_SCOPE_INVALID");
  if (typeof metadata["conversationId"] !== "string" ||
      !/^ai-engine-oauth:[a-f0-9]{64}$/i.test(metadata["conversationId"])) return hold("OWNER_CHANNEL_INVALID");
  if (typeof metadata["targetConversationId"] !== "string" || !uuid.test(metadata["targetConversationId"])) {
    return hold("TARGET_CONVERSATION_INVALID");
  }
  if (!hasExactWakeBinding(metadata)) return hold("WAKE_BINDING_MISMATCH");
  if (!hasExactInstruction(command)) return hold("INSTRUCTION_BINDING_INVALID");
  if (metadata["claimToken"] !== undefined || metadata["claimLeaseExpiresAt"] !== undefined ||
      metadata["claimedBy"] !== undefined || metadata["claimedAt"] !== undefined) {
    return hold("CLAIM_EVIDENCE_PRESENT");
  }
  if (authority["authority"] !== "ai-core" ||
      authority["clientId"] !== worker ||
      authority["role"] !== "bounded_device_executor" ||
      authority["policyVersion"] !== 1 ||
      !hasExactStringSet(authority["capabilities"], EXPECTED_CAPABILITIES) ||
      !isRecord(authority["permissions"]) ||
      !hasExactStringSet(Object.keys(authority["permissions"]), EXPECTED_PERMISSION_KEYS) ||
      authority["permissions"]["productionDeploy"] !== false ||
      authority["permissions"]["gitPush"] !== false ||
      authority["permissions"]["gitCommit"] !== false ||
      authority["permissions"]["codingWorkspaceWrite"] !== false) {
    return hold("AUTHORITY_SCOPE_INVALID");
  }
  if (command.responses.length !== 1 || command.responses[0]?.kind !== "ACK") {
    return hold("EXECUTION_OR_TERMINAL_EVIDENCE_PRESENT");
  }
  if (command.responses[0]?.acknowledgedAt != null) return hold("ACK_ALREADY_CONSUMED");
  if (createdAt === null || !Number.isFinite(now) || now < createdAt) return hold("TIMESTAMP_INVALID");
  if (!Number.isFinite(minimumAgeMs) || minimumAgeMs < 60_000 || now - createdAt < minimumAgeMs) {
    return hold("COMMAND_NOT_STALE");
  }

  return {
    eligible: true,
    outcome: "CANCELLED_NOT_EXECUTED",
    fingerprint,
    reasonCode: "STALE_UNCLAIMED_DEV_WAKE",
  };
}
