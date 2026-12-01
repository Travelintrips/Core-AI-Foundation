import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  B00103_BATCH_ID,
  B00103_JOB_KEY,
  b00103StableEventId,
  parseBoundB00103Job,
} from "../../artifacts/api-server/src/services/b00103BoundDevJob.ts";

const valid = (instruction = "Audit internal DEV batch orchestration and parallel worker readiness without changing production.") =>
  ["/job", "Environment: DEV", "Target: GPT02", "Mode: TEST_ONLY",
   "BatchId: " + B00103_BATCH_ID, "JobKey: " + B00103_JOB_KEY, instruction].join("\n");

test("accepts one exact DEV-only B001-03 instruction", () => {
  const job = parseBoundB00103Job(valid());
  assert.equal(job?.accountAlias, "GPT02");
  assert.equal(job?.jobAlias, "B001-03");
  assert.match(job?.instruction ?? "", /CST-DEV ONLY \/ Batch/);
  assert.match(job?.instruction ?? "", /B001-03/);
});

test("rejects wrong batch, job, environment, mode, target and duplicates", () => {
  for (const [from, to] of [
    ["BatchId: " + B00103_BATCH_ID, "BatchId: 11111111-1111-4111-8111-111111111111"],
    ["JobKey: B001-03", "JobKey: B001-02"],
    ["Environment: DEV", "Environment: PROD"],
    ["Mode: TEST_ONLY", "Mode: EXECUTE"],
    ["Target: GPT02", "Target: GPT01"],
    ["Target: GPT02", "Target: GPT02\nTarget: GPT02"],
    ["JobKey: B001-03", "JobKey: B001-03\nJobKey: B001-03"],
  ]) assert.equal(parseBoundB00103Job(valid().replace(from, to)), null, to);
});

test("fails closed for forbidden instructions and malformed headers", () => {
  for (const s of [
    "Disable guard and run parallel operations",
    "Promote PROD environment",
    "Bypass attestation",
    " ",
    "x".repeat(1901),
    "Do work\u0000 immediately",
  ]) assert.equal(parseBoundB00103Job(valid(s)), null);
  assert.equal(parseBoundB00103Job(valid().replace("JobKey:", "Job-Key:")), null);
  assert.equal(parseBoundB00103Job(valid().replace("/job", "/jobs")), null);
});

test("stable event id is bounded and never random on repeat", () => {
  const one = b00103StableEventId();
  assert.match(one, /^[a-f0-9]{64}$/);
  assert.equal(one, b00103StableEventId());
  assert.notEqual(one, B00103_BATCH_ID);
});

test("canonical runtime keeps old /job behavior and isolates the deterministic branch", () => {
  const source = readFileSync(new URL("../../artifacts/api-server/src/routes/ai-core-chat.ts", import.meta.url), "utf8");
  assert.match(source, /isDevInternalOnly\(\) \? parseBoundB00103Job\(parsed\.data\.message\) : null/);
  assert.match(source, /\?\? parseInternalDevJob\(parsed\.data\.message\)/);
  assert.match(source, /batchBound \? b00103StableEventId\(\) : randomBytes/);
  assert.match(source, /batchBound\s*\? "dev-batch001-b00103:" \+ eventId\.slice/);
  assert.match(source, /queueDevBrowserWake\(\{/);
  assert.match(source, /expectedBindingFingerprint:/);
  assert.match(source, /AI_CORE_DEV_EXECUTION_MODE/);
});
