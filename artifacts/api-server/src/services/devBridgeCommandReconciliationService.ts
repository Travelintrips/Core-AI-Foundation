import { getSupabaseProjectUrl, getSupabaseServiceRoleKey } from "../lib/supabaseStorage.js";
import {
  assessDevBridgeCommandReconciliation,
  fingerprintDevBridgeReconciliationSnapshot,
  type BridgeReconciliationCommandSnapshot,
} from "./devBridgeCommandReconciliationPolicy.js";

export type DevBridgeReconciliationActor = { id: number; email: string; role: string };
export type DevBridgeReconciliationPreview =
  | { found: false; commandId: string }
  | {
      found: true; eligible: boolean; outcome: "CANCELLED_NOT_EXECUTED" | "HOLD";
      reasonCode: string; fingerprint: string; commandId: string; status: string;
      createdAt: string; workerId: string | null; responseKinds: string[]; ledgerEntryId: string | null;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function asString(value: unknown): string { return typeof value === "string" ? value : ""; }
function canonicalTimestamp(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : String(value);
}
function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
  return value;
}
function snapshotForRpc(command: BridgeReconciliationCommandSnapshot): Record<string, unknown> {
  return canonicalize({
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
  }) as Record<string, unknown>;
}

async function callDevReconciliationRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const url = getSupabaseProjectUrl(process.env);
  const key = getSupabaseServiceRoleKey(process.env);
  if (!url || !key) throw new Error("DEV Supabase RPC credentials are unavailable");
  if (process.env["APP_ENV"] !== "development" || process.env["NODE_ENV"] !== "development") {
    throw new Error("DEV reconciliation RPC is disabled outside development");
  }
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "https:" || parsedUrl.origin !== "https://xssrfshdrtdfupgqwfdw.supabase.co") {
    throw new Error("DEV reconciliation RPC origin does not match the approved CST-DEV project");
  }
  const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "Accept-Profile": "public",
      "Content-Profile": "public",
    },
    body: JSON.stringify(args),
    redirect: "error",
  });
  if (!response.ok) {
    // Do not include response bodies; PostgREST errors may contain schema details.
    throw new Error(`DEV reconciliation RPC ${name} failed with HTTP ${response.status}`);
  }
  try {
    return await response.json() as T;
  } catch {
    throw new Error(`DEV reconciliation RPC ${name} returned invalid JSON`);
  }
}

type OwnerPreviewRpcResult =
  | { found: false; commandId: string }
  | { found: true; snapshot: Record<string, unknown>; ledgerEntryId: string | null };

function parseIsoTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string" ||
      !/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(Date.parse(value)).toISOString() !== value) {
    throw new Error("DEV Owner preview RPC returned invalid " + field);
  }
  return value;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

function commandSnapshotFromRpc(value: unknown, expectedCommandId: string): BridgeReconciliationCommandSnapshot {
  if (!isRecord(value)) throw new Error("DEV Owner preview RPC returned a non-object snapshot");
  const requiredStrings = ["id", "externalCommandId", "source", "commandType", "status", "instruction"] as const;
  for (const field of requiredStrings) {
    if (typeof value[field] !== "string" || value[field].length === 0) {
      throw new Error("DEV Owner preview RPC returned invalid " + field);
    }
  }
  if (value["id"] !== expectedCommandId) throw new Error("DEV Owner preview RPC command ID mismatch");
  if (value["taskId"] !== null && !isUuid(value["taskId"])) throw new Error("DEV Owner preview RPC returned invalid taskId");
  if (!isRecord(value["metadata"]) || !isRecord(value["authority"])) throw new Error("DEV Owner preview RPC returned invalid metadata or authority");
  if (!Array.isArray(value["responses"])) throw new Error("DEV Owner preview RPC returned invalid responses");
  const responses = value["responses"].map((item, index) => {
    if (!isRecord(item) || !isUuid(item["id"]) || typeof item["kind"] !== "string" || item["kind"].length === 0) {
      throw new Error("DEV Owner preview RPC returned invalid response " + index);
    }
    const acknowledgedAt = item["acknowledgedAt"];
    if (acknowledgedAt !== null) {
      return { id: item["id"], kind: item["kind"], acknowledgedAt: parseIsoTimestamp(acknowledgedAt, "responses[" + index + "].acknowledgedAt") };
    }
    return { id: item["id"], kind: item["kind"], acknowledgedAt: null };
  });
  return {
    id: value["id"] as string,
    externalCommandId: value["externalCommandId"] as string,
    source: value["source"] as string,
    commandType: value["commandType"] as string,
    status: value["status"] as string,
    taskId: value["taskId"] as string | null,
    instruction: value["instruction"] as string,
    createdAt: parseIsoTimestamp(value["createdAt"], "createdAt"),
    metadata: value["metadata"] as Record<string, unknown>,
    authority: value["authority"] as Record<string, unknown>,
    responses,
  };
}

