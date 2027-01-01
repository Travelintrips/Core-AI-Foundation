import { createHash, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { createRequire } from "node:module";
const { Pool } = createRequire(new URL("../../../../../lib/db/package.json", import.meta.url))("pg") as typeof import("pg");
import { lockVpsWakeConfiguration, vpsWakeClaimAttemptDigest } from "../devChatGptWakeBindingService.js";

const url = process.env.VPS_WAKE_FENCE_QA_URL;
describe.skipIf(!url)("VPS wake configuration fence — disposable PG17 only", () => {
  let pool: InstanceType<typeof Pool>;
  const dialect = new PgDialect();
  const owner = "ai-engine-oauth:" + "b".repeat(64);
  const target = "22222222-2222-4222-8222-222222222222";
  const row = {accountAlias:"GPT02",ownerChannel:owner,targetConversationId:target,workerId:"openclaw-vps-chatgpt-wake-dev",browserProfile:"vps-dev",enabled:true};
  const config = JSON.stringify({version:1,bindings:[row]});
  const settings = [
    ["dev.chatgpt_wake.enabled","true"],
    ["dev.chatgpt_wake.owner_channel","ai-engine-oauth:"+"a".repeat(64)],
    ["dev.chatgpt_wake.gpt01_conversation_id","11111111-1111-4111-8111-111111111111"],
    ["dev.chatgpt_wake.worker_id","openclaw-dell-chatgpt-wake-dev"],
    ["dev.chatgpt_wake.account_bindings",config],
  ];
  const key = generateKeyPairSync("ed25519").publicKey.export({format:"der",type:"spki"}).toString("base64");
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (parsed.hostname !== "127.0.0.1" || parsed.pathname !== "/vps_wake_fence_qa" ||
        parsed.username !== "vps_wake_fence_qa" || !parsed.port) throw new Error("DISPOSABLE_QA_DESTINATION_REQUIRED");
    pool = new Pool({connectionString:url, max:3});
    const marker = await pool.query("SELECT current_database() AS db, current_user AS role, current_setting('server_version_num') AS version");
    expect(marker.rows[0]).toMatchObject({db:"vps_wake_fence_qa",role:"vps_wake_fence_qa"});
    expect(Number(marker.rows[0].version)).toBeGreaterThanOrEqual(170000);
    await pool.query("CREATE SCHEMA ai_platform; CREATE TABLE ai_platform.ai_settings(id serial PRIMARY KEY,key text UNIQUE NOT NULL,value text NOT NULL,is_secret boolean NOT NULL DEFAULT false,category text NOT NULL DEFAULT 'guardrail',updated_at timestamptz NOT NULL DEFAULT now())");
    for(const [k,v] of settings) await pool.query("INSERT INTO ai_platform.ai_settings(key,value) VALUES($1,$2)",[k,v]);
    vi.stubEnv("APP_ENV","development"); vi.stubEnv("NODE_ENV","test");
    vi.stubEnv("AI_CORE_DEV_VPS_ASSISTANT_ATTESTATION_PUBLIC_KEY_DER_B64",key);
  });
  afterAll(async()=>{vi.unstubAllEnvs();await pool?.end();});
  const locked = (client: Awaited<ReturnType<InstanceType<typeof Pool>["connect"]>>) => lockVpsWakeConfiguration({ execute: async(query:SQL) => {
    const q = dialect.sqlToQuery(query); return client.query(q.sql,q.params);
  }});
  async function revision() {
    const c=await pool.connect(); try {await c.query("BEGIN"); const result=await locked(c); await c.query("COMMIT");return result.revision;}
    finally {await c.query("ROLLBACK");c.release();}
  }
  it("blocks concurrent revocation while locked and detects revoke/re-enable ABA", async()=>{
    const a=await pool.connect(), b=await pool.connect();
    let original:string;
    try {
      await a.query("BEGIN"); original=(await locked(a)).revision;
      await b.query("SET lock_timeout='200ms'");
      await expect(b.query("UPDATE ai_platform.ai_settings SET value='false' WHERE key='dev.chatgpt_wake.enabled'")).rejects.toMatchObject({code:"55P03"});
      await a.query("COMMIT");
      await b.query("UPDATE ai_platform.ai_settings SET value='false' WHERE key='dev.chatgpt_wake.enabled'");
      const c=await pool.connect(); try {await c.query("BEGIN");await expect(locked(c)).rejects.toThrow("VPS_WAKE_CONFIGURATION_REVOKED");} finally {await c.query("ROLLBACK");c.release();}
      await b.query("UPDATE ai_platform.ai_settings SET value='true' WHERE key='dev.chatgpt_wake.enabled'");
      expect(await revision()).not.toBe(original);
    } finally {await a.query("ROLLBACK");a.release();b.release();}
  });
  it("rejects an environment override and binds the attempt to a specific token and revision",async()=>{
    const rev=await revision();
    const command="88888888-8888-4888-8888-888888888888", token="77777777-7777-4777-8777-777777777777";
    const attempt=vpsWakeClaimAttemptDigest(command,token,rev);
    expect(attempt).toBe(createHash("sha256").update(JSON.stringify(["vps-wake-claim/v1",command,row.workerId,token,rev])).digest("hex"));
    expect(vpsWakeClaimAttemptDigest(command,"66666666-6666-4666-8666-666666666666",rev)).not.toBe(attempt);
    vi.stubEnv("AI_CORE_DEV_BROWSER_WAKE_ENABLED","false");
    const c=await pool.connect(); try {await c.query("BEGIN");await expect(locked(c)).rejects.toThrow("VPS_WAKE_CONFIGURATION_OVERRIDE_DENIED");} finally {await c.query("ROLLBACK");c.release();vi.stubEnv("AI_CORE_DEV_BROWSER_WAKE_ENABLED","");}
  });
  it("allows only one terminal update of a live claim under a concurrent contender",async()=>{
    const rev=await revision();
    const token="77777777-7777-4777-8777-777777777777";
    const command="88888888-8888-4888-8888-888888888888";
    await pool.query("CREATE TABLE ai_platform.vps_attempt_qa(id uuid PRIMARY KEY,status text,worker text,token uuid,lease timestamptz,revision text)");
    await pool.query("INSERT INTO ai_platform.vps_attempt_qa VALUES($1,'PROCESSING',$2,$3,clock_timestamp()+interval '30 seconds',$4)",[command,row.workerId,token,rev]);
    const a=await pool.connect(),b=await pool.connect();
    const terminal="UPDATE ai_platform.vps_attempt_qa SET status='COMPLETED',token=NULL WHERE id=$1 AND worker=$2 AND token=$3 AND revision=$4 AND status='PROCESSING' AND lease>clock_timestamp() RETURNING id";
    try {
      await a.query("BEGIN");await b.query("BEGIN");await locked(a);await locked(b);
      const first=await a.query(terminal,[command,row.workerId,token,rev]);
      expect(first.rowCount).toBe(1);
      const second=b.query(terminal,[command,row.workerId,token,rev]);
      await a.query("COMMIT");
      expect((await second).rowCount).toBe(0);
      await b.query("COMMIT");
      const stored=await pool.query("SELECT status,token FROM ai_platform.vps_attempt_qa");
      expect(stored.rows).toEqual([{status:"COMPLETED",token:null}]);
    } finally {await a.query("ROLLBACK");await b.query("ROLLBACK");a.release();b.release();}
  });

});
