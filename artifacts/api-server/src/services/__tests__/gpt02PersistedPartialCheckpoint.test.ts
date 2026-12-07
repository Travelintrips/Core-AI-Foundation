import { createHash, generateKeyPairSync } from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
const { dbExecute } = vi.hoisted(() => ({ dbExecute:vi.fn() }));
vi.mock("@workspace/db", () => ({ db:{execute:dbExecute} }));
import { issueVerifiedDevSopCheckpoint } from "../devSopCheckpointIssuer.js";
import {
  gpt02PartialDigest, gpt02PartialWakeEventId, buildGpt02PartialFromVerifiedSop, verifyPersistedGpt02PartialCheckpoint,
  readVerifiedGpt02PartialFromDb, latestGpt02PartialCandidate,
  assertGpt02PartialAtomicQueueAdmission,
  type Gpt02PartialIntent, type VerifiedGpt02Pairing,
  type PersistedGpt02PartialRow,
} from "../gpt02PersistedPartialCheckpoint.js";

const time = Date.parse("2026-12-07T15:00:00.000Z");
const sha = (x:string) => createHash("sha256").update(x).digest("hex");
const request:Gpt02PartialIntent = {
  jobId:"GPT02-1782",checkpointRevision:4,
  reportSummary:"Persisted partial checkpoint awaiting read-only custody verification.",
  nextStep:"Verify independently signed source before any browser continuation.",
};
const pairing:VerifiedGpt02Pairing = {
  ownerChannel:"ai-engine-oauth:"+"a".repeat(64),
  targetConversationId:"c816f67b-d56b-4c27-8391-44c082c7e6a1",
  workerId:"openclaw-dell-chatgpt-wake-dev",bindingFingerprint:"b".repeat(64),
};
function fixture(){
  const {privateKey} = generateKeyPairSync("ed25519");
  const key=privateKey.export({type:"pkcs8",format:"der"}).toString("base64");
  const commandId="22222222-2222-4222-8222-222222222222";
  const correlationId="22222222-2222-4222-8222-333333333333";
  const nextStepId="verify-custody";
  const checkpoint = {
    kind:"GPT02_PARTIAL_CHECKPOINT_V1",action:"CONTINUE_PARTIAL_JOB",
    environment:"CST_DEV", reportStatus:"PARTIAL",
    jobId:request.jobId,checkpointRevision:request.checkpointRevision,
    reportSummary:request.reportSummary,nextStep:request.nextStep,
    checkpointId:gpt02PartialDigest(request,pairing,nextStepId),
    sopVersion:"GPT02-PARTIAL-V1",nextStepId,
  };
  const intent={kind:"SOP_CHECKPOINT",status:"PAUSED",jobId:request.jobId,
    commandId,correlationId,checkpointId:checkpoint.checkpointId,
    sopVersion:checkpoint.sopVersion,nextStepId};
  const message=JSON.stringify(intent);
  const receipt=issueVerifiedDevSopCheckpoint({
    message,intent,verifiedAssistantReceipt:true,
    assistantResponseHash:sha(message),commandId,correlationId,
    privateKeyPkcs8DerBase64:key,issuedAt:new Date(time).toISOString(),
  });
  const row:PersistedGpt02PartialRow={
    command_id:commandId,response_kind:"CHECKPOINT",
    command_source:"ai-core",command_type:"EXTERNAL_AGENT_WORK",
    command_status:"FAILED",created_at:new Date(time),
    checkpoint_json:checkpoint,
    response_metadata:{
      verified:true,checkpointVerified:true,verifiedAssistantReply:true,
      jobId:request.jobId,sopVersion:checkpoint.sopVersion,
      checkpointReceipt:receipt,
      attestation:{algorithm:"Ed25519",signature:receipt.signature},
    },
    command_metadata:{
      devOnly:true,capability:"chatgpt:wake",
      completedBy:pairing.workerId,statusCode:"FAILED",
      assignedClientId:pairing.workerId,conversationId:pairing.ownerChannel,
      targetConversationId:pairing.targetConversationId,
      wakeBinding:{bindingFingerprint:pairing.bindingFingerprint},
    },
  };
  return {row,key,checkpoint,receipt};
}
const inspect=(f:ReturnType<typeof fixture>, overrides:Partial<PersistedGpt02PartialRow> = {},
  req=request,pair=pairing,now=time,key=f.key) =>
  verifyPersistedGpt02PartialCheckpoint(req,pair,{...f.row,...overrides},
    {nowMs:now,issuerPrivateKeyDerBase64:key});

