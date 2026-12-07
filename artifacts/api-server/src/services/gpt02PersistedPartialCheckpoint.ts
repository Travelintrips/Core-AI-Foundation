/**
 * GPT02 DEV: require one fresh, independently signed persisted PARTIAL
 * checkpoint before a ChatGPT continuation. Read-only, no model calls/writes.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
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
export type PersistedGpt02PartialRow = {
  command_id: unknown; response_kind: unknown;
  command_source: unknown; command_type: unknown; command_status: unknown;
  created_at: unknown; checkpoint_json: unknown;
  response_metadata: unknown; command_metadata: unknown;
};

const purpose = "CST_DEV_GPT02_PARTIAL_CHECKPOINT_V1";
const maxAgeMs = 15 * 60 * 1000;
const futureSkewMs = 30 * 1000;
const digest = /^[0-9a-f]{64}$/;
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
      !["RECEIVED", "PROCESSING", "IN_PROGRESS", "ACKNOWLEDGED"].includes(String(row.command_status)) ||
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

/** Production reader: exactly one fresh signed row or fail closed.
 * No mutations and no new external API calls.
 */
export async function readVerifiedGpt02PartialFromDb(
  request:Gpt02PartialIntent, pairing:VerifiedGpt02Pairing,
):Promise<boolean> {
  if (process.env["APP_ENV"] !== "development" ||
      process.env["NODE_ENV"] === "production" ||
      process.env["AI_CORE_DEV_GPT02_SIGNED_PARTIAL_WAKE_ENABLED"] !== "true" ||
      !process.env["AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64"])
    return false;
  try {
    const result=await db.execute(sql`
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
        AND r.checkpoint_json->>'jobId' = ${request.jobId}
        AND r.checkpoint_json->>'checkpointRevision' = ${String(request.checkpointRevision)}
        AND r.created_at >= clock_timestamp() - interval '15 minutes'
      ORDER BY r.created_at DESC, r.id DESC LIMIT 2
    `);
    if (result.rows?.length !== 1) return false;
    return verifyPersistedGpt02PartialCheckpoint(request,pairing,
      result.rows[0] as PersistedGpt02PartialRow,{
        nowMs:Date.now(),
        issuerPrivateKeyDerBase64:
          process.env["AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64"],
      });
  } catch { return false; }
}
