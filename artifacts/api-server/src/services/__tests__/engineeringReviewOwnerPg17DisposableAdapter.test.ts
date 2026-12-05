import { describe, expect, it, vi } from "vitest";
import {
  createPg17DisposableAtomicDraftStore,
  type DisposablePgClient,
  type DisposablePgPool,
} from "../engineeringReviewOwnerPg17DisposableAdapter.js";
import type {
  AtomicIssueRow,
  AtomicConsumeRow,
} from "../engineeringReviewOwnerAtomicIntentDraft.js";

const ISSUE: AtomicIssueRow = {
  reviewId: "issue1947-dev-qa-only",
  ownerId: 1001,
  nonceSha256: "a".repeat(64),
  sessionSha256: "b".repeat(64),
  bindingSha256: "c".repeat(64),
  expiresAtMs: Date.UTC(2026, 11, 4, 13, 30, 0),
};
const CONSUME: AtomicConsumeRow = {
  reviewId: ISSUE.reviewId,
  ownerId: ISSUE.ownerId,
  nonceSha256: ISSUE.nonceSha256,
  sessionSha256: ISSUE.sessionSha256,
  bindingSha256: ISSUE.bindingSha256,
  attemptedAtMs: Date.UTC(2026, 11, 4, 13, 29, 0),
  intent: "ACKNOWLEDGE_DRAFT_REVIEW_ONLY",
};

function fakePool(options: {
  database?: string;
  socket?: boolean;
  actor?: string;
  sessionActor?: string;
  issueOutcome?: unknown;
  consumeOutcome?: unknown;
  failOnQuery?: number;
} = {}) {
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = [];
  let releases = 0;
  const client: DisposablePgClient = {
    query: vi.fn(async (sql, values) => {
      calls.push({ sql, values });
      if (options.failOnQuery === calls.length) throw Error("synthetic database failure");
      if (sql.includes("current_database()")) return {
        rows: [{
          db_name: options.database ?? "qa_issue1947",
          socket_only: options.socket ?? true,
          actor: options.actor ?? "qa_issue1947_caller",
          login_actor: options.sessionActor ?? options.actor ?? "qa_issue1947_caller",
        }],
      };
      if (sql.includes("issue_nonce(")) return {
        rows: [{ outcome: Object.hasOwn(options, "issueOutcome") ? options.issueOutcome : "ISSUED" }],
      };
      if (sql.includes("consume_nonce(")) return {
        rows: [{ outcome: options.consumeOutcome ?? "DRAFT_INTENT_CAPTURED" }],
      };
      throw Error("unexpected mock query");
    }),
    release: vi.fn(() => { releases += 1; }),
  };
  const pool: DisposablePgPool = {
    connect: vi.fn(async () => client),
  };
  return { pool, calls, get releases() { return releases; } };
}

