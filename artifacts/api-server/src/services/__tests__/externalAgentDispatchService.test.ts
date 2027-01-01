import { describe, expect, it, vi } from "vitest";
import { detectExplicitExternalAgentClientId, isDevChatGptWakeInstruction, dispatchExternalAgentWork } from "../externalAgentDispatchService.js";
import { canReadRestoredExternalWork } from "../externalWorkRecoveryAuthorization.js";

// Keep this routing suite independent of live database credentials or worker presence.
const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(), rule: vi.fn(), submit: vi.fn(), choose: vi.fn(),
}));
vi.mock("../externalAgentRegistryService.js", () => ({
  EXTERNAL_AGENT_POLICY_VERSION: 1, getExternalAgentRegistrySnapshot: mocks.snapshot,
  getExternalAgentRule: mocks.rule,
}));
vi.mock("../openClawPcLeaderService.js", () => ({ chooseActivePc: mocks.choose }));
vi.mock("@workspace/db", () => ({ db: { execute: async () => ({ rows: [] }) } }));
vi.mock("../localCodingControlBridgeService.js", () => ({
  submitCodingBridgeCommand: mocks.submit, getCodingBridgeCommandExecutionState: vi.fn(),
}));

describe("Issue #980: explicit external-agent routing", () => {
  it("routes each dedicated Dell agent by exact identity", () => {
    for (const role of ["browser", "recovery", "verifier"]) {
      expect(detectExplicitExternalAgentClientId(`gunakan dell-${role} untuk tugas read-only DEV`))
        .toBe(`openclaw-pc-worker-dell-${role}`);
    }
  });


  it("routes the dedicated DELL ChatGPT wake worker by exact identity", () => {
    expect(detectExplicitExternalAgentClientId("gunakan openclaw-dell-chatgpt-wake-dev untuk wake DEV"))
      .toBe("openclaw-dell-chatgpt-wake-dev");
  });

  it("requires explicit delegation before selecting dedicated Dell agents", () => {
    expect(detectExplicitExternalAgentClientId("dell-browser belum online")).toBeNull();
  });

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
    // A named physical PC is not a hard pin to the worker-1 process.
    // Worker selection is performed by chooseActivePc when worker-1 is offline.
    expect(detectExplicitExternalAgentClientId("suruh OpenClaw PC Travelintrips gerakkan mouse")).toBe("openclaw-pc-worker");
  });
});

describe("DEV ChatGPT wake preflight contract", () => {
  const conversation = "6ad4e0a7-9964-83ec-81a6-9db5eb8457ae";
  const event = "a".repeat(64);
  const challenge = "b".repeat(64);

  it("accepts V1 and bounded V2 task payloads", () => {
    expect(isDevChatGptWakeInstruction(
      `DEV_CHATGPT_WAKE_V1 conversation=${conversation} event=${event} challenge=${challenge}`,
    )).toBe(true);
    expect(isDevChatGptWakeInstruction(
      `DEV_CHATGPT_WAKE_V2 conversation=${conversation} event=${event} challenge=${challenge} task=Y2VrIHBhZGEgZGVsbA`,
    )).toBe(true);
  });

  it("rejects freeform, malformed, or unbound V2 instructions", () => {
    expect(isDevChatGptWakeInstruction("cek pada dell ada berapa worker")).toBe(false);
    expect(isDevChatGptWakeInstruction(
      `DEV_CHATGPT_WAKE_V2 conversation=${conversation} event=${event} challenge=${challenge} task=not valid base64url!`,
    )).toBe(false);
    expect(isDevChatGptWakeInstruction(
      `DEV_CHATGPT_WAKE_V2 conversation=${conversation} event=${event} task=Y2Vr`,
    )).toBe(false);
  });
});

describe("restored external work read authorization", () => {
  const command = { source: "ai-core-chat", commandType: "EXTERNAL_AGENT_WORK",
    metadataJson: { chatSubmissionOwnerId: "owner-1", conversationId: "conversation-1" } };
  it("requires exact authenticated owner and conversation", () => {
    expect(canReadRestoredExternalWork(command, "owner-1", "conversation-1")).toBe(true);
    expect(canReadRestoredExternalWork(command, "owner-2", "conversation-1")).toBe(false);
    expect(canReadRestoredExternalWork(command, "owner-1", "conversation-2")).toBe(false);
    expect(canReadRestoredExternalWork(command, undefined, "conversation-1")).toBe(false);
    expect(canReadRestoredExternalWork(command, "owner-1", ["conversation-1"])).toBe(false);
  });
  it("rejects legacy unbound work and other execution lanes", () => {
    expect(canReadRestoredExternalWork({ ...command, metadataJson: {} }, "owner-1", "conversation-1")).toBe(false);
    expect(canReadRestoredExternalWork({ ...command, source: "other" }, "owner-1", "conversation-1")).toBe(false);
  });
});

