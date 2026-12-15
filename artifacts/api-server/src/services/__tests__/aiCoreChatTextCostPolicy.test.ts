import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  readAiCoreChatTextCostPolicy,
  describeAiCoreChatTextCostPolicy,
} from "../aiCoreChatTextCostPolicy.js";

describe("AI Core DEV text cloud cost policy", () => {
  const modes = [undefined, "inherit", "off", "on", "", "invalid"] as const;
  it.each(modes)("never relaxes internal-only for cost mode %s", (mode) => {
    expect(readAiCoreChatTextCostPolicy({
      NODE_ENV: "development", AI_CORE_DEV_EXECUTION_MODE: "internal-only",
      AI_CORE_CHAT_TEXT_CLOUD_COST_MODE: mode,
    })).toEqual({
      cloudTextBlocked: true, reason: "DEV_INTERNAL_ONLY_CLOUD_PROVIDER_DISABLED",
    });
  });
  it.each([undefined, "inherit"] as const)("preserves existing checks for %s", (mode) => {
    expect(readAiCoreChatTextCostPolicy({
      NODE_ENV: "development", AI_CORE_CHAT_TEXT_CLOUD_COST_MODE: mode,
    })).toEqual({ cloudTextBlocked: false, reason: "EXISTING_MODEL_CHECKS_REQUIRED" });
  });
  it("blocks text cloud independently of worker and transport flags", () => {
    for (const flag of ["true", "false", undefined]) {
      expect(readAiCoreChatTextCostPolicy({
        NODE_ENV: "development", AI_CORE_CHAT_TEXT_CLOUD_COST_MODE: "off",
        AI_DEV_SAFE_WORKERS_ENABLED: flag, AI_DISPATCHER_ENABLED: flag,
        AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE: flag,
      })).toEqual({ cloudTextBlocked: true, reason: "DEV_TEXT_CLOUD_COST_OFF" });
    }
  });
  it.each(["on", "OFF", "", "invalid"])("fails closed for unsupported mode %s", (mode) => {
    expect(readAiCoreChatTextCostPolicy({
      NODE_ENV: "development", AI_CORE_CHAT_TEXT_CLOUD_COST_MODE: mode,
    })).toEqual({ cloudTextBlocked: true, reason: "DEV_TEXT_CLOUD_COST_CONFIG_INVALID" });
  });
  it.each(modes)("does not apply new DEV-only policy to production: %s", (mode) => {
    expect(readAiCoreChatTextCostPolicy({
      NODE_ENV: "production", AI_CORE_DEV_EXECUTION_MODE: "internal-only",
      AI_CORE_CHAT_TEXT_CLOUD_COST_MODE: mode,
    })).toEqual({ cloudTextBlocked: false, reason: "EXISTING_MODEL_CHECKS_REQUIRED" });
  });
  it("preserves internal-only when NODE_ENV is unset", () => {
    expect(readAiCoreChatTextCostPolicy({
      AI_CORE_DEV_EXECUTION_MODE: "internal-only",
    }).reason).toBe("DEV_INTERNAL_ONLY_CLOUD_PROVIDER_DISABLED");
  });
  it("does not infer permission or liveness from configured cost state", () => {
    for (const mode of modes) {
      expect(describeAiCoreChatTextCostPolicy({
        NODE_ENV: "development", AI_CORE_CHAT_TEXT_CLOUD_COST_MODE: mode,
      })).toMatchObject({
        scope: "AI_CORE_CHAT_TEXT_MODEL_SELECTION_ONLY",
        providerAuthorization: "EXISTING_CHECKS_REQUIRED",
        communicationAuthorization: "EXISTING_CHECKS_REQUIRED",
        workerAuthorization: "EXISTING_CHECKS_REQUIRED",
        deploymentAuthorization: "EXISTING_CHECKS_REQUIRED",
        authorizationGranted: false,
      });
    }
  });
  it("keeps the model restriction in selection, fallback and invocation", () => {
    const source = readFileSync(new URL("../../routes/ai-core-chat.ts", import.meta.url), "utf8");
    expect(source).toContain("if (readAiCoreChatTextCostPolicy().cloudTextBlocked) return [];");
    expect(source).toContain("return { ok: false, message: textCostPolicy.reason };");
    expect(source).toContain("if (!localProvider && textCostPolicy.cloudTextBlocked)");
    expect(source).toContain("textCloudCostPolicy: textCostPolicy,");
    const start = source.indexOf("  // A cost restriction is not a transport");
    const end = source.indexOf("  // Classifier-derived workload", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block).toContain("workerDispatched: false");
    expect(block).not.toMatch(/dispatchExternalAgentWork|invokeChatModel|submitCodingBridgeCommand|startAgentTask/);
  });
});