describe("GPT02 persisted signed PARTIAL proof, no model or live DB",()=>{
  beforeEach(()=>{dbExecute.mockReset();});
  afterEach(()=>{
    delete process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED;
    delete process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64;
    delete process.env.APP_ENV;
  });

  it("accepts an exact fresh Ed25519 SOP-issued persisted checkpoint",()=>{
    const f=fixture(); expect(inspect(f)).toBe(true);
  });
  it("binds the full report, revision, job and next step under signed digest",()=>{
    const f=fixture();
    for(const req of [
      {...request,jobId:"GPT02-1783"},
      {...request,checkpointRevision:3},
      {...request,checkpointRevision:5},
      {...request,reportSummary:request.reportSummary+" FORGED"},
      {...request,nextStep:request.nextStep+" FORGED"},
    ]) expect(inspect(f,{},req)).toBe(false);
  });
  it("binds browser pairing, worker and verified conversation",()=>{
    const f=fixture();
    for(const change of [
      {ownerChannel:"ai-engine-oauth:"+"f".repeat(64)},
      {targetConversationId:"44444444-4444-4444-8444-444444444444"},
      {workerId:"different-worker"},
      {bindingFingerprint:"c".repeat(64)},
    ]) expect(inspect(f,{},request,{...pairing,...change})).toBe(false);
  });
  it("rejects stale/future checkpoints and uncorrelated issuer timestamps",()=>{
    const f=fixture();
    expect(inspect(f,{},request,pairing,time+15*60*1000+1)).toBe(false);
    expect(inspect(f,{},request,pairing,time-30001)).toBe(false);
    expect(inspect(f,{created_at:new Date(time-10*60*1000)})).toBe(false);
  });
  it("rejects wrong source, terminal command, forged worker and wrong environment",()=>{
    const f=fixture();
    for(const bad of [
      {response_kind:"COMPLETED"},{command_source:"untrusted"},
      {command_type:"OTHER"},{command_status:"RECEIVED"},
      {command_status:"PROCESSING"},{command_status:"COMPLETED"},
      {command_metadata:{...(f.row.command_metadata as object),completedBy:"different-worker"}},
      {command_metadata:{...(f.row.command_metadata as object),statusCode:"E2E_VERIFIED"}},
      {command_metadata:{...(f.row.command_metadata as object),assignedClientId:"fake-worker"}},
      {checkpoint_json:{...f.checkpoint,environment:"PROD"}},
      {checkpoint_json:{...f.checkpoint,reportStatus:"COMPLETED"}},
      {checkpoint_json:{...f.checkpoint,checkpointRevision:9}},
    ]) expect(inspect(f,bad)).toBe(false);
  });
  it("cannot trust an unsigned or self-asserted checkpoint",()=>{
    const f=fixture();
    for(const bad of [
      {response_metadata:{...f.row.response_metadata as object,checkpointReceipt:null}},
      {response_metadata:{...f.row.response_metadata as object,verifiedAssistantReply:false}},
      {response_metadata:{...f.row.response_metadata as object,
        attestation:{algorithm:"Ed25519",signature:"forged"}}},
      {checkpoint_json:{...f.checkpoint,checkpointId:"f".repeat(64)}},
    ]) expect(inspect(f,bad)).toBe(false);
    expect(inspect(f,{},request,pairing,time,"")).toBe(false);
    const wrongKey=generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8",format:"der"}).toString("base64");
    expect(inspect(f,{},request,pairing,time,wrongKey)).toBe(false);
  });
  it("defaults OFF and never reads database if disabled or issuer key absent",async()=>{
    const f=fixture();
    process.env.APP_ENV="development";
    dbExecute.mockResolvedValue({rows:[f.row]});
    expect(await readVerifiedGpt02PartialFromDb(request,pairing)).toBe(false);
    expect(dbExecute).not.toHaveBeenCalled();
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";
    expect(await readVerifiedGpt02PartialFromDb(request,pairing)).toBe(false);
    expect(dbExecute).not.toHaveBeenCalled();
  });
  it("rejects empty, duplicated, mismatched, or unavailable DB readback",async()=>{
    const f=fixture();
    process.env.APP_ENV="development";
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";
    process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64=f.key;
    for(const rows of [[],[f.row,f.row],[{...f.row,checkpoint_json:{...f.checkpoint,nextStep:"FORGED"}}]]){
      dbExecute.mockResolvedValueOnce({rows});
      expect(await readVerifiedGpt02PartialFromDb(request,pairing)).toBe(false);
    }
    dbExecute.mockRejectedValueOnce(Error("Synthetic DB inaccessible"));
    expect(await readVerifiedGpt02PartialFromDb(request,pairing)).toBe(false);
    expect(dbExecute).toHaveBeenCalledTimes(4);
  });
});


