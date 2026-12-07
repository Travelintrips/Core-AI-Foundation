import { describe, expect, it, vi } from "vitest";
import {
  createOwnerAtomicIntentDraft,
  OWNER_ATOMIC_DRAFT_INTENT,
  type AtomicIntentDraftInput,
  type AtomicIssueRow,
  type AtomicConsumeRow,
  type OwnerAtomicDraftStorePort,
  type OwnerAtomicDraftVerifierPorts,
} from "../engineeringReviewOwnerAtomicIntentDraft.js";
import { ENGINEERING_REVIEW_DRAFT_SCOPE } from "../engineeringReviewOwnerDraftPreflight.js";

const NOW_MS = Date.UTC(2026, 11, 4, 13);
const SOURCE = "6581745a9149ef5d6998b9f8ece11c697f5dba9c";
const DESIGN = "aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741";

function fixture(): AtomicIntentDraftInput {
  return {
    reviewId: "issue1947-draft-review",
    preflight: {
      server: {
        nodeEnv: "development", appEnv: "development",
        featureEnabled: "true",
        allowedOrigin: "https://dev.cstlogistic.co.id",
        expectedOwnerId: 1001, expectedSourceSha: SOURCE,
        expectedDesignSha256: DESIGN,
        protectedJobConflict: false,
      },
      request: {
        method: "POST", origin: "https://dev.cstlogistic.co.id",
        sessionCookie: "FAKE_NOT_A_REAL_SESSION_TOKEN",
        scope: ENGINEERING_REVIEW_DRAFT_SCOPE,
      },
      review: {
        reviewerAgent: "cst-engineering-reviewer",
        executorAgent: "gpt02-dev",
        sourceSha: SOURCE, designSha256: DESIGN,
        evidenceDigest: "b".repeat(64),
        recommendation: "APPROVED",
      },
    },
    csrfToken: "SYNTHETIC_CSRF_NOT_LIVE",
  };
}

function auth(): OwnerAtomicDraftVerifierPorts {
  return {
    verifySignedSession: vi.fn(async () => ({
      subject: 1001,
      issuedAtMs: NOW_MS - 10_000,
      expiresAtMs: NOW_MS + 180_000,
    })),
    loadCurrentInternalUser: vi.fn(async () => ({
      id: 1001, role: "owner", accountType: "internal", status: "active",
    })),
    verifyIndependentTechnicalReview: vi.fn(async () => true),
    verifySessionCsrf: vi.fn(async () => true),
  };
}

/**
 * Shared, synthetic transaction state. This simulates an ATOMIC port in one
 * process only; it is NOT a durable Postgres implementation or multi-process
 * proof. Server-side data is all synthetic. Never touches DEV DB.
 */
class FakeAtomicDraftStore implements OwnerAtomicDraftStorePort {
  rows = new Map<string, AtomicIssueRow>();
  intents: AtomicConsumeRow[] = [];
  issueMode: "ok" | "deny" | "throw" = "ok";
  consumeMode: "ok" | "throw" = "ok";
  auditInsertFails = false;

  async issueReplacingPrevious(row: AtomicIssueRow): Promise<"ISSUE_STORED" | "DENIED"> {
    if (this.issueMode === "throw") throw new Error("simulated_db_unavailable");
    if (this.issueMode === "deny") return "DENIED";
    this.rows.set(row.reviewId, { ...row });
    return "ISSUE_STORED";
  }

  async consumeAndAppendIntentOnce(row: AtomicConsumeRow):
    Promise<"INTENT_CAPTURED" | "EXPIRED_OR_REPLAYED" | "BINDING_MISMATCH"> {
    if (this.consumeMode === "throw") throw new Error("simulated_db_unavailable");
    const current = this.rows.get(row.reviewId);
    if (!current || current.expiresAtMs <= row.attemptedAtMs) {
      return "EXPIRED_OR_REPLAYED";
    }
    if (current.nonceSha256 !== row.nonceSha256 ||
        current.ownerId !== row.ownerId ||
        current.sessionSha256 !== row.sessionSha256 ||
        current.bindingSha256 !== row.bindingSha256) {
      // A deliberately conservative fake: burns a located challenge on mismatch.
      this.rows.delete(row.reviewId);
      return "BINDING_MISMATCH";
    }
    if (this.auditInsertFails) {
      // Simulate a transaction rollback; nonce must remain available.
      throw new Error("simulated_audit_insert_aborted_transaction");
    }
    this.rows.delete(row.reviewId);
    this.intents.push({ ...row });
    return "INTENT_CAPTURED";
  }
}

