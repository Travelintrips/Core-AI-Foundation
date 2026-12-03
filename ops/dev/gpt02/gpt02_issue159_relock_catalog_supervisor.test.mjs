import assert from "node:assert/strict";
import test from "node:test";
import {
  safeTask183FailureCode,
  safeAuditorFailureCode,
  runCombinedRelockLanes,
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
