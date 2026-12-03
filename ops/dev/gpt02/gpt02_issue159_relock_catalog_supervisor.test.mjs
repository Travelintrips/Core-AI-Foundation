import assert from "node:assert/strict";
import test from "node:test";
import {
  safeTask183FailureCode,
  safeAuditorFailureCode,
  runCombinedRelockLanes,
  resolveRelockExecutionMode,
  runConfiguredRelockLanes,
  main,
} from "./gpt02_issue159_relock_catalog_supervisor.mjs";

// No database connection, credential injection, systemd invocation or relock execution.
// Test only injected lane stubs and redacted public error codes.
test("recognized Task183 failure categories are retained safely", async () => {
  for (const code of [
    "RELOCK_TASK183_UNVERIFIED_SCOPE_OR_GRANT",
    "RELOCK_TASK183_UNTRUSTED_RESULT",
  ]) {
    assert.equal(safeTask183FailureCode(new Error(code)), code);
    await assert.rejects(
      runCombinedRelockLanes(null, {
        task183Enabled: true,
        runLegacy: async () => ({ readerInstalled: true }),
        runTask183: async () => { throw new Error(code); },
      }),
      (error) => error.message === code,
    );
  }
});

test("raw PG errors and forged codes never appear in public diagnostics", () => {
  for (const error of [
    new Error("password=do-not-log db=mydb"),
    new Error("SQL ERROR SELECT FROM pg_authid"),
    { message: "RELOCK_FAKE_SUCCESS" },
    null,
  ]) {
    assert.equal(safeTask183FailureCode(error), "RELOCK_TASK183_DATABASE_OR_RUNTIME_UNAVAILABLE");
  }
});

test("dual lane failure remains denied without leaking raw errors", async () => {
  await assert.rejects(
    runCombinedRelockLanes(null, {
      task183Enabled: true,
      runLegacy: async () => { throw new Error("private legacy error"); },
      runTask183: async () => { throw new Error("private task error"); },
    }),
    (error) => error.message === "RELOCK_MULTIPLE_LANES_FAILED",
  );
});

test("successful mocked lanes retain legacy result and Task183 evidence", async () => {
  const result = await runCombinedRelockLanes(null, {
    task183Enabled: true,
    runLegacy: async () => ({ readerInstalled: true }),
    runTask183: async () => ({ roleLocked: true, sessionsRemaining: 0 }),
  });
  assert.equal(result.readerInstalled, true);
  assert.equal(result.task183Relock.roleLocked, true);
  assert.equal(result.task183RelockEnabled, true);
});

test("Task183 opt-out preserves legacy result", async () => {
  let task183Called = false;
  const result = await runCombinedRelockLanes(null, {
    task183Enabled: false,
    runLegacy: async () => ({ readerInstalled: true }),
    runTask183: async () => { task183Called = true; },
  });
  assert.equal(task183Called, false);
  assert.equal(result.task183RelockEnabled, false);
});


test("top-level diagnostics preserve exact existing guard categories", () => {
  const codes = [
    "RELOCK_CREDENTIAL_SHAPE_INVALID",
    "RELOCK_CREDENTIAL_FIELDS_INVALID",
    "RELOCK_IDENTITY_OR_TLS_PIN_INVALID",
    "RELOCK_PHASE_FUNCTIONS_NOT_INSTALLED",
    "RELOCK_READER_CATALOG_UNKNOWN",
    "RELOCK_READER_PARTIAL_INSTALL_DENIED",
    "RELOCK_SCOPED_ROLE_EXISTS_WITHOUT_CLEANUP",
    "RELOCK_TASK183_UNVERIFIED_SCOPE_OR_GRANT",
    "RELOCK_TASK183_UNTRUSTED_RESULT",
    "RELOCK_TASK183_DATABASE_OR_RUNTIME_UNAVAILABLE",
    "RELOCK_MULTIPLE_LANES_FAILED",
    "RELOCK_LEGACY_LANE_FAILED",
    "RELOCK_EXPLICIT_DEV_MODE_REQUIRED",
    "RELOCK_SYSTEMD_CREDENTIALS_REQUIRED",
    "RELOCK_NATIVE_DATABASE_IDENTITY_INVALID",
    "RELOCK_EXECUTION_MODE_INVALID",
    "RELOCK_TASK183_ONLY_EXPLICIT_OPT_IN_REQUIRED",
    ...["PHASE_A", "PHASE_B", "WRITER_A", "WRITER_B", "READER_A", "READER_B"]
      .map((label) => "RELOCK_" + label + "_RESULT_NOT_BOUNDED_INTEGER"),
  ];
  for (const code of codes) assert.equal(safeAuditorFailureCode(new Error(code)), code);
});

test("a RELOCK prefix or known-code suffix cannot expose private error details", () => {
  const marker = "DO_NOT_PUBLISH_TEST_SENTINEL";
  for (const message of [
    "RELOCK_FAKE_SUCCESS password=" + marker,
    "RELOCK_NATIVE_DATABASE_IDENTITY_INVALID: " + marker,
    "RELOCK_TASK183_UNTRUSTED_RESULT\n" + marker,
    "RELOCK_PHASE_A_RESULT_NOT_BOUNDED_INTEGER " + marker,
    "password=" + marker,
  ]) {
    const code = safeAuditorFailureCode(new Error(message));
    assert.equal(code, "RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE");
    assert.equal(JSON.stringify({ reason: code }).includes(marker), false);
  }
});

