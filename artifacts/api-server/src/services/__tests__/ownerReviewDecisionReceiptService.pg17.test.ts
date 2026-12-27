import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createHash, randomUUID } from "node:crypto";

const shared = vi.hoisted(() => ({ pool: null as any }));
vi.mock("@workspace/db", async () => {
  const [{ createRequire }, { drizzle }, schema] = await Promise.all([
    import("node:module"),
    import("drizzle-orm/node-postgres"),
    import("@workspace/db/schema"),
  ]);
  const url = process.env["OWNER_REVIEW_PG17_URL"];
  if (!url) {
    // The integration suite is explicitly skipped in ordinary CI. Do not fail
    // module evaluation merely because no disposable PG17 URL was provided.
    shared.pool = null;
    return { db: null, internalUsersTable: schema.internalUsersTable };
  }
  const requireForDb = createRequire(
    new URL("../../../../../lib/db/package.json", import.meta.url),
  );
  const { Pool } = requireForDb("pg") as {
    Pool: new (options: Record<string, unknown>) => any;
  };
  shared.pool = new Pool({
    connectionString: url,
    max: 8,
    application_name: "owner-review-pg17-disposable-test",
  });
  return {
    db: drizzle(shared.pool, { schema }),
    internalUsersTable: schema.internalUsersTable,
  };
});

import {
  consumeOwnerReviewOtpChallenge,
  issueOwnerReviewOtpChallenge,
} from "../ownerReviewDecisionReceiptService.js";

const enabled = Boolean(process.env["OWNER_REVIEW_PG17_URL"]);
const runId = process.env["OWNER_REVIEW_PG17_RUN_ID"] ?? "";
const ownerEmail = `owner-${runId}@example.test`;
const ownerSession = `synthetic-owner-session-${runId}`;
const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const reviewInput = (suffix: string) => ({
  reviewId: `PR-OWNER-${suffix}`,
  sourceSha: sha1(`source:${runId}:${suffix}`),
  manifestSha256: sha256(`manifest:${runId}:${suffix}`),
  reviewerReportSha256: sha256(`report:${runId}:${suffix}`),
  reviewerRunRef: `native-review-run-${suffix}`,
  reviewerVerdict: "PASS_SOURCE_ONLY",
  decision: "APPROVED_DESIGN_ONLY",
});

function selectTarget(suffix: string) {
  const target = reviewInput(suffix);
  process.env["OWNER_REVIEW_TARGET_REVIEW_ID"] = target.reviewId;
  process.env["OWNER_REVIEW_TARGET_SOURCE_SHA"] = target.sourceSha;
  process.env["OWNER_REVIEW_TARGET_MANIFEST_SHA256"] = target.manifestSha256;
  process.env["OWNER_REVIEW_TARGET_REVIEWER_REPORT_SHA256"] =
    target.reviewerReportSha256;
  process.env["OWNER_REVIEW_TARGET_REVIEWER_RUN_REF"] = target.reviewerRunRef;
  process.env["OWNER_REVIEW_TARGET_REVIEWER_VERDICT"] = target.reviewerVerdict;
  return { reviewId: target.reviewId, decision: target.decision };
}

let owner: any;

beforeAll(async () => {
  if (!enabled) return;
  const parsedUrl = new URL(process.env["OWNER_REVIEW_PG17_URL"]!);
  if (
    parsedUrl.hostname !== "127.0.0.1" ||
    parsedUrl.port !== "55497" ||
    parsedUrl.username !== "qa" ||
    parsedUrl.pathname !== "/qa" ||
    !runId
  ) {
    throw new Error("OWNER_REVIEW_PG17_TARGET_NOT_RUN_OWNED");
  }
  const identity = await shared.pool
    .query(`SELECT current_database() AS db, current_user AS role,
    inet_server_port() AS port, current_setting('server_version_num')::int AS version,
    (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
    shobj_description(oid, 'pg_database') AS marker
    FROM pg_database WHERE datname=current_database()`);
  const row = identity.rows[0];
  if (
    row.db !== "qa" ||
    row.role !== "qa" ||
    row.port !== 5432 ||
    row.superuser !== true ||
    row.version < 170000 ||
    row.version >= 180000 ||
    row.marker !== `OWNER_REVIEW_PG17_TEST_RUN:${runId}`
  ) {
    throw new Error("OWNER_REVIEW_PG17_TARGET_NOT_RUN_OWNED");
  }
  const inserted = await shared.pool.query(
    "INSERT INTO ai_platform.internal_users(email,password_hash,role,account_type,status,must_change_password) VALUES ($1,'synthetic','owner','internal','active',false) RETURNING *",
    [ownerEmail],
  );
  owner = {
    id: inserted.rows[0].id,
    email: inserted.rows[0].email,
    role: inserted.rows[0].role,
    accountType: inserted.rows[0].account_type,
    status: inserted.rows[0].status,
    mustChangePassword: inserted.rows[0].must_change_password,
  };
  process.env["APP_ENV"] = "development";
  process.env["OWNER_REVIEW_OTP_PEPPER"] =
    "disposable-pg17-owner-review-pepper-with-32-byte-minimum";
});

