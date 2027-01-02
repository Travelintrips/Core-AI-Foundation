import {createHash,generateKeyPairSync,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";

// Explicit opt-in, hardcoded loopback and disposable DB only. No active project URL.
vi.mock("@workspace/db",async()=>{
  if(process.env.OWNER_REVIEW_MULTIPART_PG17_QA!=="true")return {db:{},aiCodingBridgeResponsesTable:{},automatedOwnerReviewReceiptsTable:{},aiAgentServiceTokensTable:{},aiAuditLogsTable:{},automatedOwnerReviewGrantsTable:{},aiCodingBridgeCommandsTable:{},__pool:{}};
  const {drizzle}=await import("drizzle-orm/node-postgres");
  const {createRequire}=await import("node:module");
  const pg=createRequire(new URL("../../../../../lib/db/package.json",import.meta.url))("pg");
  const bridge=await import("../../../../../lib/db/src/schema/ai-coding-control-bridge.js");
  const receipts=await import("../../../../../lib/db/src/schema/automated-owner-review-receipts.js");
  const pool=new pg.Pool({connectionString:"postgresql://user@127.0.0.1:55491/cst_owner_review_multipart_disposable_qa",max:5,connectionTimeoutMillis:3000});
  const credentials=await import("../../../../../lib/db/src/schema/ai-agent-service-tokens.js");
  const audits=await import("../../../../../lib/db/src/schema/ai-audit-logs.js");
  const grants=await import("../../../../../lib/db/src/schema/automated-owner-review-grants.js");
  return {db:drizzle(pool),...bridge,...receipts,...credentials,...audits,...grants,__pool:pool};
});
vi.mock("../aiEventBusService.js",()=>({publishSafe:vi.fn()}));
vi.mock("../externalAgentRegistryService.js",()=>({getExternalAgentRegistrySnapshot:vi.fn(async()=>[
  {clientId:"cst-owner-reviewer",presenceState:"ACTIVE",reportedHealth:"healthy",eligible:true},
])}));
import * as storage from "@workspace/db";
import {createAutomatedOwnerReviewGrant,dispatchAutomatedOwnerReviewWithGrant} from "../automatedOwnerReviewGrantService.js";
import * as github from "../automatedOwnerReviewGitHubDiffService.js";
import {advanceOwnerReviewMultipart,chunkExternalId,reviewMultipartMetadata} from "../automatedOwnerReviewMultipartRuntime.js";
import {buildOwnerReviewMultipartPlan} from "../automatedOwnerReviewMultipartService.js";
import {signAutomatedOwnerReviewCandidate} from "../automatedOwnerReviewReceiptSigningService.js";
import {completeAutomatedOwnerReviewAtomically} from "../automatedOwnerReviewCompletionService.js";
import {renewDelegatedOwnerReviewerCredential} from "../automatedOwnerReviewerCredentialRenewalService.js";
import {ownerReviewerRenewalDelegation} from "../automatedOwnerReviewerCredentialPolicy.js";
const enabled=process.env.OWNER_REVIEW_MULTIPART_PG17_QA==="true";
type QaQuery = (sql:string,args?:unknown[])=>Promise<{rows:Record<string,unknown>[]}>;
const pool=(storage as unknown as {__pool:{query:QaQuery;connect:()=>Promise<{query:QaQuery;release:()=>void}>;end:()=>Promise<void>}}).__pool;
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
async function withExpiringLockedRow(table:"ai_coding_bridge_commands"|"ai_automated_owner_review_grants",id:string,expiry:Date,operation:()=>Promise<unknown>){
 const lock=await pool.connect();
 let pending:Promise<PromiseSettledResult<unknown>>|undefined;
 try{
  await lock.query("BEGIN");
  await lock.query("SELECT id FROM ai_platform."+table+" WHERE id=$1 FOR UPDATE",[id]);
  pending=operation().then(value=>({status:"fulfilled",value} as const),reason=>({status:"rejected",reason} as const));
  let waiting=false;
  for(let i=0;i<60&&!waiting;i++){
   waiting=(await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE $1 AND pid<>pg_backend_pid()) AS waiting",["%"+table+"%"])).rows[0].waiting===true;
   if(!waiting)await new Promise(resolve=>setTimeout(resolve,25));
  }
  expect(waiting).toBe(true);
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,expiry.getTime()-Date.now()+50)));
 }finally{await lock.query("ROLLBACK");lock.release();}
 expect((await pending)?.status).toBe("rejected");
}
async function setClaimExpiry(expiry:Date){
 await pool.query("UPDATE ai_platform.ai_coding_bridge_commands SET metadata_json=jsonb_set(metadata_json,'{claimLeaseExpiresAt}',to_jsonb($1::text)) WHERE id=$2",[expiry.toISOString(),root]);
}

