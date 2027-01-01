/**
 * Local-only HTTP + real PostgreSQL17 + Drizzle + Ed25519 integration.
 * Disposable 127.0.0.1 test DB only. HTTP authentication and worker dispatch
 * are synthetic stubs; actual checkpoint SQL and signatures are exercised.
 */
import express from "express";
import request from "supertest";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";

const port = Number(process.env["CST_GPT02_PG17_PORT"]);
const enabled = process.env["CST_GPT02_PG17_DISPOSABLE"] === "true" &&
  Number.isInteger(port) && port >= 1024 && port <= 65535;
const suite = enabled ? describe : describe.skip;
const owner = "ai-engine-oauth:" + "a".repeat(64);
const targetConversationId = "c816f67b-d56b-4c27-8391-44c082c7e6a1";
const worker = "openclaw-dell-chatgpt-wake-dev";
const bindingFingerprint = "b".repeat(64);

vi.mock("@workspace/db", async () => {
  const { Pool } = await import("@workspace/db/pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const pool = new Pool({
    host: "127.0.0.1", port: Number(process.env["CST_GPT02_PG17_PORT"] || "65535"),
    database: "gpt02_partial_e2e", user: "gpt02_partial_e2e_runtime",
    max: 3, connectionTimeoutMillis: 3000,
    verify: (client: {query:(statement:string)=>Promise<unknown>},
             done:(error?:Error)=>void) => {
      void client.query("SET app.ai_core_mcp_channel TO '" +
          "ai-engine-oauth:" + "a".repeat(64) +
          "'; SET search_path TO ai_platform,public")
        .then(()=>done(),(e:unknown)=>done(e instanceof Error?e:new Error(String(e))));
    },
  });
  const schema=await import("@workspace/db/schema");
  return { ...schema, db: drizzle(pool), pool, PostgresPool:Pool, resolveDatabaseUrl:()=>{throw Error("LIVE_DATABASE_DENIED")} };
});
vi.mock("../../middleware/agentServiceAuth.js", () => ({
  requireAgentServiceScope: () => (_req:unknown,res:{
    locals:Record<string,unknown>;
  },next:()=>void) => {
    res.locals["aiAgentService"]={id:"synthetic-pg17-client",
      name:"openclaw-vps-dev-consumer",scopes:["agent:work"]};
    next();
  },
}));
const stagedEffects=vi.hoisted(()=>({notify:vi.fn(),publish:vi.fn(),start:vi.fn()}));
vi.mock("../../services/codingControlBridgeSchemaService.js",()=>({ensureCodingControlBridgeTables:vi.fn(async()=>undefined)}));
vi.mock("../../services/handshakeSopSettingsService.js",()=>({readHandshakeSopSettings:vi.fn(async()=>({operationalSop:{},operationalSopSource:"synthetic-fixture",replyTemplates:null}))}));
vi.mock("../../services/externalAgentWorkEventService.js",()=>({notifyExternalAgentWork:stagedEffects.notify}));
vi.mock("../../services/aiEventBusService.js",()=>({publishSafe:stagedEffects.publish}));
vi.mock("../../services/gcpCodingWorkerLifecycleService.js",()=>({ensureGcpCodingWorkerStarted:stagedEffects.start}));
vi.mock("../../services/devChatGptWakeService.js",()=>({
  queueDevBrowserWake:vi.fn(), resolveVerifiedDevWakeTarget:vi.fn(),
}));

import { db, pool } from "@workspace/db";
import { issueVerifiedDevSopCheckpoint } from "../../services/devSopCheckpointIssuer.js";
import {
  buildGpt02PartialFromVerifiedSop, gpt02PartialDigest,
  readVerifiedGpt02PartialFromDb, assertGpt02PartialAtomicQueueAdmission, readGpt02DeepSeekReviewBatchPreflight, readGpt02DeepSeekReviewBatchReceipt,
  type Gpt02PartialIntent, type VerifiedGpt02Pairing,
} from "../../services/gpt02PersistedPartialCheckpoint.js";
import { createGpt02ContinuePartialRouter } from "../gpt02-continue-partial-job.js";
import { claimCodingBridgeCommand, prepareGpt02DeepSeekReview, submitCodingBridgeCommand } from "../../services/localCodingControlBridgeService.js";
import { gpt02ReviewEvidenceDigest, buildGpt02DeepSeekReviewBatchPlan } from "../../services/gpt02DeepSeekReviewCommand.js";