describe("Issue #1947 PostgreSQL 17 disposable adapter — UNMOUNTED TEST ONLY", () => {
  it("issues a synthetic nonce using positional parameters, checked-out socket client and exact QA role", async () => {
    const f = fakePool();
    const result = await createPg17DisposableAtomicDraftStore(f.pool).issueReplacingPrevious(ISSUE);
    expect(result).toBe("ISSUE_STORED");
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]?.sql).toContain("current_database()");
    expect(f.calls[0]?.sql).toContain("session_user");
    expect(f.calls[1]?.sql).toContain("qa_issue1947.issue_nonce($1");
    expect(f.calls[1]?.values).toEqual([
      ISSUE.reviewId, ISSUE.ownerId, ISSUE.nonceSha256,
      ISSUE.sessionSha256, ISSUE.bindingSha256, ISSUE.expiresAtMs,
    ]);
    expect(f.releases).toBe(1);
  });

  it.each([
    { database: "postgres", socket: true, actor: "qa_issue1947_caller" },
    { database: "qa_issue1947", socket: false, actor: "qa_issue1947_caller" },
    { database: "qa_issue1947", socket: true, actor: "postgres" },
    { database: "qa_issue1947", socket: true, actor: "aicore_dev_runtime" },
  ])("denies wrong database, network or role BEFORE any mutation", async (cfg) => {
    const f = fakePool(cfg);
    expect(await createPg17DisposableAtomicDraftStore(f.pool).issueReplacingPrevious(ISSUE))
      .toBe("DENIED");
    expect(f.calls).toHaveLength(1);
    expect(f.releases).toBe(1);
  });

  it("rejects postgres session impersonation via SET ROLE even when current_user is caller", async () => {
    const f = fakePool({
      database: "qa_issue1947", socket: true,
      actor: "qa_issue1947_caller", sessionActor: "postgres",
    });
    const adapter = createPg17DisposableAtomicDraftStore(f.pool);
    expect(await adapter.issueReplacingPrevious(ISSUE)).toBe("DENIED");
    expect(await adapter.consumeAndAppendIntentOnce(CONSUME)).toBe("EXPIRED_OR_REPLAYED");
    expect(f.calls).toHaveLength(2);
    expect(f.releases).toBe(2);
  });

  it("rejects malformed nonce/review/owner or nonsensical expiry without any connection", async () => {
    const f = fakePool();
    const store = createPg17DisposableAtomicDraftStore(f.pool);
    expect(await store.issueReplacingPrevious({ ...ISSUE, nonceSha256: "g".repeat(64) }))
      .toBe("DENIED");
    expect(await store.issueReplacingPrevious({ ...ISSUE, reviewId: "GPT02_RELOCK" }))
      .toBe("DENIED");
    expect(await store.issueReplacingPrevious({ ...ISSUE, ownerId: 0 }))
      .toBe("DENIED");
    expect(await store.issueReplacingPrevious({ ...ISSUE, expiresAtMs: Number.NaN }))
      .toBe("DENIED");
    expect(f.pool.connect).not.toHaveBeenCalled();
  });

  it("maps rejected or unknown issue outcomes to DENIED, never approval", async () => {
    for (const issueOutcome of ["ALREADY_FINAL", "SCOPE_OR_EXPIRY_INVALID", "GO", null]) {
      const f = fakePool({ issueOutcome });
      expect(await createPg17DisposableAtomicDraftStore(f.pool).issueReplacingPrevious(ISSUE))
        .toBe("DENIED");
      expect(f.releases).toBe(1);
    }
  });

  it("consumes only a TEST-ONLY intent via parameterized SQL with no caller-provided SQL toggles", async () => {
    const f = fakePool();
    expect(await createPg17DisposableAtomicDraftStore(f.pool).consumeAndAppendIntentOnce(CONSUME))
      .toBe("INTENT_CAPTURED");
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]?.sql).toContain("qa_issue1947.consume_nonce($1");
    expect(f.calls[1]?.sql).toContain("false,0");
    expect(f.calls[1]?.values).toEqual([
      CONSUME.reviewId, CONSUME.ownerId, CONSUME.nonceSha256,
      CONSUME.sessionSha256, CONSUME.bindingSha256,
    ]);
    expect(f.releases).toBe(1);
  });

  it("maps binding mismatch and replay without upgrading authority", async () => {
    const mismatch = fakePool({ consumeOutcome: "BINDING_MISMATCH" });
    expect(await createPg17DisposableAtomicDraftStore(mismatch.pool).consumeAndAppendIntentOnce(CONSUME))
      .toBe("BINDING_MISMATCH");
    const expired = fakePool({ consumeOutcome: "EXPIRED_OR_REPLAYED" });
    expect(await createPg17DisposableAtomicDraftStore(expired.pool).consumeAndAppendIntentOnce(CONSUME))
      .toBe("EXPIRED_OR_REPLAYED");
  });

  it("rejects wrong intent, invalid nonce or invalid attempt time before connecting", async () => {
    const f = fakePool();
    const store = createPg17DisposableAtomicDraftStore(f.pool);
    expect(await store.consumeAndAppendIntentOnce({
      ...CONSUME, intent: "APPROVE_PRODUCTION" as typeof CONSUME.intent,
    })).toBe("EXPIRED_OR_REPLAYED");
    expect(await store.consumeAndAppendIntentOnce({
      ...CONSUME, nonceSha256: "z".repeat(64),
    })).toBe("EXPIRED_OR_REPLAYED");
    expect(await store.consumeAndAppendIntentOnce({
      ...CONSUME, attemptedAtMs: Number.NaN,
    })).toBe("EXPIRED_OR_REPLAYED");
    expect(f.pool.connect).not.toHaveBeenCalled();
  });

  it("a database exception or uncertain COMMIT never yields capture or retries", async () => {
    const f = fakePool({ failOnQuery: 2 });
    const store = createPg17DisposableAtomicDraftStore(f.pool);
    expect(await store.consumeAndAppendIntentOnce(CONSUME)).toBe("EXPIRED_OR_REPLAYED");
    expect(f.calls).toHaveLength(2);
    expect(f.releases).toBe(1);
  });

  it("a lost connection before identity check fails closed", async () => {
    const f = fakePool({ failOnQuery: 1 });
    const store = createPg17DisposableAtomicDraftStore(f.pool);
    expect(await store.issueReplacingPrevious(ISSUE)).toBe("DENIED");
    expect(f.calls).toHaveLength(1);
    expect(f.releases).toBe(1);
  });

  it("never includes Owner approval, signing, worker or deployment methods", async () => {
    const store = createPg17DisposableAtomicDraftStore(fakePool().pool);
    expect(Object.keys(store).sort()).toEqual(["consumeAndAppendIntentOnce", "issueReplacingPrevious"]);
    expect(JSON.stringify(store)).not.toContain("APPROVED");
  });
});