test("untrusted error objects and SQL metadata never become public diagnostics", () => {
  const pgError = Object.assign(new Error("private database detail"), {
    code: "28P01", detail: "DO_NOT_PUBLISH_TEST_SENTINEL", query: "private query",
  });
  for (const error of [
    pgError,
    { message: "RELOCK_NATIVE_DATABASE_IDENTITY_INVALID" },
    "RELOCK_TASK183_UNTRUSTED_RESULT",
    null,
    undefined,
  ]) {
    assert.equal(safeAuditorFailureCode(error), "RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE");
  }
});

test("a throwing Error message accessor still yields a bounded diagnostic", () => {
  const error = new Error();
  Object.defineProperty(error, "message", {
    get() { throw new Error("DO_NOT_PUBLISH_TEST_SENTINEL"); },
  });
  assert.equal(safeAuditorFailureCode(error), "RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE");
});


const task183OnlyEnv=Object.freeze({
  APP_ENV:"development",GPT02_RELOCK_EXECUTION_MODE:"task183_only",GPT02_TASK183_RELOCK_REUSE_ENABLED:"true",
});

test("explicit Task183-only uses only the existing pinned function and no legacy lane", async () => {
  const calls=[]; let legacyCalls=0;
  const client={query:async request=>{
    calls.push(request.text);
    if(calls.length===1) return {rows:[{authorized:true}]};
    return {rows:[{role_locked:true,sessions_terminated:1,sessions_remaining:0,
      canary_active:false,operational_active:false,private_detail:"DO_NOT_PUBLISH_TEST_SENTINEL"}]};
  }};
  const value=await runConfiguredRelockLanes(client,task183OnlyEnv,{
    runCombined:async()=>{legacyCalls++;throw new Error("LEGACY_MUST_NOT_RUN");},
  });
  assert.equal(legacyCalls,0);assert.equal(calls.length,2);
  assert.match(calls[0],/29b12f360e075433fb7590282b1a7605388f41b9b424c50ab2f7e7e85364b045/);
  assert.match(calls[1],/FROM gpt02_guard\.relock_task183_preparer\(\)/);
  assert.equal(calls.some(sql=>/relock_expired_phase|relock_reader_phase|issuance_watchdog/.test(sql)),false);
  assert.deepEqual(Object.keys(value).sort(),[
    "environment","independentSupervisor","authorizationGranted","signingPermitted","dispatchPermitted",
    "releaseDecision","reason","executionMode","legacyRelockAttempted","task183RelockEnabled","task183Relock",
    "connectedSessionTerminationProven",
  ].sort());
  assert.equal(value.executionMode,"task183_only");assert.equal(value.legacyRelockAttempted,false);
  assert.equal(value.task183Relock.roleLocked,true);assert.equal(value.task183Relock.sessionsTerminated,1);
  assert.equal(value.connectedSessionTerminationProven,false);assert.equal(value.releaseDecision,"NO_GO");
  for(const name of ["authorizationGranted","signingPermitted","dispatchPermitted"]) assert.equal(value[name],false);
  assert.equal(value.task183Relock.preparationAttempted,false);
  assert.equal(JSON.stringify(value).includes("DO_NOT_PUBLISH_TEST_SENTINEL"),false);
});

test("Task183-only missing or invalid opt-in fails before either lane can run", async () => {
  let calls=0;
  const stubs={runCombined:async()=>{calls++;},runTask183:async()=>{calls++;}};
  for(const flag of [undefined,"false","TRUE","1","true "]) {
    const env={...task183OnlyEnv,GPT02_TASK183_RELOCK_REUSE_ENABLED:flag};
    await assert.rejects(runConfiguredRelockLanes(null,env,stubs),
      error=>error.message==="RELOCK_TASK183_ONLY_EXPLICIT_OPT_IN_REQUIRED");
  }
  assert.equal(calls,0);
});

test("invalid mode and non-DEV context cannot fall back to combined execution", async () => {
  let calls=0;
  const stubs={runCombined:async()=>{calls++;},runTask183:async()=>{calls++;}};
  for(const mode of ["","TASK183_ONLY","task183-only","legacy",false]) {
    await assert.rejects(runConfiguredRelockLanes(null,{...task183OnlyEnv,GPT02_RELOCK_EXECUTION_MODE:mode},stubs),
      error=>error.message==="RELOCK_EXECUTION_MODE_INVALID");
  }
  await assert.rejects(runConfiguredRelockLanes(null,{...task183OnlyEnv,APP_ENV:"production"},stubs),
    error=>error.message==="RELOCK_EXPLICIT_DEV_MODE_REQUIRED");
  assert.equal(calls,0);
});