const pairing: VerifiedGpt02Pairing = {
  ownerChannel:owner,targetConversationId,workerId:worker,bindingFingerprint,
};
const headers = {Host:"dev.cstlogistic.co.id", Authorization:"Bearer synthetic-integration-token"};
const route="/api/ai/agent-runtime/dev/gpt02/continue-partial";
const newIntent = (jobId:string,checkpointRevision:number):Gpt02PartialIntent => ({
  jobId,checkpointRevision,
  reportSummary:"Verified synthetic PARTIAL callback with real PostgreSQL readback.",
  nextStep:"Run the authorized local-only checkpoint inspection before browser work.",
});
const keyPair=generateKeyPairSync("ed25519");
const issuerKey=keyPair.privateKey.export({format:"der",type:"pkcs8"}).toString("base64");

async function insertSignedCheckpoint(
  intent:Gpt02PartialIntent, tamperReport=false,
  commandOwner=owner, issuedAt?:string,
):Promise<void>{
  const cmdId=randomUUID();
  const corr="test-corr-"+randomUUID();
  const stepId="step-"+String(intent.checkpointRevision);
  const signedId=gpt02PartialDigest(intent,pairing,stepId);
  const sop={
    kind:"SOP_CHECKPOINT",status:"PAUSED",action:"CONTINUE_PARTIAL_JOB",
    environment:"CST_DEV",reportStatus:"PARTIAL",
    ...intent,checkpointId:signedId,sopVersion:"GPT02-PARTIAL-V1",nextStepId:stepId,
    commandId:cmdId,correlationId:corr,
  };
  const cp=buildGpt02PartialFromVerifiedSop(sop,pairing);
  if(!cp)throw new Error("TEST_SOURCE_CHECKPOINT_CONTRACT_INVALID");
  const msg=JSON.stringify(sop);
  const receipt=issueVerifiedDevSopCheckpoint({
    message:msg,intent:sop,verifiedAssistantReceipt:true,
    assistantResponseHash:createHash("sha256").update(msg).digest("hex"),
    commandId:cmdId,correlationId:corr,privateKeyPkcs8DerBase64:issuerKey,
    ...(issuedAt ? {issuedAt} : {}),
  });
  const cpStored=tamperReport
    ? {...cp,reportSummary:"Altered unsigned report after signing."} : cp;
  const metadataCommand={
    devOnly:true,capability:"chatgpt:wake",explicitWorkerTarget:true,
    completedBy:worker,statusCode:"FAILED",assignedClientId:worker,
    conversationId:commandOwner,targetConversationId,
    wakeBinding:{bindingFingerprint},
  };
  const metadataResponse={
    verified:true,checkpointVerified:true,verifiedAssistantReply:true,
    jobId:intent.jobId,sopVersion:"GPT02-PARTIAL-V1",checkpointReceipt:receipt,
    attestation:{algorithm:"Ed25519",signature:receipt.signature},
  };
  await pool.query(
    "INSERT INTO ai_platform.ai_coding_bridge_commands"+
      "(id,source,command_type,status,metadata_json) VALUES"+
      "($1::uuid,'ai-core','EXTERNAL_AGENT_WORK','FAILED',$2::jsonb)",
    [cmdId,JSON.stringify(metadataCommand)],
  );
  await pool.query(
    "INSERT INTO ai_platform.ai_coding_bridge_responses"+
      "(id,command_id,kind,checkpoint_json,metadata_json) VALUES"+
      "($1::uuid,$2::uuid,'CHECKPOINT',$3::jsonb,$4::jsonb)",
    [randomUUID(),cmdId,JSON.stringify(cpStored),JSON.stringify(metadataResponse)],
  );
}

