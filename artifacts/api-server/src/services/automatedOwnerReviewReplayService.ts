import { createHash } from "node:crypto";
import { db, automatedOwnerReviewReceiptsTable } from "@workspace/db";
import {
  AUTOMATED_OWNER_REVIEW_MAX_AGE_MS,
  validateAutomatedOwnerReviewReceipt,
  type AutomatedOwnerReviewBinding,
  type AutomatedOwnerReviewReceipt,
} from "./automatedOwnerReviewReceipt.js";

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

export const sha256AutomatedOwnerReviewValue = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

export function hashAutomatedOwnerReviewNonce(nonce: string): string {
  return sha256AutomatedOwnerReviewValue(nonce);
}

export function canonicalAutomatedOwnerReviewReceiptDigest(receipt: AutomatedOwnerReviewReceipt): string {
  return sha256AutomatedOwnerReviewValue(JSON.stringify({
    policyVersion: receipt.policyVersion,
    reviewerPrincipal: receipt.reviewerPrincipal,
    repository: receipt.repository,
    pullRequestNumber: receipt.pullRequestNumber,
    baseSha: receipt.baseSha,
    headSha: receipt.headSha,
    diffSha256: receipt.diffSha256,
    verdict: receipt.verdict,
    findingsDigest: receipt.findingsDigest,
    issuedAt: receipt.issuedAt,
    nonce: receipt.nonce,
    signature: receipt.signature,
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
 * Verify the Ed25519 receipt and exact PR binding before consuming its nonce.
 * The database unique indexes are the concurrency boundary: simultaneous
 * requests with the same reviewer nonce or receipt digest can insert once only.
 * A caller cannot consume a merely typed/unverified payload through this API.
 */
export async function consumeAutomatedOwnerReviewReceipt(input: {
  receipt: unknown;
  expected: AutomatedOwnerReviewBinding;
  publicKeyPem: string;
  now?: number;
  store?: AutomatedOwnerReviewReplayStore;
}): Promise<{
  consumed: boolean;
  reason: "CONSUMED" | "REPLAY_OR_DUPLICATE" | "EXPIRED" | "INVALID_RECEIPT";
}> {
  const now = input.now ?? Date.now();
  const validation = validateAutomatedOwnerReviewReceipt({
    receipt: input.receipt,
    expected: input.expected,
    publicKeyPem: input.publicKeyPem,
    now,
  });
  if (!validation.valid) {
    const reason = validation.reason === "RECEIPT_EXPIRED_OR_FUTURE_DATED"
      ? "EXPIRED"
      : "INVALID_RECEIPT";
    return { consumed: false, reason };
  }

  const receipt = input.receipt as AutomatedOwnerReviewReceipt;
  const payload = validation.payload;
  const issuedAtMs = Date.parse(payload.issuedAt);
  const expiresAtMs = issuedAtMs + AUTOMATED_OWNER_REVIEW_MAX_AGE_MS;
  if (!Number.isFinite(issuedAtMs) || expiresAtMs <= now) {
    return { consumed: false, reason: "EXPIRED" };
  }

  const record: AutomatedOwnerReviewReplayRecord = {
    reviewerPrincipal: payload.reviewerPrincipal,
    nonceHash: hashAutomatedOwnerReviewNonce(payload.nonce),
    receiptDigest: canonicalAutomatedOwnerReviewReceiptDigest(receipt),
    repository: payload.repository,
    pullRequestNumber: payload.pullRequestNumber,
    baseSha: payload.baseSha,
    headSha: payload.headSha,
    diffSha256: payload.diffSha256,
    verdict: payload.verdict,
    issuedAt: new Date(issuedAtMs),
    expiresAt: new Date(expiresAtMs),
  };
  const consumed = await (input.store ?? drizzleReplayStore).insertIfAbsent(record);
  return consumed
    ? { consumed: true, reason: "CONSUMED" }
    : { consumed: false, reason: "REPLAY_OR_DUPLICATE" };
}
