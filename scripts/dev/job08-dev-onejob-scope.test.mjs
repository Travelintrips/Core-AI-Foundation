import { test } from "node:test";
import assert from "node:assert/strict";
import { exactDevDatabaseUrl, exactJob08Scope, exactJob08Intent, JOB08_INTENT } from "../../artifacts/api-server/src/services/job08DevOneJobScope.ts";
const project = "xssrfshdrtdfupgqwfdw", host = "dev.cstlogistic.co.id";
const job = "12345678-1234-4234-9234-123456789abc", sha = "a".repeat(40);
const url = "postgresql://aicore_dev_runtime."+project+":synthetic@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres";
const env = {APP_ENV:"development",NODE_ENV:"development",JOB08_CORE_ADMISSION_ENABLED:"true",JOB08_CORE_ACTIVATION_DEADLINE:new Date(Date.now()+20*60_000).toISOString(),AI_PRODUCTION_WORKERS_ALLOWED:"false",AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false",B00106_REVIEWER_ISSUANCE_ENABLED:"false",SUPABASE_URL_DEV:"https://"+project+".supabase.co",JOB08_CORE_EXPECTED_JOB_ID:job,JOB08_CORE_REVIEWED_SHA:sha};
test("exact DEV scope, one purpose and actual reviewed build",()=>assert.deepEqual(exactJob08Scope(env,sha,host,url),{jobId:job,sha}));
test("disabled by default; global flags must be explicitly OFF",()=>{
 for(const value of [{JOB08_CORE_ADMISSION_ENABLED:undefined},{AI_DEV_SAFE_WORKERS_ENABLED:"true"},{AI_DISPATCHER_ENABLED:"true"},{AI_DISPATCHER_ENABLED:undefined},{B00106_REVIEWER_ISSUANCE_ENABLED:"true"},{APP_ENV:"production"},{NODE_ENV:"production"},{SUPABASE_PROD_DATABASE_URL:"presence-only"},{JOB08_CORE_EXPECTED_JOB_ID:"bad"},{JOB08_CORE_REVIEWED_SHA:"bad"}]) assert.equal(exactJob08Scope({...env,...value},sha,host,url),null);
});
test("reject wrong host, release or database role/project",()=>{
 assert.equal(exactJob08Scope(env,"b".repeat(40),host,url),null);
 assert.equal(exactJob08Scope(env,sha,"aicore.cstlogistic.co.id",url),null);
 for(const bad of [url.replace(project,"wrong"),url.replace("aicore_dev_runtime","postgres"),url.replace(":6543",":5432"),url+"?sslmode=disable",url.replace("pooler.supabase.com","example.com")]) assert.equal(exactDevDatabaseUrl(bad),false);
});
test("only exact intent and reservation ref; no caller-selected work",()=>{
 const b={jobId:job,intent:JOB08_INTENT,ownerApprovalRef:"c".repeat(64)};
 assert.equal(exactJob08Intent(b,job),true);
 for(const bad of [{...b,jobId:"195"},{...b,command:"shell"},{...b,ownerApprovalRef:"x"},{...b,intent:"dispatch"}]) assert.equal(exactJob08Intent(bad,job),false);
});

test("activation window is fail closed and bounded independently of reservation",()=>{
 for(const patch of [{JOB08_CORE_ACTIVATION_DEADLINE:undefined},{JOB08_CORE_ACTIVATION_DEADLINE:"bad"},{JOB08_CORE_ACTIVATION_DEADLINE:new Date(Date.now()-1).toISOString()},{JOB08_CORE_ACTIVATION_DEADLINE:new Date(Date.now()+31*60_000).toISOString()},{AI_PRODUCTION_WORKERS_ALLOWED:"true"},{AI_PRODUCTION_WORKERS_ALLOWED:undefined}]) assert.equal(exactJob08Scope({...env,...patch},sha,host,url),null);
 assert.deepEqual(exactJob08Scope(env,sha,host,url),{jobId:job,sha});
});