suite("GPT02 local HTTP to real SQL and Ed25519 verifier",()=>{
  beforeAll(async()=>{
    process.env.APP_ENV="development";
    process.env.NODE_ENV="test";
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";
    process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64=issuerKey;
    const r=await pool.query("SELECT current_user, current_setting('app.ai_core_mcp_channel',true) AS owner");
    expect(r.rows[0]?.current_user).toBe("gpt02_partial_e2e_runtime");
    expect(r.rows[0]?.owner).toBe(owner);
    const priv=await pool.query("SELECT has_table_privilege(current_user,"+
      "'ai_platform.ai_coding_bridge_responses','DELETE') AS can_delete");
    expect(priv.rows[0]?.can_delete).toBe(false);
  });
  beforeEach(()=>{
    process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED="true";
  });
  afterAll(async()=>{
    delete process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED;
    delete process.env.AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64;
    await pool.end();
  });

  function httpRig(){
    const enqueue=vi.fn(async()=>({
      commandId:randomUUID(),clientId:worker,created:true,
    }));
    const app=express();
    app.use(express.json({limit:"1mb"}));
    app.use(route,createGpt02ContinuePartialRouter({
      resolveTarget:async()=>({
        ownerChannel:owner,targetConversationId,workerId:worker,
        wakeBinding:{accountAlias:"GPT02",bindingFingerprint},
      }) as never,
      readTrustedCheckpoint:readVerifiedGpt02PartialFromDb,
      enqueue:enqueue as never,
      prepareReview:prepareGpt02DeepSeekReview,
      preflightBatch:readGpt02DeepSeekReviewBatchPreflight,
    }));
    return {app,enqueue};
  }

  it("admits a signed persisted PAUSED-to-FAILED checkpoint via real SQL and HTTP",async()=>{
    const intent=newIntent("GPT02-E2E-VALID",4);
    await insertSignedCheckpoint(intent);
    expect(await readVerifiedGpt02PartialFromDb(intent,pairing)).toBe(true);
    const {app,enqueue}=httpRig();
    const response=await request(app).post(route).set(headers).send({
      action:"CONTINUE_PARTIAL_JOB",environment:"CST_DEV",reportStatus:"PARTIAL",...intent,
    });
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({queued:true,assistantContinued:false,browserConfirmed:false});
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("rejects a tampered signed report using actual PostgreSQL and HTTP",async()=>{
    const intent=newIntent("GPT02-E2E-TAMPER",3);
    await insertSignedCheckpoint(intent,true);
    expect(await readVerifiedGpt02PartialFromDb(intent,pairing)).toBe(false);
    const {app,enqueue}=httpRig();
    const response=await request(app).post(route).set(headers).send({
      action:"CONTINUE_PARTIAL_JOB",environment:"CST_DEV",reportStatus:"PARTIAL",...intent,
    });
    expect(response.status).toBe(409);
    expect(response.body.queued).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects superseded revision using SQL ORDER BY not JavaScript sorting",async()=>{
    const old=newIntent("GPT02-E2E-SUPERSEDED",4);
    await insertSignedCheckpoint(old);
    await insertSignedCheckpoint({...old,checkpointRevision:5});
    expect(await readVerifiedGpt02PartialFromDb(old,pairing)).toBe(false);
    expect(await readVerifiedGpt02PartialFromDb({...old,checkpointRevision:5},pairing)).toBe(true);
    const {app,enqueue}=httpRig();
    const response=await request(app).post(route).set(headers).send({
      action:"CONTINUE_PARTIAL_JOB",environment:"CST_DEV",reportStatus:"PARTIAL",...old,
    });
    expect(response.status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("locks and commits command plus ACK under one actual database transaction",async()=>{
    const intent=newIntent("GPT02-E2E-ATOMIC",9);
    await insertSignedCheckpoint(intent);
    const queuedId=randomUUID(),ackId=randomUUID();
    await db.transaction(async tx=>{
      await tx.execute(sql.raw("SELECT set_config('app.ai_core_mcp_channel','"+
        owner+"',true)"));
      await assertGpt02PartialAtomicQueueAdmission(tx,{intent,pairing});
      await tx.execute(sql.raw(
        "INSERT INTO ai_platform.ai_coding_bridge_commands"+
        "(id,source,command_type,status,metadata_json) VALUES('"+
        queuedId+"','ai-core','EXTERNAL_AGENT_WORK','RECEIVED',"+
        "jsonb_build_object('conversationId',current_setting('app.ai_core_mcp_channel',true)))",
      ));
      await tx.execute(sql.raw(
        "INSERT INTO ai_platform.ai_coding_bridge_responses"+
        "(id,command_id,kind,checkpoint_json,metadata_json) VALUES('"+
        ackId+"','"+queuedId+"','ACK','{}'::jsonb,'{}'::jsonb)",
      ));
    });
    const result=await pool.query(
      "SELECT COUNT(*)::int AS n FROM ai_platform.ai_coding_bridge_responses WHERE command_id=$1",
      [queuedId],
    );
    expect(result.rows[0]?.n).toBe(1);
  });

  it("blocks foreign-owner inserts under real PostgreSQL RLS",async()=>{
    const intent=newIntent("GPT02-E2E-FOREIGN",2);
    await expect(insertSignedCheckpoint(intent,false,"different-owner"))
      .rejects.toMatchObject({code:"42501"});
    expect(await readVerifiedGpt02PartialFromDb(intent,pairing)).toBe(false);
  });

  it("rejects a cryptographically valid but expired issuer receipt",async()=>{
    const intent=newIntent("GPT02-E2E-EXPIRED",6);
    const older=new Date(Date.now()-20*60*1000).toISOString();
    await insertSignedCheckpoint(intent,false,owner,older);
    expect(await readVerifiedGpt02PartialFromDb(intent,pairing)).toBe(false);
    const {app,enqueue}=httpRig();
    const response=await request(app).post(route).set(headers).send({
      action:"CONTINUE_PARTIAL_JOB",environment:"CST_DEV",reportStatus:"PARTIAL",...intent,
    });
    expect(response.status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects signed checkpoint with default OFF without dispatch",async()=>{
    const intent=newIntent("GPT02-E2E-OFF",2);
    await insertSignedCheckpoint(intent);
    delete process.env.AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED;
    expect(await readVerifiedGpt02PartialFromDb(intent,pairing)).toBe(false);
    const {app,enqueue}=httpRig();
    const response=await request(app).post(route).set(headers).send({
      action:"CONTINUE_PARTIAL_JOB",environment:"CST_DEV",reportStatus:"PARTIAL",...intent,
    });
    expect(response.status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("stages the real producer command and ACK once under FK and RLS, rejects stale collisions, and never dispatches",async()=>{
    const flags={APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:"true",
      AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED:"true",AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false",
      AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:"openclaw-pc-worker-dev",AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:""};
    for(const [name,value] of Object.entries(flags))vi.stubEnv(name,value);
    try{
      const sourceSha="a".repeat(40),reviewTaskId="55555555-5555-4555-8555-555555555555";
      const evidence={sourceSha,diff:"diff --git a/synthetic.txt b/synthetic.txt\n--- a/synthetic.txt\n+++ b/synthetic.txt\n@@ -1 +1 @@\n-old\n+new",testEvidence:"Synthetic PG17 fixture only; no provider call."};
      const intent={...newIntent("GPT02-PREPARE-PG17",17),sourceSha,reviewTaskId,reviewEvidenceSha256:gpt02ReviewEvidenceDigest(evidence)};
      const {app,enqueue}=httpRig();
      const call=(requestIntent:Gpt02PartialIntent)=>request(app).post(route+"/prepare-review").set(headers).send({intent:requestIntent,evidence,browserProfile:"deepseek-dev"});
      await insertSignedCheckpoint(intent);

      // A real non-superuser transaction contending for the source task row
      // prevents staging without a command or queue ACK.
      const lock=await pool.connect();
      try{
        await lock.query("BEGIN");
        await lock.query("SELECT id FROM ai_platform.ai_coding_tasks WHERE id=$1 FOR UPDATE",[reviewTaskId]);
        const blocked=await call(intent);expect(blocked.status).toBe(409);
      }finally{await lock.query("ROLLBACK");lock.release();}
      const count=async()=>Number((await pool.query("SELECT COUNT(*)::int AS n FROM ai_platform.ai_coding_bridge_commands WHERE source='ai-core-chat' AND task_id=$1",[reviewTaskId])).rows[0].n);
      expect(await count()).toBe(0);

      const staged=await call(intent);expect(staged.status).toBe(202);
      expect(staged.body).toMatchObject({prepared:true,dispatched:false,browserConfirmed:false,alreadyPrepared:false});
      const commandId=String(staged.body.commandId);
      const row=await pool.query("SELECT c.task_id::text,c.status,c.external_command_id,c.metadata_json->>'headSha' AS head_sha,(SELECT count(*)::int FROM ai_platform.ai_coding_bridge_responses r WHERE r.command_id=c.id AND r.kind='ACK') AS ack_count FROM ai_platform.ai_coding_bridge_commands c WHERE c.id=$1",[commandId]);
      expect(row.rows[0]).toMatchObject({task_id:reviewTaskId,status:"RECEIVED",external_command_id:"deepseek-review:"+reviewTaskId+":1",head_sha:sourceSha,ack_count:1});
      const replay=await call(intent);expect(replay.status).toBe(200);
      expect(replay.body).toMatchObject({commandId,alreadyPrepared:true,dispatched:false});
      await expect(submitCodingBridgeCommand({source:"ai-core-chat",externalCommandId:"deepseek-review:"+reviewTaskId+":1",instruction:"Synthetic generic replay",assignedClientId:"openclaw-pc-worker-dev"})).rejects.toThrow();
      const newer={...intent,checkpointRevision:18};await insertSignedCheckpoint(newer);
      expect((await call(intent)).status).toBe(409);
      expect((await call(newer)).status).toBe(409);
      const wrongTask={...newIntent("GPT02-PREPARE-WRONG-COMMIT",19),sourceSha,reviewTaskId:"66666666-6666-4666-8666-666666666666",reviewEvidenceSha256:intent.reviewEvidenceSha256};
      await insertSignedCheckpoint(wrongTask);expect((await call(wrongTask)).status).toBe(409);
      const missingTask={...newIntent("GPT02-PREPARE-MISSING-TASK",20),sourceSha,reviewTaskId:"77777777-7777-4777-8777-777777777777",reviewEvidenceSha256:intent.reviewEvidenceSha256};
      await insertSignedCheckpoint(missingTask);expect((await call(missingTask)).status).toBe(409);
      expect(await count()).toBe(1);
      const final=await pool.query("SELECT COUNT(*)::int AS n FROM ai_platform.ai_coding_bridge_responses WHERE command_id=$1 AND kind='ACK'",[commandId]);
      expect(final.rows[0].n).toBe(1);
      expect(enqueue).not.toHaveBeenCalled();expect(stagedEffects.notify).not.toHaveBeenCalled();
      expect(stagedEffects.publish).not.toHaveBeenCalled();expect(stagedEffects.start).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });


  it("batch staging atomically persists exact parts and one ACK each in PG17",async()=>{
    const flags={APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:"true",
      AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED:"true",AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED:"true",
      AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false",AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:"openclaw-pc-worker-dev",AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:""};
    for(const [name,value] of Object.entries(flags))vi.stubEnv(name,value);
    try{
      const sourceSha="a".repeat(40),reviewTaskId="55555555-5555-4555-8555-555555555555";
      const evidence={sourceSha,diff:"diff --git a/synthetic.txt b/synthetic.txt\n--- a/synthetic.txt\n+++ b/synthetic.txt\n@@ -1 +1 @@\n-old\n+"+"x".repeat(24500),testEvidence:"Synthetic PG17 fixture only; no provider call."};
      const intent={...newIntent("GPT02-BATCH-STAGE-PG17",22),sourceSha,reviewTaskId,reviewEvidenceSha256:gpt02ReviewEvidenceDigest(evidence)};
      const {app,enqueue}=httpRig();
      await insertSignedCheckpoint(intent);
      const plan=buildGpt02DeepSeekReviewBatchPlan({intent,pairing,evidence,workerId:"openclaw-pc-worker-dev",browserProfile:"deepseek-dev"});
      const call=(partIndex:number,manifestSha256=plan.manifestSha256,requestIntent=intent)=>request(app).post(route+"/prepare-review-batch-part").set(headers).send({intent:requestIntent,evidence,browserProfile:"deepseek-dev",batchPart:{partIndex,manifestSha256}});
      expect((await call(1,"f".repeat(64))).status).toBe(409);
      for(const part of plan.parts){
        const response=await call(part.index);expect(response.status).toBe(202);
        expect(response.body).toMatchObject({prepared:true,dispatched:false,officialReceipt:false});
        const row=await pool.query("SELECT c.status,c.external_command_id,c.metadata_json->>'expectedPromptSha256' AS prompt_hash,(SELECT count(*)::int FROM ai_platform.ai_coding_bridge_responses r WHERE r.command_id=c.id AND r.kind='ACK') AS ack_count FROM ai_platform.ai_coding_bridge_commands c WHERE c.id=$1",[response.body.commandId]);
        expect(row.rows[0]).toMatchObject({status:"RECEIVED",external_command_id:part.externalCommandId,prompt_hash:part.expectedPromptSha256,ack_count:1});
        await expect(submitCodingBridgeCommand({source:"ai-core-chat",externalCommandId:part.externalCommandId,instruction:"Synthetic reserved prefix probe"})).rejects.toThrow();
      }
      const newer={...intent,checkpointRevision:23};await insertSignedCheckpoint(newer);
      const competing=buildGpt02DeepSeekReviewBatchPlan({intent:newer,pairing,evidence,workerId:"openclaw-pc-worker-dev",browserProfile:"deepseek-dev"});
      expect((await call(1,competing.manifestSha256,newer)).status).toBe(409);
      const count=await pool.query("SELECT count(*)::int AS n FROM ai_platform.ai_coding_bridge_commands WHERE task_id=$1 AND external_command_id LIKE 'deepseek-review-batch:%'",[reviewTaskId]);
      expect(count.rows[0].n).toBe(plan.parts.length);
      expect(enqueue).not.toHaveBeenCalled();expect(stagedEffects.notify).not.toHaveBeenCalled();expect(stagedEffects.publish).not.toHaveBeenCalled();expect(stagedEffects.start).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });

  it("batch aggregate readback rejects incomplete and ACK-only parts in PG17",async()=>{
    const flags={APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:"true",
      AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED:"true",AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED:"true",
      AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED:"true",AI_DEV_SAFE_WORKERS_ENABLED:"false",
      AI_DISPATCHER_ENABLED:"false",AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:"openclaw-pc-worker-dev",AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:""};
    for(const [name,value] of Object.entries(flags))vi.stubEnv(name,value);
    try{
      const sourceSha="a".repeat(40),reviewTaskId="55555555-5555-4555-8555-555555555555";
      const evidence={sourceSha,diff:"diff --git a/synthetic.txt b/synthetic.txt\n--- a/synthetic.txt\n+++ b/synthetic.txt\n@@ -1 +1 @@\n-old\n+"+"x".repeat(13000),testEvidence:"Synthetic PG17 fixture only; no provider call."};
      const intent={...newIntent("GPT02-BATCH-RECEIPT-PG17",24),sourceSha,reviewTaskId,reviewEvidenceSha256:gpt02ReviewEvidenceDigest(evidence)};
      await insertSignedCheckpoint(intent);
      const input={intent,pairing,evidence,workerId:"openclaw-pc-worker-dev",browserProfile:"deepseek-dev"};
      const plan=buildGpt02DeepSeekReviewBatchPlan(input),proof={...input,manifestSha256:plan.manifestSha256};
      await expect(readGpt02DeepSeekReviewBatchReceipt(proof)).rejects.toThrow("BATCH_INCOMPLETE");
      for(const part of plan.parts)await prepareGpt02DeepSeekReview({...input,batchPart:{partIndex:part.index,manifestSha256:plan.manifestSha256}});
      const count=async()=> (await pool.query("SELECT count(*)::int AS n FROM ai_platform.ai_coding_bridge_responses WHERE task_id=$1",[reviewTaskId])).rows[0].n;
      const before=await count();
      await expect(readGpt02DeepSeekReviewBatchReceipt(proof)).rejects.toThrow("RECEIPT_UNVERIFIED");
      expect(await count()).toBe(before);
      expect(stagedEffects.notify).not.toHaveBeenCalled();expect(stagedEffects.publish).not.toHaveBeenCalled();expect(stagedEffects.start).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });


  it("batch claim atomically binds each part and refuses competing lock and replay in PG17",async()=>{
    const workerId="openclaw-pc-worker-dev",sourceSha="a".repeat(40),reviewTaskId="88888888-8888-4888-8888-888888888888";
    const flags={APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:"true",
      AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED:"true",AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED:"true",
      AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED:"true",AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_ENABLED:"false",
      AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false",AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:workerId,
      AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:"",AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256:""};
    for(const [name,value] of Object.entries(flags))vi.stubEnv(name,value);
    try{
      const evidence={sourceSha,diff:"diff --git a/synthetic.txt b/synthetic.txt\n--- a/synthetic.txt\n+++ b/synthetic.txt\n@@ -1 +1 @@\n-old\n+"+"x".repeat(13000),testEvidence:"Synthetic local PG17 claim fixture, never dispatch."};
      const intent={...newIntent("GPT02-BATCH-CLAIM-PG17",25),sourceSha,reviewTaskId,reviewEvidenceSha256:gpt02ReviewEvidenceDigest(evidence)};
      await insertSignedCheckpoint(intent);
      const input={intent,pairing,evidence,workerId,browserProfile:"deepseek-dev"};
      const plan=buildGpt02DeepSeekReviewBatchPlan(input);expect(plan.parts.length).toBeGreaterThan(1);
      const ids:string[]=[];
      for(const part of plan.parts){const prepared=await prepareGpt02DeepSeekReview({...input,batchPart:{partIndex:part.index,manifestSha256:plan.manifestSha256}});ids.push(prepared.command.id);}
      const claim=(id:string)=>claimCodingBridgeCommand({clientId:workerId,targetCommandId:id,deepSeekReviewOneShot:true});
      const status=async(id:string)=>(await pool.query("SELECT status,metadata_json->>'claimToken' AS token FROM ai_platform.ai_coding_bridge_commands WHERE id=$1",[id])).rows[0];
      vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID",ids[0]!);
      vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256",plan.manifestSha256);
      await expect(claim(ids[0]!)).resolves.toBeNull();
      expect(await status(ids[0]!)).toEqual({status:"RECEIVED",token:null});
      vi.stubEnv("AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_ENABLED","true");
      await expect(claim(ids[1]!)).rejects.toThrow("DEEPSEEK_ONE_SHOT_AUTHORIZATION_MISMATCH");
      vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256","f".repeat(64));
      await expect(claim(ids[0]!)).rejects.toThrow("MANIFEST_DENIED");
      vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256",plan.manifestSha256);
      const locker=await pool.connect();
      try{
        await locker.query("BEGIN");
        await locker.query("LOCK TABLE ai_platform.ai_coding_bridge_commands IN SHARE ROW EXCLUSIVE MODE NOWAIT");
        await expect(claim(ids[0]!)).rejects.toThrow();
      }finally{await locker.query("ROLLBACK");locker.release();}
      expect(await status(ids[0]!)).toEqual({status:"RECEIVED",token:null});
      const first=await claim(ids[0]!);expect(first).toMatchObject({commandId:ids[0],taskId:reviewTaskId,status:"PROCESSING"});
      expect(first?.metadata.gpt02BatchClaimVerified).toBe(true);expect(first?.claimToken).toBeTruthy();expect(await status(ids[0]!)).toEqual({status:"PROCESSING",token:first?.claimToken});
      await expect(claim(ids[0]!)).rejects.toThrow("MANIFEST_DENIED");
      expect(await status(ids[1]!)).toEqual({status:"RECEIVED",token:null});
      // Only the synthetic fixture changes pin, not any runtime configuration.
      vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID",ids[1]!);
      await expect(claim(ids[1]!)).rejects.toThrow("MANIFEST_DENIED");
      expect(await status(ids[1]!)).toEqual({status:"RECEIVED",token:null});
      expect(stagedEffects.notify).not.toHaveBeenCalled();expect(stagedEffects.publish).not.toHaveBeenCalled();expect(stagedEffects.start).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });

  it("batch preflight validates large exact evidence against signed task in read-only PG17",async()=>{
    const flags={APP_ENV:"development",NODE_ENV:"test",AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED:"true",
      AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED:"true",AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED:"true",
      AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false",AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:"openclaw-pc-worker-dev",AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:""};
    for(const [name,value] of Object.entries(flags))vi.stubEnv(name,value);
    try{
      const sourceSha="a".repeat(40),reviewTaskId="55555555-5555-4555-8555-555555555555";
      const evidence={sourceSha,diff:"diff --git a/synthetic.txt b/synthetic.txt\n--- a/synthetic.txt\n+++ b/synthetic.txt\n@@ -1 +1 @@\n-old\n+"+"x".repeat(253500),testEvidence:"Synthetic PG17 fixture only; no provider call."};
      const intent={...newIntent("GPT02-BATCH-PREFLIGHT-PG17",21),sourceSha,reviewTaskId,reviewEvidenceSha256:gpt02ReviewEvidenceDigest(evidence)};
      await insertSignedCheckpoint(intent);
      const {app,enqueue}=httpRig();
      const call=(body:object)=>request(app).post(route+"/preflight-review-batch").set(headers).send(body);
      const count=async()=>Number((await pool.query("SELECT COUNT(*)::int AS n FROM ai_platform.ai_coding_bridge_commands WHERE source='ai-core-chat'")).rows[0].n);
      const before=await count(),body={intent,evidence,browserProfile:"deepseek-dev"};
      const response=await call(body);expect(response.status).toBe(200);
      expect(response.body).toMatchObject({preflightVerified:true,queued:false,prepared:false,dispatched:false,officialReceipt:false});
      expect(response.body.manifest.parts.length).toBeGreaterThan(20);
      expect(response.body.manifest.sourceDiffSha256).toBe(createHash("sha256").update(evidence.diff).digest("hex"));
      expect((await call({...body,evidence:{...evidence,diff:evidence.diff+"tampered"}})).status).toBe(409);
      const wrong={...intent,jobId:"GPT02-BATCH-WRONG-TASK-PG17",reviewTaskId:"66666666-6666-4666-8666-666666666666"};
      await insertSignedCheckpoint(wrong);expect((await call({...body,intent:wrong})).status).toBe(409);
      expect(await count()).toBe(before);expect(enqueue).not.toHaveBeenCalled();
      expect(stagedEffects.notify).not.toHaveBeenCalled();expect(stagedEffects.publish).not.toHaveBeenCalled();expect(stagedEffects.start).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });
});