async function loadOwnerPreview(commandId: string): Promise<
  | { found: false; commandId: string }
  | { found: true; command: BridgeReconciliationCommandSnapshot; ledgerEntryId: string | null }
> {
  const result: unknown = await callDevReconciliationRpc<unknown>(
    "preview_dev_bridge_command_reconciliation_rpc",
    { p_command_id: commandId },
  );
  if (!isRecord(result) || typeof result["found"] !== "boolean" || result["commandId"] !== commandId) {
    throw new Error("DEV Owner preview RPC returned an invalid response envelope");
  }
  if (result["found"] === false) {
    if (result["snapshot"] !== undefined || result["ledgerEntryId"] !== undefined) throw new Error("DEV Owner preview RPC mixed found=false with snapshot fields");
    return { found: false, commandId };
  }
  if (!isRecord(result["snapshot"])) throw new Error("DEV Owner preview RPC returned an invalid snapshot");
  const ledgerEntryId = result["ledgerEntryId"];
  if (ledgerEntryId !== null && (typeof ledgerEntryId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ledgerEntryId))) {
    throw new Error("DEV Owner preview RPC returned an invalid ledger entry ID");
  }
  return { found: true, command: commandSnapshotFromRpc(result["snapshot"], commandId), ledgerEntryId };
}
function buildPreview(
  command: BridgeReconciliationCommandSnapshot,
  decision: ReturnType<typeof assessDevBridgeCommandReconciliation>,
  ledgerEntryId: string | null,
): DevBridgeReconciliationPreview {
  return {
    found: true, eligible: decision.eligible,
    outcome: decision.eligible ? decision.outcome : "HOLD",
    reasonCode: decision.reasonCode, fingerprint: decision.fingerprint,
    commandId: command.id, status: command.status,
    createdAt: command.createdAt instanceof Date ? command.createdAt.toISOString() : command.createdAt,
    workerId: typeof command.metadata["assignedClientId"] === "string" ? String(command.metadata["assignedClientId"]) : null,
    responseKinds: command.responses.map(response => response.kind), ledgerEntryId,
  };
}

export async function previewDevBridgeCommandReconciliation(commandId: string): Promise<DevBridgeReconciliationPreview> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(commandId)) {
    throw new Error("DEV Owner preview received an invalid command UUID");
  }
  const normalizedCommandId = commandId.toLowerCase();
  const loaded = await loadOwnerPreview(normalizedCommandId);
  if (!loaded.found) return { found: false, commandId: normalizedCommandId };
  const decision = assessDevBridgeCommandReconciliation({ command: loaded.command });
  return buildPreview(loaded.command, decision, loaded.ledgerEntryId);
}

export type RecordDevBridgeCommandReconciliationInput = {
  commandId: string; expectedFingerprint: string; reason: string; actor: DevBridgeReconciliationActor;
};
export type RecordDevBridgeCommandReconciliationResult =
  | { recorded: false; code: "NOT_FOUND" | "HOLD" | "STALE_SNAPSHOT" | "ALREADY_RECONCILED"; reasonCode?: string; fingerprint?: string }
  | { recorded: true; alreadyRecorded: boolean; ledgerEntryId: string; commandId: string; outcome: "CANCELLED_NOT_EXECUTED"; fingerprint: string };