beforeEach(async () => {
  if (!enabled) return;
  await shared.pool.query(
    "UPDATE ai_platform.internal_users SET role='owner',status='active',account_type='internal',email=$2 WHERE id=$1",
    [owner.id, ownerEmail],
  );
});

afterAll(async () => {
  if (!enabled) return;
  // Receipts are intentionally immutable; the disposable PG17 database is dropped by the QA runner.
  await shared.pool.end();
});

describe.skipIf(!enabled)(
  "Owner review decision receipt on disposable PostgreSQL 17",
  () => {
    it("grants the runtime role only the challenge state columns and no receipt mutation privileges", async () => {
      const result = await shared.pool.query(`SELECT
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','SELECT') AS challenge_select,
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','INSERT') AS challenge_insert,
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','UPDATE') AS challenge_table_update,
      has_column_privilege('service_role','ai_platform.owner_review_otp_challenges','attempts','UPDATE') AS attempts_update,
      has_column_privilege('service_role','ai_platform.owner_review_otp_challenges','consumed_at','UPDATE') AS consumed_update,
      has_column_privilege('service_role','ai_platform.owner_review_otp_challenges','source_sha','UPDATE') AS source_update,
      has_table_privilege('service_role','ai_platform.owner_review_decision_receipts','INSERT') AS receipt_insert,
      has_table_privilege('service_role','ai_platform.owner_review_decision_receipts','UPDATE') AS receipt_update,
      has_table_privilege('service_role','ai_platform.owner_review_decision_receipts','DELETE') AS receipt_delete`);
      expect(result.rows[0]).toEqual({
        challenge_select: true,
        challenge_insert: true,
        challenge_table_update: false,
        attempts_update: true,
        consumed_update: true,
        source_update: false,
        receipt_insert: true,
        receipt_update: false,
        receipt_delete: false,
      });
    });

    it("stores only HMAC/fingerprints and appends one canonical DESIGN_ONLY receipt", async () => {
      const input = selectTarget("ONE");
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        input,
      );
      const stored = await shared.pool.query(
        "SELECT otp_hmac,session_fingerprint,owner_email_fingerprint FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
        [challenge.id],
      );
      expect(stored.rows[0].otp_hmac).not.toContain(challenge.code);
      expect(stored.rows[0].session_fingerprint).not.toContain(ownerSession);
      expect(stored.rows[0].owner_email_fingerprint).not.toContain(ownerEmail);

      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(
        createHash("sha256").update(result.payloadCanonical).digest("hex"),
      ).toBe(result.payloadSha256);
      const rows = await shared.pool.query(
        "SELECT decision,purpose,payload_sha256,payload_canonical FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
        [challenge.id],
      );
      expect(rows.rowCount).toBe(1);
      expect(rows.rows[0].decision).toBe("APPROVED_DESIGN_ONLY");
      expect(rows.rows[0].purpose).toBe("DESIGN_ONLY");
      expect(rows.rows[0].payload_sha256).toBe(result.payloadSha256);
      expect(
        JSON.parse(rows.rows[0].payload_canonical).releaseDecision,
      ).toBeUndefined();
      await expect(
        shared.pool.query(
          "UPDATE ai_platform.owner_review_decision_receipts SET decision='REJECTED' WHERE challenge_id=$1",
          [challenge.id],
        ),
      ).rejects.toThrow(/append-only/);
      await expect(
        shared.pool.query(
          "DELETE FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
          [challenge.id],
        ),
      ).rejects.toThrow(/append-only/);
      await expect(
        shared.pool.query(
          "TRUNCATE ai_platform.owner_review_decision_receipts",
        ),
      ).rejects.toThrow(/append-only/);
      const replay = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(replay).toEqual({ ok: false, reason: "already_consumed" });
    });

    it("serializes concurrent consumption to exactly one receipt", async () => {
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        selectTarget("RACE"),
      );
      const outcomes = await Promise.all([
        consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
        consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
      ]);
      expect(outcomes.filter((x) => x.ok)).toHaveLength(1);
      expect(
        outcomes.filter((x) => !x.ok && x.reason === "already_consumed"),
      ).toHaveLength(1);
      const count = await shared.pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
        [challenge.id],
      );
      expect(count.rows[0].count).toBe(1);
    });

    it("limits wrong codes to five attempts and invalidates the challenge", async () => {
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        selectTarget("WRONG"),
      );
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const result = await consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: "00000000",
          owner,
          sessionCookie: ownerSession,
        });
        expect(result).toEqual({ ok: false, reason: "wrong_code" });
      }
      const final = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(final).toEqual({ ok: false, reason: "attempts_exhausted" });
      const count = await shared.pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
        [challenge.id],
      );
      expect(count.rows[0].count).toBe(0);
    });

    it("denies after Owner role is demoted between issue and consume", async () => {
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        selectTarget("DEMOTE"),
      );
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET role='admin' WHERE id=$1",
        [owner.id],
      );
      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result).toEqual({ ok: false, reason: "owner_inactive" });
      const count = await shared.pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
        [challenge.id],
      );
      expect(count.rows[0].count).toBe(0);
    });

    it("rejects a different session even when the OTP is correct", async () => {
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        selectTarget("SESSION"),
      );
      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: "different-session",
      });
      expect(result).toEqual({ ok: false, reason: "binding_mismatch" });
    });

    it("uses database time to reject an expired challenge", async () => {
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        selectTarget("EXPIRED"),
      );
      await shared.pool.query(
        "UPDATE ai_platform.owner_review_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [challenge.id],
      );
      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result).toEqual({ ok: false, reason: "expired" });
    });

    it("rolls back challenge consumption when the append-only receipt insert conflicts", async () => {
      const input = selectTarget("ROLLBACK");
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        input,
      );
      const dummyId = randomUUID();
      const otherOwner = await shared.pool.query(
        "SELECT id FROM ai_platform.internal_users WHERE email='owner@example.test'",
      );
      const dummyOwnerId = otherOwner.rows[0].id;
      const nonceHash = createHash("sha256").update(dummyId).digest("hex");
      const target = {
        sourceSha: process.env["OWNER_REVIEW_TARGET_SOURCE_SHA"],
        manifestSha256: process.env["OWNER_REVIEW_TARGET_MANIFEST_SHA256"],
        reportSha256: process.env["OWNER_REVIEW_TARGET_REVIEWER_REPORT_SHA256"],
      };
      await shared.pool.query(
        `INSERT INTO ai_platform.owner_review_otp_challenges
       (id,owner_user_id,owner_email_fingerprint,session_fingerprint,project,environment,review_id,source_sha,manifest_sha256,reviewer_report_sha256,reviewer_run_ref,reviewer_verdict,decision,purpose,otp_hmac,nonce_hash,attempts,expires_at)
       VALUES ($1,$2,$3,$4,'CST-DEV','development',$5,$6,$7,$8,'rollback-run','PASS_SOURCE_ONLY','REJECTED','DESIGN_ONLY',$9,$10,0,clock_timestamp()+interval '5 minutes')`,
        [
          dummyId,
          dummyOwnerId,
          "a".repeat(64),
          "b".repeat(64),
          input.reviewId,
          target.sourceSha,
          target.manifestSha256,
          target.reportSha256,
          "f".repeat(64),
          nonceHash,
        ],
      );
      await shared.pool.query(
        `INSERT INTO ai_platform.owner_review_decision_receipts
       (id,challenge_id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,payload_canonical,payload_sha256)
       VALUES ($1,$2,$3,'REJECTED','DESIGN_ONLY',$4,$5,$6,'{}',$7)`,
        [
          randomUUID(),
          dummyId,
          dummyOwnerId,
          target.sourceSha,
          target.manifestSha256,
          target.reportSha256,
          "e".repeat(64),
        ],
      );
      await expect(
        consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
      ).rejects.toThrow(/Failed query: insert into/);
      const state = await shared.pool.query(
        "SELECT consumed_at FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
        [challenge.id],
      );
      expect(state.rows[0].consumed_at).toBeNull();
    });

    it("invalidates a prior active challenge for the same exact review revision", async () => {
      const input = selectTarget("REPLACE");
      const first = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        input,
      );
      const second = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        input,
      );
      const firstState = await shared.pool.query(
        "SELECT invalidated_at FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
        [first.id],
      );
      expect(firstState.rows[0].invalidated_at).not.toBeNull();
      const result = await consumeOwnerReviewOtpChallenge({
        id: first.id,
        code: first.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result).toEqual({ ok: false, reason: "invalidated" });
      expect(second.id).not.toBe(first.id);
    });
  },
);
