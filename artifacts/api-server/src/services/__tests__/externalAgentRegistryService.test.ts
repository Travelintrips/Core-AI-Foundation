import { describe, expect, it, vi } from "vitest";
import { EXTERNAL_AGENT_RULES, getExternalAgentRule } from "../externalAgentRegistryService.js";

describe("external agent registry policy", () => {
  it("keeps Travelintrips DEV hostname tools separate from browser wake", () => {
    expect(getExternalAgentRule("openclaw-travelintrips-tools-dev")).toMatchObject({
      source: "openclaw", role: "bounded_device_executor",
      capabilities: ["tools:bounded", "device:hostname"],
      permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
    });
    expect(getExternalAgentRule("openclaw-travelintrips-tools-dev")?.capabilities).not.toContain("chatgpt:wake");
  });

  it("locks canonical roles and capabilities inside AI Core", () => {
    expect(getExternalAgentRule("gcp-openclaw-main")).toMatchObject({
      source: "openclaw",
      role: "bounded_orchestration_agent",
    });
    expect(getExternalAgentRule("gcp-openhands-coder")).toMatchObject({
      source: "openhands",
      role: "coding_executor",
    });
    expect(getExternalAgentRule("gcp-n8n-automation")).toMatchObject({
      source: "n8n",
      role: "integration_automation_agent",
    });
  });

  it("registers three bounded Dell workers without production permissions", () => {
    for (const role of ["browser", "recovery", "verifier"]) {
      expect(getExternalAgentRule(`openclaw-pc-worker-dell-${role}`)).toMatchObject({
        source: "openclaw",
        role: "bounded_device_executor",
        permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
      });
    }
  });

  it("grants the existing DELL PC worker only the bounded DeepSeek advisory review capability", () => {
    expect(getExternalAgentRule("openclaw-pc-worker-dev")).toMatchObject({
      source: "openclaw",
      role: "bounded_device_executor",
      capabilities: expect.arrayContaining(["tools:bounded", "device:hostname", "deepseek:review"]),
      permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
    });
    expect(getExternalAgentRule("openclaw-pc-worker-dev")?.capabilities).not.toContain("chatgpt:wake");
  });

  it("grants PC2 only bounded DEV ChatGPT wake capability and no production permissions", () => {
    expect(getExternalAgentRule("openclaw-pc-worker-2")).toMatchObject({
      source: "openclaw",
      role: "bounded_device_executor",
      capabilities: expect.arrayContaining(["tools:bounded", "device:hostname", "chatgpt:wake"]),
      permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false },
    });
  });

  it("fails closed for unknown agents", () => {
    expect(getExternalAgentRule("untrusted-agent")).toBeNull();
  });

  it("never grants production deploy to an external agent", () => {
    for (const rule of Object.values(EXTERNAL_AGENT_RULES)) {
      expect(rule.permissions.productionDeploy).toBe(false);
    }
  });
});

describe("PCHP standby capability", () => {
  it("is DEV exact-command only and retains all original permissions", () => {
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID", "openclaw-pchp-dev");
    vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID", "");
    try {
      expect(getExternalAgentRule("openclaw-pchp-dev")?.capabilities).not.toContain("deepseek:review");
      vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID", "2ac2b8ff-9247-464a-8855-8526f990f390");
      const enabled = getExternalAgentRule("openclaw-pchp-dev");
      expect(enabled?.capabilities).toEqual(["tools:bounded", "device:hostname", "chatgpt:wake", "deepseek:review"]);
      expect(enabled?.permissions).toEqual(EXTERNAL_AGENT_RULES["openclaw-pchp-dev"].permissions);
      expect(EXTERNAL_AGENT_RULES["openclaw-pchp-dev"].capabilities).not.toContain("deepseek:review");
      vi.stubEnv("APP_ENV", "production");
      expect(getExternalAgentRule("openclaw-pchp-dev")?.capabilities).not.toContain("deepseek:review");
    } finally { vi.unstubAllEnvs(); }
  });
});