describe("newest signed GPT02 checkpoint admission, no model requests", () => {
  beforeEach(() => {
    dbExecute.mockReset();
    process.env.APP_ENV = "development";
    process.env.NODE_ENV = "test";
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED;
    delete process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64;
    delete process.env.APP_ENV;
  });

  it("rejects a valid older checkpoint when a newer revision has been recorded", () => {
    const f = fixture();
    const newer = {...f.row, checkpoint_json: {...f.checkpoint, checkpointRevision: 5}};
    const older = {...f.row, checkpoint_json: {...f.checkpoint, checkpointRevision: 3}};
    expect(latestGpt02PartialCandidate(request, [newer, f.row])).toBeUndefined();
    expect(latestGpt02PartialCandidate(request, [f.row, older])).toBe(f.row);
    expect(latestGpt02PartialCandidate(request, [f.row, newer])).toBeUndefined();
  });

  it("denies duplicate and ambiguous latest-revision evidence", () => {
    const f = fixture();
    expect(latestGpt02PartialCandidate(request, [])).toBeUndefined();
    expect(latestGpt02PartialCandidate(request, [f.row,f.row])).toBeUndefined();
    expect(latestGpt02PartialCandidate(request, [f.row,f.row,f.row])).toBeUndefined();
    expect(latestGpt02PartialCandidate(request, [
      f.row,
      {...f.row,checkpoint_json:{...f.checkpoint,checkpointRevision:"not-an-integer"}},
    ])).toBeUndefined();
  });

  it("fails closed if a newly stored revision supersedes the signed old one", async () => {
    const f = fixture();
    vi.useFakeTimers(); vi.setSystemTime(time);
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED = "true";
    process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64 = f.key;
    const newest = {...f.row, checkpoint_json:{...f.checkpoint,checkpointRevision:5}};
    dbExecute.mockResolvedValueOnce({rows:[newest,f.row]});
    expect(await readVerifiedGpt02PartialFromDb(request,pairing)).toBe(false);
    expect(dbExecute).toHaveBeenCalledTimes(1);
  });

  it("accepts one signed current revision when an older one also exists", async () => {
    const f = fixture();
    vi.useFakeTimers(); vi.setSystemTime(time);
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED = "true";
    process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64 = f.key;
    const older = {...f.row,checkpoint_json:{...f.checkpoint,checkpointRevision:3}};
    dbExecute.mockResolvedValueOnce({rows:[f.row,older]});
    expect(await readVerifiedGpt02PartialFromDb(request,pairing)).toBe(true);
    expect(dbExecute).toHaveBeenCalledTimes(1);
    const queryObject = dbExecute.mock.calls[0][0] as {queryChunks: unknown[]};
    const sqlSource = JSON.stringify(queryObject.queryChunks);
    expect(sqlSource).toContain("ORDER BY CASE");
    expect(sqlSource).toContain("checkpointRevision");
    expect(sqlSource).toContain("bindingFingerprint");
    expect(sqlSource).not.toContain("AND r.checkpoint_json->>'checkpointRevision' =");
  });
});