describe("dedicated VPS routing denial", () => {
  it("does not fall back to the generic VPS or PC worker and refuses an unbound wake", async () => {
    const clientId = "openclaw-vps-chatgpt-wake-dev";
    expect(detectExplicitExternalAgentClientId("gunakan openclaw-vps-chatgpt-wake-dev untuk wake")).toBe(clientId);
    vi.stubEnv("APP_ENV", "development");
    mocks.snapshot.mockResolvedValue([{ clientId, eligible: true, availableSlots: 1 }]);
    mocks.rule.mockReturnValue({ source: "openclaw", capabilities: ["chatgpt:wake"] });
    mocks.submit.mockClear();
    const instruction = "DEV_CHATGPT_WAKE_V1 conversation=11111111-1111-4111-8111-111111111111 event=" + "a".repeat(64) + " challenge=" + "b".repeat(64);
    await expect(dispatchExternalAgentWork({ clientId, source: "ai-core", instruction,
      metadata: { capability: "chatgpt:wake", explicitWorkerTarget: true, devOnly: true }
    })).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    await expect(dispatchExternalAgentWork({ clientId, source: "ai-core-chat", instruction: "run arbitrary shell" }))
      .rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.choose).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});

it("pins the VPS dispatch only to the current enabled tuple and denies revoked or offline workers", async () => {
  const { parseDevWakeAccountBindings } = await import("../devChatGptWakeBindingService.js");
  const clientId = "openclaw-vps-chatgpt-wake-dev";
  const owner = "ai-engine-oauth:" + "a".repeat(64);
  const target = "22222222-2222-4222-8222-222222222222";
  const row = { accountAlias:"GPT02", ownerChannel:owner, targetConversationId:target, workerId:clientId, browserProfile:"vps-dev", enabled:true };
  const registry = JSON.stringify({version:1,bindings:[row]});
  const wakeBinding = parseDevWakeAccountBindings(registry,null)[0]!;
  vi.stubEnv("APP_ENV","development");
  vi.stubEnv("AI_CORE_DEV_BROWSER_WAKE_ENABLED","true");
  vi.stubEnv("AI_CORE_DEV_BROWSER_WAKE_CHANNELS","ai-engine-oauth:"+"c".repeat(64));
  vi.stubEnv("AI_CORE_DEV_BROWSER_WAKE_CONVERSATIONS","11111111-1111-4111-8111-111111111111");
  vi.stubEnv("AI_CORE_DEV_BROWSER_WAKE_ACCOUNT_BINDINGS_JSON",registry);
  mocks.rule.mockReturnValue({source:"openclaw",role:"bounded_device_executor",capabilities:["chatgpt:wake"],permissions:{}});
  mocks.snapshot.mockResolvedValue([{clientId,eligible:true,availableSlots:1}]);
  mocks.submit.mockClear().mockResolvedValue({command:{id:"synthetic"},created:true});
  const input = {clientId,source:"ai-core",instruction:"DEV_CHATGPT_WAKE_V1 conversation="+target+" event="+"b".repeat(64)+" challenge="+"d".repeat(64),
    metadata:{conversationId:owner,targetConversationId:target,wakeBinding,capability:"chatgpt:wake",devOnly:true,explicitWorkerTarget:true}};
  try {
    expect((await dispatchExternalAgentWork(input)).clientId).toBe(clientId);
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    vi.stubEnv("AI_CORE_DEV_BROWSER_WAKE_ENABLED","false");
    await expect(dispatchExternalAgentWork(input)).rejects.toMatchObject({code:"CAPABILITY_DENIED"});
    vi.stubEnv("AI_CORE_DEV_BROWSER_WAKE_ENABLED","true");
    mocks.snapshot.mockResolvedValue([{clientId,eligible:false,availableSlots:0}]);
    await expect(dispatchExternalAgentWork(input)).rejects.toMatchObject({code:"AGENT_UNAVAILABLE"});
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(mocks.choose).not.toHaveBeenCalled();
  } finally {vi.unstubAllEnvs();}
});
