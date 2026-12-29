import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assessDevBridgeCommandReconciliation,
  fingerprintDevBridgeReconciliationSnapshot,
  type BridgeReconciliationCommandSnapshot,
} from "../devBridgeCommandReconciliationPolicy.js";

const createdAt = "2026-12-01T00:00:00.000Z";
const now = Date.parse("2026-12-29T00:00:00.000Z");
function command(): BridgeReconciliationCommandSnapshot {
  const task = "check";
  const encodedTask = Buffer.from(task, "utf8").toString("base64url");
  const challenge = "c".repeat(64);
  const eventId = "b".repeat(64);
  const targetConversationId = "6b0ebc30-4bec-83ec-8fbc-2dc727a82cfa";
  const ownerChannel = "ai-engine-oauth:" + "d".repeat(64);
  return {
    id: "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597",
    externalCommandId: "dev-chatgpt-wake:" + "a".repeat(64),
    source: "ai-core",
    commandType: "EXTERNAL_AGENT_WORK",
    status: "RECEIVED",
    taskId: null,
    instruction: `DEV_CHATGPT_WAKE_V2 conversation=${targetConversationId} event=${eventId} challenge=${challenge} task=${encodedTask}`,
    createdAt,
    metadata: {
      assignedClientId: "openclaw-dell-chatgpt-wake-dev",
      capability: "chatgpt:wake",
      devOnly: true,
      explicitWorkerTarget: true,
      conversationId: ownerChannel,
      targetConversationId,
      eventId,
      correlationId: "gpt02-partial:" + eventId.slice(0, 48),
      assistantAttestationChallenge: challenge,
      requestedInstructionHash: createHash("sha256").update(task).digest("hex"),
      wakeBinding: {
        version: 1, accountAlias: "GPT02",
        ownerChannel,
        targetConversationId,
        workerId: "openclaw-dell-chatgpt-wake-dev",
        browserProfile: "gpt02-dell-dev",
        bindingFingerprint: "e".repeat(64),
      },
    },
    authority: {
      authority: "ai-core",
      clientId: "openclaw-dell-chatgpt-wake-dev",
      role: "bounded_device_executor",
      policyVersion: 1,
      capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
      permissions: { productionDeploy: false, gitPush: false, gitCommit: false, codingWorkspaceWrite: false },
    },
    responses: [{ kind: "ACK", acknowledgedAt: null }],
  };
}

