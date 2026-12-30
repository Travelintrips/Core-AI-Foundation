import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  rpcResult: null as unknown,
  ledgerEntryId: null as string | null,
}));
vi.mock("../../lib/supabaseStorage.js", () => ({
  getSupabaseProjectUrl: () => "https://xssrfshdrtdfupgqwfdw.supabase.co",
  getSupabaseServiceRoleKey: () => "server-only-test-service-key",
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
const reason = "Owner authorized administrative reconciliation of stale unclaimed DEV wake.";
const actor = { id: 7, email: "owner@example.test", role: "owner" };

function commandRow() {
  const encoded = Buffer.from(task, "utf8").toString("base64url");
  return {
    id: commandId,
    external_command_id: "dev-chatgpt-wake:ee7281c43a3329a8e4431841cc3f789f5300d857cf626d99da3650f3bbec6b8b",
    source: "ai-core", command_type: "EXTERNAL_AGENT_WORK", status: "RECEIVED", task_id: null,
    instruction: `DEV_CHATGPT_WAKE_V2 conversation=${targetConversationId} event=${eventId} challenge=${challenge} task=${encoded}`,
    created_at: createdAt,
    metadata_json: {
      assignedClientId: "openclaw-dell-chatgpt-wake-dev", capability: "chatgpt:wake",
      devOnly: true, explicitWorkerTarget: true, conversationId: ownerChannel,
      targetConversationId, eventId, correlationId: "gpt02-partial:" + eventId.slice(0, 48),
      assistantAttestationChallenge: challenge,
      requestedInstructionHash: createHash("sha256").update(task).digest("hex"),
      wakeBinding: { version: 1, accountAlias: "GPT02", ownerChannel, targetConversationId,
        workerId: "openclaw-dell-chatgpt-wake-dev", browserProfile: "gpt02-dell-dev", bindingFingerprint: "8".repeat(64) },
    },
    authority_json: {
      authority: "ai-core", clientId: "openclaw-dell-chatgpt-wake-dev", role: "bounded_device_executor",
      policyVersion: 1, capabilities: ["tools:bounded", "device:hostname", "chatgpt:wake"],
      permissions: { gitPush: false, gitCommit: false, productionDeploy: false, codingWorkspaceWrite: false },
    },
  };
}
function rpcSnapshot(acknowledgedAt: Date | null = null) {
  const row = commandRow();
  return {
    id: row.id,
    externalCommandId: row.external_command_id,
    source: row.source,
    commandType: row.command_type,
    status: row.status,
    taskId: row.task_id,
    instruction: row.instruction,
    createdAt: createdAt.toISOString(),
    metadata: row.metadata_json,
    authority: row.authority_json,
    responses: [{ id: "5de26213-b847-4a67-951a-8b0cb8910579", kind: "ACK",
      acknowledgedAt: acknowledgedAt?.toISOString() ?? null }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("NODE_ENV", "development");
  mocks.rpcResult = {
    recorded: true, alreadyRecorded: false, ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    commandId, outcome: "CANCELLED_NOT_EXECUTED", fingerprint: "a".repeat(64),
  };
  mocks.fetch.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("preview_dev_bridge_command_reconciliation_rpc")) {
      return new Response(JSON.stringify({
        found: true, commandId,
        snapshot: rpcSnapshot(),
        ledgerEntryId: null,
      }), { status: 200 });
    }
    return new Response(JSON.stringify(mocks.rpcResult), { status: 200 });
  });
  vi.stubGlobal("fetch", mocks.fetch);
});

describe("DEV bridge reconciliation service", () => {
  it("previews the stale command and reads ledger id through the server-only RPC", async () => {
    const result = await previewDevBridgeCommandReconciliation(commandId);
    expect(result).toMatchObject({ found: true, eligible: true, outcome: "CANCELLED_NOT_EXECUTED",
      reasonCode: "STALE_UNCLAIMED_DEV_WAKE", commandId, status: "RECEIVED",
      workerId: "openclaw-dell-chatgpt-wake-dev", responseKinds: ["ACK"], ledgerEntryId: null });
    expect(result.found && result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(mocks.fetch).toHaveBeenCalledWith(
      "https://xssrfshdrtdfupgqwfdw.supabase.co/rest/v1/rpc/preview_dev_bridge_command_reconciliation_rpc",
      expect.objectContaining({ method: "POST", headers: expect.objectContaining({
        apikey: "server-only-test-service-key", Authorization: "Bearer server-only-test-service-key", "Content-Profile": "public",
      }) }),
    );
  });

  it("records through the owner-validated atomic RPC with the exact snapshot and evidence", async () => {
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    mocks.rpcResult = {
      recorded: true, alreadyRecorded: false,
      ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      commandId, outcome: "CANCELLED_NOT_EXECUTED", fingerprint: preview.fingerprint,
    };
    const result = await recordDevBridgeCommandReconciliation({ commandId, expectedFingerprint: preview.fingerprint, reason, actor });
    expect(result).toMatchObject({ recorded: true, alreadyRecorded: false, commandId, outcome: "CANCELLED_NOT_EXECUTED" });
    const call = mocks.fetch.mock.calls.at(-1);
    expect(String(call?.[0])).toContain("/rest/v1/rpc/record_dev_bridge_command_reconciliation_rpc");
    const init = call?.[1] as RequestInit;
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ p_command_id: commandId, p_expected_fingerprint: preview.fingerprint,
      p_reason: reason, p_actor_user_id: actor.id, p_actor_email: actor.email,
      p_evidence: { policy: "DEV_BRIDGE_RECONCILIATION_V1", priorCommandWasMutated: false, executionClaimObserved: false } });
    expect(body.p_expected_snapshot).toMatchObject({ id: commandId, status: "RECEIVED", responses: [{ kind: "ACK", acknowledgedAt: null }] });
  });

  it("returns deterministic idempotent success from the database RPC", async () => {
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    mocks.rpcResult = { recorded: true, alreadyRecorded: true, ledgerEntryId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      commandId, outcome: "CANCELLED_NOT_EXECUTED", fingerprint: preview.fingerprint };
    const result = await recordDevBridgeCommandReconciliation({ commandId, expectedFingerprint: preview.fingerprint, reason, actor });
    expect(result).toMatchObject({ recorded: true, alreadyRecorded: true, ledgerEntryId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
  });

  it("rejects a stale preview fingerprint before invoking the write RPC", async () => {
    const result = await recordDevBridgeCommandReconciliation({ commandId, expectedFingerprint: "f".repeat(64), reason, actor });
    expect(result).toMatchObject({ recorded: false, code: "STALE_SNAPSHOT" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(String(mocks.fetch.mock.calls[0]?.[0])).toContain("preview_dev_bridge_command_reconciliation_rpc");
  });

  it("rejects an ACK already acknowledged by a receiver", async () => {
    mocks.fetch.mockImplementation(async (input: string | URL | Request) => {
      if (String(input).includes("preview_dev_bridge_command_reconciliation_rpc")) {
        return new Response(JSON.stringify({ found: true, commandId, snapshot: rpcSnapshot(new Date("2026-12-02T21:24:00.000Z")), ledgerEntryId: null }), { status: 200 });
      }
      return new Response(JSON.stringify(mocks.rpcResult), { status: 200 });
    });
    const result = await recordDevBridgeCommandReconciliation({ commandId, expectedFingerprint: "f".repeat(64), reason, actor });
    expect(result).toMatchObject({ recorded: false, code: "HOLD", reasonCode: "ACK_ALREADY_CONSUMED" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("normalizes uppercase command UUIDs before preview RPC and response validation", async () => {
    const upper = commandId.toUpperCase();
    const result = await previewDevBridgeCommandReconciliation(upper);
    expect(result).toMatchObject({ found: true, commandId });
    expect(String(mocks.fetch.mock.calls[0]?.[0])).toContain("preview_dev_bridge_command_reconciliation_rpc");
    const init = mocks.fetch.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ p_command_id: commandId });
  });

  it("rejects malformed nested response UUIDs and empty response kinds", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      found: true, commandId, snapshot: { ...rpcSnapshot(), responses: [{ id: "", kind: "ACK", acknowledgedAt: null }] },
      ledgerEntryId: null,
    }), { status: 200 }));
    await expect(previewDevBridgeCommandReconciliation(commandId))
      .rejects.toThrow("DEV Owner preview RPC returned invalid response 0");
  });

  it("rejects a NULL response UUID from the preview RPC", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      found: true, commandId,
      snapshot: { ...rpcSnapshot(), responses: [{ id: null, kind: "ACK", acknowledgedAt: null }] },
      ledgerEntryId: null,
    }), { status: 200 }));
    await expect(previewDevBridgeCommandReconciliation(commandId))
      .rejects.toThrow("DEV Owner preview RPC returned invalid response 0");
  });

  it("rejects an empty response kind when the response UUID is valid", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      found: true, commandId,
      snapshot: { ...rpcSnapshot(), responses: [{ id: "5de26213-b847-4a67-951a-8b0cb8910579", kind: "", acknowledgedAt: null }] },
      ledgerEntryId: null,
    }), { status: 200 }));
    await expect(previewDevBridgeCommandReconciliation(commandId))
      .rejects.toThrow("DEV Owner preview RPC returned invalid response 0");
  });

  it("rejects malformed acknowledgedAt SQL wire timestamps", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      found: true, commandId,
      snapshot: { ...rpcSnapshot(), responses: [{ id: "5de26213-b847-4a67-951a-8b0cb8910579", kind: "ACK", acknowledgedAt: "yesterday" }] },
      ledgerEntryId: null,
    }), { status: 200 }));
    await expect(previewDevBridgeCommandReconciliation(commandId))
      .rejects.toThrow("DEV Owner preview RPC returned invalid responses[0].acknowledgedAt");
  });

  it("rejects malformed SQL wire timestamps instead of normalizing them", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      found: true, commandId, snapshot: { ...rpcSnapshot(), createdAt: "December 2, 2026" },
      ledgerEntryId: null,
    }), { status: 200 }));
    await expect(previewDevBridgeCommandReconciliation(commandId))
      .rejects.toThrow("DEV Owner preview RPC returned invalid createdAt");
  });

  it("sets redirect:error on both preview and record RPC requests", async () => {
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    mocks.rpcResult = {
      recorded: true, alreadyRecorded: false,
      ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      commandId, outcome: "CANCELLED_NOT_EXECUTED", fingerprint: preview.fingerprint,
    };
    await recordDevBridgeCommandReconciliation({ commandId, expectedFingerprint: preview.fingerprint, reason, actor });
    expect(mocks.fetch.mock.calls).toHaveLength(3);
    for (const [, init] of mocks.fetch.mock.calls) {
      expect((init as RequestInit).redirect).toBe("error");
    }
  });

  it("rejects preview envelopes whose command ID does not match the request", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      found: true, commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      snapshot: rpcSnapshot(), ledgerEntryId: null,
    }), { status: 200 }));
    await expect(previewDevBridgeCommandReconciliation(commandId))
      .rejects.toThrow("DEV Owner preview RPC returned an invalid response envelope");
  });

  it("rejects an HTTP 200 RPC response that is not valid JSON", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("not-json", { status: 200 }));
    await expect(previewDevBridgeCommandReconciliation(commandId))
      .rejects.toThrow("DEV reconciliation RPC preview_dev_bridge_command_reconciliation_rpc returned invalid JSON");
  });

  it("rejects an HTTP 200 RPC body with an unknown record shape", async () => {
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    mocks.rpcResult = { ok: true, message: "unexpected payload" };
    await expect(recordDevBridgeCommandReconciliation({
      commandId, expectedFingerprint: preview.fingerprint, reason, actor,
    })).rejects.toThrow("DEV reconciliation RPC returned an invalid record response");
  });

  it("rejects a success RPC body bound to another command or fingerprint", async () => {
    const preview = await previewDevBridgeCommandReconciliation(commandId);
    if (!preview.found) throw new Error("expected command preview");
    mocks.rpcResult = {
      recorded: true, alreadyRecorded: false,
      ledgerEntryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      outcome: "CANCELLED_NOT_EXECUTED",
      fingerprint: "c".repeat(64),
    };
    await expect(recordDevBridgeCommandReconciliation({
      commandId, expectedFingerprint: preview.fingerprint, reason, actor,
    })).rejects.toThrow("DEV reconciliation RPC returned an inconsistent record result");
  });

  it("rejects non-owner or malformed actor input before database access", async () => {
    const result = await recordDevBridgeCommandReconciliation({ commandId, expectedFingerprint: "a".repeat(64), reason,
      actor: { id: 7, email: "staff@example.test", role: "internal_staff" } });
    expect(result).toMatchObject({ recorded: false, code: "HOLD", reasonCode: "OWNER_INPUT_INVALID" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
