import { sql } from "drizzle-orm";
import {
  aiCodingBridgeCommandsTable,
  aiCodingBridgeResponsesTable,
  automatedOwnerReviewReceiptsTable,
  db,
} from "@workspace/db";
import {
  validateAutomatedOwnerReviewReceipt,
  type AutomatedOwnerReviewBinding,
  type AutomatedOwnerReviewReceipt,
} from "./automatedOwnerReviewReceipt.js";
import {
  canonicalAutomatedOwnerReviewReceiptDigest,
  hashAutomatedOwnerReviewNonce,
} from "./automatedOwnerReviewReplayService.js";

export interface CompleteAutomatedOwnerReviewInput {
  commandId: string;
  clientId: string;
  claimToken: string;
  receipt: unknown;
  expected: AutomatedOwnerReviewBinding;
  publicKeyPem: string;
  message: string;
  details: Record<string, unknown>;
  multipart?: {commitment:string;chunkCount:number;outputs: import("./automatedOwnerReviewMultipartService.js").ChunkOutput[]};
  now?: number;
}

/**
 * Atomically consumes the signed receipt, completes the exact claimed command,
 * and appends the verified response. If the claim/lease is stale or the nonce
 * is duplicate, the whole transaction rolls back (including the receipt row).
 */
export async function completeAutomatedOwnerReviewAtomically(
  input: CompleteAutomatedOwnerReviewInput,
) {
  if (input.clientId !== "cst-owner-reviewer" ||
      !/^[0-9a-f-]{36}$/i.test(input.commandId) ||
      !input.claimToken.trim() || input.claimToken.length > 512) {
    throw new Error("AUTOMATED_OWNER_REVIEW_CALLBACK_IDENTITY_INVALID");
  }
  const validation = validateAutomatedOwnerReviewReceipt({
    receipt: input.receipt,
    expected: input.expected,
    publicKeyPem: input.publicKeyPem,
    now: input.now,
  });
  if (!validation.valid) {
    throw new Error("AUTOMATED_OWNER_REVIEW_RECEIPT_INVALID:" + validation.reason);
  }
  const receipt = input.receipt as AutomatedOwnerReviewReceipt;
  const payload = validation.payload;
  const issuedAtMs = Date.parse(payload.issuedAt);
  const expiresAtMs = issuedAtMs + 10 * 60 * 1000;
  const now = new Date(input.now ?? Date.now());
  if (!Number.isFinite(issuedAtMs) || expiresAtMs <= now.getTime()) {
    throw new Error("AUTOMATED_OWNER_REVIEW_RECEIPT_EXPIRED");
  }
  if (JSON.stringify(input.details).length > 64_000) {
    throw new Error("AUTOMATED_OWNER_REVIEW_CALLBACK_DETAILS_TOO_LARGE");
  }

  const nonceHash = hashAutomatedOwnerReviewNonce(payload.nonce);
  const receiptDigest = canonicalAutomatedOwnerReviewReceiptDigest(receipt);
  return db.transaction(async (tx) => {
    // Evaluate the real expiry only after securing the command row.
    const locked = await tx.execute(sql`SELECT id FROM ai_platform.ai_coding_bridge_commands WHERE id = ${input.commandId}::uuid FOR UPDATE`);
    if (!locked.rows?.length) throw new Error("AUTOMATED_OWNER_REVIEW_CLAIM_EXPIRED_OR_NOT_OWNED");
    if (expiresAtMs <= Date.now() && input.now === undefined) throw new Error("AUTOMATED_OWNER_REVIEW_RECEIPT_EXPIRED");
    const [inserted] = await tx.insert(automatedOwnerReviewReceiptsTable).values({
      reviewerPrincipal: payload.reviewerPrincipal,
      nonceHash,
      receiptDigest,
      repository: payload.repository,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      diffSha256: payload.diffSha256,
      verdict: payload.verdict,
      issuedAt: new Date(issuedAtMs),
      expiresAt: new Date(expiresAtMs),
    }).onConflictDoNothing().returning({
      id: automatedOwnerReviewReceiptsTable.id,
    });
    if (!inserted) throw new Error("AUTOMATED_OWNER_REVIEW_RECEIPT_REPLAY");

    const updated = await tx.execute(sql`
      UPDATE ai_platform.ai_coding_bridge_commands
      SET status = 'COMPLETED',
          processed_at = NOW(),
          metadata_json = (
            metadata_json - 'claimToken' - 'claimLeaseExpiresAt'
          ) || jsonb_build_object(
            'completedBy', ${input.clientId}::text,
            'completedAt', NOW()::text,
            'automatedOwnerReviewVerdict', ${payload.verdict}::text,
            'automatedOwnerReviewReceiptDigest', ${receiptDigest}::text
          ),
          updated_at = NOW()
      WHERE id = ${input.commandId}::uuid
        AND status = 'PROCESSING'
        AND source = 'automated-owner-review'
        AND command_type = 'EXTERNAL_AGENT_WORK'
        AND task_id IS NULL
        AND metadata_json ->> 'repository' = ${input.expected.repository}::text
        AND metadata_json ->> 'pullRequestNumber' = ${String(input.expected.pullRequestNumber)}::text
        AND metadata_json ->> 'baseSha' = ${input.expected.baseSha}::text
        AND metadata_json ->> 'headSha' = ${input.expected.headSha}::text
        AND metadata_json ->> 'diffSha256' = ${input.expected.diffSha256}::text
        AND metadata_json ->> 'environment' = 'development'
        AND (metadata_json ? 'ownerReviewMultipart') = ${Boolean(input.multipart)}::boolean
        AND (${!input.multipart}::boolean OR (
          metadata_json #>> '{ownerReviewMultipart,commitment}' = ${input.multipart?.commitment ?? ""}::text
          AND metadata_json #>> '{ownerReviewMultipart,chunkCount}' = ${String(input.multipart?.chunkCount ?? 0)}::text
          AND jsonb_array_length(metadata_json -> 'ownerReviewMultipartOutputs') = ${input.multipart?.chunkCount ?? 0}::integer
          AND metadata_json -> 'ownerReviewMultipartOutputs' = ${JSON.stringify(input.multipart?.outputs ?? [])}::jsonb
        ))
        AND metadata_json ->> 'assignedClientId' = ${input.clientId}::text
        AND metadata_json ->> 'claimToken' = ${input.claimToken}::text
        -- The DB clock is authoritative for the live lease; now is only for receipt validation.
        AND NULLIF(metadata_json ->> 'claimLeaseExpiresAt', '')::timestamptz > clock_timestamp()
      RETURNING id, task_id
    `);
    const command = updated.rows?.[0] as Record<string, unknown> | undefined;
    if (!command) throw new Error("AUTOMATED_OWNER_REVIEW_CLAIM_EXPIRED_OR_NOT_OWNED");

    const review = input.details["automatedOwnerReview"];
    const [response] = await tx.insert(aiCodingBridgeResponsesTable).values({
      commandId: input.commandId,
      taskId: command["task_id"] ? String(command["task_id"]) : null,
      kind: "COMPLETED",
      message: input.message.slice(0, 50_000),
      checkpointJson: {
        status: "COMPLETED",
        clientId: input.clientId,
        automatedOwnerReviewVerdict: payload.verdict,
        receiptConsumed: true,
      },
      metadataJson: {
        ...input.details,
        automatedOwnerReview: {
          ...(review && typeof review === "object" && !Array.isArray(review)
            ? review as Record<string, unknown>
            : {}),
          receipt,
          receiptDigest,
          receiptConsumed: true,
          receiptConsumedAt: now.toISOString(),
        },
      },
    }).returning({ id: aiCodingBridgeResponsesTable.id });
    if (!response) throw new Error("AUTOMATED_OWNER_REVIEW_RESPONSE_APPEND_FAILED");

    return {
      commandId: input.commandId,
      status: "COMPLETED" as const,
      verdict: payload.verdict,
      receiptDigest,
      receiptConsumed: true,
      responseId: response.id,
    };
  });
}