beforeAll(async()=>{
 if(!enabled)return;
 for(const [k,v] of Object.entries(env))vi.stubEnv(k,v);
 vi.spyOn(github,"fetchVerifiedOwnerReviewDiff").mockResolvedValue(diff);
 const identity=await pool.query("SELECT current_database() AS name, current_setting('server_version_num')::int AS version, to_regnamespace('ai_platform') IS NULL AS empty");
 if(identity.rows[0]?.name!=="cst_owner_review_multipart_disposable_qa" || Number(identity.rows[0]?.version)<170000 || Number(identity.rows[0]?.version)>=180000 || identity.rows[0]?.empty!==true)throw Error("DISPOSABLE_PG17_IDENTITY_REQUIRED");
 await pool.query("CREATE SCHEMA ai_platform; CREATE ROLE service_role NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE TABLE ai_platform.ai_coding_tasks(id uuid PRIMARY KEY)");
 await pool.query(await readFile(new URL("../../../../../scripts/migrations/ai-coding-control-bridge.sql",import.meta.url),"utf8"));
 await pool.query(await readFile(new URL("../../migrations/20261230_automated_owner_review_receipts.sql",import.meta.url),"utf8"));
 await pool.query(await readFile(new URL("../../migrations/20261230_automated_owner_review_grants.sql",import.meta.url),"utf8"));
 await pool.query("INSERT INTO ai_platform.ai_coding_bridge_commands(id,external_command_id,source,command_type,instruction,authority_json,metadata_json,status) VALUES($1,$2,'automated-owner-review','EXTERNAL_AGENT_WORK','NATIVE_OWNER_REVIEW_MULTIPART_V1',$3::jsonb,$4::jsonb,'PROCESSING')",[root,external,JSON.stringify({principal:"cst-owner-reviewer",capability:"review:pr"}),JSON.stringify(meta)]);
},15000);
afterAll(async()=>{if(enabled){vi.unstubAllEnvs();vi.restoreAllMocks();await pool.end();}});
(enabled?describe:describe.skip)("disposable PG17 native multipart transactions (synthetic QA, not live browser evidence)",()=>{
 it("persists one winner per ordinal, rejects wrong lease and conflicting duplicate, completes one receipt",async()=>{
  expect((await advanceOwnerReviewMultipart(input)).ordinal).toBe(1);
  await expect(advanceOwnerReviewMultipart({...input,claimToken:randomUUID(),output:evidence(1)})).rejects.toThrow("CLAIM_INVALID");
  const nearExpiry=new Date(Date.now()+2000);
  await setClaimExpiry(nearExpiry);
  await withExpiringLockedRow("ai_coding_bridge_commands",root,nearExpiry,()=>advanceOwnerReviewMultipart({...input,output:evidence(1)}));
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_responses WHERE kind='PROGRESS'")).rows[0].count).toBe(0);
  await setClaimExpiry(new Date(Date.now()+600_000));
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
  const completionExpiry=new Date(Date.now()+2000);
  await setClaimExpiry(completionExpiry);
  await withExpiringLockedRow("ai_coding_bridge_commands",root,completionExpiry,()=>completeAutomatedOwnerReviewAtomically(completion));
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_automated_owner_review_receipts")).rows[0].count).toBe(0);
  await setClaimExpiry(new Date(Date.now()+600_000));
  const done=await completeAutomatedOwnerReviewAtomically(completion);
  expect(done.receiptConsumed).toBe(true);
  await expect(completeAutomatedOwnerReviewAtomically(completion)).rejects.toThrow("RECEIPT_REPLAY");
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_automated_owner_review_receipts")).rows[0].count).toBe(1);
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_responses WHERE kind='PROGRESS'")).rows[0].count).toBe(plan.chunkCount);
 },15000);
});