describe("DEV bridge command administrative reconciliation policy", () => {
  it("allows only stale, unclaimed, ACK-only DEV wake commands", () => {
    expect(assessDevBridgeCommandReconciliation({ command: command(), now })).toMatchObject({
      eligible: true, outcome: "CANCELLED_NOT_EXECUTED", reasonCode: "STALE_UNCLAIMED_DEV_WAKE",
    });
  });
  it("rejects PROCESSING commands", () => {
    const value = command(); value.status = "PROCESSING";
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "COMMAND_NOT_RECEIVED" });
  });
  it("rejects commands with a task link", () => {
    const value = command(); value.taskId = "task-123";
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "TASK_LINKED_COMMAND_DENIED" });
  });
  it("rejects wrong worker and non-DEV scope", () => {
    const value = command(); value.metadata.assignedClientId = "openclaw-vps-main";
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "WORKER_MISMATCH" });
    const other = command(); other.metadata.devOnly = false;
    expect(assessDevBridgeCommandReconciliation({ command: other, now })).toMatchObject({ eligible: false, reasonCode: "DEV_WAKE_SCOPE_INVALID" });
  });
  it("rejects claim evidence even when status still says RECEIVED", () => {
    const value = command(); value.metadata.claimToken = "unexpected";
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "CLAIM_EVIDENCE_PRESENT" });
  });
  it("rejects progress, completion, failure or other non-ACK responses", () => {
    const value = command(); value.responses.push({ kind: "PROGRESS" });
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "EXECUTION_OR_TERMINAL_EVIDENCE_PRESENT" });
  });
  it("rejects a missing ACK", () => {
    const value = command(); value.responses = [];
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "EXECUTION_OR_TERMINAL_EVIDENCE_PRESENT" });
  });
  it("rejects an ACK already consumed by a receiver", () => {
    const value = command(); value.responses[0]!.acknowledgedAt = "2026-12-01T00:00:02.000Z";
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "ACK_ALREADY_CONSUMED" });
  });
  it("rejects a command below the minimum age", () => {
    const value = command(); value.createdAt = "2026-12-28T23:59:59.000Z";
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "COMMAND_NOT_STALE" });
  });
  it("rejects invalid authority and missing binding", () => {
    const value = command(); value.authority.permissions = { productionDeploy: true };
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "AUTHORITY_SCOPE_INVALID" });
    const other = command(); delete other.metadata.wakeBinding;
    expect(assessDevBridgeCommandReconciliation({ command: other, now })).toMatchObject({ eligible: false, reasonCode: "WAKE_BINDING_MISMATCH" });
  });
  it("rejects a mismatched binding and instruction digest", () => {
    const value = command(); (value.metadata.wakeBinding as Record<string, unknown>).targetConversationId = "6ad4e0a7-9964-83ec-9fed-8626d3ac9617";
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "WAKE_BINDING_MISMATCH" });
    const other = command(); other.metadata.requestedInstructionHash = "f".repeat(64);
    expect(assessDevBridgeCommandReconciliation({ command: other, now })).toMatchObject({ eligible: false, reasonCode: "INSTRUCTION_BINDING_INVALID" });
  });
  it("rejects a mismatched correlation ID", () => {
    const value = command(); value.metadata.correlationId = "gpt02-partial:" + "f".repeat(48);
    expect(assessDevBridgeCommandReconciliation({ command: value, now })).toMatchObject({ eligible: false, reasonCode: "INSTRUCTION_BINDING_INVALID" });
  });
  it("rejects extra authority capabilities and permission keys", () => {
    const extraCapability = command();
    (extraCapability.authority.capabilities as string[]).push("database:write");
    expect(assessDevBridgeCommandReconciliation({ command: extraCapability, now })).toMatchObject({ eligible: false, reasonCode: "AUTHORITY_SCOPE_INVALID" });

    const extraPermission = command();
    (extraPermission.authority.permissions as Record<string, unknown>)["workerDispatch"] = true;
    expect(assessDevBridgeCommandReconciliation({ command: extraPermission, now })).toMatchObject({ eligible: false, reasonCode: "AUTHORITY_SCOPE_INVALID" });
  });
  it("canonicalizes Date and ISO string timestamps to the same fingerprint", () => {
    const asString = command();
    asString.responses[0]!.id = "5de26213-b847-4a67-951a-8b0cb8910579";
    asString.responses[0]!.acknowledgedAt = createdAt;

    const asDate = command();
    asDate.responses[0]!.id = "5de26213-b847-4a67-951a-8b0cb8910579";
    asDate.responses[0]!.acknowledgedAt = new Date(createdAt);
    asDate.createdAt = new Date(createdAt);

    expect(fingerprintDevBridgeReconciliationSnapshot(asDate)).toBe(
      fingerprintDevBridgeReconciliationSnapshot(asString),
    );
  });
  it("binds response identity into the snapshot fingerprint", () => {
    const value = command();
    value.responses[0]!.id = "5de26213-b847-4a67-951a-8b0cb8910579";
    const first = fingerprintDevBridgeReconciliationSnapshot(value);
    value.responses[0]!.id = "6de26213-b847-4a67-951a-8b0cb8910579";
    expect(fingerprintDevBridgeReconciliationSnapshot(value)).not.toBe(first);
  });
  it("produces a stable fingerprint and binds it to response evidence", () => {
    const value = command();
    const first = fingerprintDevBridgeReconciliationSnapshot(value);
    expect(fingerprintDevBridgeReconciliationSnapshot(value)).toBe(first);
    value.responses.push({ kind: "PROGRESS" });
    expect(fingerprintDevBridgeReconciliationSnapshot(value)).not.toBe(first);
  });
});