test("Task183-only rejects failed catalog pin/grant preflight without calling relock", async () => {
  const calls=[];
  const client={query:async request=>{calls.push(request.text);return {rows:[{authorized:false}]};}};
  await assert.rejects(runConfiguredRelockLanes(client,task183OnlyEnv,{
    runCombined:async()=>{throw new Error("LEGACY_MUST_NOT_RUN");},
  }),error=>error.message==="RELOCK_TASK183_UNVERIFIED_SCOPE_OR_GRANT");
  assert.equal(calls.length,1);assert.match(calls[0],/SELECT EXISTS/);
  assert.equal(calls.some(sql=>/FROM gpt02_guard\.relock_task183_preparer\(\)/.test(sql)),false);
});

test("Task183-only rejects invalid function result without fabricating legacy evidence", async () => {
  let calls=0;
  const client={query:async()=>++calls===1?{rows:[{authorized:true}]}:
    {rows:[{role_locked:true,sessions_terminated:0,sessions_remaining:1,canary_active:false,operational_active:false}]}};
  await assert.rejects(runConfiguredRelockLanes(client,task183OnlyEnv),
    error=>error.message==="RELOCK_TASK183_UNTRUSTED_RESULT");
  assert.equal(calls,2);
});

test("Task183-only bounds raw failures and throwing message accessors", async () => {
  const accessor=new Error();Object.defineProperty(accessor,"message",{get(){throw new Error("DO_NOT_PUBLISH_TEST_SENTINEL");}});
  for(const failure of [new Error("RELOCK_FAKE password=DO_NOT_PUBLISH_TEST_SENTINEL"),accessor]) {
    await assert.rejects(runConfiguredRelockLanes(null,task183OnlyEnv,{
      runTask183:async()=>{throw failure;},runCombined:async()=>{throw new Error("LEGACY_MUST_NOT_RUN");},
    }),error=>error.message==="RELOCK_TASK183_DATABASE_OR_RUNTIME_UNAVAILABLE");
  }
});

test("default and explicit combined preserve legacy counts and Task183 opt-in", async () => {
  for(const mode of [undefined,"combined"]) {
    const seen=[];
    const env={APP_ENV:"development",GPT02_RELOCK_EXECUTION_MODE:mode,GPT02_TASK183_RELOCK_REUSE_ENABLED:"true"};
    const value=await runConfiguredRelockLanes(null,env,{
      runCombined:async(_client,options)=>{
        seen.push(options);
        return {readerInstalled:true,writerCounts:{phaseAWindowCount:2,phaseBCleanedWindowCount:1},
          readerCounts:{phaseAWindowCount:4,phaseBCleanedWindowCount:3},task183Relock:{roleLocked:true},task183RelockEnabled:true};
      },
      runTask183:async()=>{throw new Error("ONLY_MODE_MUST_NOT_RUN");},
    });
    assert.deepEqual(seen,[{task183Enabled:true}]);
    assert.equal(value.phaseAWindowCount,2);assert.equal(value.phaseBCleanedWindowCount,1);
    assert.equal(value.readerPhaseAWindowCount,4);assert.equal(value.readerPhaseBCleanedWindowCount,3);
    assert.equal(value.task183RelockEnabled,true);assert.equal(value.readerLaneInstalled,true);
    assert.equal(value.reason,"RELOCK_CLEANUP_ONLY");assert.equal(value.connectedSessionTerminationProven,false);
    assert.equal(Object.hasOwn(value,"executionMode"),false);assert.equal(Object.hasOwn(value,"legacyRelockAttempted"),false);
  }
  assert.deepEqual(resolveRelockExecutionMode({APP_ENV:"development"}),{mode:"combined",task183Enabled:false});
});

test("main checks invalid scope selection before custody access or native connection", async () => {
  const names=["APP_ENV","GPT02_RELOCK_EXECUTION_MODE","GPT02_TASK183_RELOCK_REUSE_ENABLED","CREDENTIALS_DIRECTORY"];
  const saved=Object.fromEntries(names.map(name=>[name,process.env[name]]));
  const originalError=console.error,output=[];
  try {
    console.error=value=>output.push(JSON.parse(value));
    process.env.APP_ENV="development";delete process.env.CREDENTIALS_DIRECTORY;
    process.env.GPT02_RELOCK_EXECUTION_MODE="invalid";
    assert.equal(await main(),3);assert.equal(output.at(-1).reason,"RELOCK_EXECUTION_MODE_INVALID");
    process.env.GPT02_RELOCK_EXECUTION_MODE="task183_only";delete process.env.GPT02_TASK183_RELOCK_REUSE_ENABLED;
    assert.equal(await main(),3);assert.equal(output.at(-1).reason,"RELOCK_TASK183_ONLY_EXPLICIT_OPT_IN_REQUIRED");
    assert.equal(output.every(row=>row.releaseDecision==="NO_GO"&&row.authorizationGranted===false&&row.signingPermitted===false&&row.dispatchPermitted===false),true);
  } finally {
    console.error=originalError;
    for(const name of names) if(saved[name]===undefined) delete process.env[name];else process.env[name]=saved[name];
  }
});