describe("GPT02 historical supersession cannot be defeated by age filtering", () => {
  beforeEach(() => { dbExecute.mockReset(); });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.APP_ENV;
    delete process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED;
    delete process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64;
    dbExecute.mockReset();
  });

  it("rejects a fresh old revision even when newer revision is over 15 minutes old", async () => {
    const f = fixture();
    vi.useFakeTimers();
    vi.setSystemTime(time);
    process.env.APP_ENV = "development";
    process.env.NODE_ENV = "test";
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED = "true";
    process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64 = f.key;
    const laterRevision = {
      ...f.row,
      created_at: new Date(time-20*60*1000),
      checkpoint_json: {...f.checkpoint,checkpointRevision:5},
    };
    // SQL must return this historical higher revision first, even though
    // the old valid rev4 checkpoint was created more recently.
    dbExecute.mockResolvedValueOnce({rows:[laterRevision,f.row]});
    expect(await readVerifiedGpt02PartialFromDb(request,pairing)).toBe(false);
    expect(dbExecute).toHaveBeenCalledTimes(1);
    const sqlSource=JSON.stringify((dbExecute.mock.calls[0][0] as {queryChunks:unknown[]}).queryChunks);
    expect(sqlSource).toContain("ORDER BY CASE");
    expect(sqlSource).not.toContain("r.created_at >= clock_timestamp()");
  });

  it("a single expired highest revision fails freshness verification", () => {
    const f = fixture();
    const expired={
      ...f.row,
      created_at:new Date(time-20*60*1000),
    };
    const candidate=latestGpt02PartialCandidate(request,[expired]);
    expect(candidate).toBe(expired);
    expect(verifyPersistedGpt02PartialCheckpoint(request,pairing,candidate,{
      nowMs:time,issuerPrivateKeyDerBase64:f.key,
    })).toBe(false);
  });
});

describe("GPT02 atomic signed-checkpoint admission in bridge transaction", () => {
  beforeEach(() => {
    dbExecute.mockReset();
    process.env.APP_ENV = "development";
    process.env.NODE_ENV = "test";
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.APP_ENV;
    delete process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED;
    delete process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64;
  });
  const admission = () => ({ intent: request, pairing });

  it("uses the exact existing job+revision event hash", () => {
    expect(gpt02PartialWakeEventId(request)).toBe(createHash("sha256")
      .update(["CST-DEV/gpt02/partial-continuation/v1",
        request.jobId, String(request.checkpointRevision)].join("|"))
      .digest("hex"));
  });

  it("does not even acquire a table lock while the server-only flag is OFF", async () => {
    const tx = {execute: vi.fn()};
    await expect(assertGpt02PartialAtomicQueueAdmission(tx, admission()))
      .rejects.toThrow("GPT02_PARTIAL_ATOMIC_DISABLED");
    expect(tx.execute).not.toHaveBeenCalled();
  });

  it("locks both tables NOWAIT, then verifies the same signed row, before bridge INSERT", async () => {
    const f = fixture();
    vi.useFakeTimers();
    vi.setSystemTime(time);
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED = "true";
    process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64 = f.key;
    const executed: string[] = [];
    const tx = {execute: vi.fn(async (query: unknown) => {
      const text = JSON.stringify((query as {queryChunks:unknown[]}).queryChunks);
      executed.push(text);
      if (text.includes("SELECT r.command_id")) return {rows:[f.row]};
      return {rows:[]};
    })};
    await expect(assertGpt02PartialAtomicQueueAdmission(tx,admission()))
      .resolves.toBeUndefined();
    expect(tx.execute).toHaveBeenCalledTimes(3);
    expect(executed[0]).toContain("SET LOCAL lock_timeout");
    expect(executed[1]).toContain("LOCK TABLE ai_platform.ai_coding_bridge_commands");
    expect(executed[1]).toContain("ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT");
    expect(executed[2]).toContain("ORDER BY CASE");
  });

  it("rejects a superseded revision discovered after optimistic read, even if older proof was valid", async () => {
    const f = fixture();
    vi.useFakeTimers();vi.setSystemTime(time);
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";
    process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64=f.key;
    const newer={...f.row,checkpoint_json:{...f.checkpoint,checkpointRevision:5}};
    const tx={execute:vi.fn(async (query:unknown) =>
      JSON.stringify((query as {queryChunks:unknown[]}).queryChunks).includes("SELECT r.command_id")
        ? {rows:[newer,f.row]} : {rows:[]})};
    await expect(assertGpt02PartialAtomicQueueAdmission(tx,admission()))
      .rejects.toThrow("GPT02_PARTIAL_ATOMIC_CHECKPOINT_DENIED");
    expect(tx.execute).toHaveBeenCalledTimes(3);
  });

  it("fails closed on concurrent table-write lock and on broken database query", async () => {
    const f=fixture();
    vi.useFakeTimers();vi.setSystemTime(time);
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";
    process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64=f.key;
    const locked = {execute:vi.fn()
      .mockResolvedValueOnce({rows:[]})
      .mockRejectedValueOnce(Object.assign(new Error("synthetic concurrent checkpoint writer"),{code:"55P03"}))};
    await expect(assertGpt02PartialAtomicQueueAdmission(locked,admission()))
      .rejects.toThrow("synthetic concurrent checkpoint writer");
    expect(locked.execute).toHaveBeenCalledTimes(2);

    const broken={execute:vi.fn()
      .mockResolvedValueOnce({rows:[]})
      .mockResolvedValueOnce({rows:[]})
      .mockRejectedValueOnce(new Error("synthetic SQL failure"))};
    await expect(assertGpt02PartialAtomicQueueAdmission(broken,admission()))
      .rejects.toThrow("synthetic SQL failure");
    expect(broken.execute).toHaveBeenCalledTimes(3);
  });
});


