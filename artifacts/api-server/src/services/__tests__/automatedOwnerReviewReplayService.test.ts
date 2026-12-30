import { describe, expect, it } from "vitest";
import {
  consumeAutomatedOwnerReviewReceipt,
  type AutomatedOwnerReviewReplayRecord,
  type AutomatedOwnerReviewReplayStore,
} from "../automatedOwnerReviewReplayService.js";
import type { AutomatedOwnerReviewReceiptPayload } from "../automatedOwnerReviewReceipt.js";

const now = 1_800_000_000_000;
const payload: AutomatedOwnerReviewReceiptPayload = {
  policyVersion: "1",
  reviewerPrincipal: "cst-owner-reviewer",
  repository: "Travelintrips/Core-AI-Foundation",
  pullRequestNumber: 2077,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  diffSha256: "c".repeat(64),
  verdict: "APPROVED",
  findingsDigest: "d".repeat(64),
  issuedAt: new Date(now - 1000).toISOString(),
  nonce: "nonce_12345678901234567890",
};

function memoryStore(): AutomatedOwnerReviewReplayStore {
  const keys = new Set<string>();
  return {
    async insertIfAbsent(record: AutomatedOwnerReviewReplayRecord) {
      const nonceKey = record.reviewerPrincipal + ":" + record.nonceHash;
      const digestKey = "digest:" + record.receiptDigest;
      if (keys.has(nonceKey) || keys.has(digestKey)) return false;
      keys.add(nonceKey);
      keys.add(digestKey);
      return true;
    },
  };
}

describe("automated Owner review replay consumption", () => {
  it("consumes one verified receipt once", async () => {
    const store = memoryStore();
    expect(await consumeAutomatedOwnerReviewReceipt({
      payload, signature: "signature", store, now,
    })).toEqual({ consumed: true, reason: "CONSUMED" });
    expect(await consumeAutomatedOwnerReviewReceipt({
      payload, signature: "signature", store, now,
    })).toEqual({ consumed: false, reason: "REPLAY_OR_DUPLICATE" });
  });

  it("rejects expired receipt before touching the store", async () => {
    let writes = 0;
    const store: AutomatedOwnerReviewReplayStore = {
      async insertIfAbsent() { writes += 1; return true; },
    };
    expect(await consumeAutomatedOwnerReviewReceipt({
      payload: { ...payload, issuedAt: new Date(now - 11 * 60_000).toISOString() },
      signature: "signature", store, now,
    })).toEqual({ consumed: false, reason: "EXPIRED" });
    expect(writes).toBe(0);
  });

  it("allows only one winner under concurrent duplicate submissions", async () => {
    const store = memoryStore();
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      consumeAutomatedOwnerReviewReceipt({ payload, signature: "signature", store, now }),
    ));
    expect(results.filter((result) => result.consumed)).toHaveLength(1);
  });

  it("treats a different signature over the same nonce as replay", async () => {
    const store = memoryStore();
    expect(await consumeAutomatedOwnerReviewReceipt({
      payload, signature: "signature-a", store, now,
    })).toEqual({ consumed: true, reason: "CONSUMED" });
    expect(await consumeAutomatedOwnerReviewReceipt({
      payload, signature: "signature-b", store, now,
    })).toEqual({ consumed: false, reason: "REPLAY_OR_DUPLICATE" });
  });
});
