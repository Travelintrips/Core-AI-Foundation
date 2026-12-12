import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";

// This entire module runs against a disposable loopback-only PG17 instance.
// Never use a production or DEV connection string; the fixture port is hard-coded to loopback.
vi.mock("@workspace/db", async () => {
  // CI never resolves or loads the pg driver without the opt-in PG17 flag.
  // The normal suite must collect this skipped file without a DB/pg dependency.
  if (process.env.SC915_PG17_TEST_ENABLED !== "true") {
    return {
      aiAgentServiceTokensTable: {}, aiAuditLogsTable: {}, db: {},
      __pool: { query: () => { throw new Error("PG17_TEST_DISABLED"); }, end: async () => {} },
    };
  }  const { drizzle } = await import("drizzle-orm/node-postgres");
  // Dynamic name avoids premature Vite resolution in ordinary CI. Driver is from isolated test setup only.
  const pgModuleName = ["p", "g"].join("");
  const pg = (await import(/* @vite-ignore */ pgModuleName)).default;
  const { pgSchema, uuid, text, boolean, timestamp, jsonb, serial, integer } = await import("drizzle-orm/pg-core");
  const schema = pgSchema("ai_platform");
  const aiAgentServiceTokensTable = schema.table("ai_agent_service_tokens",{
    id: uuid("id").primaryKey().defaultRandom(), name:text("name").notNull(),tokenHash:text("token_hash").notNull(),
    scopes:text("scopes").array().notNull(),isActive:boolean("is_active").notNull().default(true),lastUsedAt:timestamp("last_used_at",{withTimezone:true}),
    expiresAt:timestamp("expires_at",{withTimezone:true}),metadata:jsonb("metadata").notNull(),createdAt:timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
    updatedAt:timestamp("updated_at",{withTimezone:true}).notNull().defaultNow(),
  });
  const aiAuditLogsTable = schema.table("ai_audit_logs",{
    id:serial("id").primaryKey(),module:text("module").notNull(),action:text("action").notNull(),resourceId:text("resource_id"),
    resourceType:text("resource_type"),actorId:text("actor_id"),tenantId:text("tenant_id"),actorType:text("actor_type"),details:jsonb("details"),
    status:text("status").notNull().default("success"),ipAddress:text("ip_address"),duration:integer("duration"),createdAt:timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
  });
  const pool = new pg.Pool({ connectionString: "postgresql://user@127.0.0.1:55491/postgres", max: 6, connectionTimeoutMillis:3000 });
  const db = drizzle(pool);
  return {aiAgentServiceTokensTable,aiAuditLogsTable,db,__pool:pool};
});
vi.mock("../../middleware/internalAuth.js",()=>({
 requireAuth:(req:any,_res:any,next:any)=>{ req.internalUser = req.headers["x-test-owner"] === "1" ? {id:301,role:"owner"} : {id:302,role:"worker"};next(); },
 requireInternalRole:(role:string)=>(req:any,res:any,next:any)=>req.internalUser?.role===role?next():res.status(403).json({error:"ROLE_DENIED"}),
 requirePasswordChanged:(_req:any,_res:any,next:any)=>next(),
}));
vi.mock("../../middleware/agentServiceAuth.js",()=>({ hashAgentServiceToken:(token:string)=>createHash("sha256").update(token).digest("hex") }));
import * as candidateStorage from "@workspace/db";
const candidateDb = candidateStorage.db;
// __pool exists only in Vitest's disposable-PG17 mock; never in the real app module.
const __pool = (candidateStorage as unknown as { __pool: {
  query(sql: string): Promise<{ rows: any[] }>;
  end(): Promise<void>;
} }).__pool;
import { createSc915ReviewerIssuerRouter } from "../sportCenter915ReviewerIssuer.js";
import { SC915_TARGET_SHA, SC915_PATCH_SHA256, SC915_REVIEWER_NAME, SC915_TARGET_REPO, SC915_TARGET_PR } from "../sportCenter915ReviewerScope.js";
import { loadSc915ReviewerAdmission, prepareSc915ReviewBody } from "../sportCenter915ReviewerGateway.js";
import { consumeSc915ReviewerBudget } from "../sportCenter915ReviewerBudget.js";

const app=express();app.use(express.json());app.use(createSc915ReviewerIssuerRouter(candidateDb));
const path="/ai/agent-runtime/credentials/sc915-reviewer";
const headers=(r: request.Test)=>r.set("Host","dev.cstlogistic.co.id").set("Origin","https://dev.cstlogistic.co.id").set("x-test-owner","1");
const run=(body:Record<string,unknown>={})=>headers(request(app).post(path)).send(body);
const select=async(sql:string)=> (await __pool.query(sql)).rows;

