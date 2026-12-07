/**
 * GPT02 DEV: require one fresh, independently signed persisted PARTIAL
 * checkpoint before a ChatGPT continuation. Read-only, no model calls/writes.
 */
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@workspace/db";
import { verifyDevSopCheckpointReceipt } from "./devSopCheckpointIssuer.js";

export type Gpt02PartialIntent = {
  jobId: string; checkpointRevision: number;
  reportSummary: string; nextStep: string;
};
export type VerifiedGpt02Pairing = {
  ownerChannel: string; targetConversationId: string;
  workerId: string; bindingFingerprint: string;
};

/** Internal-only queue admission, never sourced from client-supplied metadata. */
export type Gpt02AtomicWakeProof = {
  intent: Gpt02PartialIntent;
  pairing: VerifiedGpt02Pairing;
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
const partialJobId = /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/;
const sopStepId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const noControl = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);
const record = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);

export function gpt02PartialDigest(
  request: Gpt02PartialIntent, pairing: VerifiedGpt02Pairing, nextStepId: string,
): string {
  // Bind ALL fields and exact browser pairing inside the signed checkpointId.
  return createHash("sha256").update(JSON.stringify([
    purpose, request.jobId, request.checkpointRevision,
    request.reportSummary, request.nextStep, nextStepId,
    pairing.ownerChannel, pairing.targetConversationId,
    pairing.workerId, pairing.bindingFingerprint,
  ])).digest("hex");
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
      typeof sopIntent["nextStepId"] !== "string" ||
      !sopStepId.test(sopIntent["nextStepId"]) ||
      typeof sopIntent["checkpointId"] !== "string" ||
      !digest.test(sopIntent["checkpointId"])) return null;
  const request: Gpt02PartialIntent = {
    jobId:sopIntent["jobId"],
    checkpointRevision:sopIntent["checkpointRevision"],
    reportSummary:sopIntent["reportSummary"],
    nextStep:sopIntent["nextStep"],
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
  // Abort rather than waiting for a busy shared bridge table.
  await executor.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
  await executor.execute(sql`LOCK TABLE ai_platform.ai_coding_bridge_commands,
    ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  if (!await verifyCurrentGpt02Partial(executor, proof.intent, proof.pairing)) {
    throw new Error("GPT02_PARTIAL_ATOMIC_CHECKPOINT_DENIED");
  }
}
