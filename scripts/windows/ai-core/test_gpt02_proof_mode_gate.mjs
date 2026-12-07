import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gpt02DevProofMode, gpt02PassiveProofGate } from "./gpt02-dev-proof-mode.mjs";

// Isolated pure DEV gate test. No browser, files written, network, or worker claims.
assert.equal(gpt02DevProofMode({}), "cache");
assert.equal(gpt02DevProofMode({ AI_CORE_GPT02_DEV_PROOF_MODE: "" }), "cache");
assert.equal(gpt02DevProofMode({ AI_CORE_GPT02_DEV_PROOF_MODE: "cache" }), "cache");
assert.equal(gpt02DevProofMode({ AI_CORE_GPT02_DEV_PROOF_MODE: "passive" }), "passive");
for (const bad of ["PASSIVE", "auto", "disabled", "passive ", "1"]) {
  assert.equal(gpt02DevProofMode({ AI_CORE_GPT02_DEV_PROOF_MODE: bad }), null);
}
let calls = 0;
const noCall = () => { calls++; throw Error("MUST_NOT_RUN"); };
assert.deepEqual(gpt02PassiveProofGate(false, noCall),
  { allowed: false, reason: "PASSIVE_SUBMIT_ARCHITECTURE_UNVERIFIED" });
assert.equal(calls, 0, "wrong architecture must fail before rate evaluation");
assert.deepEqual(gpt02PassiveProofGate(true, null),
  { allowed: false, reason: "PASSIVE_SUBMIT_RATE_CHECK_UNAVAILABLE" });
assert.deepEqual(gpt02PassiveProofGate(true, noCall),
  { allowed: false, reason: "PASSIVE_SUBMIT_RATE_CHECK_UNAVAILABLE" });
assert.deepEqual(gpt02PassiveProofGate(true, () => ({ allowed: true,
  reason: "PASSIVE_SUBMIT_RATE_GATE_CLEAR" })),
  { allowed: true, reason: "PASSIVE_SUBMIT_CAPTURE_GATE_CLEAR" });
for (const rate of [
  { allowed: false, reason: "PASSIVE_PROVIDER_RETRY_AFTER_ACTIVE" },
  { allowed: false, reason: "PASSIVE_429_REPEAT_REMEDIATION_REQUIRED" },
  { allowed: false, reason: "PASSIVE_RATE_LOG_UNVERIFIED" },
  { allowed: true, reason: "UNKNOWN_REASON" }, null
]) assert.equal(gpt02PassiveProofGate(true, () => rate).allowed, false);

// Source binding: both preclaim and resume use the same gate, and only DEV
// proof-mode selection controls mutually exclusive transport child flags.
const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, "dell-wake-executor-once.mjs"), "utf8");
assert.match(source, /nativeCapturePreclaimGate\([\s\S]+?gpt02PassiveProofGate\(passiveCaptureArchitectureVerified\(root\)/);
assert.match(source, /operationalResumeGate\([\s\S]+?mode === "passive"\) \{[\s\S]+?nativeCapturePreclaimGate\(root, id\)/);
assert.match(source, /AI_CORE_GPT02_PASSIVE_SUBMIT_CAPTURE_DEV: passiveProof \? "1" : "0"/);
assert.match(source, /AI_CORE_GPT02_LOCAL_CACHE_READBACK_DEV: passiveProof \? "0" : "1"/);
// Preserve the five-line DELL runtime hotfix: same verified owner may bind
// distinct conversations, but a conversation cannot be rebound to another alias.
assert.match(source, /previous !== entry\.ownerChannel/);
assert.match(source, /byAlias\.set\(entry\.accountAlias, entry\.ownerChannel\)/);
assert.match(source, /targetAlias !== undefined\) \{/);
assert.doesNotMatch(source, /previous !== identity/);
console.log("GPT02_DEV_PROOF_MODE_NEGATIVE_AND_POSITIVE_CASES_PASS_NO_DISPATCH");
