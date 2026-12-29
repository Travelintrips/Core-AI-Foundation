import { db } from "@workspace/db";
import { sql, type SQL } from "drizzle-orm";
import {
  assessDevBridgeCommandReconciliation,
  fingerprintDevBridgeReconciliationSnapshot,
  type BridgeReconciliationCommandSnapshot,
} from "./devBridgeCommandReconciliationPolicy.js";

type QueryExecutor = {
  execute(query: SQL): Promise<{ rows: unknown[] }>;
};

export type DevBridgeReconciliationActor = {
  id: number;
  email: string;
  role: string;
};

export type DevBridgeReconciliationPreview =
  | { found: false; commandId: string }
  | {
      found: true;
      eligible: boolean;
      outcome: "CANCELLED_NOT_EXECUTED" | "HOLD";
      reasonCode: string;
      fingerprint: string;
      commandId: string;
      status: string;
      createdAt: string;
      workerId: string | null;
      responseKinds: string[];
      ledgerEntryId: string | null;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

async function loadCommandSnapshot(
  executor: QueryExecutor,
  commandId: string,
  lock: boolean,
): Promise<BridgeReconciliationCommandSnapshot | null> {
  const commandResult = await executor.execute(sql`
    SELECT id, external_command_id, source, command_type, status, task_id,
           instruction, created_at, metadata_json, authority_json
    FROM ai_platform.ai_coding_bridge_commands
    WHERE id = ${commandId}::uuid
    ${lock ? sql`FOR UPDATE` : sql``}
  `);
  const row = commandResult.rows[0];
  if (!isRecord(row)) return null;

  const responseResult = await executor.execute(sql`
    SELECT id, kind, acknowledged_at
    FROM ai_platform.ai_coding_bridge_responses
    WHERE command_id = ${commandId}::uuid
    ORDER BY created_at ASC, id ASC
    ${lock ? sql`FOR UPDATE` : sql``}
  `);

  const metadata = isRecord(row["metadata_json"]) ? row["metadata_json"] : {};
  const authority = isRecord(row["authority_json"]) ? row["authority_json"] : {};
  const responses = responseResult.rows.flatMap(value => {
    if (!isRecord(value)) return [];
    return [{
      id: asString(value["id"]),
      kind: asString(value["kind"]),
      acknowledgedAt: value["acknowledged_at"] instanceof Date
        ? value["acknowledged_at"]
        : typeof value["acknowledged_at"] === "string" ? value["acknowledged_at"] : null,
    }];
  });

  return {
    id: asString(row["id"]),
    externalCommandId: asString(row["external_command_id"]),
    source: asString(row["source"]),
    commandType: asString(row["command_type"]),
    status: asString(row["status"]),
    taskId: typeof row["task_id"] === "string" ? row["task_id"] : null,
    instruction: asString(row["instruction"]),
    createdAt: row["created_at"] instanceof Date
      ? row["created_at"]
      : asString(row["created_at"]),
    metadata,
    authority,
    responses,
  };
}

function buildPreview(
  command: BridgeReconciliationCommandSnapshot,
  decision: ReturnType<typeof assessDevBridgeCommandReconciliation>,
  ledgerEntryId: string | null,
): DevBridgeReconciliationPreview {
  return {
    found: true,
    eligible: decision.eligible,
    outcome: decision.eligible ? decision.outcome : "HOLD",
    reasonCode: decision.reasonCode,
    fingerprint: decision.fingerprint,
    commandId: command.id,
    status: command.status,
    createdAt: command.createdAt instanceof Date
      ? command.createdAt.toISOString()
      : command.createdAt,
    workerId: typeof command.metadata["assignedClientId"] === "string"
      ? String(command.metadata["assignedClientId"]) : null,
    responseKinds: command.responses.map(response => response.kind),
    ledgerEntryId,
  };
}

export async function previewDevBridgeCommandReconciliation(
  commandId: string,
): Promise<DevBridgeReconciliationPreview> {
  return db.transaction(async tx => {
    const command = await loadCommandSnapshot(tx, commandId, false);
    if (!command) return { found: false, commandId };
    const decision = assessDevBridgeCommandReconciliation({ command });
    const existing = await tx.execute(sql`
      SELECT id FROM ai_platform.ai_coding_bridge_reconciliation_ledger
      WHERE command_id = ${commandId}::uuid
      LIMIT 1
    `);
    const ledgerEntryId = isRecord(existing.rows[0]) ? asString(existing.rows[0]["id"]) : null;
    return buildPreview(command, decision, ledgerEntryId);
  });
}

export type RecordDevBridgeCommandReconciliationInput = {
  commandId: string;
  expectedFingerprint: string;
  reason: string;
  actor: DevBridgeReconciliationActor;
};

export type RecordDevBridgeCommandReconciliationResult =
  | { recorded: false; code: "NOT_FOUND" | "HOLD" | "STALE_SNAPSHOT" | "ALREADY_RECONCILED"; reasonCode?: string; fingerprint?: string }
  | { recorded: true; alreadyRecorded: boolean; ledgerEntryId: string; commandId: string; outcome: "CANCELLED_NOT_EXECUTED"; fingerprint: string };

export async function recordDevBridgeCommandReconciliation(
  input: RecordDevBridgeCommandReconciliationInput,
): Promise<RecordDevBridgeCommandReconciliationResult> {
  if (!Number.isSafeInteger(input.actor.id) || input.actor.id < 1 ||
      input.actor.role !== "owner" || !input.actor.email.trim() ||
      input.reason.trim().length < 10 || input.reason.trim().length > 500 ||
      !/^[a-f0-9]{64}$/.test(input.expectedFingerprint)) {
    return { recorded: false, code: "HOLD", reasonCode: "OWNER_INPUT_INVALID" };
  }

  return db.transaction(async tx => {
    const command = await loadCommandSnapshot(tx, input.commandId, true);
    if (!command) return { recorded: false, code: "NOT_FOUND" };

    const decision = assessDevBridgeCommandReconciliation({ command });
    if (!decision.eligible) {
      return { recorded: false, code: "HOLD", reasonCode: decision.reasonCode, fingerprint: decision.fingerprint };
    }
    if (decision.fingerprint !== input.expectedFingerprint) {
      return { recorded: false, code: "STALE_SNAPSHOT", fingerprint: decision.fingerprint };
    }

    const existing = await tx.execute(sql`
      SELECT id, snapshot_fingerprint, outcome, reason, actor_user_id, actor_email, actor_role
      FROM ai_platform.ai_coding_bridge_reconciliation_ledger
      WHERE command_id = ${input.commandId}::uuid
      LIMIT 1
    `);
    const existingRow = existing.rows[0];
    if (isRecord(existingRow)) {
      if (existingRow["snapshot_fingerprint"] === decision.fingerprint &&
          existingRow["outcome"] === "CANCELLED_NOT_EXECUTED" &&
          existingRow["reason"] === input.reason.trim() &&
          Number(existingRow["actor_user_id"]) === input.actor.id &&
          existingRow["actor_email"] === input.actor.email.trim() &&
          existingRow["actor_role"] === input.actor.role) {
        return {
          recorded: true, alreadyRecorded: true,
          ledgerEntryId: asString(existingRow["id"]),
          commandId: input.commandId,
          outcome: "CANCELLED_NOT_EXECUTED",
          fingerprint: decision.fingerprint,
        };
      }
      return { recorded: false, code: "ALREADY_RECONCILED" };
    }

    const metadata = command.metadata;
    const evidence = {
      policy: "DEV_BRIDGE_RECONCILIATION_V1",
      commandId: command.id,
      externalCommandId: command.externalCommandId,
      source: command.source,
      commandType: command.commandType,
      priorStatus: command.status,
      taskId: command.taskId,
      createdAt: command.createdAt instanceof Date ? command.createdAt.toISOString() : command.createdAt,
      workerId: metadata["assignedClientId"] ?? null,
      capability: metadata["capability"] ?? null,
      ownerChannel: metadata["conversationId"] ?? null,
      targetConversationId: metadata["targetConversationId"] ?? null,
      eventId: metadata["eventId"] ?? null,
      correlationId: metadata["correlationId"] ?? null,
      bindingFingerprint: isRecord(metadata["wakeBinding"])
        ? metadata["wakeBinding"]["bindingFingerprint"] ?? null : null,
      responseIds: command.responses.map(response => response.id ?? null),
      responseKinds: command.responses.map(response => response.kind),
      commandSnapshotFingerprint: decision.fingerprint,
      priorCommandWasMutated: false,
      executionClaimObserved: false,
    };

    const inserted = await tx.execute(sql`
      INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger (
        command_id, external_command_id, snapshot_fingerprint, outcome,
        reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json
      ) VALUES (
        ${input.commandId}::uuid, ${command.externalCommandId}, ${decision.fingerprint},
        'CANCELLED_NOT_EXECUTED', ${decision.reasonCode}, ${input.reason.trim()},
        ${input.actor.id}, ${input.actor.email.trim()}, 'owner', ${JSON.stringify(evidence)}::jsonb
      )
      ON CONFLICT (command_id) DO NOTHING
      RETURNING id
    `);
    const insertedRow = inserted.rows[0];
    if (!isRecord(insertedRow) || typeof insertedRow["id"] !== "string") {
      const raced = await tx.execute(sql`
        SELECT id, snapshot_fingerprint, outcome, reason, actor_user_id, actor_email, actor_role
        FROM ai_platform.ai_coding_bridge_reconciliation_ledger
        WHERE command_id = ${input.commandId}::uuid
        LIMIT 1
      `);
      const racedRow = raced.rows[0];
      if (isRecord(racedRow) &&
          racedRow["snapshot_fingerprint"] === decision.fingerprint &&
          racedRow["outcome"] === "CANCELLED_NOT_EXECUTED" &&
          racedRow["reason"] === input.reason.trim() &&
          Number(racedRow["actor_user_id"]) === input.actor.id &&
          racedRow["actor_email"] === input.actor.email.trim() &&
          racedRow["actor_role"] === input.actor.role) {
        return {
          recorded: true, alreadyRecorded: true,
          ledgerEntryId: asString(racedRow["id"]),
          commandId: input.commandId,
          outcome: "CANCELLED_NOT_EXECUTED",
          fingerprint: decision.fingerprint,
        };
      }
      return { recorded: false, code: "ALREADY_RECONCILED" };
    }

    return {
      recorded: true,
      alreadyRecorded: false,
      ledgerEntryId: insertedRow["id"],
      commandId: input.commandId,
      outcome: "CANCELLED_NOT_EXECUTED",
      fingerprint: decision.fingerprint,
    };
  });
}

/** Exported only to make exact snapshot behavior independently testable. */
export function reconciliationSnapshotFingerprint(
  command: BridgeReconciliationCommandSnapshot,
): string {
  return fingerprintDevBridgeReconciliationSnapshot(command);
}
