/**
 * GPT02 DEV: require one fresh, independently signed persisted PARTIAL
 * checkpoint before a ChatGPT continuation. Read-only, no model calls/writes.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@workspace/db";
import { verifyDevSopCheckpointReceipt } from "./devSopCheckpointIssuer.js";
import { configuredDeepSeekOneShotWorkerId, verifyPersistedGpt02DeepSeekReview } from "./deepSeekReviewAttestation.js";

import { gpt02ReviewTaskId, gpt02ReviewTaskUuid, buildGpt02DeepSeekReviewCommand, buildGpt02DeepSeekReviewBatchPartCommand, buildGpt02DeepSeekReviewBatchPlan, verifyGpt02DeepSeekReviewBatch, reconstructGpt02DeepSeekBatchClaim, reconstructCompletedGpt02DeepSeekBatch, type Gpt02ReviewEvidence } from "./gpt02DeepSeekReviewCommand.js";

export type Gpt02PartialIntent = {
  jobId: string; checkpointRevision: number;
  reportSummary: string; nextStep: string; sourceSha?: string; reviewEvidenceSha256?: string; reviewTaskId?: string;
};
export type VerifiedGpt02Pairing = {
  ownerChannel: string; targetConversationId: string;
  workerId: string; bindingFingerprint: string;
};

/** Internal-only queue admission, never sourced from client-supplied metadata. */
export type Gpt02AtomicWakeProof = {
  intent: Gpt02PartialIntent;
  pairing: VerifiedGpt02Pairing;
  /** Server-derived identity only; never accepted as client authorization. */
  review?: Parameters<typeof verifyPersistedGpt02DeepSeekReview>[0]["expected"];
};

/** QueryExecutor is shared by normal reads and the existing bridge transaction. */
type CheckpointQueryExecutor = {
  execute: (query: SQL) => Promise<{ rows?: unknown[] }>;
};
export type PersistedGpt02PartialRow = {
  command_id: unknown; response_kind: unknown;
  command_source: unknown; command_type: unknown; command_status: unknown;
  created_at: unknown; checkpoint_json: unknown;
  response_metadata: unknown; command_metadata: unknown;
};

const purpose = "CST_DEV_GPT02_PARTIAL_CHECKPOINT_V1";

/** Preserve the previous job+revision idempotency identity exactly. */
export function gpt02PartialWakeEventId(intent: Gpt02PartialIntent): string {
  return createHash("sha256").update([
    "CST-DEV/gpt02/partial-continuation/v1",
    intent.jobId, String(intent.checkpointRevision),
  ].join("|")).digest("hex");
}
const maxAgeMs = 15 * 60 * 1000;
const futureSkewMs = 30 * 1000;
const digest = /^[0-9a-f]{64}$/;
const sourceShaPattern = /^[a-f0-9]{40}$/;
const partialJobId = /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/;
const sopStepId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const noControl = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);
const record = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);

