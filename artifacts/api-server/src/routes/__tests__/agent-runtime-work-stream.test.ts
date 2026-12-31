import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";

const fake = vi.hoisted(() => ({ subscribe: vi.fn(), unsubscribe: vi.fn(), backlog: vi.fn(), claim: vi.fn(), wake: null as null | ((id:string)=>void), lost: null as null | (()=>void) }));
vi.mock("../../services/externalAgentWorkEventService.js", () => ({ subscribeExternalAgentWork: fake.subscribe }));
vi.mock("../../services/gpt02DevQueuedWakeService.js", () => ({ DEV_DELL_WAKE_CLIENT_ID: "openclaw-dell-chatgpt-wake-dev", listDevDellQueuedWakeCommandIds: fake.backlog }));
vi.mock("../../services/localCodingControlBridgeService.js", () => ({
  claimCodingBridgeCommand: fake.claim,
  completeCodingBridgeCommand: vi.fn(),
  renewCodingBridgeCommandClaim: vi.fn(),
  recordClaimedCodingBridgeProgress: vi.fn(),
  getCodingBridgeCommandExecutionState: vi.fn(),
  submitCodingBridgeCommand: vi.fn(),
}));
vi.mock("../../services/externalAgentRegistryService.js", () => ({
  getExternalAgentRule: (clientId: string) => clientId === "unknown" ? null : ({ clientId }),
  getExternalAgentRegistrySnapshot: async () => [{ clientId: "openclaw-pc-worker-dev", eligible: true }, { clientId: "openclaw-pchp-dev", eligible: true }],
  heartbeatExternalAgent: vi.fn(),
}));
vi.mock("../../services/openClawFailoverSelectionService.js", () => ({
  OPENCLAW_PC_CLIENT_IDS: ["openclaw-pc-worker-dev"],
}));
vi.mock("../../middleware/agentServiceAuth.js", () => ({
  hashAgentServiceToken: vi.fn(),
  requireAgentServiceScope: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.headers.authorization !== "Bearer test") {res.status(401).end();return;}
    res.locals.aiAgentService = { name: req.headers["x-test-worker-id"] ?? "openclaw-pc-worker-dev" };
    next();
  },
}));