(enabled?describe:describe.skip)("disposable PG17 grant dispatch transaction",()=>{
 it("consumes a grant with exactly one command and ACK; duplicate command rolls back",async()=>{
  const g=await createAutomatedOwnerReviewGrant({binding,createdBy:"synthetic-qa-owner"});
  const races=await Promise.allSettled([
   dispatchAutomatedOwnerReviewWithGrant({grantId:g.id,binding}),
   dispatchAutomatedOwnerReviewWithGrant({grantId:g.id,binding}),
  ]);
  const won=races.filter(r=>r.status==="fulfilled");
  expect(won).toHaveLength(1);
  const dispatched=won[0];
  if(dispatched.status!=="fulfilled")throw Error("DISPATCH_MISSING");
  const commandId=dispatched.value.commandId;
  const recorded=(await pool.query("SELECT command_id,consumed_at FROM ai_platform.ai_automated_owner_review_grants WHERE id=$1",[g.id])).rows[0];
  expect(recorded.command_id).toBe(commandId);
  expect(recorded.consumed_at).toBeInstanceOf(Date);
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_commands WHERE id=$1 AND metadata_json->>'reviewGrantId'=$2",[commandId,g.id])).rows[0].count).toBe(1);
  expect((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_coding_bridge_responses WHERE command_id=$1 AND kind='ACK'",[commandId])).rows[0].count).toBe(1);
  const next=await createAutomatedOwnerReviewGrant({binding,createdBy:"synthetic-qa-owner"});
  await expect(dispatchAutomatedOwnerReviewWithGrant({grantId:next.id,binding,externalCommandId:dispatched.value.externalCommandId})).rejects.toThrow();
  expect((await pool.query("SELECT command_id,consumed_at FROM ai_platform.ai_automated_owner_review_grants WHERE id=$1",[next.id])).rows[0]).toEqual({command_id:null,consumed_at:null});
  const expiry=new Date(Date.now()+2000);
  await pool.query("UPDATE ai_platform.ai_automated_owner_review_grants SET expires_at=$1 WHERE id=$2",[expiry,next.id]);
  await withExpiringLockedRow("ai_automated_owner_review_grants",next.id,expiry,()=>dispatchAutomatedOwnerReviewWithGrant({grantId:next.id,binding}));
  expect((await pool.query("SELECT command_id,consumed_at FROM ai_platform.ai_automated_owner_review_grants WHERE id=$1",[next.id])).rows[0]).toEqual({command_id:null,consumed_at:null});

 },15000);
});

(enabled?describe:describe.skip)("disposable PG17 credential renewal transaction",()=>{
 it("extends only one active generation, rejects revoked/rotated tokens and rolls back on audit failure",async()=>{
  vi.stubEnv("CST_AUTOMATED_OWNER_REVIEW_CREDENTIAL_RENEWAL_ENABLED","true");
  // Minimal tables matching the actual Drizzle columns used by this transaction.
  await pool.query(`CREATE TABLE ai_platform.ai_agent_service_tokens(
    id uuid PRIMARY KEY, name text NOT NULL UNIQUE, token_hash text NOT NULL UNIQUE,
    scopes text[] NOT NULL, is_active boolean NOT NULL DEFAULT true,
    expires_at timestamptz, metadata jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), last_used_at timestamptz);
    CREATE TABLE ai_platform.ai_audit_logs(
    id serial PRIMARY KEY, module text NOT NULL, action text NOT NULL, resource_id text,
    resource_type text, actor_id text, tenant_id text, actor_type text, details jsonb,
    status text NOT NULL DEFAULT 'success', ip_address text, duration integer, created_at timestamptz DEFAULT now());`);
  const id=randomUUID(), tokenHash=sha("synthetic-credential");
  const expiration=new Date(Date.now()+5*86_400_000);
  const delegation=ownerReviewerRenewalDelegation(Date.now()-25*86_400_000);
  const metadata={source:"workspace-admin",principal:"cst-owner-reviewer",purpose:"automated-owner-pr-review",policyVersion:"1",...delegation};
  await pool.query("INSERT INTO ai_platform.ai_agent_service_tokens(id,name,token_hash,scopes,expires_at,metadata) VALUES($1,'cst-owner-reviewer',$2,ARRAY['agent:presence','agent:work'],$3,$4::jsonb)",[id,tokenHash,expiration,JSON.stringify(metadata)]);
  const caller={id,name:"cst-owner-reviewer",authenticatedTokenHash:tokenHash,expiresAt:expiration};
  const count=async()=>Number((await pool.query("SELECT count(*)::int AS count FROM ai_platform.ai_audit_logs")).rows[0].count);
  expect((await Promise.all([renewDelegatedOwnerReviewerCredential(caller),renewDelegatedOwnerReviewerCredential(caller)])).sort()).toEqual(["cas_lost","renewed"]);
  expect(await count()).toBe(1);
  await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET expires_at=$1,is_active=false WHERE id=$2",[expiration,id]);
  expect(await renewDelegatedOwnerReviewerCredential(caller)).toBe("cas_lost");
  expect(await count()).toBe(1);
  await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET is_active=true,token_hash=$1 WHERE id=$2",[sha("new-generation"),id]);
  expect(await renewDelegatedOwnerReviewerCredential(caller)).toBe("cas_lost");
  expect(await count()).toBe(1);
  await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET token_hash=$1 WHERE id=$2",[tokenHash,id]);
  await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET metadata=$1::jsonb WHERE id=$2",[JSON.stringify({}),id]);
  expect(await renewDelegatedOwnerReviewerCredential(caller)).toBe("denied");
  expect(await count()).toBe(1);
  await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET metadata=$1::jsonb WHERE id=$2",[JSON.stringify(metadata),id]);
  expect(await renewDelegatedOwnerReviewerCredential({...caller,expiresAt:new Date(Date.now()+8*86_400_000)})).toBe("not_applicable");
  // An authenticated token expiring while queued on the same row must not
  // be revived. Observe the lock waiter before allowing the clock to pass it.
  const shortExpiry=new Date(Date.now()+2000);
  await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET expires_at=$1 WHERE id=$2",[shortExpiry,id]);
  const blocker=await pool.connect();
  let queued:Promise<unknown>|undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM ai_platform.ai_agent_service_tokens WHERE id=$1 FOR UPDATE",[id]);
    queued=renewDelegatedOwnerReviewerCredential({...caller,expiresAt:shortExpiry});
    let waiting=false;
    for(let i=0;i<40&&!waiting;i++){
      waiting=(await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%ai_agent_service_tokens%' AND pid<>pg_backend_pid()) AS waiting")).rows[0].waiting===true;
      if(!waiting)await new Promise(resolve=>setTimeout(resolve,25));
    }
    expect(waiting).toBe(true);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,shortExpiry.getTime()-Date.now()+50)));
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  expect(await queued).toBe("cas_lost");
  expect(((await pool.query("SELECT expires_at FROM ai_platform.ai_agent_service_tokens WHERE id=$1",[id])).rows[0].expires_at as Date).getTime()).toBe(shortExpiry.getTime());
  expect(await count()).toBe(1);
  await pool.query("UPDATE ai_platform.ai_agent_service_tokens SET expires_at=$1 WHERE id=$2",[expiration,id]);
  await pool.query("ALTER TABLE ai_platform.ai_audit_logs ADD CONSTRAINT reject_test_audit CHECK (false) NOT VALID");
  await expect(renewDelegatedOwnerReviewerCredential(caller)).rejects.toThrow();
  expect(((await pool.query("SELECT expires_at FROM ai_platform.ai_agent_service_tokens WHERE id=$1",[id])).rows[0].expires_at as Date).getTime()).toBe(expiration.getTime());
  expect(await count()).toBe(1);
 },15000);
});
