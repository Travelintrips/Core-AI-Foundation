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
  activateOwnerReviewOtpChallenge,
  getOwnerReviewTargetVersion,
  getOwnerReviewTarget,
  getOwnerReviewReceiptByChallenge,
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
  return { reviewId: target.reviewId, decision: target.decision, targetVersion: getOwnerReviewTargetVersion(getOwnerReviewTarget()) };
}

let owner: any;
let otherOwner: any;
async function issueActivated(owner: any, sessionCookie: string, input: ReturnType<typeof selectTarget>) {
  const challenge = await issueOwnerReviewOtpChallenge(owner, sessionCookie, input);
  expect(await activateOwnerReviewOtpChallenge({
    id: challenge.id, owner, sessionCookie, targetVersion: input.targetVersion,
  })).toBe(true);
  return challenge;
}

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
  const other = await shared.pool.query(
    "INSERT INTO ai_platform.internal_users(email,password_hash,role,account_type,status,must_change_password) VALUES ($1,'synthetic','owner','internal','active',false) RETURNING *",
    [`other-${runId}@example.test`],
  );
  otherOwner = { ...owner, id: other.rows[0].id, email: other.rows[0].email };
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
      const challenge = await issueActivated(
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
      expect(await getOwnerReviewReceiptByChallenge({
        id: challenge.id, owner, sessionCookie: ownerSession,
      })).toEqual(result);
      expect(await getOwnerReviewReceiptByChallenge({
        id: challenge.id, owner, sessionCookie: "other-session",
      })).toBeNull();
      await shared.pool.query("UPDATE ai_platform.internal_users SET role='admin' WHERE id=$1", [owner.id]);
      expect(await consumeOwnerReviewOtpChallenge({
        id: challenge.id, code: challenge.code, owner, sessionCookie: ownerSession,
      })).toEqual({ ok: false, reason: "owner_inactive" });
      const terminal = await shared.pool.query("SELECT consumed_at, invalidated_at FROM ai_platform.owner_review_otp_challenges WHERE id=$1", [challenge.id]);
      expect(terminal.rows[0].consumed_at).not.toBeNull();
      expect(terminal.rows[0].invalidated_at).toBeNull();
    });

    it("serializes concurrent consumption to exactly one receipt", async () => {
      const challenge = await issueActivated(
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
      const challenge = await issueActivated(
        owner,
        ownerSession,
        selectTarget("WRONG"),
      );
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const result = await consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code === "00000000" ? "00000001" : "00000000",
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
      const challenge = await issueActivated(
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
      const challenge = await issueActivated(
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
      expect(result).toEqual({ ok: false, reason: "not_found" });
    });

    it("uses database time to reject an expired challenge", async () => {
      const challenge = await issueActivated(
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

    it("rolls back a receipt inserted before challenge consumption fails", async () => {
      const challenge = await issueActivated(owner, ownerSession, selectTarget("ROLLBACK"));
      await shared.pool.query(`CREATE FUNCTION ai_platform.qa_fail_consume() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.consumed_at IS NOT NULL THEN
            IF NOT EXISTS (SELECT 1 FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=NEW.id) THEN
              RAISE EXCEPTION 'QA receipt not inserted before failure';
            END IF;
            RAISE EXCEPTION 'QA injected failure after receipt insert';
          END IF;
          RETURN NEW;
        END; $$;
        CREATE TRIGGER qa_fail_consume BEFORE UPDATE OF consumed_at ON ai_platform.owner_review_otp_challenges
        FOR EACH ROW EXECUTE FUNCTION ai_platform.qa_fail_consume();`);
      try {
        await expect(consumeOwnerReviewOtpChallenge({
          id: challenge.id, code: challenge.code, owner, sessionCookie: ownerSession,
        })).rejects.toMatchObject({
          cause: expect.objectContaining({ message: "QA injected failure after receipt insert" }),
        });
        const state = await shared.pool.query(
          "SELECT consumed_at, (SELECT count(*)::int FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1) AS receipts FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
          [challenge.id],
        );
        expect(state.rows[0]).toEqual({ consumed_at: null, receipts: 0 });
      } finally {
        await shared.pool.query("DROP TRIGGER qa_fail_consume ON ai_platform.owner_review_otp_challenges; DROP FUNCTION ai_platform.qa_fail_consume()");
      }
      expect((await consumeOwnerReviewOtpChallenge({
        id: challenge.id, code: challenge.code, owner, sessionCookie: ownerSession,
      })).ok).toBe(true);
    });

    it("does not consume pending transport or a superseded target", async () => {
      const input = selectTarget("PENDING");
      const challenge = await issueOwnerReviewOtpChallenge(owner, ownerSession, input);
      const confirm = () => consumeOwnerReviewOtpChallenge({
        id: challenge.id, code: challenge.code, owner, sessionCookie: ownerSession,
      });
      expect(await confirm()).toEqual({ ok: false, reason: "transport_not_accepted" });
      expect(await activateOwnerReviewOtpChallenge({
        id: challenge.id, owner, sessionCookie: ownerSession, targetVersion: input.targetVersion,
      })).toBe(true);
      process.env["OWNER_REVIEW_TARGET_MANIFEST_SHA256"] = "7".repeat(64);
      await expect(issueOwnerReviewOtpChallenge(owner, ownerSession, input)).rejects.toThrow(/SUPERSEDED/);
      expect(await confirm()).toEqual({ ok: false, reason: "target_superseded" });
    });

    it("does not mutate another Owner challenge when caller is demoted", async () => {
      const challenge = await issueActivated(otherOwner, "other-session", selectTarget("OTHER"));
      await shared.pool.query("UPDATE ai_platform.internal_users SET role='admin' WHERE id=$1", [owner.id]);
      expect(await consumeOwnerReviewOtpChallenge({
        id: challenge.id, code: challenge.code, owner, sessionCookie: ownerSession,
      })).toEqual({ ok: false, reason: "not_found" });
      const state = await shared.pool.query("SELECT consumed_at, invalidated_at, attempts FROM ai_platform.owner_review_otp_challenges WHERE id=$1", [challenge.id]);
      expect(state.rows[0]).toEqual({ consumed_at: null, invalidated_at: null, attempts: 0 });
    });

    it("resolves a cross-Owner revision race without leaking the other receipt", async () => {
      const input = selectTarget("CROSS_RACE");
      const first = await issueActivated(owner, ownerSession, input);
      const second = await issueActivated(otherOwner, "other-session", input);
      const outcomes = await Promise.all([
        consumeOwnerReviewOtpChallenge({ id: first.id, code: first.code, owner, sessionCookie: ownerSession }),
        consumeOwnerReviewOtpChallenge({ id: second.id, code: second.code, owner: otherOwner, sessionCookie: "other-session" }),
      ]);
      expect(outcomes.filter((x) => x.ok)).toHaveLength(1);
      expect(outcomes.filter((x) => !x.ok)).toEqual([{ ok: false, reason: "decision_already_recorded" }]);
      expect(await getOwnerReviewReceiptByChallenge({ id: first.id, owner: otherOwner, sessionCookie: "other-session" })).toBeNull();
    });

    it("rejects an unconsumed receipt direct insert by service_role", async () => {
      const challenge = await issueActivated(owner, ownerSession, selectTarget("DB_GUARD"));
      const client = await shared.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await client.query(`INSERT INTO ai_platform.owner_review_decision_receipts
          (id,challenge_id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,payload_canonical,payload_sha256)
          SELECT $2,id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,'{}',$3
          FROM ai_platform.owner_review_otp_challenges WHERE id=$1`, [challenge.id, randomUUID(), sha256("{}")]);
        await expect(client.query("COMMIT")).rejects.toThrow(/challenge binding mismatch/);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
      expect(await getOwnerReviewReceiptByChallenge({ id: challenge.id, owner, sessionCookie: ownerSession })).toBeNull();
    });

    it("rejects mismatched receipt and orphan consumption by service_role", async () => {
      const challenge = await issueActivated(owner, ownerSession, selectTarget("DB_MISMATCH"));
      const client = await shared.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await client.query(`INSERT INTO ai_platform.owner_review_decision_receipts
          (id,challenge_id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,payload_canonical,payload_sha256)
          SELECT $2,id,owner_user_id,'REJECTED',purpose,source_sha,manifest_sha256,reviewer_report_sha256,'{}',$3
          FROM ai_platform.owner_review_otp_challenges WHERE id=$1`, [challenge.id, randomUUID(), sha256("{}")]);
        await client.query("UPDATE ai_platform.owner_review_otp_challenges SET consumed_at=clock_timestamp(),otp_hmac=repeat('0',64) WHERE id=$1", [challenge.id]);
        await expect(client.query("COMMIT")).rejects.toThrow(/challenge binding mismatch/);
        await client.query("ROLLBACK");
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await client.query("UPDATE ai_platform.owner_review_otp_challenges SET consumed_at=clock_timestamp(),otp_hmac=repeat('0',64) WHERE id=$1", [challenge.id]);
        await expect(client.query("COMMIT")).rejects.toThrow(/consumption requires committed receipt/);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
      expect((await consumeOwnerReviewOtpChallenge({ id: challenge.id, code: challenge.code, owner, sessionCookie: ownerSession })).ok).toBe(true);
    });

    it("invalidates a prior active challenge for the same exact review revision", async () => {
      const input = selectTarget("REPLACE");
      const first = await issueActivated(
        owner,
        ownerSession,
        input,
      );
      const second = await issueActivated(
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
