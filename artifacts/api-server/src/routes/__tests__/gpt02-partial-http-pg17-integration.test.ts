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
  return { db: drizzle(pool), pool };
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
vi.mock("../../services/devChatGptWakeBindingService.js",()=>({
  DEV_WAKE_DELL_WORKER:"openclaw-dell-chatgpt-wake-dev",
}));
vi.mock("../../services/devChatGptWakeService.js",()=>({
  queueDevBrowserWake:vi.fn(), resolveVerifiedDevWakeTarget:vi.fn(),
}));

import { db, pool } from "@workspace/db";
import { issueVerifiedDevSopCheckpoint } from "../../services/devSopCheckpointIssuer.js";
import {
  buildGpt02PartialFromVerifiedSop, gpt02PartialDigest,
  readVerifiedGpt02PartialFromDb, assertGpt02PartialAtomicQueueAdmission,
  type Gpt02PartialIntent, type VerifiedGpt02Pairing,
} from "../../services/gpt02PersistedPartialCheckpoint.js";
import { createGpt02ContinuePartialRouter } from "../gpt02-continue-partial-job.js";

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
    app.use(express.json());
    app.use(route,createGpt02ContinuePartialRouter({
      resolveTarget:async()=>({
        ownerChannel:owner,targetConversationId,workerId:worker,
        wakeBinding:{accountAlias:"GPT02",bindingFingerprint},
      }) as never,
      readTrustedCheckpoint:readVerifiedGpt02PartialFromDb,
      enqueue:enqueue as never,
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
});
