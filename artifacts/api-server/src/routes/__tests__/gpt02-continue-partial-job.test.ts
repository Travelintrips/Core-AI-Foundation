import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../middleware/agentServiceAuth.js", () => ({
  requireAgentServiceScope: () => (_req: any, res: any, next: any) => {
    if (_req.headers.authorization !== "Bearer scoped-test-token") {
      res.status(401).json({ error: "AGENT_TOKEN_REQUIRED" }); return;
    }
    res.locals.aiAgentService = {
      name: _req.headers["x-test-service-name"] ?? "openclaw-vps-dev-consumer",
      id: "test-id",
      scopes: ["agent:work"],
    };
    next();
  },
}));
vi.mock("../../services/devChatGptWakeBindingService.js", () => ({
  DEV_WAKE_DELL_WORKER: "openclaw-dell-chatgpt-wake-dev",
}));
vi.mock("../../services/devChatGptWakeService.js", () => ({
  queueDevBrowserWake: vi.fn(),
  resolveVerifiedDevWakeTarget: vi.fn(),
}));
vi.mock("../../services/gpt02PersistedPartialCheckpoint.js", async () => {
  const {createHash}=await import("node:crypto");
  return {
    readVerifiedGpt02PartialFromDb: vi.fn(),
    gpt02PartialWakeEventId: (intent:{jobId:string;checkpointRevision:number}) =>
      createHash("sha256").update(["CST-DEV/gpt02/partial-continuation/v1",
        intent.jobId,String(intent.checkpointRevision)].join("|")).digest("hex"),
  };
});
import { createGpt02ContinuePartialRouter } from "../gpt02-continue-partial-job.js";
const input = {
  action: "CONTINUE_PARTIAL_JOB",
  environment: "CST_DEV",
  reportStatus: "PARTIAL",
  jobId: "GPT02-1782",
  checkpointRevision: 7,
  reportSummary: "Reader ledger missing independently issued encrypted credential.",
  nextStep: "Verify authorized custody proof then rerun read-only E2E checks.",
};
function rig(paired = true) {
  const resolveTarget = vi.fn().mockResolvedValue({
    workerId: "openclaw-dell-chatgpt-wake-dev",
    ownerChannel: "ai-engine-oauth:"+"a".repeat(64),
    targetConversationId: "c816f67b-d56b-4c27-8391-44c082c7e6a1",
    wakeBinding: paired ? {
      accountAlias: "GPT02", bindingFingerprint: "b".repeat(64)
    } : undefined,
  });
  const readTrustedCheckpoint = vi.fn().mockResolvedValue(true);
  const enqueue = vi.fn().mockResolvedValue({
    created: true, clientId: "openclaw-dell-chatgpt-wake-dev",
    commandId: "deadbeef-1234-4234-9234-123456789abc",
  });
  const app=express(); app.use(express.json());
  app.use("/api/ai/agent-runtime/dev/gpt02/continue-partial",
    createGpt02ContinuePartialRouter({resolveTarget,readTrustedCheckpoint,enqueue} as any));
  return { app, resolveTarget, readTrustedCheckpoint, enqueue };
}
const route = "/api/ai/agent-runtime/dev/gpt02/continue-partial";
const auth = { Host:"dev.cstlogistic.co.id", Authorization:"Bearer scoped-test-token" };
describe("OpenClaw → ChatGPT GPT02 partial continuation, fail closed",()=>{
  beforeEach(()=>{ process.env.APP_ENV="development";process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true"; });
  it("rejects unauthenticated sender",async()=>{
    const r=rig(); const res=await request(r.app).post(route).set({Host:"dev.cstlogistic.co.id"}).send(input);
    expect(res.status).toBe(401); expect(r.enqueue).not.toHaveBeenCalled();
  });
  it("accepts only the canonical VPS service token",async()=>{
    const r=rig(); const res=await request(r.app).post(route).set({...auth,"x-test-service-name":"other-agent"}).send(input);
    expect(res.status).toBe(403); expect(r.resolveTarget).not.toHaveBeenCalled();
  });
  it("enforces DEV hostname",async()=>{
    const r=rig(); const res=await request(r.app).post(route).set({...auth,Host:"prod.cstlogistic.co.id"}).send(input);
    expect(res.status).toBe(403);
  });
  it.each([
    ["not partial", {reportStatus:"COMPLETED"}],
    ["wrong environment", {environment:"PROD"}],
    ["arbitrary command", {action:"ALTER_ROLE"}],
    ["script injection", {nextStep:"run\nDROP ROLE postgres"}],
    ["extra secret field", {password:"not-allowed"}],
    ["bad revision", {checkpointRevision:0}],
  ])("rejects %s",async(_,field)=>{
    const r=rig(); const res=await request(r.app).post(route).set(auth).send({...input,...field});
    expect(res.status).toBe(400); expect(r.enqueue).not.toHaveBeenCalled();
  });
  it("rejects absent authenticated GPT02/DELL browser binding",async()=>{
    const r=rig(false); const res=await request(r.app).post(route).set(auth).send(input);
    expect(res.status).toBe(409); expect(r.enqueue).not.toHaveBeenCalled();
  });
  it("issues a deduplicated bounded continue request to exactly the pinned paired GPT02 DELL worker",async()=>{
    const r=rig(); const res=await request(r.app).post(route).set(auth).send(input);
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(true);
    expect(res.body.assistantContinued).toBe(false);
    expect(res.body.browserConfirmed).toBe(false);
    expect(r.enqueue).toHaveBeenCalledTimes(1);
    const call=r.enqueue.mock.calls[0][0];
    expect(call.expectedWorkerId).toBe("openclaw-dell-chatgpt-wake-dev");
    expect(call.expectedBindingFingerprint).toBe("b".repeat(64));
    expect(call.signedGpt02Partial).toEqual({
      intent:{jobId:input.jobId,checkpointRevision:input.checkpointRevision,
        reportSummary:input.reportSummary,nextStep:input.nextStep},
      pairing:{ownerChannel:"ai-engine-oauth:"+"a".repeat(64),
        targetConversationId:"c816f67b-d56b-4c27-8391-44c082c7e6a1",
        workerId:"openclaw-dell-chatgpt-wake-dev",bindingFingerprint:"b".repeat(64)},
    });
    expect(call.instruction).toContain("CONTINUE_PARTIAL_JOB");
    expect(call.instruction).toContain("not permission to access secrets");
    expect(call.eventId).toMatch(/^[a-f0-9]{64}$/);
  });
  it("a changed report for the same revision is denied without exact persisted proof",async()=>{
    const r=rig();
    r.readTrustedCheckpoint.mockImplementation(async intent => intent.reportSummary===input.reportSummary);
    const first=await request(r.app).post(route).set(auth).send(input);
    const second=await request(r.app).post(route).set(auth).send({...input,reportSummary:"Alternative partial summary text with same checkpoint revision."});
    expect(first.status).toBe(202);expect(second.status).toBe(409);
    expect(second.body.queued).toBe(false);
    expect(r.enqueue).toHaveBeenCalledTimes(1);
  });
  it("no claim of ChatGPT completion even when queue returns duplicate",async()=>{
    const r=rig();r.enqueue.mockResolvedValue({created:false,commandId:"deadbeef-1234-4234-9234-123456789abc"});
    const res=await request(r.app).post(route).set(auth).send(input);
    expect(res.status).toBe(200);expect(res.body.alreadyQueued).toBe(true);
    expect(res.body.assistantContinued).toBe(false);
  });
  it("fails closed when paired target cannot be resolved",async()=>{
    const r=rig();r.resolveTarget.mockRejectedValue(new Error("DEV_CHATGPT_ALIAS_TARGET_UNVERIFIED"));
    const res=await request(r.app).post(route).set(auth).send(input);
    expect(res.status).toBe(409);expect(res.body.queued).toBe(false);
  });
});

describe("GPT02 PARTIAL default-OFF and durable evidence before browser wake",()=>{
  beforeEach(()=>{process.env.APP_ENV="development";process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";});
  it("rejects by default before pairing or any queue/read operation",async()=>{
    delete process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED;
    const r=rig();
    const response=await request(r.app).post(route).set(auth).send(input);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({queued:false,error:"SIGNED_PARTIAL_CONTINUATION_DEFAULT_OFF"});
    expect(r.resolveTarget).not.toHaveBeenCalled();
    expect(r.readTrustedCheckpoint).not.toHaveBeenCalled();
    expect(r.enqueue).not.toHaveBeenCalled();
  });
  it("rejects nonexistent or unverified persisted checkpoint",async()=>{
    const r=rig();r.readTrustedCheckpoint.mockResolvedValue(false);
    const response=await request(r.app).post(route).set(auth).send(input);
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("SIGNED_PARTIAL_CHECKPOINT_NOT_VERIFIED");
    expect(r.enqueue).not.toHaveBeenCalled();
    expect(r.readTrustedCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({jobId:input.jobId,checkpointRevision:7}),
      expect.objectContaining({workerId:"openclaw-dell-chatgpt-wake-dev",
        bindingFingerprint:"b".repeat(64)}));
  });
  it("fails closed on a database read error",async()=>{
    const r=rig();r.readTrustedCheckpoint.mockRejectedValue(new Error("SYNTHETIC_DB_OFFLINE"));
    const response=await request(r.app).post(route).set(auth).send(input);
    expect(response.status).toBe(409);
    expect(response.body.queued).toBe(false);
    expect(r.enqueue).not.toHaveBeenCalled();
  });
  it("rejected revision spoof cannot enqueue a model wake",async()=>{
    const r=rig();
    r.readTrustedCheckpoint.mockImplementation(async intent =>
      intent.checkpointRevision===input.checkpointRevision);
    const spoof=await request(r.app).post(route).set(auth)
      .send({...input,checkpointRevision:8});
    expect(spoof.status).toBe(409);
    expect(r.enqueue).not.toHaveBeenCalled();
  });
  it("concurrent same revision cannot create multiple queue identities",async()=>{
    const r=rig();const seen=new Set<string>();
    r.enqueue.mockImplementation(async item=>{
      const created=!seen.has(item.eventId);seen.add(item.eventId);
      return {created,commandId:"deadbeef-1234-4234-9234-123456789abc"};
    });
    const results=await Promise.all([
      request(r.app).post(route).set(auth).send(input),
      request(r.app).post(route).set(auth).send(input),
    ]);
    expect(results.map(x=>x.status).sort()).toEqual([200,202]);
    expect(seen.size).toBe(1);
    expect(r.readTrustedCheckpoint).toHaveBeenCalledTimes(2);
    expect(r.enqueue.mock.calls[0][0].eventId).toEqual(
      r.enqueue.mock.calls[1][0].eventId);
    expect(results.every(x=>x.body.assistantContinued===false)).toBe(true);
  });
});

describe("GPT02 HTTP later atomic queue rejection, after valid optimistic preflight",()=>{
  beforeEach(()=>{
    process.env.APP_ENV="development";
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";
  });
  it("never reports queued or completed when a newly superseding checkpoint denies atomic insert",async()=>{
    const r=rig();
    r.readTrustedCheckpoint.mockResolvedValue(true);
    r.enqueue.mockRejectedValue(new Error("Coding bridge submission failed at GPT02_PARTIAL_ATOMIC_ADMISSION_FAILED"));
    const res=await request(r.app).post(route).set(auth).send(input);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({queued:false,error:"CONTINUATION_QUEUE_UNAVAILABLE"});
    expect(r.readTrustedCheckpoint).toHaveBeenCalledOnce();
    expect(r.enqueue).toHaveBeenCalledOnce();
    expect(r.enqueue.mock.calls[0][0].signedGpt02Partial.intent.checkpointRevision).toBe(7);
    expect(res.body.assistantContinued).not.toBe(true);
  });
});


describe("GPT02 explicit DEV environment and strict proof return boundary", () => {
  beforeEach(() => {
    process.env.APP_ENV="development";
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";
  });

  it.each([undefined, null, 0, "true", {}, {verified:true}])(
    "never enqueues when checkpoint reader returns anything except boolean true: %s",
    async evidence => {
      const r=rig();
      r.readTrustedCheckpoint.mockResolvedValue(evidence);
      const response=await request(r.app).post(route).set(auth).send(input);
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        queued:false,error:"SIGNED_PARTIAL_CHECKPOINT_NOT_VERIFIED",
      });
      expect(r.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each(["production", "staging", "test", "invalid"])(
    "denies APP_ENV %s even with signed flag enabled",
    async environment => {
      process.env.APP_ENV=environment;
      const r=rig();
      const response=await request(r.app).post(route).set(auth).send(input);
      expect(response.status).toBe(403);
      expect(r.readTrustedCheckpoint).not.toHaveBeenCalled();
      expect(r.enqueue).not.toHaveBeenCalled();
    },
  );

  it("denies absent APP_ENV rather than treating it as DEV",async()=>{
    delete process.env.APP_ENV;
    const r=rig();
    const response=await request(r.app).post(route).set(auth).send(input);
    expect(response.status).toBe(403);
    expect(r.enqueue).not.toHaveBeenCalled();
  });

  it("denies production NODE_ENV even when APP_ENV says development",async()=>{
    const old=process.env.NODE_ENV;
    try{
      process.env.APP_ENV="development";
      process.env.NODE_ENV="production";
      const r=rig();
      const response=await request(r.app).post(route).set(auth).send(input);
      expect(response.status).toBe(403);
      expect(r.enqueue).not.toHaveBeenCalled();
    }finally{
      if(old===undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV=old;
    }
  });
});