export function gpt02PartialDigest(
  request: Gpt02PartialIntent, pairing: VerifiedGpt02Pairing, nextStepId: string,
): string {
  // Bind ALL fields and exact browser pairing inside the signed checkpointId.
  const fields: unknown[] = [
    purpose, request.jobId, request.checkpointRevision,
    request.reportSummary, request.nextStep, nextStepId,
    pairing.ownerChannel, pairing.targetConversationId,
    pairing.workerId, pairing.bindingFingerprint,
  ];
  if(request.sourceSha!==undefined) fields.push("sourceSha",request.sourceSha);
  if(request.reviewEvidenceSha256!==undefined) fields.push("reviewEvidenceSha256",request.reviewEvidenceSha256);
  if(request.reviewTaskId!==undefined) fields.push("reviewTaskId",request.reviewTaskId);
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/** Accept a PARTIAL only as an extension of the existing, attested SOP PAUSED
 * callback. Never construct a checkpoint from a client's HTTP request alone.
 * The issuer signs checkpointId after verifying browser worker attestation.
 */
export function buildGpt02PartialFromVerifiedSop(
  sopIntent: Record<string, unknown>,
  pairing: VerifiedGpt02Pairing,
): Record<string, unknown> | null {
  if (sopIntent["kind"] !== "SOP_CHECKPOINT" ||
      sopIntent["status"] !== "PAUSED" ||
      sopIntent["action"] !== "CONTINUE_PARTIAL_JOB" ||
      sopIntent["environment"] !== "CST_DEV" ||
      sopIntent["reportStatus"] !== "PARTIAL" ||
      sopIntent["sopVersion"] !== "GPT02-PARTIAL-V1" ||
      typeof sopIntent["jobId"] !== "string" ||
      !partialJobId.test(sopIntent["jobId"]) ||
      typeof sopIntent["checkpointRevision"] !== "number" ||
      !Number.isSafeInteger(sopIntent["checkpointRevision"]) ||
      sopIntent["checkpointRevision"] < 1 ||
      sopIntent["checkpointRevision"] > 1000000 ||
      typeof sopIntent["reportSummary"] !== "string" ||
      sopIntent["reportSummary"].length < 10 ||
      sopIntent["reportSummary"].length > 650 ||
      sopIntent["reportSummary"] !== sopIntent["reportSummary"].trim() ||
      !noControl(sopIntent["reportSummary"]) ||
      typeof sopIntent["nextStep"] !== "string" ||
      sopIntent["nextStep"].length < 8 ||
      sopIntent["nextStep"].length > 450 ||
      sopIntent["nextStep"] !== sopIntent["nextStep"].trim() ||
      !noControl(sopIntent["nextStep"]) ||
      (sopIntent["sourceSha"] !== undefined && (typeof sopIntent["sourceSha"] !== "string" || !sourceShaPattern.test(sopIntent["sourceSha"]))) ||
      (sopIntent["reviewEvidenceSha256"] !== undefined && (typeof sopIntent["reviewEvidenceSha256"] !== "string" || !digest.test(sopIntent["reviewEvidenceSha256"]) || typeof sopIntent["sourceSha"] !== "string")) ||
      (sopIntent["reviewTaskId"] !== undefined && (typeof sopIntent["reviewTaskId"] !== "string" || !gpt02ReviewTaskUuid.test(sopIntent["reviewTaskId"]) || typeof sopIntent["reviewEvidenceSha256"] !== "string")) ||
      typeof sopIntent["nextStepId"] !== "string" ||
      !sopStepId.test(sopIntent["nextStepId"]) ||
      typeof sopIntent["checkpointId"] !== "string" ||
      !digest.test(sopIntent["checkpointId"])) return null;
  const request: Gpt02PartialIntent = {
    jobId:sopIntent["jobId"],
    checkpointRevision:sopIntent["checkpointRevision"],
    reportSummary:sopIntent["reportSummary"],
    nextStep:sopIntent["nextStep"],
    ...(typeof sopIntent["sourceSha"] === "string" ? {sourceSha:sopIntent["sourceSha"]} : {}),
    ...(typeof sopIntent["reviewEvidenceSha256"] === "string" ? {reviewEvidenceSha256:sopIntent["reviewEvidenceSha256"]} : {}),
    ...(typeof sopIntent["reviewTaskId"] === "string" ? {reviewTaskId:sopIntent["reviewTaskId"]} : {}),
  };
  if (sopIntent["checkpointId"] !== gpt02PartialDigest(
    request, pairing, sopIntent["nextStepId"],
  )) return null;
  return {
    kind:"GPT02_PARTIAL_CHECKPOINT_V1", action:"CONTINUE_PARTIAL_JOB",
    environment:"CST_DEV", reportStatus:"PARTIAL", ...request,
    checkpointId:sopIntent["checkpointId"],
    sopVersion:sopIntent["sopVersion"],nextStepId:sopIntent["nextStepId"],
  };
}

export function verifyPersistedGpt02PartialCheckpoint(
  request: Gpt02PartialIntent,
  pairing: VerifiedGpt02Pairing,
  row: PersistedGpt02PartialRow | undefined,
  options: { nowMs: number; issuerPrivateKeyDerBase64?: string },
): boolean {
  if (!row || !record(row.checkpoint_json) ||
      !record(row.response_metadata) || !record(row.command_metadata) ||
      !Number.isSafeInteger(options.nowMs)) return false;
  const cp = row.checkpoint_json, meta = row.response_metadata;
  const command = row.command_metadata;
  if (row.response_kind !== "CHECKPOINT" ||
      row.command_source !== "ai-core" ||
      row.command_type !== "EXTERNAL_AGENT_WORK" ||
      // SOP PAUSED is persisted on a terminal FAILED worker callback, and
      // only that authenticated worker can produce the signed PARTIAL record.
      row.command_status !== "FAILED" ||
      command["completedBy"] !== pairing.workerId ||
      command["statusCode"] !== "FAILED" ||
      command["devOnly"] !== true || command["capability"] !== "chatgpt:wake" ||
      command["assignedClientId"] !== pairing.workerId ||
      command["conversationId"] !== pairing.ownerChannel ||
      command["targetConversationId"] !== pairing.targetConversationId ||
      !record(command["wakeBinding"]) ||
      command["wakeBinding"]["bindingFingerprint"] !== pairing.bindingFingerprint)
    return false;

  const createdMs = row.created_at instanceof Date
    ? row.created_at.getTime() : Date.parse(String(row.created_at ?? ""));
  if (!Number.isFinite(createdMs) ||
      createdMs > options.nowMs + futureSkewMs ||
      options.nowMs - createdMs > maxAgeMs) return false;

  if (cp["kind"] !== "GPT02_PARTIAL_CHECKPOINT_V1" ||
      cp["action"] !== "CONTINUE_PARTIAL_JOB" ||
      cp["environment"] !== "CST_DEV" ||
      cp["reportStatus"] !== "PARTIAL" ||
      cp["jobId"] !== request.jobId ||
      cp["checkpointRevision"] !== request.checkpointRevision ||
      cp["reportSummary"] !== request.reportSummary ||
      cp["nextStep"] !== request.nextStep ||
      cp["sourceSha"] !== request.sourceSha ||
      cp["reviewEvidenceSha256"] !== request.reviewEvidenceSha256 ||
      cp["reviewTaskId"] !== request.reviewTaskId ||
      (request.reviewTaskId !== undefined && (!request.reviewEvidenceSha256 || !gpt02ReviewTaskUuid.test(request.reviewTaskId))) ||
      (request.reviewEvidenceSha256 !== undefined && (!request.sourceSha || !digest.test(request.reviewEvidenceSha256))) ||
      (request.sourceSha !== undefined && !sourceShaPattern.test(request.sourceSha)) ||
      typeof cp["nextStepId"] !== "string" ||
      typeof cp["checkpointId"] !== "string" ||
      !digest.test(cp["checkpointId"])) return false;
  const expected = gpt02PartialDigest(request,pairing,cp["nextStepId"]);
  if (cp["checkpointId"] !== expected) return false;
  const receipt = meta["checkpointReceipt"];
  if (!record(receipt) || receipt["checkpointId"] !== expected ||
      receipt["commandId"] !== row.command_id ||
      !options.issuerPrivateKeyDerBase64) return false;
  const issuedMs = Date.parse(String(receipt["issuedAt"] ?? ""));
  if (!Number.isFinite(issuedMs) ||
      Math.abs(issuedMs-createdMs) > 5*60*1000 ||
      issuedMs > options.nowMs + futureSkewMs ||
      options.nowMs-issuedMs > maxAgeMs) return false;

  // Never trust a standalone verified=true flag without the issuer signature.
  return verifyDevSopCheckpointReceipt({
    receipt, responseMetadata:meta, checkpoint:cp,
    commandId:String(row.command_id),
    issuerPrivateKeyDerBase64:options.issuerPrivateKeyDerBase64,
  });
}

/** Select only the newest revision for this exact pairing. The SQL orders
 * by numeric revision DESC, created_at DESC and id DESC. Never accept an older
 * revision simply because a caller provided its exact revision number.
 * A same-revision second row is ambiguous even if its digest is valid.
 */
export function latestGpt02PartialCandidate(
  request: Gpt02PartialIntent,
  rows: readonly PersistedGpt02PartialRow[],
): PersistedGpt02PartialRow | undefined {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 2) return undefined;
  const latest = rows[0];
  if (!latest || !record(latest.checkpoint_json) ||
      latest.checkpoint_json["checkpointRevision"] !== request.checkpointRevision) return undefined;
  if (rows.length === 2) {
    const earlier = rows[1];
    if (!earlier || !record(earlier.checkpoint_json) ||
        !Number.isSafeInteger(earlier.checkpoint_json["checkpointRevision"]) ||
        Number(earlier.checkpoint_json["checkpointRevision"]) >= request.checkpointRevision)
      return undefined;
  }
  return latest;
}