function neverAuthorize(r: {
  ownerApprovalRecorded: false; implementationAuthorized: false;
  mergePermitted: false; dispatchPermitted: false; releaseDecision: "NO_GO";
}) {
  expect(r.ownerApprovalRecorded).toBe(false);
  expect(r.implementationAuthorized).toBe(false);
  expect(r.mergePermitted).toBe(false);
  expect(r.dispatchPermitted).toBe(false);
  expect(r.releaseDecision).toBe("NO_GO");
}

describe("Issue1947 unmounted atomic Owner draft intent contract (NO DB)", () => {
  it("uses a synthetic atomic store to issue a 90-second nonce only", async () => {
    const row = await createOwnerAtomicIntentDraft(new FakeAtomicDraftStore(), auth())
      .issue(fixture(), NOW_MS);
    expect(row.code).toBe("DRAFT_NONCE_ISSUED");
    expect(row.nonce).toMatch(/^[0-9a-f]{48}$/);
    expect(row.expiresAtMs).toBe(NOW_MS + 90_000);
    neverAuthorize(row);
  });

  it("captures only a synthetic intent, with no approval", async () => {
    const store = new FakeAtomicDraftStore();
    const executor = createOwnerAtomicIntentDraft(store, auth());
    const input = fixture();
    const issue = await executor.issue(input, NOW_MS);
    const result = await executor.consume({
      ...input, nonce: issue.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 1000);
    expect(result.code).toBe("DRAFT_INTENT_CAPTURED");
    expect(result.ownerIntentCaptured).toBe(true);
    expect(store.intents).toHaveLength(1);
    neverAuthorize(result);
  });

  it("prevents replay after synthetic commit", async () => {
    const store = new FakeAtomicDraftStore(), authPort = auth();
    const a = createOwnerAtomicIntentDraft(store, authPort);
    const x = fixture(), issued = await a.issue(x, NOW_MS);
    const confirmation = { ...x, nonce: issued.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT };
    expect((await a.consume(confirmation, NOW_MS + 1)).code).toBe("DRAFT_INTENT_CAPTURED");
    expect((await a.consume(confirmation, NOW_MS + 2)).code).toBe("NONCE_EXPIRED_OR_REPLAYED");
    expect(store.intents).toHaveLength(1);
  });

  it("two synthetic replicas sharing one store have only one winner", async () => {
    const store = new FakeAtomicDraftStore(), a = createOwnerAtomicIntentDraft(store, auth());
    const b = createOwnerAtomicIntentDraft(store, auth());
    const data = fixture(), issued = await a.issue(data, NOW_MS);
    const confirmation = { ...data, nonce: issued.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT };
    const replies = await Promise.all([
      a.consume(confirmation, NOW_MS + 1),
      b.consume(confirmation, NOW_MS + 1),
    ]);
    expect(replies.filter((x) => x.code === "DRAFT_INTENT_CAPTURED")).toHaveLength(1);
    expect(replies.filter((x) => x.code === "NONCE_EXPIRED_OR_REPLAYED")).toHaveLength(1);
    expect(store.intents).toHaveLength(1);
    for (const item of replies) neverAuthorize(item);
  });

  it("new service object with shared synthetic store can consume after restart", async () => {
    const store = new FakeAtomicDraftStore();
    const data = fixture();
    const issue = await createOwnerAtomicIntentDraft(store, auth()).issue(data, NOW_MS);
    const newInstance = createOwnerAtomicIntentDraft(store, auth());
    const confirmed = await newInstance.consume({
      ...data, nonce: issue.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 10);
    expect(confirmed.code).toBe("DRAFT_INTENT_CAPTURED");
    neverAuthorize(confirmed);
  });

  it("audit write failure simulates rollback and does not consume nonce", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    const x = fixture(), issue = await service.issue(x, NOW_MS);
    const confirmation = { ...x, nonce: issue.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT };
    store.auditInsertFails = true;
    expect((await service.consume(confirmation, NOW_MS + 1)).code).toBe("STORE_UNAVAILABLE");
    expect(store.rows.size).toBe(1);
    expect(store.intents).toHaveLength(0);
    store.auditInsertFails = false;
    expect((await service.consume(confirmation, NOW_MS + 2)).code).toBe("DRAFT_INTENT_CAPTURED");
    expect(store.intents).toHaveLength(1);
  });

  it("denies a nonce after the 90-second deadline", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    const x = fixture(), issue = await service.issue(x, NOW_MS);
    const output = await service.consume({
      ...x, nonce: issue.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 90_001);
    expect(output.code).toBe("NONCE_EXPIRED_OR_REPLAYED");
    expect(store.intents).toHaveLength(0);
  });

  it("a later synthetic issue replaces prior nonce for same review", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    const x = fixture(), first = await service.issue(x, NOW_MS),
      second = await service.issue(x, NOW_MS + 1);
    expect(first.nonce).not.toBe(second.nonce);
    expect((await service.consume({
      ...x, nonce: first.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 2)).code).toBe("NONCE_BINDING_MISMATCH");
    // A wrong old nonce burns the currently pending challenge in this
    // intentionally conservative fake, so even the newer nonce is denied.
    expect((await service.consume({
      ...x, nonce: second.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 3)).code).toBe("NONCE_EXPIRED_OR_REPLAYED");
    expect(store.intents).toHaveLength(0);
  });

  it("rejects mismatched session fingerprint and burns located nonce", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    const x = fixture(), issue = await service.issue(x, NOW_MS);
    const changed = fixture();
    changed.preflight.request.sessionCookie = "ANOTHER_FAKE_SESSION";
    expect((await service.consume({
      ...changed, nonce: issue.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 1)).code).toBe("NONCE_BINDING_MISMATCH");
    expect(store.intents).toHaveLength(0);
  });

  it("rejects mismatched design evidence fingerprint", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    const x = fixture(), issue = await service.issue(x, NOW_MS);
    const changed = fixture();
    changed.preflight.review.evidenceDigest = "a".repeat(64);
    expect((await service.consume({
      ...changed, nonce: issue.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 1)).code).toBe("NONCE_BINDING_MISMATCH");
  });

  it("rejects actual REVISE before ever contacting storage", async () => {
    const store = new FakeAtomicDraftStore(), a = fixture();
    a.preflight.review.recommendation = "REVISE";
    const output = await createOwnerAtomicIntentDraft(store, auth()).issue(a, NOW_MS);
    expect(output.code).toBe("NOT_ELIGIBLE");
    expect(store.rows.size).toBe(0);
  });

  it("requires real Owner role; generic admin/manager cannot issue", async () => {
    const store = new FakeAtomicDraftStore(), mock = auth();
    mock.loadCurrentInternalUser = vi.fn(async () => ({
      id: 1001, role: "manager", accountType: "internal", status: "active",
    }));
    expect((await createOwnerAtomicIntentDraft(store, mock).issue(fixture(), NOW_MS)).code)
      .toBe("NOT_ELIGIBLE");
    expect(store.rows.size).toBe(0);
  });

  it("rejects missing CSRF and malformed request scope before storage", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    const wrongReview = fixture(); wrongReview.reviewId = "gpt02-relock";
    expect((await service.issue(wrongReview, NOW_MS)).code).toBe("REVIEW_SCOPE_INVALID");
    const noCsrf = fixture(); noCsrf.csrfToken = undefined;
    expect((await service.issue(noCsrf, NOW_MS)).code).toBe("NOT_ELIGIBLE");
    expect(store.rows.size).toBe(0);
  });

  it("rejects wrong intent and invalid nonce format without storage capture", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    const x = fixture(), issue = await service.issue(x, NOW_MS);
    expect((await service.consume({
      ...x, nonce: "invalid", intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 1)).code).toBe("NONCE_INVALID");
    expect((await service.consume({
      ...x, nonce: issue.nonce!, intent: "APPROVE_PRODUCTION",
    }, NOW_MS + 2)).code).toBe("INTENT_INVALID");
    expect(store.intents).toHaveLength(0);
  });

  it("fails closed when the store cannot issue or consume", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    store.issueMode = "throw";
    expect((await service.issue(fixture(), NOW_MS)).code).toBe("STORE_UNAVAILABLE");
    store.issueMode = "ok";
    const input = fixture(), issue = await service.issue(input, NOW_MS);
    store.consumeMode = "throw";
    expect((await service.consume({
      ...input, nonce: issue.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 1)).code).toBe("STORE_UNAVAILABLE");
  });

  it("never has an authorization flag even for a synthetic success", async () => {
    const store = new FakeAtomicDraftStore(), service = createOwnerAtomicIntentDraft(store, auth());
    const x = fixture(), issue = await service.issue(x, NOW_MS);
    const out = await service.consume({
      ...x, nonce: issue.nonce!, intent: OWNER_ATOMIC_DRAFT_INTENT,
    }, NOW_MS + 2);
    neverAuthorize(issue);
    neverAuthorize(out);
    expect(Object.keys(out)).not.toContain("approvalId");
    expect(Object.values(out)).not.toContain("APPROVED");
  });
});