function parseRecordDevBridgeCommandReconciliationResult(
  value: unknown,
  expectedCommandId: string,
  expectedFingerprint: string,
): RecordDevBridgeCommandReconciliationResult {
  if (!isRecord(value) || typeof value["recorded"] !== "boolean") {
    throw new Error("DEV reconciliation RPC returned an invalid record response");
  }
  if (value["recorded"] === false) {
    if (value["ledgerEntryId"] !== undefined || value["alreadyRecorded"] !== undefined || value["commandId"] !== undefined || value["outcome"] !== undefined) {
      throw new Error("DEV reconciliation RPC mixed failure and success fields");
    }
    const code = value["code"];
    if (code !== "NOT_FOUND" && code !== "HOLD" && code !== "STALE_SNAPSHOT" && code !== "ALREADY_RECONCILED") {
      throw new Error("DEV reconciliation RPC returned an unknown record result code");
    }
    if (value["reasonCode"] !== undefined && typeof value["reasonCode"] !== "string") {
      throw new Error("DEV reconciliation RPC returned an invalid reason code");
    }
    if (value["fingerprint"] !== undefined &&
        (typeof value["fingerprint"] !== "string" || !/^[a-f0-9]{64}$/.test(value["fingerprint"]))) {
      throw new Error("DEV reconciliation RPC returned an invalid fingerprint");
    }
    return {
      recorded: false,
      code,
      ...(typeof value["reasonCode"] === "string" ? { reasonCode: value["reasonCode"] } : {}),
      ...(typeof value["fingerprint"] === "string" ? { fingerprint: value["fingerprint"] } : {}),
    };
  }
  if (value["alreadyRecorded"] !== true && value["alreadyRecorded"] !== false) {
    throw new Error("DEV reconciliation RPC returned an invalid replay flag");
  }
  if (value["code"] !== undefined || value["reasonCode"] !== undefined) {
    throw new Error("DEV reconciliation RPC mixed success and failure fields");
  }
  if (value["commandId"] !== expectedCommandId.toLowerCase() ||
      value["outcome"] !== "CANCELLED_NOT_EXECUTED" ||
      value["fingerprint"] !== expectedFingerprint ||
      typeof value["ledgerEntryId"] !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value["ledgerEntryId"])) {
    throw new Error("DEV reconciliation RPC returned an inconsistent record result");
  }
  return {
    recorded: true,
    alreadyRecorded: value["alreadyRecorded"],
    ledgerEntryId: value["ledgerEntryId"],
    commandId: expectedCommandId,
    outcome: "CANCELLED_NOT_EXECUTED",
    fingerprint: expectedFingerprint,
  };
}

export async function recordDevBridgeCommandReconciliation(
  input: RecordDevBridgeCommandReconciliationInput,
): Promise<RecordDevBridgeCommandReconciliationResult> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.commandId) ||
      !Number.isSafeInteger(input.actor.id) || input.actor.id < 1 || input.actor.role !== "owner" ||
      !input.actor.email.trim() || input.reason.trim().length < 10 || input.reason.trim().length > 500 ||
      !/^[a-f0-9]{64}$/.test(input.expectedFingerprint)) {
    return { recorded: false, code: "HOLD", reasonCode: "OWNER_INPUT_INVALID" };
  }

  const normalizedCommandId = input.commandId.toLowerCase();
  const loaded = await loadOwnerPreview(normalizedCommandId);
  if (!loaded.found) return { recorded: false, code: "NOT_FOUND" };
  const command = loaded.command;
  const decision = assessDevBridgeCommandReconciliation({ command });
  if (!decision.eligible) {
    return { recorded: false, code: "HOLD", reasonCode: decision.reasonCode, fingerprint: decision.fingerprint };
  }
  if (decision.fingerprint !== input.expectedFingerprint) {
    return { recorded: false, code: "STALE_SNAPSHOT", fingerprint: decision.fingerprint };
  }

  const metadata = command.metadata;
  const evidence = {
    policy: "DEV_BRIDGE_RECONCILIATION_V1", commandId: command.id,
    externalCommandId: command.externalCommandId, source: command.source,
    commandType: command.commandType, priorStatus: command.status, taskId: command.taskId,
    createdAt: canonicalTimestamp(command.createdAt),
    workerId: metadata["assignedClientId"] ?? null,
    capability: metadata["capability"] ?? null,
    ownerChannel: metadata["conversationId"] ?? null,
    targetConversationId: metadata["targetConversationId"] ?? null,
    eventId: metadata["eventId"] ?? null,
    correlationId: metadata["correlationId"] ?? null,
    bindingFingerprint: isRecord(metadata["wakeBinding"]) ? metadata["wakeBinding"]["bindingFingerprint"] ?? null : null,
    responseIds: command.responses.map(response => response.id ?? null),
    responseKinds: command.responses.map(response => response.kind),
    commandSnapshotFingerprint: decision.fingerprint,
    priorCommandWasMutated: false, executionClaimObserved: false,
  };

  const rawResult = await callDevReconciliationRpc<unknown>(
    "record_dev_bridge_command_reconciliation_rpc",
    {
      p_command_id: normalizedCommandId,
      p_expected_snapshot: snapshotForRpc(command),
      p_expected_fingerprint: decision.fingerprint,
      p_reason: input.reason.trim(),
      p_actor_user_id: input.actor.id,
      p_actor_email: input.actor.email.trim(),
      p_evidence: evidence,
    },
  );
  return parseRecordDevBridgeCommandReconciliationResult(
    rawResult,
    normalizedCommandId,
    decision.fingerprint,
  );
}

/** Exported only to make exact snapshot behavior independently testable. */
export function reconciliationSnapshotFingerprint(command: BridgeReconciliationCommandSnapshot): string {
  return fingerprintDevBridgeReconciliationSnapshot(command);
}