export function gpt02PartialFeatureAllowed(): boolean {
  return process.env["APP_ENV"] === "development" &&
    process.env["NODE_ENV"] !== "production" &&
    process.env["AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED"] === "true" &&
    Boolean(process.env["AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64"]);
}

/** The same source query is used for preflight and the locked command insert.
 * Never use a preflight boolean by itself to authorize command dispatch.
 */
async function verifyCurrentGpt02Partial(
  executor: CheckpointQueryExecutor,
  request: Gpt02PartialIntent,
  pairing: VerifiedGpt02Pairing,
): Promise<boolean> {
    const result=await executor.execute(sql`
      SELECT r.command_id::text AS command_id, r.kind AS response_kind,
        r.created_at, r.checkpoint_json,
        r.metadata_json AS response_metadata,
        c.source AS command_source, c.command_type,
        c.status AS command_status, c.metadata_json AS command_metadata
      FROM ai_platform.ai_coding_bridge_responses r
      JOIN ai_platform.ai_coding_bridge_commands c ON c.id = r.command_id
      WHERE r.kind = 'CHECKPOINT'
        AND c.source = 'ai-core'
        AND c.command_type = 'EXTERNAL_AGENT_WORK'
        AND r.checkpoint_json->>'kind' = 'GPT02_PARTIAL_CHECKPOINT_V1'
        AND r.checkpoint_json->>'jobId' = ${request.jobId}
        AND c.metadata_json->>'conversationId' = ${pairing.ownerChannel}
        AND c.metadata_json->>'targetConversationId' = ${pairing.targetConversationId}
        AND c.metadata_json->>'assignedClientId' = ${pairing.workerId}
        AND c.metadata_json #>> '{wakeBinding,bindingFingerprint}' = ${pairing.bindingFingerprint}
      -- Do not filter historical higher revisions by age: they must still
      -- supersede a later replay of an older signed revision. Freshness is
      -- checked *after* choosing the latest candidate, and fails closed.
      ORDER BY CASE
        WHEN r.checkpoint_json->>'checkpointRevision' ~ '^[1-9][0-9]{0,6}$'
        THEN (r.checkpoint_json->>'checkpointRevision')::integer
        ELSE 0 END DESC,
        r.created_at DESC, r.id DESC LIMIT 2
    `);
    const candidate = latestGpt02PartialCandidate(
      request, result.rows as PersistedGpt02PartialRow[] ?? [],
    );
    if (!candidate) return false;
    return verifyPersistedGpt02PartialCheckpoint(request,pairing,
      candidate,{
        nowMs:Date.now(),
        issuerPrivateKeyDerBase64:
          process.env["AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64"],
      });
}

