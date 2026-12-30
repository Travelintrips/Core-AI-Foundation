import { createHash } from "node:crypto";
import { db, automatedOwnerReviewReceiptsTable } from "@workspace/db";
import type { AutomatedOwnerReviewReceiptPayload } from "./automatedOwnerReviewReceipt.js";

export interface AutomatedOwnerReviewReplayRecord {
  reviewerPrincipal: string;
  nonceHash: string;
  receiptDigest: string;
  repository: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  diffSha256: string;
  verdict: "APPROVED" | "REVISE" | "REJECTED";
  issuedAt: Date;
  expiresAt: Date;
}

export interface AutomatedOwnerReviewReplayStore {
  insertIfAbsent(record: AutomatedOwnerReviewReplayRecord): Promise<boolean>;
}

const sha256 = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

function canonicalReceiptDigest(
  payload: AutomatedOwnerReviewReceiptPayload,
  signature: string,
): string {
  return sha256(JSON.stringify({
    policyVersion: payload.policyVersion,
    reviewerPrincipal: payload.reviewerPrincipal,
    repository: payload.repository,
    pullRequestNumber: payload.pullRequestNumber,
    baseSha: payload.baseSha,
    headSha: payload.headSha,
    diffSha256: payload.diffSha256,
    verdict: payload.verdict,
    findingsDigest: payload.findingsDigest,
    issuedAt: payload.issuedAt,
    nonce: payload.nonce,
    signature,
  }));
}

const drizzleReplayStore: AutomatedOwnerReviewReplayStore = {
  async insertIfAbsent(record) {
    const rows = await db
      .insert(automatedOwnerReviewReceiptsTable)
      .values(record)
      .onConflictDoNothing()
      .returning({ id: automatedOwnerReviewReceiptsTable.id });
    return rows.length === 1;
  },
};

/**
 * Consume a previously signature-verified receipt.
 * The database unique indexes are the concurrency boundary: simultaneous
 * requests with the same reviewer nonce or receipt digest can insert once only.
 * Callers must invoke this only after validateAutomatedOwnerReviewReceipt passes.
 */
export async function consumeAutomatedOwnerReviewReceipt(input: {
  payload: AutomatedOwnerReviewReceiptPayload;
  signature: string;
  now?: number;
  store?: AutomatedOwnerReviewReplayStore;
}): Promise<{ consumed: boolean; reason: "CONSUMED" | "REPLAY_OR_DUPLICATE" | "EXPIRED" }> {
  const now = input.now ?? Date.now();
  const issuedAtMs = Date.parse(input.payload.issuedAt);
  const expiresAtMs = issuedAtMs + 10 * 60 * 1000;
  if (!Number.isFinite(issuedAtMs) || expiresAtMs <= now) {
    return { consumed: false, reason: "EXPIRED" };
  }

  const record: AutomatedOwnerReviewReplayRecord = {
    reviewerPrincipal: input.payload.reviewerPrincipal,
    nonceHash: sha256(input.payload.nonce),
    receiptDigest: canonicalReceiptDigest(input.payload, input.signature),
    repository: input.payload.repository,
    pullRequestNumber: input.payload.pullRequestNumber,
    baseSha: input.payload.baseSha,
    headSha: input.payload.headSha,
    diffSha256: input.payload.diffSha256,
    verdict: input.payload.verdict,
    issuedAt: new Date(issuedAtMs),
    expiresAt: new Date(expiresAtMs),
  };
  const consumed = await (input.store ?? drizzleReplayStore).insertIfAbsent(record);
  return consumed
    ? { consumed: true, reason: "CONSUMED" }
    : { consumed: false, reason: "REPLAY_OR_DUPLICATE" };
}
