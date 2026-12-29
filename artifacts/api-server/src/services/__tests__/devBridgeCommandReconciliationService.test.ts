import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  execute: vi.fn(),
}));
vi.mock("@workspace/db", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("drizzle-orm", () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings: [...strings], values }),
}));

import {
  previewDevBridgeCommandReconciliation,
  recordDevBridgeCommandReconciliation,
} from "../devBridgeCommandReconciliationService.js";

const commandId = "c5fe24e9-ceaf-4a81-aca0-c1f3f9904597";
const eventId = "b0523b05680feeea08e7b5567ef632da40f720191d9f6c5dc53e83374ddf7e33";
const challenge = "c".repeat(64);
const task = "Review stale GPT02 DEV wake command";
const ownerChannel = "ai-engine-oauth:" + "d".repeat(64);
const targetConversationId = "6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe";
const createdAt = new Date("2026-12-02T21:23:24.556Z");

function commandRow() {
  const encoded = Buffer.from(task, "utf8").toString("base64url");
  return {
    id: commandId,
    external_command_id: "dev-chatgpt-wake:ee7281c43a3329a8e4431841cc3f789f5300d857cf626d99da3650f3bbec6b8b",
    source: "ai-core",
    command_type: "EXTERNAL_AGENT_WORK",
    status: "RECEIVED",
    task_id: null,
    instruction: `DEV_CHATGPT_WAKE_V2 conversation=${targetConversationId} event=${eventId} challenge=${challenge} task=${encoded}`,
    created_at: createdAt,
    metadata_json: {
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
        version: 1,
        accountAlias: "GPT02",
        ownerChannel,
        targetConversationId,
        workerId: "openclaw-dell-chatgpt-wake-dev",
        browserProfile: "gpt02-dell-dev",
        bindingFingerprint: "8".repeat(64),
      },
    },
    authority_json: {
      authority: "ai-core",
      clientId: "openclaw-dell-chatgpt-wake-dev",
      role: "bounded_device_executor",
      policyVersion: 1,
      capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
      permissions: { gitPush: false, gitCommit: false, productionDeploy: false, codingWorkspaceWrite: false },
    },
  };
}
function setQueue(acknowledgedAt: Date | null = null, ledgerRows: unknown[] = []) {
  mocks.execute.mockReset();
  mocks.execute
    .mockResolvedValueOnce({ rows: [commandRow()] })
    .mockResolvedValueOnce({ rows: [{ id: "5de26213-b847-4a67-951a-8b0cb8910579", kind: "ACK", acknowledged_at: acknowledgedAt }] })
    .mockResolvedValueOnce({ rows: ledgerRows });
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(async (operation: (tx: { execute: typeof mocks.execute }) => Promise<unknown>) =>
    operation({ execute: mocks.execute }));
});

