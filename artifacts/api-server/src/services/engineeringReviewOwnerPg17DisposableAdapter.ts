/**
 * CST-DEV Issue #1947 — UNMOUNTED PostgreSQL 17 disposable QA adapter.
 *
 * Strictly for the local, isolated qa_issue1947 fixture database. This is
 * NOT a live CST-DEV/PROD adapter, approval signer, migration, or app router.
 * The caller provides an already-connected test pool. No app DB import, env
 * secrets, outbound connection, or permission grants appear in this module.
 */
import type {
  AtomicConsumeRow,
  AtomicIssueRow,
  OwnerAtomicDraftStorePort,
} from "./engineeringReviewOwnerAtomicIntentDraft.js";

export interface DisposablePgQueryResult {
  rows: Record<string, unknown>[];
}
export interface DisposablePgClient {
  query(sql: string, values?: readonly unknown[]): Promise<DisposablePgQueryResult>;
  release(): void;
}
export interface DisposablePgPool {
  connect(): Promise<DisposablePgClient>;
}

const DATABASE = "qa_issue1947";
const ROLE = "qa_issue1947_caller";
const HEX_SHA64 = /^[a-f0-9]{64}$/;
const REVIEW = /^issue1947-[a-z0-9][a-z0-9-]{2,60}$/;

/**
 * Verify the SAME checked-out session is used for the eventual operation.
 * Both session_user (actual LOGIN principal) and current_user (effective role)
 * must match. An elevated postgres session using SET ROLE must be denied.
 * inet_server_addr() IS NULL means the PostgreSQL connection is a Unix
 * domain socket, not that Docker isolation itself has been audited.
 */
async function withLocalFixture<T>(
  pool: DisposablePgPool,
  work: (client: DisposablePgClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    const r = await client.query(
      "SELECT current_database() AS db_name, inet_server_addr() IS NULL AS socket_only, current_user AS actor, session_user AS login_actor",
    );
    const row = r.rows[0];
    if (r.rows.length !== 1 ||
        row?.["db_name"] !== DATABASE ||
        row?.["socket_only"] !== true ||
        row?.["actor"] !== ROLE ||
        row?.["login_actor"] !== ROLE) {
      throw new Error("ISSUE1947_DISPOSABLE_DATABASE_IDENTITY_DENIED");
    }
    return await work(client);
  } finally {
    client.release();
  }
}

function validRow(
  reviewId: string, ownerId: number, nonce: string,
  session: string, binding: string,
): boolean {
  return REVIEW.test(reviewId) &&
    Number.isSafeInteger(ownerId) && ownerId > 0 &&
    HEX_SHA64.test(nonce) &&
    HEX_SHA64.test(session) &&
    HEX_SHA64.test(binding);
}

/**
 * The underlying fixture uses a single PostgreSQL function call per action.
 * A successful SQL statement is one transaction in PostgreSQL autocommit
 * mode. Do NOT wrap this in a caller-managed uncommitted transaction.
 *
 * Any unknown result, transport interruption, rollback, or uncertainty
 * fails closed. In particular, NO blind retry or Owner approval is made.
 */
export function createPg17DisposableAtomicDraftStore(
  pool: DisposablePgPool,
): OwnerAtomicDraftStorePort {
  return {
    async issueReplacingPrevious(row: AtomicIssueRow): Promise<"ISSUE_STORED" | "DENIED"> {
      if (!validRow(
        row.reviewId, row.ownerId, row.nonceSha256,
        row.sessionSha256, row.bindingSha256,
      ) || !Number.isFinite(row.expiresAtMs)) return "DENIED";

      try {
        return await withLocalFixture(pool, async (client) => {
          const r = await client.query(
            "SELECT qa_issue1947.issue_nonce($1::text,$2::integer,$3::text,$4::text,$5::text,to_timestamp($6::double precision / 1000.0)) AS outcome",
            [
              row.reviewId, row.ownerId, row.nonceSha256,
              row.sessionSha256, row.bindingSha256, row.expiresAtMs,
            ],
          );
          return r.rows.length === 1 && r.rows[0]?.["outcome"] === "ISSUED"
            ? "ISSUE_STORED" : "DENIED";
        });
      } catch {
        // Lost response may mean committed issue; do NOT retry blindly.
        return "DENIED";
      }
    },

    async consumeAndAppendIntentOnce(
      row: AtomicConsumeRow,
    ): Promise<"INTENT_CAPTURED" | "EXPIRED_OR_REPLAYED" | "BINDING_MISMATCH"> {
      if (!validRow(
        row.reviewId, row.ownerId, row.nonceSha256,
        row.sessionSha256, row.bindingSha256,
      ) || !Number.isFinite(row.attemptedAtMs) ||
        row.intent !== "ACKNOWLEDGE_DRAFT_REVIEW_ONLY") {
        return "EXPIRED_OR_REPLAYED";
      }

      try {
        return await withLocalFixture(pool, async (client) => {
          // QA PostgreSQL function enforces expiry via DB server clock.
          // Callers cannot inject a test hold or audit-failure toggle.
          const r = await client.query(
            "SELECT qa_issue1947.consume_nonce($1::text,$2::integer,$3::text,$4::text,$5::text,false,0) AS outcome",
            [
              row.reviewId, row.ownerId, row.nonceSha256,
              row.sessionSha256, row.bindingSha256,
            ],
          );
          const outcome = r.rows.length === 1 ? r.rows[0]?.["outcome"] : null;
          if (outcome === "DRAFT_INTENT_CAPTURED") return "INTENT_CAPTURED";
          if (outcome === "BINDING_MISMATCH") return "BINDING_MISMATCH";
          return "EXPIRED_OR_REPLAYED";
        });
      } catch {
        // Uncertain commit => never retry or claim success.
        return "EXPIRED_OR_REPLAYED";
      }
    },
  };
}
