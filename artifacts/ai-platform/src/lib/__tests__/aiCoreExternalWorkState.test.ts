import { describe, expect, it } from "vitest";
import { externalJobStatusLabel, externalWorkRouteLabel, isExternalJobTerminal, resolveExternalWorkDelivery, canRetryExternalWorkAck, isExternalWorkReadBlocked, recoverExternalWorkWatchers, type ExternalWorkDeliveryState } from "../aiCoreExternalWorkState";

describe("external AI Task job presentation", () => {
  it("distinguishes queued, active, verified success, failure, and unknown", () => {
    expect(externalJobStatusLabel("QUEUED")).toBe("Menunggu worker");
    expect(externalJobStatusLabel("PROCESSING")).toBe("Sedang dikerjakan");
    expect(externalJobStatusLabel("COMPLETED")).toBe("Selesai");
    expect(externalJobStatusLabel("FAILED")).toBe("Gagal");
    expect(externalJobStatusLabel("UNKNOWN")).toBe("Perlu diperiksa");
  });

  it("does not mislabel an ordinary OpenClaw job as a browser wake", () => {
    expect(externalWorkRouteLabel("EXTERNAL_AGENT")).toBe("OpenClaw · job");
    expect(externalWorkRouteLabel("CHATGPT_DEV_WAKE")).toBe("OpenClaw · browser wake");
    expect(externalWorkRouteLabel("DATA_TOOL")).toBeNull();
  });

  it("does not treat queued or processing jobs as completed", () => {
    expect(isExternalJobTerminal("QUEUED")).toBe(false);
    expect(isExternalJobTerminal("PROCESSING")).toBe(false);
    expect(isExternalJobTerminal("COMPLETED")).toBe(true);
    expect(isExternalJobTerminal("FAILED")).toBe(true);
    expect(isExternalJobTerminal("UNKNOWN")).toBe(false);
  });
});

describe("bound resume callback", () => {
  const commandId = "command-a";
  const conversationId = "conversation-a";
  const state = (): ExternalWorkDeliveryState => ({
    command: { id: commandId, status: "COMPLETED", source: "ai-core-chat", commandType: "EXTERNAL_AGENT_WORK",
      metadataJson: { conversationId, chatSubmissionOwnerId: "owner-a" } },
    latestResponse: { id: "response-a", commandId, kind: "COMPLETED", acknowledgedAt: null },
    callbackProcessingState: "COMPLETED",
  });
  it("requires ACK and then observes persisted receipt", () => {
    const s = state();
    expect(resolveExternalWorkDelivery(s, commandId, conversationId)).toBe("ACK_REQUIRED");
    s.latestResponse!.acknowledgedAt = "2026-12-31T00:00:00Z";
    expect(resolveExternalWorkDelivery(s, commandId, conversationId)).toBe("ACKED");
  });
  it("refuses wrong command/response or conversation", () => {
    expect(resolveExternalWorkDelivery(state(), "wrong", conversationId)).toBe("IDENTITY_MISMATCH");
    const s = state();
    s.latestResponse!.commandId = "wrong";
    expect(resolveExternalWorkDelivery(s, commandId, conversationId)).toBe("IDENTITY_MISMATCH");
    expect(resolveExternalWorkDelivery(state(), commandId, "wrong")).toBe("IDENTITY_MISMATCH");
  });
  it("does not use a worker label, progress, or missing binding as completion", () => {
    const s = state(); s.latestResponse = null;
    expect(resolveExternalWorkDelivery(s, commandId, conversationId)).toBe("WAIT");
    const p = state(); p.latestResponse!.kind = "PROGRESS";
    expect(resolveExternalWorkDelivery(p, commandId, conversationId)).toBe("WAIT");
    const b = state(); b.command.metadataJson = {};
    expect(resolveExternalWorkDelivery(b, commandId, conversationId)).toBe("UNBOUND");
  });
  it("does not ACK another lane", () => {
    const s = state(); s.command.source = "ai-core";
    expect(resolveExternalWorkDelivery(s, commandId, conversationId)).toBe("DISPLAY_ONLY");
  });
  it("retries only transient ACK errors at most three attempts", () => {
    expect(canRetryExternalWorkAck(1, new TypeError("network"))).toBe(true);
    expect(canRetryExternalWorkAck(2, new Error(), 503)).toBe(true);
    expect(canRetryExternalWorkAck(3, new TypeError())).toBe(false);
    for (const code of [400, 401, 403, 404, 409, 429]) {
      expect(canRetryExternalWorkAck(1, new Error(), code)).toBe(false);
      expect(canRetryExternalWorkAck(1, new TypeError("transport"), code)).toBe(false);
    }
    for (const attempt of [-1, 0, 1.5, Number.NaN, 3]) {
      expect(canRetryExternalWorkAck(attempt, new TypeError("transport"))).toBe(false);
    }
  });
  it("does not repeat callback reads after an explicit denial, conflict or rate limit", () => {
    for (const code of [400, 401, 403, 404, 409, 429]) {
      expect(isExternalWorkReadBlocked(code)).toBe(true);
    }
    for (const code of [502, 503, 504]) {
      expect(isExternalWorkReadBlocked(code)).toBe(false);
    }
  });
});

describe("external work checkpoint recovery", () => {
  const commandId = "11111111-1111-4111-8111-111111111111";
  const responseId = "22222222-2222-4222-8222-222222222222";
  const pending = { id: "assistant", role: "assistant", meta: { commandId, jobStatus: "PROCESSING" } };
  it("recovers only a valid pending command and preserves an observed receipt", () => {
    expect(recoverExternalWorkWatchers([pending])).toEqual([{ commandId, assistantId: "assistant" }]);
    expect(recoverExternalWorkWatchers([{ ...pending, meta: { ...pending.meta, responseId } }])).toEqual([
      { commandId, assistantId: "assistant", previousResponseId: responseId },
    ]);
  });
  it("never resumes terminal, unknown, malformed or user messages", () => {
    for (const jobStatus of ["COMPLETED", "FAILED", "UNKNOWN"]) {
      expect(recoverExternalWorkWatchers([{ ...pending, meta: { commandId, jobStatus } }])).toEqual([]);
    }
    expect(recoverExternalWorkWatchers([{ ...pending, role: "user" }])).toEqual([]);
    expect(recoverExternalWorkWatchers([{ ...pending, meta: { commandId: "invalid", jobStatus: "QUEUED" } }])).toEqual([]);
    expect(recoverExternalWorkWatchers([{ ...pending, meta: { ...pending.meta, responseId: "invalid" } }])).toEqual([]);
  });
  it("fails closed when persisted messages duplicate or conflict on a command", () => {
    expect(recoverExternalWorkWatchers([pending, { ...pending, id: "other" }])).toEqual([]);
    expect(recoverExternalWorkWatchers([pending, { ...pending, id: "terminal", meta: { commandId, jobStatus: "COMPLETED" } }])).toEqual([]);
  });
});