describe("DEV bridge reconciliation service", () => {
  it("previews only the exact stale command and returns a fingerprint without exposing its instruction", async () => {
    setQueue();
    const result = await previewDevBridgeCommandReconciliation(commandId);
    expect(result).toMatchObject({
      found: true,
      eligible: true,
      outcome: "CANCELLED_NOT_EXECUTED",
      reasonCode: "STALE_UNCLAIMED_DEV_WAKE",
      commandId,
      status: "RECEIVED",
      workerId: "openclaw-dell-chatgpt-wake-dev",
      responseKinds: ["ACK"],
      ledgerEntryId: null,
    });
    expect(result.found && result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it("records an append-only tombstone with the exact preview fingerprint", async () => {
    setQueue();
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    setQueue();
    mocks.execute.mockResolvedValueOnce({ rows: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }] });
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: preview.fingerprint,
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toMatchObject({
      recorded: true,
      alreadyRecorded: false,
      commandId,
      outcome: "CANCELLED_NOT_EXECUTED",
      fingerprint: preview.fingerprint,
    });
    const responseSelect = mocks.execute.mock.calls[1]?.[0] as { values?: unknown[]; strings?: string[] } | undefined;
    expect(JSON.stringify(responseSelect?.values)).toContain("FOR UPDATE");
    expect(responseSelect?.strings?.join(" ")).toContain("ORDER BY created_at ASC, id ASC");
    const insert = mocks.execute.mock.calls.at(-1)?.[0] as { strings?: string[] } | undefined;
    expect(insert?.strings?.join(" ")).toContain("INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger");
    const allSql = mocks.execute.mock.calls.map(call => (call[0] as { strings?: string[] }).strings?.join(" ") ?? "").join(" ");
    expect(allSql).not.toContain("UPDATE ai_platform.ai_coding_bridge_commands");
    expect(allSql).not.toContain("DELETE FROM ai_platform.ai_coding_bridge_commands");
  });

  it("returns deterministic idempotency for a same-fingerprint concurrent insert", async () => {
    setQueue();
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    setQueue();
    mocks.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", snapshot_fingerprint: preview.fingerprint, outcome: "CANCELLED_NOT_EXECUTED", reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.", actor_user_id: 7, actor_email: "owner@example.test", actor_role: "owner" }] });
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: preview.fingerprint,
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toMatchObject({ recorded: true, alreadyRecorded: true, ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  });

  it("rejects a stale preview fingerprint before attempting an insert", async () => {
    setQueue();
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: "f".repeat(64),
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toMatchObject({ recorded: false, code: "STALE_SNAPSHOT" });
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it("rejects an ACK already acknowledged by a receiver", async () => {
    setQueue(new Date("2026-12-02T21:24:00.000Z"));
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: "f".repeat(64),
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toMatchObject({ recorded: false, code: "HOLD", reasonCode: "ACK_ALREADY_CONSUMED" });
  });

  it("rejects idempotent replay when the reason or actor differs from the original ledger row", async () => {
    setQueue();
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    setQueue(null, [{
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      snapshot_fingerprint: preview.fingerprint,
      outcome: "CANCELLED_NOT_EXECUTED",
      reason: "Original Owner reason recorded in the ledger.",
      actor_user_id: 7,
      actor_email: "owner@example.test",
      actor_role: "owner",
    }]);
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: preview.fingerprint,
      reason: "A different reason supplied on retry.",
      actor: { id: 8, email: "other-owner@example.test", role: "owner" },
    });
    expect(result).toEqual({ recorded: false, code: "ALREADY_RECONCILED" });
  });

  it("is idempotent for an existing ledger row with the same fingerprint", async () => {
    setQueue();
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    setQueue(null, [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", snapshot_fingerprint: preview.fingerprint, outcome: "CANCELLED_NOT_EXECUTED", reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.", actor_user_id: 7, actor_email: "owner@example.test", actor_role: "owner" }]);
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: preview.fingerprint,
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toMatchObject({ recorded: true, alreadyRecorded: true, ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  });
});

describe("DEV bridge reconciliation race conflict", () => {
  it("returns ALREADY_RECONCILED when the raced re-read has a different fingerprint or outcome", async () => {
    setQueue();
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");

    setQueue();
    mocks.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          snapshot_fingerprint: "b".repeat(64),
          outcome: "CANCELLED_NOT_EXECUTED",
        }],
      });

    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: preview.fingerprint,
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });

    expect(result).toEqual({ recorded: false, code: "ALREADY_RECONCILED" });
  });
});

describe("DEV bridge reconciliation raced insert outcomes", () => {
  async function previewFingerprint(): Promise<string> {
    setQueue();
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    return preview.fingerprint;
  }

  it("returns idempotent success when a concurrent insert commits the same fingerprint and outcome", async () => {
    const fingerprint = await previewFingerprint();
    setQueue();
    mocks.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          snapshot_fingerprint: fingerprint,
          outcome: "CANCELLED_NOT_EXECUTED",
          reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
          actor_user_id: 7,
          actor_email: "owner@example.test",
          actor_role: "owner",
        }],
      });
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: fingerprint,
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toMatchObject({
      recorded: true, alreadyRecorded: true,
      ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      fingerprint,
    });
  });

  it("rejects a concurrent insert with the same fingerprint but a different outcome", async () => {
    const fingerprint = await previewFingerprint();
    setQueue();
    mocks.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          snapshot_fingerprint: fingerprint,
          outcome: "HOLD",
        }],
      });
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: fingerprint,
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toEqual({ recorded: false, code: "ALREADY_RECONCILED" });
  });

  it("fails closed when an insert conflict is followed by an empty ledger re-read", async () => {
    const fingerprint = await previewFingerprint();
    setQueue();
    mocks.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const result = await recordDevBridgeCommandReconciliation({
      commandId,
      expectedFingerprint: fingerprint,
      reason: "Owner authorized administrative reconciliation of stale unclaimed DEV wake.",
      actor: { id: 7, email: "owner@example.test", role: "owner" },
    });
    expect(result).toEqual({ recorded: false, code: "ALREADY_RECONCILED" });
  });
});
