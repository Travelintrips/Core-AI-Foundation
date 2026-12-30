import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUTOMATED_OWNER_REVIEW_MAX_AGE_MS } from "../automatedOwnerReviewReceipt.js";
import {
  consumeAutomatedOwnerReviewReceipt,
  type AutomatedOwnerReviewReplayRecord,
  type AutomatedOwnerReviewReplayStore,
} from "../automatedOwnerReviewReplayService.js";

const now = 1_800_000_000_000;
const expected = {
  repository: "Travelintrips/Core-AI-Foundation",
  pullRequestNumber: 2077,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  diffSha256: "c".repeat(64),
};
const keys = generateKeyPairSync("ed25519");
const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

function signedReceipt(nonce: string, issuedAt = new Date(now - 1000).toISOString()) {
  const payload = {
    policyVersion: "1",
    reviewerPrincipal: "cst-owner-reviewer",
    ...expected,
    verdict: "APPROVED" as const,
    findingsDigest: "d".repeat(64),
    issuedAt,
    nonce,
  };
  const canonical = JSON.stringify({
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
  });
  return {
    ...payload,
    signature: sign(null, Buffer.from(canonical), keys.privateKey).toString("base64url"),
  };
}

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
  it("verifies and consumes one signed receipt once", async () => {
    const store = memoryStore();
    const receipt = signedReceipt("nonce_12345678901234567890");
    expect(await consumeAutomatedOwnerReviewReceipt({
      receipt, expected, publicKeyPem, store, now,
    })).toEqual({ consumed: true, reason: "CONSUMED" });
    expect(await consumeAutomatedOwnerReviewReceipt({
      receipt, expected, publicKeyPem, store, now,
    })).toEqual({ consumed: false, reason: "REPLAY_OR_DUPLICATE" });
  });

  it("rejects expired receipt before touching the store", async () => {
    let writes = 0;
    const store: AutomatedOwnerReviewReplayStore = {
      async insertIfAbsent() { writes += 1; return true; },
    };
    expect(await consumeAutomatedOwnerReviewReceipt({
      receipt: signedReceipt("nonce_12345678901234567890", new Date(now - 11 * 60_000).toISOString()),
      expected, publicKeyPem, store, now,
    })).toEqual({ consumed: false, reason: "EXPIRED" });
    expect(writes).toBe(0);
  });

  it("uses the shared receipt max-age policy for replay expiry", async () => {
    const receipt = signedReceipt("nonce_shared_expiry_123456");
    let stored: AutomatedOwnerReviewReplayRecord | undefined;
    const store: AutomatedOwnerReviewReplayStore = {
      async insertIfAbsent(record) { stored = record; return true; },
    };
    await consumeAutomatedOwnerReviewReceipt({ receipt, expected, publicKeyPem, store, now });
    expect(stored?.expiresAt.getTime()).toBe(
      Date.parse(receipt.issuedAt) + AUTOMATED_OWNER_REVIEW_MAX_AGE_MS,
    );
  });

  it("allows only one winner under concurrent duplicate submissions", async () => {
    const store = memoryStore();
    const receipt = signedReceipt("nonce_12345678901234567890");
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      consumeAutomatedOwnerReviewReceipt({ receipt, expected, publicKeyPem, store, now }),
    ));
    expect(results.filter((result) => result.consumed)).toHaveLength(1);
  });

  it("rejects a forged signature without touching the store", async () => {
    let writes = 0;
    const store: AutomatedOwnerReviewReplayStore = {
      async insertIfAbsent() { writes += 1; return true; },
    };
    const receipt = signedReceipt("nonce_12345678901234567890");
    expect(await consumeAutomatedOwnerReviewReceipt({
      receipt: { ...receipt, signature: "A".repeat(86) },
      expected, publicKeyPem, store, now,
    })).toEqual({ consumed: false, reason: "INVALID_RECEIPT" });
    expect(writes).toBe(0);
  });

  it("rejects a changed PR head without touching the store", async () => {
    let writes = 0;
    const store: AutomatedOwnerReviewReplayStore = {
      async insertIfAbsent() { writes += 1; return true; },
    };
    expect(await consumeAutomatedOwnerReviewReceipt({
      receipt: signedReceipt("nonce_12345678901234567890"),
      expected: { ...expected, headSha: "e".repeat(40) },
      publicKeyPem, store, now,
    })).toEqual({ consumed: false, reason: "INVALID_RECEIPT" });
    expect(writes).toBe(0);
  });

  it("treats a different valid signature over the same nonce as replay", async () => {
    const store = memoryStore();
    const first = signedReceipt("nonce_12345678901234567890");
    const second = signedReceipt("nonce_12345678901234567890", new Date(now - 2000).toISOString());
    expect(await consumeAutomatedOwnerReviewReceipt({
      receipt: first, expected, publicKeyPem, store, now,
    })).toEqual({ consumed: true, reason: "CONSUMED" });
    expect(await consumeAutomatedOwnerReviewReceipt({
      receipt: second, expected, publicKeyPem, store, now,
    })).toEqual({ consumed: false, reason: "REPLAY_OR_DUPLICATE" });
  });
});
