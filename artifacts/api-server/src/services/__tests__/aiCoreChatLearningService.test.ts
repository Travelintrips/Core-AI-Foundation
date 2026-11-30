import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({
  aiMemoryTable: {},
  db: {},
}));

import {
  isTeacherQuestionCacheable,
  mapBridgeActivityRows,
  scoreTeacherQuestionSimilarity,
} from "../aiCoreChatLearningService.js";

describe("AI Core OpenAI teacher learning guards", () => {
  it("treats the exact same static question as a perfect match", () => {
    expect(
      scoreTeacherQuestionSimilarity(
        "Apa fungsi Redis external untuk WA Gateway?",
        "Apa fungsi Redis external untuk WA Gateway?",
      ),
    ).toBe(1);
  });

  it("scores related wording without treating every similar sentence as identical", () => {
    const score = scoreTeacherQuestionSimilarity(
      "Jelaskan fungsi Redis external untuk WA Gateway",
      "Apa fungsi Redis external pada WA Gateway",
    );
    expect(score).toBeGreaterThan(0.6);
    expect(score).toBeLessThan(1);
  });

  it("allows stable knowledge questions to become teacher references", () => {
    expect(
      isTeacherQuestionCacheable("Apa fungsi Redis external untuk WA Gateway?"),
    ).toBe(true);
  });

  it.each([
    "Berapa harga OpenAI hari ini?",
    "Apa status production sekarang?",
    "Cek workflow CI terbaru",
    "Bagaimana cuaca hari ini?",
  ])("rejects dynamic or freshness-sensitive questions: %s", (question) => {
    expect(isTeacherQuestionCacheable(question)).toBe(false);
  });

  it("rejects tiny prompts that are unsafe to reuse as knowledge", () => {
    expect(isTeacherQuestionCacheable("halo")).toBe(false);
  });
});

describe("AI Core bridge activity projection", () => {
  it("maps command and response rows with separate E2E and Final ACK statuses", () => {
    const [command, response] = mapBridgeActivityRows([
      {
        id: "bridge-command:command-1",
        conversation_id: "chat-1",
        role: "user",
        direction: "chatgpt_to_ai_core",
        content: "Verify GPT02 DEV",
        route: "ai-core",
        kind: "EXTERNAL_AGENT_WORK",
        status: "COMPLETED",
        task_id: "task-1",
        project_name: "GPT02-1782",
        repository: "Travelintrips/Core-AI-Foundation",
        branch: "develop",
        created_at: "2026-11-24T12:54:39.000Z",
        final_ack_status: null,
        e2e_status: "E2E_VERIFIED",
      },
      {
        id: "bridge-response:response-1",
        conversation_id: "chat-1",
        role: "assistant",
        direction: "ai_core_to_chatgpt",
        content: "Verified assistant response",
        route: "AI_CORE_RESPONSE",
        kind: "COMPLETED",
        status: "COMPLETED",
        task_id: "task-1",
        project_name: "GPT02-1782",
        repository: "Travelintrips/Core-AI-Foundation",
        branch: "develop",
        created_at: "2026-11-24T12:57:11.000Z",
        final_ack_status: "PENDING",
        e2e_status: "E2E_VERIFIED",
      },
    ]);

    expect(command.direction).toBe("chatgpt_to_ai_core");
    expect(command.e2eStatus).toBe("E2E_VERIFIED");
    expect(command.finalAckStatus).toBeNull();
    expect(response.direction).toBe("ai_core_to_chatgpt");
    expect(response.finalAckStatus).toBe("PENDING");
    expect(response.e2eStatus).toBe("E2E_VERIFIED");
  });

  it("redacts bearer tokens before exposing bridge instructions or responses", () => {
    const [item] = mapBridgeActivityRows([{
      id: "bridge-response:response-secret",
      conversation_id: "chat-1",
      role: "assistant",
      direction: "ai_core_to_chatgpt",
      content: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789",
      route: "AI_CORE_RESPONSE",
      kind: "COMPLETED",
      status: "COMPLETED",
      task_id: null,
      project_name: null,
      repository: null,
      branch: null,
      created_at: "2026-11-24T12:57:11.000Z",
      final_ack_status: "PENDING",
      e2e_status: null,
    }]);
    expect(item.content).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(item.content).toContain("[REDACTED]");
  });
});