beforeAll(async()=>{
 process.env.APP_ENV="development";process.env.SC915_REVIEWER_ISSUANCE_ENABLED="true";
 process.env.SC915_REVIEW_TARGET_SHA=SC915_TARGET_SHA;process.env.SC915_REVIEW_TARGET_PATCH_SHA256=SC915_PATCH_SHA256;
 await __pool.query("TRUNCATE ai_platform.ai_audit_logs,ai_platform.ai_agent_service_tokens RESTART IDENTITY");
});
afterAll(async()=>{await __pool.query("TRUNCATE ai_platform.ai_audit_logs,ai_platform.ai_agent_service_tokens RESTART IDENTITY");delete process.env.SC915_REVIEWER_ISSUANCE_ENABLED;delete process.env.SC915_REVIEW_TARGET_SHA;delete process.env.SC915_REVIEW_TARGET_PATCH_SHA256;await __pool.end()});
(process.env.SC915_PG17_TEST_ENABLED === "true" ? describe : describe.skip)("SC915 real unmounted route + disposable PG17 transaction",()=>{
 it("deny non-Owner and missing flag with zero rows",async()=>{
  expect((await request(app).post(path).set("Host","dev.cstlogistic.co.id").set("Origin","https://dev.cstlogistic.co.id").send({})).status).toBe(403);
  process.env.SC915_REVIEWER_ISSUANCE_ENABLED="false";
  expect((await run()).status).toBe(403);
  process.env.SC915_REVIEWER_ISSUANCE_ENABLED="true";
  expect((await select("SELECT id FROM ai_platform.ai_agent_service_tokens")).length).toBe(0);
 });
 it("reject wrong origin and client-supplied scopes",async()=>{
  expect((await request(app).post(path).set("Host","dev.cstlogistic.co.id").set("Origin","https://evil.example").set("x-test-owner","1").send({})).status).toBe(403);
  expect((await run({scopes:["agent:work"]})).status).toBe(403);
 });
 it("one Owner issuance persists only hash and exactly one audit, duplicate denied",async()=>{
  const [a,b]=await Promise.all([run(),run()]);expect([a.status,b.status].sort()).toEqual([201,409]);
  const success=a.status===201?a:b;
  expect(typeof success.body.token).toBe("string");expect(success.body.token.length).toBeGreaterThan(32);
  const token=success.body.token;
  const rows=await select("SELECT id,name,token_hash,scopes,is_active,metadata FROM ai_platform.ai_agent_service_tokens");
  expect(rows).toHaveLength(1);expect(rows[0].token_hash).toBe(createHash("sha256").update(token).digest("hex"));
  expect(rows[0].token_hash).not.toBe(token);expect(rows[0].scopes).toEqual(["model:chat"]);
  expect(rows[0].metadata.reviewTargetSha).toBe(SC915_TARGET_SHA);
  expect((await select("SELECT action FROM ai_platform.ai_audit_logs")).map(x=>x.action)).toEqual(["issue_sc915_reviewer_credential"]);
  const wrong=await headers(request(app).post(`${path}/${rows[0].id}/revoke`)).send({generationId:"33333333-3333-4333-8333-333333333333"});expect(wrong.status).toBe(404);
  expect((await select("SELECT is_active FROM ai_platform.ai_agent_service_tokens"))[0].is_active).toBe(true);
  const revoked=await headers(request(app).post(`${path}/${rows[0].id}/revoke`)).send({generationId:success.body.generationId});expect(revoked.status).toBe(200);
  expect((await select("SELECT is_active FROM ai_platform.ai_agent_service_tokens"))[0].is_active).toBe(false);
  expect((await select("SELECT action FROM ai_platform.ai_audit_logs ORDER BY id")).map(x=>x.action)).toEqual(["issue_sc915_reviewer_credential","revoke_sc915_reviewer_credential"]);
 });
 it("actual Drizzle atomic budget enforces exactly four of 24 parallel model claims",async()=>{
  await __pool.query("DELETE FROM ai_platform.ai_audit_logs");await __pool.query("DELETE FROM ai_platform.ai_agent_service_tokens");
  const issued=await run();expect(issued.status).toBe(201);
  const tokenHash=createHash("sha256").update(issued.body.token).digest("hex");
  const claim={serviceId:issued.body.id,tokenHash,generationId:issued.body.generationId};
  const accepted=await Promise.all(Array.from({length:24},()=>consumeSc915ReviewerBudget(claim,candidateDb)));
  expect(accepted.filter(Boolean)).toHaveLength(4);
  expect((await select("SELECT metadata->>'modelRequestsUsed' AS count FROM ai_platform.ai_agent_service_tokens"))[0].count).toBe("4");
  expect(await consumeSc915ReviewerBudget(claim,candidateDb)).toBe(false);
  expect(await consumeSc915ReviewerBudget({...claim,tokenHash:"b".repeat(64)},candidateDb)).toBe(false);
  expect(await consumeSc915ReviewerBudget({...claim,generationId:"33333333-3333-4333-8333-333333333333"},candidateDb)).toBe(false);
  const revoked=await headers(request(app).post(`${path}/${issued.body.id}/revoke`)).send({generationId:issued.body.generationId});expect(revoked.status).toBe(200);
  expect(await consumeSc915ReviewerBudget(claim,candidateDb)).toBe(false);
 });
 it.skipIf(!process.env.SC915_TEST_PATCH_FILE)("actual gateway source admission and atomic budget on disposable PG17",async()=>{
  await __pool.query("DELETE FROM ai_platform.ai_audit_logs");
  await __pool.query("DELETE FROM ai_platform.ai_agent_service_tokens");
  const issued=await run(); expect(issued.status).toBe(201);
  const tokenHash=createHash("sha256").update(issued.body.token).digest("hex");
  const service={id:issued.body.id,name:SC915_REVIEWER_NAME,scopes:["model:chat"],credentialBinding:tokenHash};
  const env={
   APP_ENV:"development",AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE:"disabled",AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS:"",
   SC915_REVIEWER_OPENAI_ENABLED:"true",SC915_REVIEWER_APPROVED_SERVICE_ID:issued.body.id,
   SC915_REVIEWER_APPROVED_GENERATION_ID:issued.body.generationId,
   SC915_REVIEW_TARGET_SHA:SC915_TARGET_SHA,SC915_REVIEW_TARGET_PATCH_SHA256:SC915_PATCH_SHA256,
  };
  const patch=readFileSync(process.env.SC915_TEST_PATCH_FILE!,"utf8");
  const review={model:"ai-core-agent-chat",messages:[{role:"user",content:"SC915_REVIEW_TARGET_PATCH"}],stream:false,
   reviewBundle:{repo:SC915_TARGET_REPO,pr:SC915_TARGET_PR,sha:SC915_TARGET_SHA,patch}};
  expect(prepareSc915ReviewBody(review)).not.toBeNull();
  expect(prepareSc915ReviewBody({...review,reviewBundle:{...review.reviewBundle,patch:patch+"\n"}})).toBeNull();
  expect(await loadSc915ReviewerAdmission(service,candidateDb,{...env,SC915_REVIEWER_OPENAI_ENABLED:"false"})).toBeNull();
  expect(await loadSc915ReviewerAdmission({...service,credentialBinding:"b".repeat(64)},candidateDb,env)).toBeNull();
  const admissions=await Promise.all(Array.from({length:24},()=>loadSc915ReviewerAdmission(service,candidateDb,env)));
  expect(admissions.filter(Boolean)).toHaveLength(24);
  const accepted=await Promise.all(admissions.map(claim=>consumeSc915ReviewerBudget(claim,candidateDb)));
  expect(accepted.filter(Boolean)).toHaveLength(4);
  expect((await select("SELECT metadata->>'modelRequestsUsed' AS count FROM ai_platform.ai_agent_service_tokens"))[0].count).toBe("4");
  expect(await loadSc915ReviewerAdmission(service,candidateDb,env)).toBeNull();
  const revoked=await headers(request(app).post(`${path}/${issued.body.id}/revoke`)).send({generationId:issued.body.generationId});expect(revoked.status).toBe(200);
  expect(await loadSc915ReviewerAdmission(service,candidateDb,env)).toBeNull();
 });
 it("audit write failure rolls back credential insert",async()=>{
  await __pool.query("DELETE FROM ai_platform.ai_audit_logs");await __pool.query("DELETE FROM ai_platform.ai_agent_service_tokens");
  await __pool.query("ALTER TABLE ai_platform.ai_audit_logs ADD CONSTRAINT sc915_fixture_audit_deny CHECK (action <> 'issue_sc915_reviewer_credential')");
  try {expect((await run()).status).toBe(503);expect((await select("SELECT id FROM ai_platform.ai_agent_service_tokens")).length).toBe(0)}
  finally {await __pool.query("ALTER TABLE ai_platform.ai_audit_logs DROP CONSTRAINT sc915_fixture_audit_deny")}
 });
});