describe("authenticated external-agent SSE", () => {
  let server: Server;
  let base: string;
  beforeEach(async () => {
    fake.subscribe.mockReset(); fake.unsubscribe.mockReset();
    fake.backlog.mockReset(); fake.backlog.mockResolvedValue([]);
    fake.claim.mockReset(); fake.claim.mockResolvedValue(null);
    fake.subscribe.mockImplementation(async (_clientId, wake, lost) => {
      fake.wake=wake;fake.lost=lost;return fake.unsubscribe;
    });
    const {default: router}=await import("../agent-runtime.js");
    const app=express();app.use(express.json());app.use(router);server=createServer(app);
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const address=server.address();
    if(!address || typeof address==="string")throw Error("missing test port");
    base="http://127.0.0.1:"+address.port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  });
  it("claims only the exact command pinned by the DEV DeepSeek one-shot setting while global dispatch stays OFF", async () => {
    const keys = ["APP_ENV", "AI_DEV_SAFE_WORKERS_ENABLED", "AI_DISPATCHER_ENABLED", "AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"] as const;
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    const commandId = "ec9fcb80-3e53-4499-bfde-b1cf0458a33f";
    process.env["APP_ENV"] = "development";
    process.env["AI_DEV_SAFE_WORKERS_ENABLED"] = "false";
    process.env["AI_DISPATCHER_ENABLED"] = "false";
    process.env["AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"] = commandId;
    fake.claim.mockResolvedValue({ commandId, status: "PROCESSING" });
    try {
      const response = await fetch(base + "/ai/agent-runtime/work/claim", {
        method: "POST",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify({
          clientId: "openclaw-pc-worker-dev",
          targetCommandId: commandId,
          leaseSeconds: 300,
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ commandId, status: "PROCESSING" });
      expect(fake.claim).toHaveBeenCalledTimes(1);
      expect(fake.claim).toHaveBeenCalledWith({
        clientId: "openclaw-pc-worker-dev",
        targetCommandId: commandId,
        leaseSeconds: 300,
        deepSeekReviewOneShot: true,
      });
    } finally {
      for (const key of keys) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("permits only the exact PCHP standby claim when explicitly pinned, not DELL or generic work", async () => {
    const commandId = "ec9fcb80-3e53-4499-bfde-b1cf0458a33f";
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("AI_DEV_SAFE_WORKERS_ENABLED", "false");
    vi.stubEnv("AI_DISPATCHER_ENABLED", "false");
    vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID", commandId);
    vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID", "openclaw-pchp-dev");
    fake.claim.mockResolvedValue({ commandId, status: "PROCESSING" });
    const request = (clientId: string, targetCommandId?: string, credential = clientId) => fetch(base + "/ai/agent-runtime/work/claim", {
      method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json", "x-test-worker-id": credential },
      body: JSON.stringify({ clientId, targetCommandId, leaseSeconds: 300 }),
    });
    try {
      expect((await request("openclaw-pc-worker-dev", commandId)).status).toBe(403);
      expect((await request("openclaw-pchp-dev", commandId, "openclaw-pc-worker-dev")).status).toBe(403);
      expect((await request("openclaw-pchp-dev")).status).toBe(204);
      expect(fake.claim).not.toHaveBeenCalled();
      const response = await request("openclaw-pchp-dev", commandId);
      expect(response.status).toBe(200);
      expect(fake.claim).toHaveBeenCalledExactlyOnceWith({
        clientId: "openclaw-pchp-dev", targetCommandId: commandId, leaseSeconds: 300, deepSeekReviewOneShot: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a target UUID that is not the configured one-shot command", async () => {
    const keys = ["APP_ENV", "AI_DEV_SAFE_WORKERS_ENABLED", "AI_DISPATCHER_ENABLED", "AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"] as const;
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    process.env["APP_ENV"] = "development";
    process.env["AI_DEV_SAFE_WORKERS_ENABLED"] = "false";
    process.env["AI_DISPATCHER_ENABLED"] = "false";
    process.env["AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"] = "ec9fcb80-3e53-4499-bfde-b1cf0458a33f";
    try {
      const response = await fetch(base + "/ai/agent-runtime/work/claim", {
        method: "POST",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify({
          clientId: "openclaw-pc-worker-dev",
          targetCommandId: "58e0facf-38a5-4815-8e94-b15e74bedc5a",
        }),
      });
      expect(response.status).toBe(403);
      expect(fake.claim).not.toHaveBeenCalled();
    } finally {
      for (const key of keys) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("does not claim generic work while DEV safe-worker and dispatcher gates are OFF", async () => {
    const keys = ["APP_ENV", "AI_DEV_SAFE_WORKERS_ENABLED", "AI_DISPATCHER_ENABLED", "AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"] as const;
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    process.env["APP_ENV"] = "development";
    process.env["AI_DEV_SAFE_WORKERS_ENABLED"] = "false";
    process.env["AI_DISPATCHER_ENABLED"] = "false";
    delete process.env["AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"];
    try {
      const response = await fetch(base + "/ai/agent-runtime/work/claim", {
        method: "POST",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify({ clientId: "openclaw-pc-worker-dev" }),
      });
      expect(response.status).toBe(204);
      expect(fake.claim).not.toHaveBeenCalled();
    } finally {
      for (const key of keys) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("replays only DEV DELL queued UUIDs once after ready without claiming work",async()=>{
    const previous=process.env["PUBLIC_APP_URL"];
    process.env["PUBLIC_APP_URL"]="https://dev.cstlogistic.co.id";
    const commandId="f9081674-7575-4cb3-a627-d51c264f7ef5";
    fake.backlog.mockResolvedValue([commandId]);
    try {
      const response=await fetch(base+"/ai/agent-runtime/work/stream?clientId=openclaw-dell-chatgpt-wake-dev",
        {headers:{authorization:"Bearer test"}});
      expect(response.status).toBe(200);
      const reader=response.body!.getReader();
      const decoder=new TextDecoder();
      let streamed="";
      for(let i=0;i<3&&!streamed.includes("event: work_available");i++){
        const part=await reader.read();
        if(part.done)break;
        streamed+=decoder.decode(part.value);
      }
      expect(streamed).toContain("event: ready");
      expect(streamed).toContain("event: work_available");
      expect(streamed).toContain(`id: ${commandId}`);
      expect(streamed).toContain(JSON.stringify({clientId:"openclaw-dell-chatgpt-wake-dev",commandId}));
      expect(fake.subscribe).toHaveBeenCalledTimes(1);
      expect(fake.backlog).toHaveBeenCalledTimes(1);
      expect(fake.backlog).toHaveBeenCalledWith("openclaw-dell-chatgpt-wake-dev");
      await reader.cancel();
    } finally {
      if(previous===undefined)delete process.env["PUBLIC_APP_URL"];
      else process.env["PUBLIC_APP_URL"]=previous;
    }
  });
  it("does not replay DEV DELL backlog when server is configured for PROD",async()=>{
    const previous=process.env["PUBLIC_APP_URL"];
    process.env["PUBLIC_APP_URL"]="https://aicore.cstlogistic.co.id";
    try {
      const response=await fetch(base+"/ai/agent-runtime/work/stream?clientId=openclaw-dell-chatgpt-wake-dev",
        {headers:{authorization:"Bearer test"}});
      expect(response.status).toBe(200);
      const reader=response.body!.getReader();
      const part=await reader.read();
      expect(new TextDecoder().decode(part.value)).toContain("event: ready");
      expect(fake.backlog).not.toHaveBeenCalled();
      await reader.cancel();
    } finally {
      if(previous===undefined)delete process.env["PUBLIC_APP_URL"];
      else process.env["PUBLIC_APP_URL"]=previous;
    }
  });
  it("requires authentication and rejects an unknown worker",async()=>{
    expect((await fetch(base+"/ai/agent-runtime/work/stream?clientId=openclaw-vps-main")).status).toBe(401);
    expect((await fetch(base+"/ai/agent-runtime/work/stream?clientId=unknown",{headers:{authorization:"Bearer test"}})).status).toBe(400);
    expect(fake.subscribe).not.toHaveBeenCalled();
  });
  it("subscribes before ready, streams hints and cleans up after listener loss",async()=>{
    const response=await fetch(base+"/ai/agent-runtime/work/stream?clientId=openclaw-vps-main",{headers:{authorization:"Bearer test"}});
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const reader=response.body!.getReader();const decoder=new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain("event: ready");
    fake.wake!("11111111-1111-4111-8111-111111111111");
    const message=decoder.decode((await reader.read()).value);
    expect(message).toContain("event: work_available");
    expect(message).not.toContain("instruction");
    fake.lost!();
    expect((await reader.read()).done).toBe(true);
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