/** Read-only early preflight; not an authorization to enqueue on its own. */
export async function readVerifiedGpt02PartialFromDb(
  request:Gpt02PartialIntent, pairing:VerifiedGpt02Pairing,
):Promise<boolean> {
  if (!gpt02PartialFeatureAllowed()) return false;
  try {
    return await verifyCurrentGpt02Partial(db, request, pairing);
  } catch { return false; }
}



/** Recheck the latest signed review response using the same locked
 * transaction as the signed PARTIAL checkpoint. */
async function verifyCurrentGpt02DeepSeekReview(executor: CheckpointQueryExecutor, proof: Gpt02AtomicWakeProof): Promise<boolean> {
  const expected=proof.review;
  const sourceSha=proof.intent.sourceSha;
  if(!expected || !sourceSha || !sourceShaPattern.test(sourceSha) || expected.sourceSha!==sourceSha ||
     expected.workerId!==configuredDeepSeekOneShotWorkerId() ||
     !proof.intent.reviewEvidenceSha256 || !digest.test(proof.intent.reviewEvidenceSha256) ||
     !proof.intent.reviewTaskId || !gpt02ReviewTaskUuid.test(proof.intent.reviewTaskId) ||
     expected.taskId!==gpt02ReviewTaskId(proof.intent) ||
     expected.externalCommandId!=="deepseek-review:"+expected.taskId+":1") return false;
  const result=await executor.execute(sql`
    SELECT c.id::text AS command_id,c.task_id::text AS command_task_id,c.external_command_id,
      c.source AS command_source,c.command_type,c.status AS command_status,c.metadata_json AS command_metadata,
      r.id::text AS response_id,r.command_id::text AS response_command_id,r.task_id::text AS response_task_id,
      r.kind AS response_kind,r.message AS response_message,r.checkpoint_json AS response_checkpoint,
      r.metadata_json AS response_metadata
    FROM ai_platform.ai_coding_bridge_commands c
    JOIN LATERAL (
      SELECT * FROM ai_platform.ai_coding_bridge_responses
      WHERE command_id=c.id ORDER BY created_at DESC,id DESC LIMIT 1
    ) r ON true
    WHERE c.id=${expected.commandId}::uuid
  `);
  if(result.rows?.length!==1 || !record(result.rows[0]))return false;
  const row=result.rows[0];
  const metadata=row["command_metadata"];
  if(!record(metadata) || metadata["correlationId"]!=="gpt02-partial:"+gpt02PartialWakeEventId(proof.intent) ||
     metadata["reviewEvidenceSha256"]!==proof.intent.reviewEvidenceSha256 ||
     !record(metadata["gpt02PartialReview"]))return false;
  const context=metadata["gpt02PartialReview"];
  const intent=context["intent"],pairing=context["pairing"];
  if(!record(intent)||!record(pairing)||
     intent["jobId"]!==proof.intent.jobId||intent["checkpointRevision"]!==proof.intent.checkpointRevision||
     intent["reportSummary"]!==proof.intent.reportSummary||intent["nextStep"]!==proof.intent.nextStep||
     intent["sourceSha"]!==sourceSha||intent["reviewEvidenceSha256"]!==proof.intent.reviewEvidenceSha256||intent["reviewTaskId"]!==proof.intent.reviewTaskId||pairing["ownerChannel"]!==proof.pairing.ownerChannel||
     pairing["targetConversationId"]!==proof.pairing.targetConversationId||pairing["workerId"]!==proof.pairing.workerId||
     pairing["bindingFingerprint"]!==proof.pairing.bindingFingerprint)return false;
  return verifyPersistedGpt02DeepSeekReview({expected,state:{
    callbackProcessingState:row["command_status"],
    command:{id:row["command_id"],taskId:row["command_task_id"],externalCommandId:row["external_command_id"],
      source:row["command_source"],commandType:row["command_type"],status:row["command_status"],metadataJson:metadata},
    latestResponse:{id:row["response_id"],commandId:row["response_command_id"],taskId:row["response_task_id"],
      kind:row["response_kind"],message:row["response_message"],checkpointJson:row["response_checkpoint"],
      metadataJson:row["response_metadata"]},
  }});
}

/**
 * The *last* authorization check is performed INSIDE the transaction that
 * atomically inserts the bridge command and ACK. SHARE ROW EXCLUSIVE locks
 * conflict with concurrent INSERT/UPDATE/DELETE and with other queue
 * admissions; plain SHARE would let two readers enter before deadlocking on
 * their own INSERTs. NOWAIT rejects contention before any command is written.
 * Locks are held through commit; on contention/error, fail closed.
 *
 * We intentionally lock both command and response tables so that source
 * status, binding and checkpoint cannot change during queue admission. This
 * is a narrowly scoped, default-OFF DEV operation; no global changes.
 */
