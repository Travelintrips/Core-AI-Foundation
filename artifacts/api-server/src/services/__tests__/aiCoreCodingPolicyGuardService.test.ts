import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  aiCoreCodingDeniedResponse,
  isAiCoreCodingCommandBlocked,
} from "../aiCoreCodingPolicyGuardService.js";

const chat = readFileSync(new URL("../../routes/ai-core-chat.ts", import.meta.url), "utf8");
const mcp = readFileSync(new URL("../../routes/ai-core-mcp.ts", import.meta.url), "utf8");

describe("ChatGPT sole source-code author policy", () => {
  it("blocks source-changing coding requests through AI Core", () => {
    expect(isAiCoreCodingCommandBlocked("Perbaiki kode login dan update repository")).toBe(true);
    expect(isAiCoreCodingCommandBlocked("implementasikan endpoint baru di repository")).toBe(true);
    expect(isAiCoreCodingCommandBlocked("change the code in the repository")).toBe(true);
    expect(isAiCoreCodingCommandBlocked("modify the source file")).toBe(true);
    expect(isAiCoreCodingCommandBlocked("add a new endpoint")).toBe(true);
    expect(isAiCoreCodingCommandBlocked("remove the source file")).toBe(true);
    expect(isAiCoreCodingCommandBlocked("create a PowerShell script")).toBe(true);
    expect(isAiCoreCodingCommandBlocked("write a bash script")).toBe(true);
    expect(isAiCoreCodingCommandBlocked("# write a PowerShell script")).toBe(true);

    const denied = aiCoreCodingDeniedResponse();
    expect(denied.route).toBe("POLICY_DENIED");
    expect(denied.reason).toBe("coding_not_permitted");
  });

  it("keeps bounded OpenClaw operations and operational status updates available", () => {
    expect(isAiCoreCodingCommandBlocked("suruh OpenClaw PC cek deployment")).toBe(false);
    expect(isAiCoreCodingCommandBlocked("cek status worker OpenClaw")).toBe(false);
    expect(isAiCoreCodingCommandBlocked("update API service status")).toBe(false);
    expect(isAiCoreCodingCommandBlocked("update repository status")).toBe(false);
    expect(isAiCoreCodingCommandBlocked("update test results")).toBe(false);
  });

  it("enforces the policy at JSON, streaming, and MCP command boundaries", () => {
    expect(chat).toContain("isAiCoreCodingCommandBlocked(parsed.data.message)");
    expect(chat.match(/isAiCoreCodingCommandBlocked\(parsed\.data\.message\)/g)?.length).toBe(2);
    expect(mcp).toContain("isAiCoreCodingCommandBlocked(command.instruction)");
    expect(mcp).toContain("aiCoreCodingDeniedResponse()");
  });

  it("documents that AI Core MCP is operational, not a coding authoring lane", () => {
    expect(mcp).toContain("Source-code authoring is reserved for ChatGPT through GitHub");
    expect(mcp).toContain("exact-SHA review");
  });

  it("preserves MCP intent confirmation and the existing OpenClaw execution boundary", () => {
    expect(mcp).toContain("if (!effectiveConfirmed)");
    expect(mcp).toContain("isSafeDirectOpenClawPcCommand(command.instruction)");
  });
});
