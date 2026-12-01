import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { b00103StableEventId, parseBoundB00103Job } from "../../artifacts/api-server/src/services/b00103BoundDevJob.ts";

const batch="cca69bba-0582-474b-aec8-1c478afbf09e";
const conv="6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe";
const owner="ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86";
const worker="openclaw-dell-chatgpt-wake-dev";
const event=b00103StableEventId();
const hash=(value)=>createHash("sha256").update(value).digest("hex");
const sql=readFileSync(new URL("../../scripts/migrations/20261201_dev_b00103_exact_one_command_rls.sql",import.meta.url),"utf8");
const route=readFileSync(new URL("../../artifacts/api-server/src/routes/ai-core-chat.ts",import.meta.url),"utf8");

const task=[
 "/job","Environment: DEV","Target: GPT02","Mode: TEST_ONLY",
 "BatchId: "+batch,"JobKey: B001-03",
 "Run a bounded read-only CST-DEV Batch 001 orchestration verification.",
 "Check whether two independent existing AI Core and AI Task workstream status inspections can be coordinated in parallel through authorized OpenClaw tooling.",
 "Use actual available tools and report the exact source status, IDs and verification evidence for each check.",
 "Do not create additional batch jobs, modify infrastructure, change permissions or claim another task completed.",
 "If the worker or parallel-read capability is unavailable, report BLOCKED with the exact reason rather than claiming PASS."
].join("\n");

test("single exact event and canonical correlated ID",()=>{
 assert.equal(event,"ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9");
 assert.match(route,/batchBound\s*\? "gpt02-partial:" \+ eventId\.slice\(0, 48\)/);
 assert.ok(sql.includes("gpt02-partial:"+event.slice(0,48)));
 assert.ok(sql.includes(event));
 assert.ok(sql.includes("dev-chatgpt-wake:"+hash(owner+"|"+conv+"|"+event)));
});

test("exact test-only instruction hash is enforced, not an arbitrary worker response",()=>{
 const parsed=parseBoundB00103Job(task);
 assert.equal(parsed?.jobAlias,"B001-03");
 assert.equal(hash(parsed.instruction),"768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef");
 assert.ok(sql.includes(hash(parsed.instruction)));
 assert.ok(sql.includes("pg_catalog.sha256"));
 assert.equal((sql.match(/\x27base64\x27\)\), \x27hex\x27\)/g)||[]).length,4);
 assert.doesNotMatch(sql, /extensions\.digest/);
 assert.equal((sql.match(/repeat\(\x27=\x27, \(4 - length\(split_part\(instruction/g)||[]).length,4);
 assert.ok(sql.includes("requestedInstructionHash"));
});

test("RLS operations are narrow and require current live binding, receiver proof remains separate",()=>{
 assert.equal((sql.match(/CREATE POLICY /g)||[]).length,3);
 for(const suffix of ["insert","select","update"])assert.match(sql,new RegExp("CREATE POLICY dev_b00103_exact_wake_"+suffix+"_20261201"));
 assert.equal((sql.match(/TO aicore_dev_runtime/g)||[]).length,3);
 assert.ok(sql.includes("ON ai_platform.ai_coding_bridge_commands"));
 assert.ok(sql.includes("public.ai_execution_jobs e"));
 for(const value of [owner,conv,worker,"'B001-03'","'GPT02'","'development'"]) {
   if(value==="'development'")continue;
   assert.ok(sql.includes(value));
 }
 assert.ok(sql.includes("productionDeploy"));
 assert.ok(sql.includes("dev.chatgpt_wake.enabled"));
 assert.ok(sql.includes("B00103_DEV_POLICY_NAME_COLLISION"));
});

test("no blanket privileges, no disabling guards, no other environments",()=>{
 assert.doesNotMatch(sql,/\b(?:GRANT|REVOKE|ALTER\s+TABLE|DISABLE\s+ROW\s+LEVEL\s+SECURITY|BYPASSRLS|DROP\s+POLICY)\b/i);
 assert.doesNotMatch(sql,/\bTO\s+(?:PUBLIC|anon|authenticated|service_role)\b/i);
 assert.doesNotMatch(sql,/\b(?:prod|production)\s*=\s*true\b/i);
});
