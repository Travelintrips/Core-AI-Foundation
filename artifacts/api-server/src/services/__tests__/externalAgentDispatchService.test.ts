import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  detectExplicitExternalAgentClientId,
  isExternalAgentSourceCodeMutation,
} from "../externalAgentDispatchService.js";

const dispatchSource = readFileSync(new URL("../externalAgentDispatchService.ts", import.meta.url), "utf8");

describe("Issue #980: explicit external-agent routing", () => {
  it("routes a deliberate OpenClaw PC delegation to the PC worker", () => {
    expect(detectExplicitExternalAgentClientId("suruh OpenClaw PC cek deployment")).toBe("openclaw-pc-worker");
  });

  it("recognizes an explicit Travelintrips PC delegation as primary PC", () => {
    expect(detectExplicitExternalAgentClientId("suruh OpenClaw PC Travelintrips uji SSH read-only")).toBe("openclaw-pc-worker");
  });

  it("routes a deliberate OpenClaw VPS delegation to the VPS worker", () => {
    expect(detectExplicitExternalAgentClientId("gunakan OpenClaw VPS untuk cek")).toBe("openclaw-vps-main");
  });

  it("does not hijack a GitHub coding task merely mentioning OpenClaw", () => {
    expect(detectExplicitExternalAgentClientId("perbaiki repo github integrasi OpenClaw melalui PR")).toBeNull();
  });

  it("keeps explicit OpenClaw delegation even when the instruction mentions a repo", () => {
    expect(detectExplicitExternalAgentClientId("suruh OpenClaw PC cek repo github")).toBe("openclaw-pc-worker");
  });

  it("does not delegate a plain mention without an explicit delegation verb", () => {
    expect(detectExplicitExternalAgentClientId("OpenClaw PC belum aktif")).toBeNull();
  });

  it("documents that a named Travelintrips PC can fail over to another eligible PC worker", () => {
    expect(detectExplicitExternalAgentClientId("suruh OpenClaw PC Travelintrips gerakkan mouse")).toBe("openclaw-pc-worker");
  });
});

describe("CST role policy: OpenClaw reviews and executes, ChatGPT authors source", () => {
  it("blocks delegated source-code changes", () => {
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw perbaiki kode login di repository")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw implementasikan endpoint baru")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw review kode dan patch jika perlu")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw change the code")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw modify the source file")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw add a new endpoint")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw remove the source file")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw create a PowerShell script")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw write a bash script")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw create a database migration")).toBe(true);
    expect(isExternalAgentSourceCodeMutation("no, suruh OpenClaw modify the source file")).toBe(true);
  });

  it("allows exact-SHA review, build, tests, and non-coding operations", () => {
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw review PR #1985 dan jalankan unit tests untuk SHA 123abc")).toBe(false);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw cek status deployment")).toBe(false);
    expect(isExternalAgentSourceCodeMutation("review kode dan jangan patch")).toBe(false);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw update API service status")).toBe(false);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw update repository status")).toBe(false);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw update test results")).toBe(false);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw no need to modify code, just review")).toBe(false);
    expect(isExternalAgentSourceCodeMutation("suruh OpenClaw no code changes, only review")).toBe(false);
  });

  it("enforces the role boundary before dispatching any external-agent command", () => {
    const guard = dispatchSource.indexOf("isExternalAgentSourceCodeMutation(input.instruction)");
    const dispatch = dispatchSource.indexOf("submitCodingBridgeCommand({");
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(dispatch).toBeGreaterThan(guard);
    expect(dispatchSource).toContain("POLICY_DENIED: OpenClaw is a reviewer/execution worker");
  });
});