describe("GPT02 PARTIAL producer contract reuses attested SOP PAUSED", () => {
  it("builds the exact signed PARTIAL checkpoint from canonical worker SOP fields", () => {
    const f = fixture();
    const sop = {...f.checkpoint, kind:"SOP_CHECKPOINT",status:"PAUSED"};
    expect(buildGpt02PartialFromVerifiedSop(sop,pairing)).toEqual(f.checkpoint);
    expect(inspect(f)).toBe(true); // terminal FAILED SOP is the real issuing path
  });

  it("fails closed for altered browser identity, report, revision, or status", () => {
    const f = fixture();
    const sop = {...f.checkpoint, kind:"SOP_CHECKPOINT",status:"PAUSED"};
    for (const changes of [
      {checkpointRevision:5},
      {reportSummary:request.reportSummary+" tampered"},
      {nextStep:request.nextStep+" tampered"},
      {environment:"PROD"},
      {reportStatus:"COMPLETED"},
      {status:"COMPLETED"},
      {kind:"SELF_ATTESTED"},
      {checkpointId:"a".repeat(64)},
      {sopVersion:"GPT02-LEGACY-V1"},
      {nextStepId:"different-step"},
      {nextStep:" too short "},
    ]) {
      expect(buildGpt02PartialFromVerifiedSop({...sop,...changes},pairing)).toBeNull();
    }
    expect(buildGpt02PartialFromVerifiedSop(sop,{...pairing,ownerChannel:"other-owner"})).toBeNull();
    expect(buildGpt02PartialFromVerifiedSop(sop,{...pairing,workerId:"other-worker"})).toBeNull();
    expect(buildGpt02PartialFromVerifiedSop(sop,{...pairing,bindingFingerprint:"d".repeat(64)})).toBeNull();
    expect(buildGpt02PartialFromVerifiedSop({...sop,nextStepId:"../unsafe"},pairing)).toBeNull();
  });

  it("preserves legacy SOP unless the complete and valid PARTIAL contract is supplied", () => {
    const f=fixture();
    expect(buildGpt02PartialFromVerifiedSop({
      kind:"SOP_CHECKPOINT",status:"PAUSED",jobId:request.jobId,
      checkpointId:f.checkpoint.checkpointId,sopVersion:"legacy",nextStepId:"keep-working",
    },pairing)).toBeNull();
    const mixed={...f.checkpoint,kind:"SOP_CHECKPOINT",status:"PAUSED",reportStatus:"PARTIAL",checkpointRevision:4.5};
    expect(buildGpt02PartialFromVerifiedSop(mixed,pairing)).toBeNull();
  });
});
