import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Regression: the source-only GPT02 proof must reach the REAL command writer.
 * This is static wiring assurance; real PostgreSQL locking is tested
 * separately against a disposable concurrent two-session PG17 cluster.
 */
describe("GPT02 atomic bridge and browser-wake wiring", () => {
  it("requires signed atomic admission inside the existing bridge transaction BEFORE command INSERT", () => {
    const bridge = readFileSync(new URL("../localCodingControlBridgeService.ts", import.meta.url), "utf8");
    const start = bridge.indexOf("const command = await db.transaction(async (tx) => {");
    const guard = bridge.indexOf("await assertGpt02PartialAtomicQueueAdmission(tx, input.gpt02AtomicProof);");
    const insert = bridge.indexOf(".insert(aiCodingBridgeCommandsTable)", start);
    expect(start).toBeGreaterThan(0);
    const ownerScope = bridge.indexOf("await tx.execute(sql`SELECT set_config('app.ai_core_mcp_channel'", start);
    expect(ownerScope).toBeGreaterThan(start);
    expect(ownerScope).toBeLessThan(guard);
    expect(bridge).toContain("mcpChannel !== input.gpt02AtomicProof.pairing.ownerChannel");
    expect(guard).toBeGreaterThan(start);
    expect(insert).toBeGreaterThan(guard);
    expect(bridge).toContain("if (existing && !input.gpt02AtomicProof && !prepare)");
    expect(bridge).toContain(".insert(aiCodingBridgeResponsesTable)");
    expect(bridge).toContain('stage = "GPT02_PARTIAL_ATOMIC_ADMISSION_FAILED"');
  });

  it("never places source-only proof in generic metadata as an authorization and disables prequeue orphan job", () => {
    const wake = readFileSync(new URL("../devChatGptWakeService.ts", import.meta.url), "utf8");
    const dispatch = readFileSync(new URL("../externalAgentDispatchService.ts", import.meta.url), "utf8");
    const route = readFileSync(new URL("../../routes/gpt02-continue-partial-job.ts", import.meta.url), "utf8");
    expect(route).toContain("signedGpt02Partial:");
    expect(route).toContain("readTrustedCheckpoint");
    expect(wake).toContain("const shouldCreateStandaloneExecutionJob = !atomicPartial");
    expect(wake).toContain("gpt02AtomicProof:atomicPartial");
    expect(dispatch).toContain("gpt02AtomicProof:input.gpt02AtomicProof");
    expect(dispatch).toContain('input.metadata?.["capability"] !== "chatgpt:wake"');
  });

  it("refuses to authorize a wake without the DEV-only flag and two writer-conflicting locks", () => {
    const reader = readFileSync(new URL("../gpt02PersistedPartialCheckpoint.ts", import.meta.url), "utf8");
    expect(reader).toContain('process.env["AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED"] === "true"');
    expect(reader).toContain("LOCK TABLE ai_platform.ai_coding_bridge_commands,");
    expect(reader).toContain("ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT");
    expect(reader).toContain("SET LOCAL lock_timeout = '1000ms'");
    expect(reader).toContain("verifyCurrentGpt02Partial(executor, proof.intent, proof.pairing)");
  });
});


describe("GPT02 PARTIAL issuer is only the existing attested SOP callback", () => {
  it("produces the canonical PARTIAL row only after worker attestation and signing in one transaction", () => {
    const bridge = readFileSync(new URL("../localCodingControlBridgeService.ts", import.meta.url),"utf8");
    const callback = bridge.indexOf("export async function completeCodingBridgeCommand(");
    const attested = bridge.indexOf("verifiedCheckpointWake = true;",callback);
    const partial = bridge.indexOf("const partialClaimed = sopCheckpointIntent",callback);
    const gate = bridge.indexOf("!gpt02PartialFeatureAllowed() || !verifiedCheckpointWake",partial);
    const build = bridge.indexOf("buildGpt02PartialFromVerifiedSop(sopCheckpointIntent",gate);
    const issue = bridge.indexOf("issueVerifiedDevSopCheckpoint({",build);
    const insert = bridge.indexOf('kind: "CHECKPOINT"',issue);
    expect(callback).toBeGreaterThan(0);
    expect(attested).toBeGreaterThan(callback);
    expect(partial).toBeGreaterThan(attested);
    expect(gate).toBeGreaterThan(partial);
    expect(build).toBeGreaterThan(gate);
    expect(issue).toBeGreaterThan(build);
    expect(insert).toBeGreaterThan(issue);
    expect(bridge).toContain("checkpointJson: partialCheckpoint ?? {");
    expect(bridge).toContain('input.clientId !== DEV_WAKE_DELL_WORKER');
    expect(bridge).toContain('throw new Error("GPT02_PARTIAL_SOP_INTENT_INVALID")');
    expect(bridge).toContain('input.status === "FAILED" ? parseDevSopCheckpointIntent(input.message) : null');
  });
});

describe("GPT02 staged DeepSeek candidate",()=>{
  it("uses the existing writer and ACK transaction, excludes generic claim and suppresses fanout",()=>{
    const bridge=readFileSync(new URL("../localCodingControlBridgeService.ts",import.meta.url),"utf8");
    const tx=bridge.indexOf("const command = await db.transaction(async (tx) => {");
    const guard=bridge.indexOf("await assertGpt02ReviewPrepareAdmission(tx,prepare)",tx);
    const insert=bridge.indexOf(".insert(aiCodingBridgeCommandsTable)",tx);
    const ack=bridge.indexOf(".insert(aiCodingBridgeResponsesTable)",insert);
    const early=bridge.indexOf("if(prepare)return {command,created:true}",ack);
    expect(tx).toBeGreaterThan(0);expect(guard).toBeGreaterThan(tx);expect(insert).toBeGreaterThan(guard);
    expect(ack).toBeGreaterThan(insert);expect(early).toBeGreaterThan(ack);
    expect(bridge.indexOf("publishSafe({",early)).toBeGreaterThan(early);
    expect(bridge).toContain("NOT (metadata_json ? 'gpt02PartialReview')");
    expect(bridge).toContain("GPT02_REVIEW_GENERIC_REPLAY_DENIED");
    expect(bridge).toContain("GPT02_REVIEW_PREPARE_COLLISION");
  });
});