export async function assertGpt02PartialAtomicQueueAdmission(
  executor: CheckpointQueryExecutor,
  proof: Gpt02AtomicWakeProof,
): Promise<void> {
  if (!gpt02PartialFeatureAllowed()) {
    throw new Error("GPT02_PARTIAL_ATOMIC_DISABLED");
  }
  const reviewFirst=process.env["AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED"]==="true";
  if(reviewFirst && (!proof.review || !proof.intent.sourceSha || !proof.intent.reviewEvidenceSha256 || !proof.intent.reviewTaskId)) throw new Error("GPT02_PARTIAL_ATOMIC_REVIEW_REQUIRED");
  if(!reviewFirst && proof.review) throw new Error("GPT02_PARTIAL_ATOMIC_REVIEW_DISABLED");
  // Abort rather than waiting for a busy shared bridge table.
  await executor.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
  await executor.execute(sql`LOCK TABLE ai_platform.ai_coding_bridge_commands,
    ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  if (!await verifyCurrentGpt02Partial(executor, proof.intent, proof.pairing)) {
    throw new Error("GPT02_PARTIAL_ATOMIC_CHECKPOINT_DENIED");
  }
  if(reviewFirst && !await verifyCurrentGpt02DeepSeekReview(executor,proof)) {
    throw new Error("GPT02_PARTIAL_ATOMIC_REVIEW_DENIED");
  }
}

// Default-off, internal proof for staging a single advisory command only.
// No provider access, worker start, pinning, or notification is authorized here.
export type Gpt02ReviewPrepareProof={
  intent:Gpt02PartialIntent; pairing:VerifiedGpt02Pairing; evidence:Gpt02ReviewEvidence;
  workerId:string; browserProfile:string;
  batchPart?:{manifestSha256:string;partIndex:number};
};
export function gpt02ReviewPrepareAllowed():boolean{
  return gpt02PartialFeatureAllowed() &&
    process.env["AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED"]==="true" &&
    process.env["AI_CORE_DEV_GPT02_DEEPSEEK_PREPARE_ENABLED"]==="true" &&
    process.env["AI_DEV_SAFE_WORKERS_ENABLED"]!=="true" &&
    process.env["AI_DISPATCHER_ENABLED"]!=="true" &&
    !process.env["AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"]?.trim();
}
export function buildGpt02PreparedReviewCommand(proof:Gpt02ReviewPrepareProof){
  if(proof.batchPart){assertBatchPreflightAllowed(proof);return buildGpt02DeepSeekReviewBatchPartCommand(proof,proof.batchPart);}
  return buildGpt02DeepSeekReviewCommand(proof);
}
export async function assertGpt02ReviewPrepareAdmission(executor:CheckpointQueryExecutor,proof:Gpt02ReviewPrepareProof){
  if(!gpt02ReviewPrepareAllowed() || proof.workerId!==configuredDeepSeekOneShotWorkerId())
    throw new Error("GPT02_REVIEW_PREPARE_DISABLED");
  const command=buildGpt02PreparedReviewCommand(proof);
  await executor.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
  await executor.execute(sql`LOCK TABLE ai_platform.ai_coding_bridge_commands,
    ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  if(!await verifyCurrentGpt02Partial(executor,proof.intent,proof.pairing))
    throw new Error("GPT02_REVIEW_PREPARE_CHECKPOINT_DENIED");
  // The signed checkpoint must name the existing coding task for this exact
  // commit. Lock the row until the caller's command + ACK transaction commits.
  const task=await executor.execute(sql`
    SELECT id::text AS id, repository, commit_sha, status
    FROM ai_platform.ai_coding_tasks
    WHERE id=${command.taskId}::uuid
    FOR SHARE NOWAIT
  `);
  const row=task.rows?.[0];
  if(task.rows?.length!==1 || !record(row) || row["id"]!==command.taskId ||
     row["repository"]!=="Travelintrips/Core-AI-Foundation" ||
     row["commit_sha"]!==proof.intent.sourceSha ||
     (row["status"]!=="READY_REVIEW" && row["status"]!=="PR_CREATED"))
    throw new Error("GPT02_REVIEW_PREPARE_TASK_DENIED");
  // No competing manifest or legacy attempt may be staged for this task.
  // Same-manifest part IDs remain idempotent via the existing unique key.
  const competing=await executor.execute(sql`
    SELECT id FROM ai_platform.ai_coding_bridge_commands
    WHERE task_id=${command.taskId}::uuid AND (
      (${Boolean(proof.batchPart)}::boolean AND external_command_id LIKE 'deepseek-review:%') OR
      (external_command_id LIKE 'deepseek-review-batch:%' AND
       (${proof.batchPart?.manifestSha256??null}::text IS NULL OR
        metadata_json->>'reviewBatchSha256' IS DISTINCT FROM ${proof.batchPart?.manifestSha256??null}::text))
    ) LIMIT 1
  `);
  if(competing.rows?.length)throw new Error("GPT02_REVIEW_BATCH_COMPETING_ATTEMPT_DENIED");
  return command;
}

/** Read-only batch preflight. A snapshot is not a dispatch grant. */
function assertBatchPreflightAllowed(proof:Gpt02ReviewPrepareProof){
  if(!gpt02ReviewPrepareAllowed() ||
     process.env["AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_PREPARE_ENABLED"]!=="true" ||
     proof.workerId!==configuredDeepSeekOneShotWorkerId())
    throw new Error("GPT02_REVIEW_BATCH_PREPARE_DISABLED");
}
export async function assertGpt02DeepSeekReviewBatchPreflight(tx:CheckpointQueryExecutor,proof:Gpt02ReviewPrepareProof){
    assertBatchPreflightAllowed(proof);
    const plan=buildGpt02DeepSeekReviewBatchPlan(proof);
    if(!await verifyCurrentGpt02Partial(tx,proof.intent,proof.pairing))
      throw new Error("GPT02_REVIEW_BATCH_CHECKPOINT_DENIED");
    const task=await tx.execute(sql`
      SELECT id::text AS id, repository, commit_sha, status
      FROM ai_platform.ai_coding_tasks WHERE id=${plan.taskId}::uuid
    `);
    const row=task.rows?.[0];
    if(task.rows?.length!==1 || !record(row) || row["id"]!==plan.taskId ||
       row["repository"]!=="Travelintrips/Core-AI-Foundation" || row["commit_sha"]!==plan.sourceSha ||
       (row["status"]!=="READY_REVIEW" && row["status"]!=="PR_CREATED"))
      throw new Error("GPT02_REVIEW_BATCH_TASK_DENIED");
    return {manifestSha256:plan.manifestSha256,sourceSha:plan.sourceSha,
      sourceDiffSha256:plan.sourceDiffSha256,sourceDiffBytes:plan.sourceDiffBytes,
      parts:plan.parts.map(p=>({index:p.index,start:p.start,end:p.end,sha256:p.sha256,expectedPromptSha256:p.expectedPromptSha256}))};
}
export async function readGpt02DeepSeekReviewBatchPreflight(proof:Gpt02ReviewPrepareProof){
  assertBatchPreflightAllowed(proof);
  return db.transaction(async tx=>{
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    return assertGpt02DeepSeekReviewBatchPreflight(tx,proof);
  });
}

// Authoritative receipt readback, not claim/dispatch authority. Caller supplies
// evidence, never a verdict or receipt. The current signed checkpoint binds it.
export type Gpt02BatchReceiptProof=Gpt02ReviewPrepareProof & {manifestSha256:string};
function assertBatchReceiptAllowed(proof:Gpt02BatchReceiptProof){
  if(!gpt02PartialFeatureAllowed() ||
     process.env["AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED"]!=="true" ||
     process.env["AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED"]!=="true" ||
     proof.workerId!==configuredDeepSeekOneShotWorkerId())
    throw new Error("GPT02_REVIEW_BATCH_RECEIPT_DISABLED");
}
export async function assertGpt02DeepSeekReviewBatchReceipt(tx:CheckpointQueryExecutor,proof:Gpt02BatchReceiptProof){
  assertBatchReceiptAllowed(proof);
  const plan=buildGpt02DeepSeekReviewBatchPlan(proof);
  if(plan.manifestSha256!==proof.manifestSha256)
    throw new Error("GPT02_REVIEW_BATCH_MANIFEST_DENIED");
  if(!await verifyCurrentGpt02Partial(tx,proof.intent,proof.pairing))
    throw new Error("GPT02_REVIEW_BATCH_CHECKPOINT_DENIED");
  const task=await tx.execute(sql`
    SELECT id::text AS id, repository, commit_sha, status
    FROM ai_platform.ai_coding_tasks WHERE id=${plan.taskId}::uuid
  `);
  const taskRow=task.rows?.[0];
  if(task.rows?.length!==1 || !record(taskRow) || taskRow["id"]!==plan.taskId ||
     taskRow["repository"]!=="Travelintrips/Core-AI-Foundation" ||
     taskRow["commit_sha"]!==plan.sourceSha ||
     (taskRow["status"]!=="READY_REVIEW" && taskRow["status"]!=="PR_CREATED"))
    throw new Error("GPT02_REVIEW_BATCH_TASK_DENIED");
  // Take every part of this task, not a caller-selected subset or a filtered
  // list of PASS responses. Latest response only; duplicates and extra rows fail.
  const result=await tx.execute(sql`
    SELECT c.id::text AS command_id,c.task_id::text AS command_task_id,c.external_command_id,
      c.source AS command_source,c.command_type,c.status AS command_status,c.metadata_json AS command_metadata,
      c.instruction,r.id::text AS response_id,r.command_id::text AS response_command_id,
      r.task_id::text AS response_task_id,r.kind AS response_kind,r.message AS response_message,
      r.checkpoint_json AS response_checkpoint,r.metadata_json AS response_metadata
    FROM ai_platform.ai_coding_bridge_commands c
    LEFT JOIN LATERAL (
      SELECT * FROM ai_platform.ai_coding_bridge_responses
      WHERE command_id=c.id ORDER BY created_at DESC,id DESC LIMIT 1
    ) r ON true
    WHERE c.task_id=${plan.taskId}::uuid AND c.external_command_id LIKE 'deepseek-review-batch:%'
    LIMIT 41
  `);
  if(result.rows?.length!==plan.parts.length)throw new Error("GPT02_REVIEW_BATCH_INCOMPLETE");
  const rows=new Map<string,Record<string,unknown>>();
  for(const row of result.rows){
    if(!record(row)||typeof row["external_command_id"]!=="string"||rows.has(row["external_command_id"]))
      throw new Error("GPT02_REVIEW_BATCH_DUPLICATE");
    rows.set(row["external_command_id"],row);
  }
  const receipts=plan.parts.map(part=>{
    const row=rows.get(part.externalCommandId);
    const expected=buildGpt02DeepSeekReviewBatchPartCommand(proof,{manifestSha256:plan.manifestSha256,partIndex:part.index});
    if(!row||!record(row["command_metadata"])||typeof row["command_id"]!=="string"||typeof row["response_id"]!=="string"||
       row["instruction"]!==expected.instruction||
       !Object.entries(expected.metadata).every(([k,v])=>isDeepStrictEqual((row["command_metadata"] as Record<string,unknown>)[k],v)))
      throw new Error("GPT02_REVIEW_BATCH_PART_BINDING_DENIED");
    return {commandId:row["command_id"],responseId:row["response_id"],state:{
      callbackProcessingState:row["command_status"],
      command:{id:row["command_id"],taskId:row["command_task_id"],externalCommandId:row["external_command_id"],
        source:row["command_source"],commandType:row["command_type"],status:row["command_status"],metadataJson:row["command_metadata"]},
      latestResponse:{id:row["response_id"],commandId:row["response_command_id"],taskId:row["response_task_id"],
        kind:row["response_kind"],message:row["response_message"],checkpointJson:row["response_checkpoint"],metadataJson:row["response_metadata"]},
    }};
  });
  const verified=verifyGpt02DeepSeekReviewBatch(proof,receipts);
  if(!verified)throw new Error("GPT02_REVIEW_BATCH_RECEIPT_UNVERIFIED");
  return {...verified,taskId:plan.taskId,sourceSha:plan.sourceSha};
}
export async function readGpt02DeepSeekReviewBatchReceipt(proof:Gpt02BatchReceiptProof){
  assertBatchReceiptAllowed(proof);
  return db.transaction(async tx=>{
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    return assertGpt02DeepSeekReviewBatchReceipt(tx,proof);
  });
}

/** Exact pinned command preflight; does not acquire a lease or change state.
 * The eventual mutating claim must re-run this under the queue locks. */
type Gpt02DeepSeekBatchClaimRequest={targetCommandId:string;manifestSha256:string;workerId:string};
function assertGpt02DeepSeekBatchClaimPin(request:Gpt02DeepSeekBatchClaimRequest){
  if(!gpt02PartialFeatureAllowed()||
     process.env["AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED"]!=="true"||
     process.env["AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_PREFLIGHT_ENABLED"]!=="true"||
     process.env["AI_DEV_SAFE_WORKERS_ENABLED"]==="true"||process.env["AI_DISPATCHER_ENABLED"]==="true"||
     request.workerId!==configuredDeepSeekOneShotWorkerId()||
     !gpt02ReviewTaskUuid.test(request.targetCommandId)||!digest.test(request.manifestSha256)||
     request.targetCommandId!==process.env["AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"]?.trim())
    throw new Error("GPT02_BATCH_CLAIM_PIN_DENIED");
}
export async function assertGpt02DeepSeekBatchClaimPreflight(tx:CheckpointQueryExecutor,request:Gpt02DeepSeekBatchClaimRequest,lockTask=false){
  assertGpt02DeepSeekBatchClaimPin(request);
  const result=await tx.execute(sql`
    SELECT id::text,task_id::text,external_command_id,source,command_type,status,instruction,metadata_json
    FROM ai_platform.ai_coding_bridge_commands
    WHERE task_id=(SELECT task_id FROM ai_platform.ai_coding_bridge_commands WHERE id=${request.targetCommandId}::uuid)
      AND (external_command_id LIKE 'deepseek-review-batch:%' OR external_command_id LIKE 'deepseek-review:%')
    LIMIT 41
  `);
  const proof=reconstructGpt02DeepSeekBatchClaim((result.rows??[]) as Parameters<typeof reconstructGpt02DeepSeekBatchClaim>[0],request.targetCommandId,request.workerId);
  if(!proof||proof.manifestSha256!==request.manifestSha256)throw new Error("GPT02_BATCH_CLAIM_MANIFEST_DENIED");
  if(!await verifyCurrentGpt02Partial(tx,proof.input.intent,proof.input.pairing))throw new Error("GPT02_BATCH_CLAIM_CHECKPOINT_DENIED");
  const task=await tx.execute(sql`
    SELECT id::text AS id,repository,commit_sha,status
    FROM ai_platform.ai_coding_tasks WHERE id=${proof.taskId}::uuid
    ${lockTask ? sql`FOR SHARE NOWAIT` : sql``}
  `);
  const row=task.rows?.[0];
  if(task.rows?.length!==1||!record(row)||row["id"]!==proof.taskId||row["repository"]!=="Travelintrips/Core-AI-Foundation"||
     row["commit_sha"]!==proof.sourceSha||(row["status"]!=="READY_REVIEW"&&row["status"]!=="PR_CREATED"))
    throw new Error("GPT02_BATCH_CLAIM_TASK_DENIED");
  return {targetCommandId:proof.targetCommandId,manifestSha256:proof.manifestSha256,sourceSha:proof.sourceSha,
    taskId:proof.taskId,partIndex:proof.partIndex,partCount:proof.partCount};
}
/** Internal only: caller MUST execute the claim UPDATE in this same transaction. */
export async function assertGpt02DeepSeekBatchClaimAdmission(tx:CheckpointQueryExecutor,request:Gpt02DeepSeekBatchClaimRequest){
  if(process.env["AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_ENABLED"]!=="true"||
     request.manifestSha256!==process.env["AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256"]?.trim())
    throw new Error("GPT02_BATCH_CLAIM_ADMISSION_DISABLED");
  assertGpt02DeepSeekBatchClaimPin(request);
  await tx.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
  await tx.execute(sql`LOCK TABLE ai_platform.ai_coding_bridge_commands,
    ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  return assertGpt02DeepSeekBatchClaimPreflight(tx,request,true);
}
export async function readGpt02DeepSeekBatchClaimPreflight(request:Parameters<typeof assertGpt02DeepSeekBatchClaimPreflight>[1]){
  return db.transaction(async tx=>{
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    return assertGpt02DeepSeekBatchClaimPreflight(tx,request);
  });
}

type Gpt02BatchReceiptAnchor={reviewCommandId:string;reviewResponseId:string;manifestSha256:string;workerId:string;pairing:VerifiedGpt02Pairing};
/** The consumer sends only its durable result receipt; no caller verdict or diff.
 * A read-only transaction reconstructs and verifies every persisted part. */
export async function assertGpt02DeepSeekBatchReceiptFromAnchor(tx:CheckpointQueryExecutor,request:Gpt02BatchReceiptAnchor){
  if(!gpt02PartialFeatureAllowed()||
     process.env["AI_CORE_DEV_GPT02_DEEPSEEK_REVIEW_FIRST_ENABLED"]!=="true"||
     process.env["AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_RECEIPT_ENABLED"]!=="true"||
     request.workerId!==configuredDeepSeekOneShotWorkerId()||
     !gpt02ReviewTaskUuid.test(request.reviewCommandId)||!gpt02ReviewTaskUuid.test(request.reviewResponseId)||
     !digest.test(request.manifestSha256)||
     request.reviewCommandId!==process.env["AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"]?.trim()||
     request.manifestSha256!==process.env["AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256"]?.trim())
    throw new Error("GPT02_BATCH_RECEIPT_ANCHOR_DENIED");
  const result=await tx.execute(sql`
    SELECT id::text,task_id::text,external_command_id,source,command_type,status,instruction,metadata_json
    FROM ai_platform.ai_coding_bridge_commands
    WHERE task_id=(SELECT task_id FROM ai_platform.ai_coding_bridge_commands WHERE id=${request.reviewCommandId}::uuid)
      AND (external_command_id LIKE 'deepseek-review-batch:%' OR external_command_id LIKE 'deepseek-review:%')
    LIMIT 41
  `);
  const proof=reconstructCompletedGpt02DeepSeekBatch((result.rows??[]) as Parameters<typeof reconstructCompletedGpt02DeepSeekBatch>[0],request.reviewCommandId,request.workerId);
  if(!proof||proof.manifestSha256!==request.manifestSha256||!isDeepStrictEqual(proof.input.pairing,request.pairing))
    throw new Error("GPT02_BATCH_RECEIPT_ANCHOR_INCOMPLETE");
  const anchor=await tx.execute(sql`
    SELECT id::text AS response_id,kind FROM ai_platform.ai_coding_bridge_responses
    WHERE command_id=${request.reviewCommandId}::uuid ORDER BY created_at DESC,id DESC LIMIT 1
  `);
  const row=anchor.rows?.[0];
  if(!record(row)||row["response_id"]!==request.reviewResponseId||row["kind"]!=="COMPLETED")
    throw new Error("GPT02_BATCH_RECEIPT_ANCHOR_MISMATCH");
  return assertGpt02DeepSeekReviewBatchReceipt(tx,{...proof.input,manifestSha256:proof.manifestSha256});
}
export async function readGpt02DeepSeekBatchReceiptFromAnchor(request:Gpt02BatchReceiptAnchor){
  return db.transaction(async tx=>{
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    return assertGpt02DeepSeekBatchReceiptFromAnchor(tx,request);
  });
}
