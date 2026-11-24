import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { CST_MODEL_ADMISSION_REQUIREMENTS, projectCstModelAdmissionReadiness } from "../artifacts/api-server/src/lib/cstTeamModelAdmission.ts";
import { projectCstModelCompletionEvidence } from "../artifacts/api-server/src/lib/cstTeamCompletionEvidenceProjection.ts";
import { classifyCstDevModelCompletion, isExactCstDevModelPilotJobId } from "../artifacts/api-server/src/lib/cstTeamModelCompletionGuard.ts";
import {
  CST_TEAM_MONITOR_CLIENTS,
  isCstTeamDevMode,
  projectCstTeamReadiness,
} from "../artifacts/api-server/src/lib/cstTeamReadinessProjection.ts";

const auth = readFileSync(new URL("../artifacts/api-server/src/middleware/adminAuth.ts", import.meta.url), "utf8");
const route = readFileSync(new URL("../artifacts/api-server/src/routes/coding-control-bridge.ts", import.meta.url), "utf8");

test("DEV only: no added user login, token or privileged registry scope", () => {
  assert.equal(isCstTeamDevMode({ APP_ENV: "development", NODE_ENV: "development" }), true);
  assert.equal(isCstTeamDevMode({ APP_ENV: "production", NODE_ENV: "development" }), false);
  assert.equal(isCstTeamDevMode({ APP_ENV: "development", NODE_ENV: "production" }), false);
  assert.equal(isCstTeamDevMode({}), false);
  assert.match(auth, /method: "GET", pattern: \/\^\\\/ai\\\/coding\\\/bridge\\\/cst-team-readiness\$\//);
  assert.match(auth, /req\.path === "\/ai\/coding\/bridge\/cst-team-readiness"/);
  assert.match(route, /if \(!isCstTeamDevMode\(\)\)/);
  assert.match(route, /Cache-Control", "no-store"/);
});

test("only three existing bounded workers, no special-purpose wake/other-tenant workers", () => {
  const now = new Date("2026-11-18T10:00:00Z");
  const agents = [
    { clientId: "openclaw-vps-main", eligible: true, presenceState: "ACTIVE", reportedHealth: "healthy", lastSeenAt: now },
    { clientId: "openclaw-pc-worker-dev", eligible: true, presenceState: "UNAVAILABLE", reportedHealth: "healthy" },
    { clientId: "openclaw-travelintrips-tools-dev", eligible: false, presenceState: "ACTIVE", reportedHealth: "degraded" },
    { clientId: "openclaw-dell-chatgpt-wake-dev", eligible: true, presenceState: "ACTIVE", reportedHealth: "healthy" },
  ];
  const p = projectCstTeamReadiness(agents, now);
  assert.deepEqual(p.workers.map(w => w.clientId), [...CST_TEAM_MONITOR_CLIENTS]);
  assert.deepEqual(p.workers.map(w => w.eligible), [true,false,false]);
  assert.equal(p.workers[0].lastSeenAt, now);
  assert.equal(p.workers.some(w=>w.clientId.includes("chatgpt")), false);
  assert.equal(p.mode, "PRESENCE_ONLY_NOT_EXECUTION_PROOF");
  assert.equal(JSON.stringify(p).includes("capabilities"), false);
  assert.equal(JSON.stringify(p).includes("permissions"), false);
});

test("missing workers always show unavailable, never falsely report task completion", () => {
  const p = projectCstTeamReadiness([]);
  assert.equal(p.workers.length, 3);
  assert.ok(p.workers.every(w => !w.eligible && w.presenceState === "UNAVAILABLE"));
  assert.equal("completed" in p, false);
  assert.equal("finalAckVerified" in p, false);
});

test("new endpoint never exposes write permission, tokens or command dispatch", () => {
  const snippet = route.slice(
    route.indexOf('router.get("/ai/coding/bridge/cst-team-readiness"'),
    route.indexOf('router.get("/ai/coding/bridge/ai-task-timeline"'),
  );
  assert.match(snippet, /projectCstTeamReadiness\(readinessRows\)/);
  assert.doesNotMatch(snippet, /submitCodingBridgeCommand|dispatchExternalAgentWork|claimCodingBridgeCommand|process\.env\.[A-Z_]*TOKEN|req\.body|req\.query/);
});

test("DEV readiness GET does not attempt schema creation or privileged DDL", () => {
  const registry = readFileSync(new URL("../artifacts/api-server/src/services/externalAgentRegistryService.ts", import.meta.url), "utf8");
  const snippet = route.slice(
    route.indexOf('router.get("/ai/coding/bridge/cst-team-readiness"'),
    route.indexOf('router.get("/ai/coding/bridge/ai-task-timeline"'),
  );
  assert.match(snippet, /getExternalAgentRegistrySnapshot\(\{ skipSchemaEnsure: true \}\)/);
  assert.doesNotMatch(snippet, /ensureCodingControlBridgeTables|CREATE TABLE|ALTER TABLE/);
  assert.match(registry, /if \(!options\.skipSchemaEnsure\) await ensureCodingControlBridgeTables\(\)/);
});

test("registered dispatch policy remains unchanged; tools heartbeat is observed without eligibility", () => {
  const registry = readFileSync(new URL("../artifacts/api-server/src/services/externalAgentRegistryService.ts", import.meta.url), "utf8");
  const presenceOnly = registry.slice(registry.indexOf("export async function getCstTeamPresenceOnlyWorkerReadback"));
  assert.match(presenceOnly, /const clientId = "openclaw-travelintrips-tools-dev" as const/);
  assert.match(presenceOnly, /eligible: false as const/);
  assert.match(presenceOnly, /\.select\(/);
  assert.doesNotMatch(presenceOnly, /CREATE TABLE|ALTER TABLE|GRANT |INSERT INTO|DELETE FROM|db\.update\(|db\.insert\(/);
  assert.match(route, /getCstTeamPresenceOnlyWorkerReadback\(\)/);
  assert.match(route, /getExternalAgentRegistrySnapshot\(\{ skipSchemaEnsure: true \}\)/);
  const now = new Date("2026-11-18T14:00:00Z");
  const result = projectCstTeamReadiness([
    { clientId: "openclaw-travelintrips-tools-dev", eligible: false,
      presenceState: "ACTIVE", reportedHealth: "healthy",
      lastSeenAt: now, leaseExpiresAt: new Date(now.getTime() + 90_000) },
  ], now);
  const worker = result.workers.find(w => w.clientId === "openclaw-travelintrips-tools-dev");
  assert.equal(worker.presenceState, "ACTIVE");
  assert.equal(worker.reportedHealth, "healthy");
  assert.equal(worker.eligible, false);
  assert.equal("dispatchAllowed" in worker, false);
});

const outboundWorker = new URL("../artifacts/api-server/src/scripts/remoteOllamaWorker.ts", import.meta.url);
function runDevOnlyOutboundWorker(overrides = {}) {
  const env = { ...process.env,
    APP_ENV: "development", NODE_ENV: "development",
    CST_TEAM_OUTBOUND_DEV_ONLY: "true",
    CST_TEAM_SYNTHETIC_LOOPBACK_TEST: "false",
    AICORE_REMOTE_URL: "",
    OLLAMA_REMOTE_ENROLLMENT_SECRET: "SYNTHETIC-DEV-ONLY-NO-REAL-CREDENTIAL",
    OLLAMA_BASE_URL: "http://127.0.0.1:11434/v1",
    OLLAMA_WORKER_MAX_CONCURRENCY: "1",
    CST_TEAM_DEV_SINGLE_JOB_ID: "421",
    GCP_GPU_AUTO_STOP_ENABLED: "false",
    ...overrides,
  };
  return spawnSync(process.execPath, ["--experimental-strip-types", outboundWorker.pathname], {
    env, encoding: "utf8", timeout: 5000,
  });
}
test("DEV outbound Ollama must specify its Core DEV host; never use the legacy PROD fallback", () => {
  const missing = runDevOnlyOutboundWorker();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /CST_TEAM_EXPLICIT_DEV_CORE_URL_REQUIRED/);
  const prodDefault = runDevOnlyOutboundWorker({AICORE_REMOTE_URL:"https://aicore.cstlogistic.co.id"});
  assert.notEqual(prodDefault.status, 0);
  assert.match(prodDefault.stderr, /CST_TEAM_DEV_CORE_HOST_NOT_ALLOWED/);
  const arbitraryHost = runDevOnlyOutboundWorker({AICORE_REMOTE_URL:"http://192.168.0.1:3000"});
  assert.notEqual(arbitraryHost.status, 0);
  assert.match(arbitraryHost.stderr, /CST_TEAM_DEV_CORE_HOST_NOT_ALLOWED/);
  const localWithoutSynthetic = runDevOnlyOutboundWorker({AICORE_REMOTE_URL:"http://127.0.0.1:18444"});
  assert.notEqual(localWithoutSynthetic.status, 0);
  assert.match(localWithoutSynthetic.stderr, /CST_TEAM_DEV_CORE_HOST_NOT_ALLOWED/);
});
test("DEV outbound Ollama refuses wrong runtime, nonlocal model URL, concurrency, or GCP stop", () => {
  const baseline = {AICORE_REMOTE_URL:"https://dev.cstlogistic.co.id"};
  for (const [change, expected] of [
    [{NODE_ENV:"production"}, /CST_TEAM_DEV_RUNTIME_REQUIRED/],
    [{OLLAMA_BASE_URL:"http://10.0.0.8:11434/v1"}, /CST_TEAM_LOCAL_OLLAMA_ONLY/],
    [{OLLAMA_WORKER_MAX_CONCURRENCY:"2"}, /CST_TEAM_DEV_SINGLE_WORKER_SLOT_REQUIRED/],
    [{GCP_GPU_AUTO_STOP_ENABLED:"true"}, /CST_TEAM_DEV_GCP_SELF_STOP_FORBIDDEN/],
    [{AICORE_REMOTE_URL:"https://dev.cstlogistic.co.id/api"}, /CST_TEAM_DEV_CORE_HOST_NOT_ALLOWED/],
  ]) {
    const result=runDevOnlyOutboundWorker({...baseline,...change});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,expected);
  }
});
test("isolated local API exception requires explicit synthetic flag, never production permission", () => {
  const source=readFileSync(outboundWorker,"utf8");
  assert.match(source,/CST_TEAM_SYNTHETIC_LOOPBACK_TEST/);
  assert.match(source,/target\.hostname === "127\.0\.0\.1"/);
  assert.match(source,/target\.port === "18444"/);
  assert.match(source,/!allowedDev && !syntheticLoopback/);
  assert.doesNotMatch(source,/https:\/\/aicore\.cstlogistic\.co\.id"\]\.includes/);
});

test("DEV model worker requires one exact job ID, not a shared queue or PowerShell self-test", () => {
  for (const invalid of ["", "0", "-1", "3.5", "2147483648", "not-a-job"]) {
    const result=runDevOnlyOutboundWorker({
      AICORE_REMOTE_URL:"https://dev.cstlogistic.co.id",
      CST_TEAM_DEV_SINGLE_JOB_ID:invalid,
    });
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/CST_TEAM_DEV_SINGLE_JOB_ID_REQUIRED/);
  }
  const worker=readFileSync(outboundWorker,"utf8");
  assert.match(worker,/devOneShotJobId !== null/);
  assert.match(worker,/JSON\.stringify\(\{ devExpectedJobId: devOneShotJobId \}\)/);
  assert.match(worker,/CST_TEAM_DEV_JOB_OR_TYPE_MISMATCH/);
  assert.match(worker,/CST_TEAM_DEV_SINGLE_JOB_COMPLETED/);
  assert.match(worker,/CST_TEAM_DEV_POWERSHELL_SELF_TEST_NOT_ALLOWED/);
  assert.match(worker,/CST_TEAM_DEV_REGISTRATION_FAILED/);
});

test("Core model claim filters exact job ID and rejects scoped requests without DEV authorization", () => {
  const remoteRoute=readFileSync(new URL("../artifacts/api-server/src/routes/remote-ollama-worker.ts",import.meta.url),"utf8");
  const remoteService=readFileSync(new URL("../artifacts/api-server/src/services/remoteOllamaWorkerService.ts",import.meta.url),"utf8");
  assert.match(remoteRoute,/CST_TEAM_DEV_SCOPED_MODEL_CLAIM_ENABLED/);
  assert.match(remoteRoute,/DEV_SCOPED_MODEL_CLAIM_DISABLED/);
  assert.match(remoteRoute,/devExpectedJobId/);
  assert.match(remoteRoute,/parsedJobId\?\.success/);
  assert.match(remoteService,/REMOTE_OLLAMA_DEV_JOB_SCOPE_INVALID/);
  assert.match(remoteService,/AND id = \$\{scopedJobId\}\s+AND job_type = \$\{REMOTE_OLLAMA_JOB_TYPE\}/);
  assert.match(remoteService,/payload_json->>'requestId' LIKE 'cst-ai-team-company1-dev:%'/);
  assert.match(remoteRoute,/DEV_SCOPED_MODEL_JOB_REQUIRED/);
  assert.match(remoteRoute,/DEV_SCOPED_MODEL_JOB_OR_WORKER_NOT_APPROVED/);
  assert.match(remoteRoute,/CST_TEAM_DEV_APPROVED_JOB_ID/);
  assert.match(remoteRoute,/CST_TEAM_DEV_APPROVED_WORKER_NAME/);
  assert.match(remoteService,/worker\.modelId && scopedJobId === undefined/);
});

test("model worker preflight must never authorize execution or weaken RLS", () => {
  const allMissing=projectCstModelAdmissionReadiness({});
  assert.equal(allMissing.status,"blocked");
  assert.equal(allMissing.eligibleToDispatch,false);
  assert.equal(allMissing.verifiedOperationalWorker,false);
  assert.equal(allMissing.blockers.length,CST_MODEL_ADMISSION_REQUIREMENTS.length);
  const allPresent=Object.fromEntries(CST_MODEL_ADMISSION_REQUIREMENTS.map(key=>[key,true]));
  const review=projectCstModelAdmissionReadiness(allPresent);
  assert.equal(review.status,"review_required");
  assert.equal(review.eligibleToDispatch,false);
  assert.equal(review.verifiedOperationalWorker,false);
  const partial=projectCstModelAdmissionReadiness({...allPresent,JOBS_REQUIRED_UPDATE_COLUMNS:false,
    JOBS_MODEL_INSERT_RLS:false,WORKERS_REMOTE_UPDATE_RLS:false});
  assert.deepEqual(partial.blockers,["JOBS_REQUIRED_UPDATE_COLUMNS","JOBS_MODEL_INSERT_RLS","WORKERS_REMOTE_UPDATE_RLS"]);
});
test("DEV remote worker RLS preflight only reads PostgreSQL catalogs, never writes", () => {
  const source=readFileSync(new URL("../artifacts/api-server/src/scripts/cstTeamModelAdmissionAudit.ts",import.meta.url),"utf8");
  assert.match(source,/CST_DEV_READ_ONLY_RLS_PREFLIGHT_NOT_AUTHORIZATION/);
  assert.match(source,/SUPABASE_DATABASE_URL_DEV/);
  assert.match(source,/xssrfshdrtdfupgqwfdw/);
  assert.match(source,/pg_policies/);
  assert.match(source,/has_table_privilege/);
  assert.match(source,/has_column_privilege/);
  assert.match(source,/missingJobUpdateColumns/);
  assert.match(source,/current_user/);
  assert.match(source,/JOBS_MODEL_INSERT_RLS/);
  assert.match(source,/WORKERS_REMOTE_UPDATE_RLS/);
  assert.doesNotMatch(source,/await\s+(?:db|pool)\.insert\(|await\s+(?:db|pool)\.update\(|CREATE\s+POLICY|ALTER\s+ROLE|GRANT\s+UPDATE\s+ON/i);
});

test("disposable RLS rehearsal is hard-pinned to a throwaway database and proves tenant isolation", () => {
  const source=readFileSync(new URL("../scripts/dev/cst-team-model-rls-disposable-rehearsal.sql",import.meta.url),"utf8");
  assert.match(source,/current_database\(\) <> 'cst_team_rls_rehearsal'/);
  assert.match(source,/DISPOSABLE_RLS_REHEARSAL_DATABASE_ONLY/);
  assert.match(source,/WRONG_COMPANY_JOB_UNEXPECTEDLY_ALLOWED/);
  assert.match(source,/UNAPPROVED_WORKER_UNEXPECTEDLY_ALLOWED/);
  assert.match(source,/DISPOSABLE_RLS_SCOPE_PASS/);
  assert.match(source,/RESET ROLE;/);
  assert.match(source,/CREATE POLICY model_insert/);
  assert.match(source,/CREATE POLICY worker_update/);
  assert.doesNotMatch(source,/ALTER ROLE|BYPASSRLS|DISABLE ROW LEVEL SECURITY/i);
});

test("approved DEV worker enrollment cannot advertise PowerShell execution", () => {
  const route=readFileSync(new URL("../artifacts/api-server/src/routes/remote-ollama-worker.ts",import.meta.url),"utf8");
  const service=readFileSync(new URL("../artifacts/api-server/src/services/remoteOllamaWorkerService.ts",import.meta.url),"utf8");
  assert.match(route,/DEV_MODEL_PILOT_WORKER_NOT_APPROVED/);
  assert.match(route,/body\.data\.workerName !== process\.env\.CST_TEAM_DEV_APPROVED_WORKER_NAME/);
  assert.match(route,/body\.data\.nodeId !== process\.env\.CST_TEAM_DEV_APPROVED_WORKER_NAME/);
  assert.match(route,/body\.data\.modelId !== "qwen2\.5:3b"/);
  assert.match(route,/body\.data\.maxConcurrentJobs !== 1/);
  assert.match(route,/DEV_MODEL_PILOT_POWERSHELL_SELF_TEST_DISABLED/);
  assert.match(service,/const devModelOnly = process\.env\.APP_ENV === "development"/);
  assert.match(service,/\? \[REMOTE_OLLAMA_CAPABILITY\]/);
  assert.match(service,/capabilities: remoteCapabilities/);
  assert.match(route,/DEV_SCOPED_MODEL_JOB_OR_WORKER_NOT_APPROVED/);
});

test("job completion event RLS is bound to persisted Company1 worker and cleanly revoked", () => {
  const apply=readFileSync(new URL("../scripts/dev/cst-team-onejob-ephemeral-role-template.sql",import.meta.url),"utf8");
  const rollback=readFileSync(new URL("../scripts/dev/cst-team-onejob-ephemeral-role-rollback-template.sql",import.meta.url),"utf8");
  const rehearsal=readFileSync(new URL("../scripts/dev/cst-team-dedicated-model-role-rehearsal.py",import.meta.url),"utf8");
  assert.match(apply,/GRANT SELECT,INSERT ON TABLE ai_platform\.ai_events TO/);
  assert.match(apply,/module='event-bus' AND action='event_published'/);
  assert.match(apply,/e\.event_id=ai_audit_logs\.resource_id/);
  assert.match(apply,/e\.correlation_id=ai_audit_logs\.details->>'correlationId'/);
  assert.match(apply,/ai_platform\.ai_events_id_seq/);
  assert.match(apply,/CREATE POLICY cst_model_pilot_event_read/);
  assert.match(apply,/CREATE POLICY cst_model_pilot_event_insert/);
  assert.match(apply,/event_type='job\.completed'/);
  assert.match(apply,/source_module='job-engine'/);
  assert.match(apply,/j\.status='completed'/);
  assert.match(apply,/j\.payload_json->>'requestId'='\{\{REQUEST_ID\}\}'/);
  assert.match(apply,/ai_events\.payload_json->>'jobId'=j\.id::text/);
  assert.match(apply,/ai_events\.payload_json->>'jobCode'=j\.job_code/);
  assert.match(apply,/ai_events\.payload_json->>'jobType'=j\.job_type/);
  assert.match(apply,/ai_events\.payload_json->>'workerId'=w\.id::text/);
  assert.doesNotMatch(apply,/GRANT (?:ALL|UPDATE|DELETE) ON TABLE ai_platform\.ai_events/i);
  assert.doesNotMatch(apply,/GRANT.*ai_event_subscriptions/i);
  assert.match(rollback,/DROP POLICY IF EXISTS cst_model_pilot_event_read/);
  assert.match(rollback,/DROP POLICY IF EXISTS cst_model_pilot_event_insert/);
  assert.match(rollback,/REVOKE SELECT,INSERT ON TABLE ai_platform\.ai_events/);
  assert.match(rollback,/ai_platform\.ai_events_id_seq/);
  assert.match(rehearsal,/EARLY_COMPLETION_EVENT_ALLOWED/);
  assert.match(rehearsal,/WRONG_SOURCE_EVENT_ALLOWED/);
  assert.match(rehearsal,/WRONG_EVENT_TYPE_ALLOWED/);
  assert.match(rehearsal,/WRONG_WORKER_EVENT_ALLOWED/);
  assert.match(rehearsal,/WRONG_JOB_CODE_ALLOWED/);
  assert.match(rehearsal,/WRONG_EVENT_MODULE_ALLOWED/);
  assert.match(rehearsal,/completionEventDispatchVerified":False/);
  assert.match(rehearsal,/FABRICATED_EVENT_AUDIT_ALLOWED/);
  assert.match(rehearsal,/EVENT_INSERT_DID_NOT_ROLLBACK_AFTER_AUDIT_DENIAL/);
  assert.match(rehearsal,/AUDIT-TX-MUST-ROLLBACK/);
  assert.match(rehearsal,/APPROVED_EVENT_AUDIT_NOT_PERSISTED/);
  assert.match(rehearsal,/PostgreSQL init process complete; ready for start up/);
});

test("only the exact Company-1 DEV model pilot uses awaited completion-event persistence", () => {
  const env = {
    APP_ENV: "development", NODE_ENV: "development",
    CST_TEAM_DEV_SCOPED_MODEL_CLAIM_ENABLED: "true",
    CST_TEAM_DEV_APPROVED_JOB_ID: "482",
    CST_TEAM_DEV_APPROVED_WORKER_NAME: "cst-dev-dell-onejob-20261119",
  };
  const job = {
    id: 482, jobType: "ollama_model_invocation",
    payloadJson: {
      requestId: "cst-ai-team-company1-dev:pilot-13b8cdb223d7a35a578a",
      modelId: "qwen2.5:3b", _claimedByWorkerId: 3628,
    },
  };
  const worker = {
    id: 3628, workerName: "cst-dev-dell-onejob-20261119",
    workerType: "coding_worker",providerSlug: "ollama",
    runtimeKind: "ollama_remote_pull",modelId: "qwen2.5:3b",
    capabilities: ["ollama_inference"],
  };
  const mode=(j=job,w=worker,id=3628,e=env)=>classifyCstDevModelCompletion(j,w,id,e);
  assert.equal(mode(), "await_persist");
  for(const mutation of [
    {id:483}, {jobType:"ollama_powershell_execution"},
    {payloadJson:{...job.payloadJson,modelId:"other-model"}},
    {payloadJson:{...job.payloadJson,_claimedByWorkerId:1}},
    {payloadJson:{...job.payloadJson,requestId:"cst-ai-team-company1-dev:other"}},
  ]) {
    assert.equal(mode({...job,...mutation}),
      mutation.jobType === "ollama_powershell_execution" ? "ordinary" : "blocked");
  }
  for(const mutation of [
    {id:3629}, {workerName:"another-worker"},
    {capabilities:["ollama_inference","coding_powershell_execution"]},
    {runtimeKind:"ollama_worker"}, {providerSlug:"another"},
  ]) assert.equal(mode(job,{...worker,...mutation}),"blocked");
  assert.equal(mode(job,worker,9999),"blocked");
  assert.equal(mode(job,null),"blocked");
  assert.equal(mode(job,worker,3628,{...env,CST_TEAM_DEV_APPROVED_JOB_ID:"0"}),"blocked");
  assert.equal(mode(job,worker,3628,{...env,CST_TEAM_DEV_SCOPED_MODEL_CLAIM_ENABLED:"false"}),"ordinary");
  assert.equal(mode(job,worker,3628,{...env,NODE_ENV:"production"}),"ordinary");
  assert.equal(mode({...job,payloadJson:{...job.payloadJson,requestId:"cst-ai-team-company3-dev:other"}}),"ordinary");
});

test("pilot completion awaits event persistence and fails visibly; ordinary jobs retain publishSafe", () => {
  const code=readFileSync(new URL("../artifacts/api-server/src/services/jobWorkerService.ts",import.meta.url),"utf8");
  const fragment=code.slice(code.indexOf('export async function completeJob('),
    code.indexOf('export async function retryJob('));
  assert.match(fragment,/classifyCstDevModelCompletion\(job, null, workerId\)/);
  assert.match(fragment,/isExactCstDevModelPilotJobId\(jobId\)/);
  assert.match(fragment,/CST_DEV_MODEL_COMPLETION_SOURCE_NOT_VISIBLE_OR_INVALID/);
  assert.match(fragment,/classifyCstDevModelCompletion\(job, pilotWorker, workerId\)/);
  assert.match(fragment,/if \(devPilotMode === "blocked"\)/);
  const guardAt=fragment.indexOf("CST_DEV_MODEL_COMPLETION_EVENT_BINDING_REJECTED");
  const mutatorAt=fragment.indexOf("const [completed] = await db");
  assert.ok(guardAt>=0 && mutatorAt>guardAt,"pilot validation must precede job mutation");
  assert.match(fragment,/if \(devPilotMode === "await_persist"\)/);
  assert.match(fragment,/settled = await db\.transaction\(async \(tx\) =>/);
  assert.match(fragment,/await tx\.update\(aiJobsTable\)/);
  assert.match(fragment,/await tx\.update\(aiWorkersTable\)/);
  assert.match(fragment,/await tx\.insert\(aiAuditLogsTable\)/);
  assert.match(fragment,/await tx\.insert\(aiEventsTable\)/);
  assert.match(fragment,/dispatchCstDevModelCompletionAfterCommit\(settled\.event\)/);
  assert.match(fragment,/CST_DEV_MODEL_ATOMIC_COMPLETION_NOT_COMMITTED/);
  assert.match(fragment,/publishSafe\(completionEvent\)/);
  assert.match(fragment,/No downstream dispatch occurs before DB commit/);
  assert.doesNotMatch(fragment,/finalAckVerified: true|attestationVerified: true/);
});

test("one-job event and audit require one atomic transaction, without global dispatch privileges", () => {
  const bus=readFileSync(new URL("../artifacts/api-server/src/services/aiEventBusService.ts",import.meta.url),"utf8");
  const start=bus.indexOf("export function prepareCstDevModelCompletionEvent(");
  const end=bus.indexOf("export function publishSafe(",start);
  const scoped=bus.slice(start,end);
  assert.ok(start>0 && end>start);
  assert.match(scoped,/if \(process\.env\.APP_ENV !== "development"/);
  assert.match(scoped,/CST_TEAM_DEV_SCOPED_MODEL_CLAIM_ENABLED/);
  assert.match(scoped,/CST_DEV_MODEL_EVENT_AUDIT_SCOPE_INVALID/);
  assert.match(scoped,/db\.transaction\(async tx =>/);
  assert.match(scoped,/await tx\.insert\(aiEventsTable\)/);
  assert.match(scoped,/await tx\.insert\(aiAuditLogsTable\)/);
  assert.match(scoped,/action: "event_published"/);
  assert.match(scoped,/eventType: "job\.completed"/);
  assert.match(scoped,/sourceModule: "job-engine"/);
  assert.match(scoped,/dispatch\(event\)\.catch/);
  assert.doesNotMatch(scoped,/logAudit\(/);
  assert.doesNotMatch(scoped,/FinalAckVerified: true|attestationVerified: true/);
});

test("real historical job #482 remains completed without falsely asserting an event", () => {
  const input = {
    requestedJobId:482,
    job: {id:482,job_code:"OLLAMA-B7F9B5E2",job_type:"ollama_model_invocation",
      status:"completed",request_id:"cst-ai-team-company1-dev:pilot-13b8cdb223d7a35a578a",
      model_id:"qwen2.5:3b",has_result:true},
    jobAudits:[{resource_id:"482",worker_id:"3628"}],
    worker:{id:3628,worker_name:"cst-dev-dell-onejob-20261119",
      provider_slug:"ollama",runtime_kind:"ollama_remote_pull",model_id:"qwen2.5:3b"},
    events:[],eventAudits:[],
  };
  const report=projectCstModelCompletionEvidence(input);
  assert.equal(report.status,"completed_event_missing");
  assert.equal(report.jobCompleted,true);
  assert.equal(report.jobAuditBound,true);
  assert.equal(report.eventPersisted,false);
  assert.equal(report.eventAuditPersisted,false);
  assert.equal(report.subscriberDeliveryVerified,false);
  assert.equal(report.independentQaVerified,false);
  assert.equal(report.finalAckVerified,false);
});
test("RLS-invisible model job never looks like a nonexistent job or a successful completion", () => {
  const result=projectCstModelCompletionEvidence({
    requestedJobId:482,job:null,jobAudits:[],worker:null,
    events:[],eventAudits:[],
  });
  assert.equal(result.status,"source_not_visible");
  assert.equal(result.jobId,482);
  assert.deepEqual(result.blockers,["JOB_NOT_VISIBLE_TO_READER_OR_NOT_FOUND"]);
  assert.equal(result.jobCompleted,false);
  assert.equal(result.eventPersisted,false);
  assert.equal(result.eventAuditPersisted,false);
  assert.equal(result.finalAckVerified,false);
});
test("a completed job and forged/duplicate event cannot pass independent persistence proof", () => {
  const base={
    requestedJobId:482,
    job:{id:482,job_code:"OLLAMA-B7F9B5E2",job_type:"ollama_model_invocation",
      status:"completed",request_id:"cst-ai-team-company1-dev:pilot-13b8cdb223d7a35a578a",
      model_id:"qwen2.5:3b",has_result:true},
    jobAudits:[{resource_id:"482",worker_id:"3628"}],
    worker:{id:3628,worker_name:"cst-dev-dell-onejob-20261119",
      provider_slug:"ollama",runtime_kind:"ollama_remote_pull",model_id:"qwen2.5:3b"},
    events:[],eventAudits:[],
  };
  const event={event_id:"event-a",event_type:"job.completed",source_module:"job-engine",
    source_id:"482",status:"published",correlation_id:"correlation-a",
    payload_job_id:"482",payload_worker_id:"3628",
    payload_job_code:"OLLAMA-B7F9B5E2",payload_job_type:"ollama_model_invocation"};
  const validAudit={resource_id:"event-a",correlation_id:"correlation-a",
    event_type:"job.completed",source_module:"job-engine"};
  assert.equal(projectCstModelCompletionEvidence({...base,events:[event,event]}).status,"event_binding_invalid");
  assert.equal(projectCstModelCompletionEvidence({...base,events:[{...event,payload_worker_id:"999"}]}).status,"event_binding_invalid");
  assert.equal(projectCstModelCompletionEvidence({...base,events:[event]}).status,"event_audit_missing");
  assert.equal(projectCstModelCompletionEvidence({...base,events:[event],eventAudits:[{...validAudit,correlation_id:"forged"}]}).status,"event_audit_missing");
  assert.equal(projectCstModelCompletionEvidence({...base,jobAudits:[]}).status,"blocked");
  assert.equal(projectCstModelCompletionEvidence({...base,job:{...base.job,request_id:"cst-ai-team-company3-dev:other"}}).status,"blocked");
  const proof=projectCstModelCompletionEvidence({...base,events:[event],eventAudits:[validAudit]});
  assert.equal(proof.status,"event_and_audit_persisted");
  assert.equal(proof.eventPersisted,true);
  assert.equal(proof.eventAuditPersisted,true);
  assert.equal(proof.subscriberDeliveryVerified,false);
  assert.equal(proof.finalAckVerified,false);
});

test("completion evidence audit uses only read-only CST-DEV client transaction", () => {
  const src=readFileSync(new URL("../artifacts/api-server/src/scripts/cstTeamCompletionEvidenceAudit.ts",import.meta.url),"utf8");
  assert.match(src,/BEGIN READ ONLY/);
  assert.match(src,/xssrfshdrtdfupgqwfdw/);
  assert.match(src,/runtime_role !== "aicore_dev_runtime"/);
  assert.match(src,/CST_DEV_EVIDENCE_READER_NOT_AUTHORIZED/);
  assert.match(src,/projectCstModelCompletionEvidence/);
  assert.match(src,/source_id=\$1/);
  assert.match(src,/resource_id=ANY\(\$1::text\[\]\)/);
  assert.match(src,/client\.query\("ROLLBACK"\)/);
  assert.match(src,/finalAckVerified:false/);
  assert.match(src,/result\.status !== "event_and_audit_persisted"/);
  assert.match(src,/process\.exitCode = 4/);
  assert.doesNotMatch(src,/pool\.query\(["'](?:INSERT|UPDATE|DELETE|ALTER|CREATE|GRANT|REVOKE)/i);
});

test("job evidence reader rehearsal grants only SELECT on one bounded Company1 job", () => {
  const sql=readFileSync(new URL("../scripts/dev/cst-team-readonly-evidence-rls-disposable.sql",import.meta.url),"utf8");
  assert.match(sql,/current_database\(\) <> 'cst_team_evidence_reader_rehearsal'/);
  assert.match(sql,/CST_EVIDENCE_READER_DISPOSABLE_DATABASE_ONLY/);
  assert.match(sql,/CREATE POLICY cst_evidence_job_482/);
  assert.match(sql,/CREATE POLICY cst_evidence_event_482/);
  assert.match(sql,/CREATE POLICY cst_evidence_audit_482/);
  assert.match(sql,/cst-ai-team-company1-dev:pilot-13b8cdb223d7a35a578a/);
  assert.match(sql,/GRANT SELECT ON ai_platform\.ai_jobs/);
  assert.doesNotMatch(sql,/GRANT (?:INSERT|UPDATE|DELETE|ALL) ON ai_platform/i);
  assert.doesNotMatch(sql,/\bBYPASSRLS\b|DISABLE ROW LEVEL SECURITY|SECURITY DEFINER/i);
  assert.match(sql,/OTHER-COMPANY-JOB/);
  assert.match(sql,/OTHER-REQUEST/);
  assert.match(sql,/READER_ROLE_ACQUIRED_WRITER_PRIVILEGES/);
  assert.match(sql,/DROP POLICY cst_evidence_job_482/);
  assert.match(sql,/DROP POLICY cst_evidence_event_482/);
  assert.match(sql,/DROP POLICY cst_evidence_audit_482/);
  assert.match(sql,/DROP ROLE aicore_dev_runtime/);
});

test("fresh model-pilot worker name cannot reuse historical DELL identity", () => {
  const apply=readFileSync(new URL("../scripts/dev/cst-team-onejob-ephemeral-role-template.sql",import.meta.url),"utf8");
  const harness=readFileSync(new URL("../scripts/dev/cst-team-dedicated-model-role-rehearsal.py",import.meta.url),"utf8");
  assert.match(apply,/\{\{PILOT_WORKER_NAME\}\}/);
  assert.match(apply,/CST_MODEL_PILOT_FRESH_WORKER_REQUIRED/);
  assert.match(apply,/EXISTS\(SELECT 1 FROM ai_platform\.ai_workers WHERE worker_name='/);
  assert.doesNotMatch(apply,/'cst-dev-dell-onejob-20261119'/);
  assert.match(harness,/"PILOT_WORKER_NAME":WORKER/);
  assert.match(harness,/WORKER="cst-dev-dell-onejob-20261119-"\+secrets\.token_hex\(4\)/);
});

test("disposable PostgreSQL16 proves full model job, worker, event and audit atomic rollback", () => {
  const sql=readFileSync(new URL("../scripts/dev/cst-team-atomic-full-job-rls-disposable.sql",import.meta.url),"utf8");
  assert.match(sql,/current_database\(\)<>'cst_team_atomic_job_fixture'/);
  assert.match(sql,/CST_ATOMIC_COMPLETION_DISPOSABLE_DATABASE_ONLY/);
  assert.match(sql,/CREATE ROLE cst_team_atomic_fixture NOLOGIN NOBYPASSRLS/);
  assert.match(sql,/ALTER TABLE ai_platform\.ai_jobs ENABLE ROW LEVEL SECURITY/);
  assert.match(sql,/ALTER TABLE ai_platform\.ai_events ENABLE ROW LEVEL SECURITY/);
  assert.match(sql,/EXCEPTION WHEN insufficient_privilege THEN NULL/);
  assert.match(sql,/ATOMIC_ROLLBACK_FAILED_AFTER_AUDIT_RLS_DENIAL/);
  assert.match(sql,/CST_MODEL_ATOMIC_ROLLBACK_ON_EVENT_AUDIT_DENIAL_PASS/);
  assert.match(sql,/CST_MODEL_ATOMIC_FIVE_RECORD_COMMIT_PASS/);
  assert.match(sql,/CST_MODEL_TERMINAL_REPLAY_AND_TENANT_ISOLATION_PASS/);
  assert.match(sql,/COMPANY3-OTHER/);
  assert.match(sql,/DROP POLICY event_insert ON ai_platform\.ai_events/);
  assert.match(sql,/DROP ROLE cst_team_atomic_fixture/);
  assert.doesNotMatch(sql,/DISABLE ROW LEVEL SECURITY|SECURITY DEFINER|\bBYPASSRLS\b/i);
});

test("the exact reserved DEV pilot ID remains blocked if RLS hides its job", () => {
  const env={
    APP_ENV:"development",NODE_ENV:"development",
    CST_TEAM_DEV_SCOPED_MODEL_CLAIM_ENABLED:"true",
    CST_TEAM_DEV_APPROVED_JOB_ID:"482",
  };
  assert.equal(isExactCstDevModelPilotJobId(482,env),true);
  assert.equal(isExactCstDevModelPilotJobId(483,env),false);
  assert.equal(isExactCstDevModelPilotJobId(482,{...env,APP_ENV:"production"}),false);
  assert.equal(isExactCstDevModelPilotJobId(482,{...env,NODE_ENV:"production"}),false);
  assert.equal(isExactCstDevModelPilotJobId(482,{...env,CST_TEAM_DEV_SCOPED_MODEL_CLAIM_ENABLED:"false"}),false);
  assert.equal(isExactCstDevModelPilotJobId(0,env),false);
  assert.equal(classifyCstDevModelCompletion(null,null,3628,env),"ordinary");
  // The service MUST reject this otherwise-ordinary path before UPDATE.
  const src=readFileSync(new URL("../artifacts/api-server/src/services/jobWorkerService.ts",import.meta.url),"utf8");
  const firstGuard=src.indexOf("CST_DEV_MODEL_COMPLETION_SOURCE_NOT_VISIBLE_OR_INVALID");
  const modelBranch=src.indexOf('if (devPilotMode === "await_persist")');
  const ordinaryUpdate=src.indexOf("  const [completed] = await db",firstGuard);
  assert.ok(firstGuard>0&&modelBranch>firstGuard&&ordinaryUpdate>modelBranch);
});

test("one-job audit writes cannot forge unrelated job or worker receipts", () => {
  const apply=readFileSync(new URL("../scripts/dev/cst-team-onejob-ephemeral-role-template.sql",import.meta.url),"utf8");
  const harness=readFileSync(new URL("../scripts/dev/cst-team-dedicated-model-role-rehearsal.py",import.meta.url),"utf8");
  assert.match(apply,/FOR INSERT TO \{\{PILOT_ROLE\}\}/);
  assert.match(apply,/w\.id::text=ai_audit_logs\.resource_id/);
  assert.match(apply,/j\.id::text=ai_audit_logs\.resource_id/);
  assert.match(apply,/ai_audit_logs\.details->>'workerId'=w\.id::text/);
  assert.match(apply,/ai_audit_logs\.details->>'workerName'=w\.worker_name/);
  assert.match(apply,/j\.payload_json->>'requestId'='\{\{REQUEST_ID\}\}'/);
  assert.match(harness,/FORGED_JOB_AUDIT_ALLOWED/);
  assert.match(harness,/FORGED_WORKER_AUDIT_ALLOWED/);
  assert.match(harness,/FORGED_JOB_WORKER_AUDIT_ALLOWED/);
  assert.match(harness,/SCOPED_AUDIT_CARDINALITY_FAILED/);
});

test("one-job DEV worker registration and its audit are committed or rolled back together", () => {
  const service=readFileSync(new URL("../artifacts/api-server/src/services/workerClusterService.ts",import.meta.url),"utf8");
  const remote=readFileSync(new URL("../artifacts/api-server/src/services/remoteOllamaWorkerService.ts",import.meta.url),"utf8");
  const fixture=readFileSync(new URL("../scripts/dev/cst-team-dedicated-model-role-rehearsal.py",import.meta.url),"utf8");
  assert.match(service,/requireAtomicRegistrationAudit\?: boolean/);
  assert.match(service,/CST_DEV_MODEL_WORKER_ATOMIC_AUDIT_SCOPE_DENIED/);
  assert.match(service,/const auditPilotWorker = async \(worker/);
  assert.match(service,/await tx\.insert\(aiAuditLogsTable\)\.values\(/);
  assert.match(service,/if \(!atomicPilotAudit\) \{/);
  assert.match(remote,/requireAtomicRegistrationAudit: devModelOnly/);
  assert.match(remote,/CST_DEV_MODEL_PILOT_ACTIVE_WORKER_REUSE_DENIED/);
  assert.match(fixture,/CST_MODEL_WORKER_REGISTRATION_AUDIT_ROLLBACK_PASS/);
  assert.match(fixture,/REGISTRATION_WORKER_INSERT_NOT_ROLLED_BACK_AFTER_AUDIT_RLS_DENIAL/);
  assert.doesNotMatch(service,/DISABLE ROW LEVEL SECURITY|SECURITY DEFINER/i);
});
