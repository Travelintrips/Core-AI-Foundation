import {createHash,generateKeyPairSync,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";

// Explicit opt-in, hardcoded loopback and disposable DB only. No active project URL.
vi.mock("@workspace/db",async()=>{
  if(process.env.OWNER_REVIEW_MULTIPART_PG17_QA!=="true")return {db:{},aiCodingBridgeResponsesTable:{},automatedOwnerReviewReceiptsTable:{},__pool:{}};
  const {drizzle}=await import("drizzle-orm/node-postgres");
  const {createRequire}=await import("node:module");
  const pg=createRequire(new URL("../../../../../lib/db/package.json",import.meta.url))("pg");
  const bridge=await import("../../../../../lib/db/src/schema/ai-coding-control-bridge.js");
  const receipts=await import("../../../../../lib/db/src/schema/automated-owner-review-receipts.js");
  const pool=new pg.Pool({connectionString:"postgresql://user@127.0.0.1:55491/cst_owner_review_multipart_disposable_qa",max:5,connectionTimeoutMillis:3000});
  return {db:drizzle(pool),...bridge,...receipts,__pool:pool};
});
import * as storage from "@workspace/db";
import * as github from "../automatedOwnerReviewGitHubDiffService.js";
import {advanceOwnerReviewMultipart,chunkExternalId,reviewMultipartMetadata} from "../automatedOwnerReviewMultipartRuntime.js";
import {buildOwnerReviewMultipartPlan} from "../automatedOwnerReviewMultipartService.js";
import {signAutomatedOwnerReviewCandidate} from "../automatedOwnerReviewReceiptSigningService.js";
import {completeAutomatedOwnerReviewAtomically} from "../automatedOwnerReviewCompletionService.js";
const enabled=process.env.OWNER_REVIEW_MULTIPART_PG17_QA==="true";
const pool=(storage as unknown as {__pool:{query:(sql:string,args?:unknown[])=>Promise<{rows:Record<string,unknown>[]}>;end:()=>Promise<void>}}).__pool;
const sha=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const files=[{path:"src/a.ts",diffText:"@@ -0,0 +1,1200 @@\n"+("+const test = true;\n").repeat(1200)}];
const canonicalDiff=github.canonicalizeOwnerReviewDiff(files);
const binding={repository:"Travelintrips/Core-AI-Foundation",pullRequestNumber:2078,baseSha:"a".repeat(40),headSha:"b".repeat(40),diffSha256:sha(canonicalDiff)};
const diff={...binding,baseBranch:"main",headRepository:binding.repository,draft:true,changedFiles:["src/a.ts"],diffFiles:files,canonicalDiff};
const plan=buildOwnerReviewMultipartPlan(binding,files);
const keys=generateKeyPairSync("ed25519");
const privateKeyPem=keys.privateKey.export({format:"pem",type:"pkcs8"}).toString();
const publicKeyPem=keys.publicKey.export({format:"pem",type:"spki"}).toString();
const env={APP_ENV:"development",CST_AUTOMATED_OWNER_REVIEW_ENABLED:"true",CST_AUTOMATED_OWNER_REVIEW_MULTIPART_ENABLED:"true",CST_OWNER_REVIEWER_PUBLIC_KEY:publicKeyPem,CST_OWNER_REVIEWER_PRIVATE_KEY:privateKeyPem};
const model={verdict:"APPROVED",summary:"QA fixture: reviewed exact synthetic patch as transport test.",reviewedFiles:["src/a.ts"],findings:[],limitations:[],policyChecks:{securityReviewed:true,authorizationReviewed:true,dataIntegrityReviewed:true,concurrencyReviewed:true,regressionReviewed:true}};
const response=JSON.stringify(model);
const root=randomUUID(),grant=randomUUID(),claimToken=randomUUID(),external="owner-review-"+grant;
const meta={...binding,reviewGrantId:grant,assignedClientId:"cst-owner-reviewer",claimedBy:"cst-owner-reviewer",environment:"development",reviewTransport:"deepseek-chat-browser-cdp",reviewMode:"read-only",browserProfile:"deepseek-dev",noTools:true,noApi:true,claimToken,
  claimLeaseExpiresAt:new Date(Date.now()+600_000).toISOString(),ownerReviewMultipart:reviewMultipartMetadata(diff),ownerReviewMultipartOutputs:[]};
function evidence(ordinal:number,message=response){
 return {ordinal,message,details:{runtime:"deepseek-chat-browser-cdp",workerId:"cst-owner-reviewer",capability:"review:pr",reviewType:"AUTOMATED_OWNER_REVIEW",browserProfile:"deepseek-dev",commandId:root,externalCommandId:chunkExternalId(root,plan.commitment,ordinal),reviewGrantId:grant,taskId:null,conversationMode:"ONE_TAB_MANY_CONVERSATIONS",browserTargetId:"QA_FIXTURE_ONLY",browserObservedSubmission:true,browserObservedAssistantReply:true,apiUsed:false,searchUsed:false,responseChars:message.length,responseSha256:sha(message)}};
}
const input={commandId:root,clientId:"cst-owner-reviewer",claimToken};
beforeAll(async()=>{
 if(!enabled)return;
 for(const [k,v] of Object.entries(env))vi.stubEnv(k,v);
 vi.spyOn(github,"fetchVerifiedOwnerReviewDiff").mockResolvedValue(diff);
 const identity=await pool.query("SELECT current_database() AS name, current_setting('server_version_num')::int AS version, to_regnamespace('ai_platform') IS NULL AS empty");
 if(identity.rows[0]?.name!=="cst_owner_review_multipart_disposable_qa" || Number(identity.rows[0]?.version)<170000 || Number(identity.rows[0]?.version)>=180000 || identity.rows[0]?.empty!==true)throw Error("DISPOSABLE_PG17_IDENTITY_REQUIRED");
 await pool.query("CREATE SCHEMA ai_platform; CREATE ROLE service_role NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE TABLE ai_platform.ai_coding_tasks(id uuid PRIMARY KEY)");
 await pool.query(await readFile(new URL("../../../../../scripts/migrations/ai-coding-control-bridge.sql",import.meta.url),"utf8"));
 await pool.query(await readFile(new URL("../../migrations/20261230_automated_owner_review_receipts.sql",import.meta.url),"utf8"));
 await pool.query("INSERT INTO ai_platform.ai_coding_bridge_commands(id,external_command_id,source,command_type,instruction,authority_json,metadata_json,status) VALUES($1,$2,'automated-owner-review','EXTERNAL_AGENT_WORK','NATIVE_OWNER_REVIEW_MULTIPART_V1',$3::jsonb,$4::jsonb,'PROCESSING')",[root,external,JSON.stringify({principal:"cst-owner-reviewer",capability:"review:pr"}),JSON.stringify(meta)]);
},15000);
afterAll(async()=>{if(enabled){vi.unstubAllEnvs();vi.restoreAllMocks();await pool.end();}});
(enabled?describe:describe.skip)("disposable PG17 native multipart transactions (synthetic QA, not live browser evidence)",()=>{
 it("persists one winner per ordinal, rejects wrong lease and conflicting duplicate, completes one receipt",async()=>{
  expect((await advanceOwnerReviewMultipart(input)).ordinal).toBe(1);
  await expect(advanceOwnerReviewMultipart({...input,claimToken:randomUUID(),output:evidence(1)})).rejects.toThrow("CLAIM_INVALID");
  const race=await Promise.allSettled([advanceOwnerReviewMultipart({...input,output:evidence(1)}),advanceOwnerReviewMultipart({...input,output:evidence(1)})]);
  expect(race.some(r=>r.status==="fulfilled")).toBe(true);
  expect((await advanceOwnerReviewMultipart({...input,output:evidence(1)})).ordinal).toBe(2);
  await expect(advanceOwnerReviewMultipart({...input,output:evidence(1,JSON.stringify({...model,summary:"Different synthetic reply must never overwrite."}))})).rejects.toThrow("DUPLICATE_CONFLICT");
  for(let i=2;i<=plan.chunkCount;i++)await advanceOwnerReviewMultipart({...input,output:evidence(i)});
  expect((await advanceOwnerReviewMultipart(input)).kind).toBe("SYNTHESIS");
  const outputs=(await pool.query("SELECT metadata_json->'ownerReviewMultipartOutputs' AS outputs FROM ai_platform.ai_coding_bridge_commands WHERE id=$1",[root])).rows[0].outputs as Parameters<typeof signAutomatedOwnerReviewCandidate>[0]["multipartOutputs"];
  const signed=signAutomatedOwnerReviewCandidate({modelOutput:model,expected:binding,diffFiles:files,multipartOutputs:outputs,env});
  const completion={...input,receipt:signed.receipt,expected:binding,publicKeyPem,message:"synthetic QA",details:{},multipart:{commitment:plan.commitment,chunkCount:plan.chunkCount,outputs:[...outputs!]}};
  await expect(completeAutomatedOwnerReviewAtomically({...completion,multipart:{...completion.multipart,outputs:[]}})).rejects.toThrow("CLAIM_EXPIRED_OR_NOT_OWNED");
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_automated_owner_review_receipts")).rows[0].count).toBe(0);
  const done=await completeAutomatedOwnerReviewAtomically(completion);
  expect(done.receiptConsumed).toBe(true);
  await expect(completeAutomatedOwnerReviewAtomically(completion)).rejects.toThrow("RECEIPT_REPLAY");
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_automated_owner_review_receipts")).rows[0].count).toBe(1);
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_responses WHERE kind='PROGRESS'")).rows[0].count).toBe(plan.chunkCount);
 },15000);
});

