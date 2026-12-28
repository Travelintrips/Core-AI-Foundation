import {
  createHmac,
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, type InternalUser } from "@workspace/db";
import {
  ownerReviewOtpChallengesTable,
  ownerReviewDecisionReceiptsTable,
} from "@workspace/db/schema";

const OTP_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const ALLOWED_DECISIONS = new Set([
  "APPROVED_DESIGN_ONLY",
  "REVISE",
  "REJECTED",
]);
const ALLOWED_VERDICTS = new Set([
  "PASS_SOURCE_ONLY",
  "REVISE",
  "REJECTED",
  "REVIEW_INCOMPLETE",
]);
const HEX_64 = /^[a-f0-9]{64}$/;
const SHA_40 = /^[a-f0-9]{40}$/;

export type OwnerReviewDecisionInput = {
  reviewId: string;
  decision: string;
  targetVersion: string;
};
export type OwnerReviewTarget = {
  targetRevision: string;
  reviewId: string;
  sourceSha: string;
  manifestSha256: string;
  reviewerReportSha256: string;
  reviewerRunRef: string;
  reviewerVerdict: string;
  project: "CST-DEV";
  environment: "development";
};

export type OwnerReviewChallengeIssue = {
  id: string;
  code: string;
  expiresAt: Date;
  target: OwnerReviewTarget;
  recipientEmail: string;
};

export type OwnerReviewReceiptResult =
  | {
      ok: true;
      receiptId: string;
      payloadSha256: string;
      payloadCanonical: string;
    }
  | {
      ok: false;
      reason:
        | "not_found"
        | "expired"
        | "invalidated"
        | "attempts_exhausted"
        | "wrong_code"
        | "binding_mismatch"
        | "owner_inactive"
        | "already_consumed"
        | "transport_not_accepted"
        | "target_superseded"
        | "decision_already_recorded";
    };

function getPepper(): string {
  const value = process.env["OWNER_REVIEW_OTP_PEPPER"] ?? "";
  if (Buffer.byteLength(value, "utf8") < 32)
    throw new Error("OWNER_REVIEW_OTP_PEPPER_UNAVAILABLE");
  return value;
}

function hmac(label: string, value: string): string {
  return createHmac("sha256", getPepper())
    .update(label)
    .update("\0")
    .update(value)
    .digest("hex");
}

export function fingerprintOwnerEmail(email: string): string {
  return hmac("owner-email-v1", email.trim().toLowerCase());
}

export function fingerprintOwnerSession(sessionCookie: string): string {
  if (!sessionCookie) throw new Error("OWNER_SESSION_REQUIRED");
  return hmac("owner-session-v1", sessionCookie);
}

export function createOwnerReviewCsrfToken(sessionCookie: string): string {
  if (!sessionCookie) throw new Error("OWNER_SESSION_REQUIRED");
  return hmac("owner-review-csrf-v1", sessionCookie);
}

export function verifyOwnerReviewCsrfToken(
  sessionCookie: string,
  presented: string,
): boolean {
  if (!/^[a-f0-9]{64}$/.test(presented)) return false;
  try {
    return constantTimeHexEqual(
      createOwnerReviewCsrfToken(sessionCookie),
      presented,
    );
  } catch {
    return false;
  }
}

function otpDigest(input: {
  id: string;
  ownerId: number;
  emailFingerprint: string;
  sessionFingerprint: string;
  sourceSha: string;
  manifestSha256: string;
  reportSha256: string;
  targetRevision: string;
  decision: string;
  nonce: string;
  code: string;
}): string {
  const binding = [
    input.id,
    String(input.ownerId),
    input.emailFingerprint,
    input.sessionFingerprint,
    input.sourceSha,
    input.manifestSha256,
    input.reportSha256,
    input.targetRevision,
    input.decision,
    input.nonce,
    input.code,
  ].join("|");
  return hmac("owner-review-otp-v1", binding);
}

function constantTimeHexEqual(left: string, right: string): boolean {
  if (!HEX_64.test(left) || !HEX_64.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function canonicalize(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    typeof value === "number"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return "[" + value.map(canonicalize).join(",") + "]";
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(record)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonicalize(record[key]))
        .join(",") +
      "}"
    );
  }
  throw new Error("OWNER_RECEIPT_NON_CANONICAL_VALUE");
}

export function canonicalOwnerReceiptPayload(
  payload: Record<string, unknown>,
): { canonical: string; sha256: string } {
  const canonical = canonicalize(payload);
  return {
    canonical,
    sha256: createHash("sha256").update(canonical, "utf8").digest("hex"),
  };
}

export function getOwnerReviewTargetVersion(target: OwnerReviewTarget): string {
  return hmac("owner-review-target-version-v1", canonicalize(target));
}

// The single DEV target lives in PostgreSQL, not per-replica environment.
// This function takes a transaction-held SHARE lock on the active row through
// the restricted DB function. Rotation/deletion cannot interleave with commit.
async function readLockedTarget(
  reader: Pick<typeof db, "execute">,
): Promise<OwnerReviewTarget | null> {
  const result = await reader.execute(sql`
    SELECT revision, review_id, source_sha, manifest_sha256,
           reviewer_report_sha256, reviewer_run_ref, reviewer_verdict
    FROM ai_platform.lock_owner_review_active_target()
  `);
  const row = (result.rows as Record<string, unknown>[])[0];
  if (!row) return null;
  const target: OwnerReviewTarget = {
    targetRevision: String(row.revision),
    reviewId: String(row.review_id),
    sourceSha: String(row.source_sha),
    manifestSha256: String(row.manifest_sha256),
    reviewerReportSha256: String(row.reviewer_report_sha256),
    reviewerRunRef: String(row.reviewer_run_ref),
    reviewerVerdict: String(row.reviewer_verdict),
    project: "CST-DEV",
    environment: "development",
  };
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(target.targetRevision) ||
    !target.reviewId || target.reviewId.length > 160 ||
    !SHA_40.test(target.sourceSha) ||
    !HEX_64.test(target.manifestSha256) ||
    !HEX_64.test(target.reviewerReportSha256) ||
    !target.reviewerRunRef || target.reviewerRunRef.length > 200 ||
    !ALLOWED_VERDICTS.has(target.reviewerVerdict)
  ) {
    throw new Error("OWNER_REVIEW_TARGET_NOT_CONFIGURED_OR_MISMATCHED");
  }
  return target;
}

function assertTarget(
  target: OwnerReviewTarget | null,
  reviewId?: string,
  targetVersion?: string,
): OwnerReviewTarget {
  if (!target || (reviewId !== undefined && target.reviewId !== reviewId)) {
    throw new Error("OWNER_REVIEW_TARGET_NOT_CONFIGURED_OR_MISMATCHED");
  }
  if (targetVersion !== undefined &&
    !constantTimeHexEqual(getOwnerReviewTargetVersion(target), targetVersion)) {
    throw new Error("OWNER_REVIEW_TARGET_SUPERSEDED");
  }
  return target;
}

export async function getOwnerReviewTarget(
  reviewId?: string,
  targetVersion?: string,
): Promise<OwnerReviewTarget> {
  if (process.env["APP_ENV"] !== "development") {
    throw new Error("OWNER_REVIEW_DEV_ONLY");
  }
  return assertTarget(await readLockedTarget(db), reviewId, targetVersion);
}

function matchesCurrentTarget(
  row: Record<string, unknown>,
  target: OwnerReviewTarget | null,
): boolean {
  return !!target &&
    row.target_revision === target.targetRevision &&
    row.review_id === target.reviewId &&
    row.source_sha === target.sourceSha &&
    row.manifest_sha256 === target.manifestSha256 &&
    row.reviewer_report_sha256 === target.reviewerReportSha256 &&
    row.reviewer_run_ref === target.reviewerRunRef &&
    row.reviewer_verdict === target.reviewerVerdict;
}

function eligibleOwner(owner: InternalUser | undefined): owner is InternalUser {
  return !!owner && owner.role === "owner" && owner.status === "active" &&
    owner.accountType === "internal" && owner.mustChangePassword === false;
}

// Re-read and lock the Owner through a fixed SECURITY DEFINER function.
// service_role receives EXECUTE on this function, not UPDATE on internal_users.
async function lockOwnerForUpdate(
  reader: Pick<typeof db, "execute">,
  ownerId: number,
): Promise<InternalUser | undefined> {
  const result = await reader.execute(sql`
    SELECT * FROM ai_platform.lock_owner_review_owner(${ownerId})
  `);
  const row = (result.rows as Array<Record<string, unknown>>)[0];
  if (!row) return undefined;
  return {
    id: Number(row.id),
    email: String(row.email),
    role: String(row.role),
    accountType: String(row.account_type),
    status: String(row.status),
    mustChangePassword: Boolean(row.must_change_password),
  } as InternalUser;
}

function validateDecision(target: OwnerReviewTarget, decision: string): void {
  if (!ALLOWED_DECISIONS.has(decision))
    throw new Error("OWNER_REVIEW_DECISION_INVALID");
  if (
    decision === "APPROVED_DESIGN_ONLY" &&
    target.reviewerVerdict !== "PASS_SOURCE_ONLY"
  ) {
    throw new Error("OWNER_REVIEW_REQUIRES_PASS_ADVISORY");
  }
}

export async function issueOwnerReviewOtpChallenge(
  owner: InternalUser,
  sessionCookie: string,
  input: OwnerReviewDecisionInput,
): Promise<OwnerReviewChallengeIssue> {
  if (process.env["APP_ENV"] !== "development")
    throw new Error("OWNER_REVIEW_DEV_ONLY");
  if (!HEX_64.test(input.targetVersion))
    throw new Error("OWNER_REVIEW_TARGET_SUPERSEDED");
  if (!eligibleOwner(owner)) {
    throw new Error("OWNER_REVIEW_OWNER_REQUIRED");
  }

  const id = randomUUID();
  const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
  const nonce = randomBytes(32).toString("base64url");
  const nonceHash = createHash("sha256").update(nonce).digest("hex");
  const emailFingerprint = fingerprintOwnerEmail(owner.email);
  const sessionFingerprint = fingerprintOwnerSession(sessionCookie);
  return db.transaction(async (tx) => {
    // Global order: shared target, Owner, challenge. The target remains locked
    // until this transaction finishes; the email itself is sent afterwards.
    const target = assertTarget(await readLockedTarget(tx), input.reviewId, input.targetVersion);
    validateDecision(target, input.decision);
    const otpHmac = otpDigest({
      id, ownerId: owner.id, emailFingerprint, sessionFingerprint,
      sourceSha: target.sourceSha, manifestSha256: target.manifestSha256,
      reportSha256: target.reviewerReportSha256,
      targetRevision: target.targetRevision,
      decision: input.decision, nonce: nonceHash, code,
    });
    const currentOwner = await lockOwnerForUpdate(tx, owner.id);
    if (
      !eligibleOwner(currentOwner) ||
      currentOwner.email.trim().toLowerCase() !==
        owner.email.trim().toLowerCase()
    ) {
      throw new Error("OWNER_REVIEW_OWNER_REQUIRED");
    }
    // The Owner row lock serializes issue/confirm across sessions and
    // replicas. Preserve a rolling per-Owner/per-revision budget across
    // replacement challenges so issuing a new OTP cannot reset guesses.
    const budget = await tx.execute(sql`
      SELECT count(*) FILTER (WHERE created_at >= clock_timestamp() - interval '15 minutes')::int AS issued,
             COALESCE(sum((SELECT count(*) FROM unnest(c.failed_attempts_at) AS f(failed_at)
               WHERE f.failed_at >= clock_timestamp() - interval '15 minutes')), 0)::int AS failed
      FROM ai_platform.owner_review_otp_challenges c
      WHERE owner_user_id = ${owner.id}
        AND review_id = ${target.reviewId}
        AND source_sha = ${target.sourceSha}
        AND created_at >= clock_timestamp() - interval '20 minutes'
    `);
    const budgetRow = (budget.rows as Array<{ issued: number; failed: number }>)[0];
    if (Number(budgetRow?.issued ?? 0) >= 8 || Number(budgetRow?.failed ?? 0) >= MAX_ATTEMPTS) {
      throw new Error("OWNER_REVIEW_RATE_LIMITED");
    }
    const priorReceipt = await tx
      .select({ id: ownerReviewDecisionReceiptsTable.id })
      .from(ownerReviewDecisionReceiptsTable)
      .where(
        and(
          eq(ownerReviewDecisionReceiptsTable.sourceSha, target.sourceSha),
          eq(
            ownerReviewDecisionReceiptsTable.manifestSha256,
            target.manifestSha256,
          ),
          eq(
            ownerReviewDecisionReceiptsTable.reviewerReportSha256,
            target.reviewerReportSha256,
          ),
        ),
      )
      .limit(1);
    if (priorReceipt.length)
      throw new Error("OWNER_REVIEW_DECISION_ALREADY_RECORDED");
    await tx
      .update(ownerReviewOtpChallengesTable)
      .set({ invalidatedAt: new Date(), otpHmac: "0".repeat(64) })
      .where(
        and(
          eq(ownerReviewOtpChallengesTable.ownerUserId, owner.id),
          eq(ownerReviewOtpChallengesTable.reviewId, input.reviewId),
          eq(ownerReviewOtpChallengesTable.sourceSha, target.sourceSha),
          isNull(ownerReviewOtpChallengesTable.consumedAt),
          isNull(ownerReviewOtpChallengesTable.invalidatedAt),
        ),
      );
    const inserted = await tx.execute(sql`
      INSERT INTO ai_platform.owner_review_otp_challenges (
        id, owner_user_id, owner_email_fingerprint, session_fingerprint,
        project, environment, target_revision, review_id, source_sha, manifest_sha256,
        reviewer_report_sha256, reviewer_run_ref, reviewer_verdict,
        decision, purpose, otp_hmac, nonce_hash, attempts, expires_at
      ) VALUES (
        ${id}::uuid, ${owner.id}, ${emailFingerprint}, ${sessionFingerprint},
        'CST-DEV', 'development', ${target.targetRevision}::uuid, ${input.reviewId}, ${target.sourceSha},
        ${target.manifestSha256}, ${target.reviewerReportSha256}, ${target.reviewerRunRef},
        ${target.reviewerVerdict}, ${input.decision}, 'DESIGN_ONLY', ${otpHmac},
        ${nonceHash}, 0, clock_timestamp() + make_interval(secs => ${OTP_TTL_MS / 1000})
      ) RETURNING expires_at
    `);
    const row = (inserted.rows as Array<{ expires_at: Date | string }>)[0];
    const parsedExpiry =
      row?.expires_at instanceof Date
        ? row.expires_at
        : new Date(String(row?.expires_at ?? ""));
    if (!Number.isFinite(parsedExpiry.getTime())) {
      throw new Error("OWNER_REVIEW_CHALLENGE_EXPIRY_UNAVAILABLE");
    }
    return { id, code, expiresAt: parsedExpiry, target, recipientEmail: currentOwner.email };
  });
}

export async function invalidateOwnerReviewOtpChallenge(
  id: string,
  ownerId: number,
  sessionCookie: string,
): Promise<void> {
  if (process.env["APP_ENV"] !== "development")
    throw new Error("OWNER_REVIEW_DEV_ONLY");
  // Failed transport can invalidate only this Owner's pending challenge.
  // Even if invalidation fails, it cannot be confirmed without acceptance.
  await db.execute(sql`UPDATE ai_platform.owner_review_otp_challenges
    SET invalidated_at = clock_timestamp(), otp_hmac = ${"0".repeat(64)}
    WHERE id = ${id}::uuid AND owner_user_id = ${ownerId}
      AND session_fingerprint = ${fingerprintOwnerSession(sessionCookie)}
      AND transport_accepted_at IS NULL
      AND consumed_at IS NULL AND invalidated_at IS NULL`);
}

export async function activateOwnerReviewOtpChallenge(input: {
  id: string;
  owner: InternalUser;
  sessionCookie: string;
  targetVersion: string;
}): Promise<boolean> {
  if (process.env["APP_ENV"] !== "development")
    throw new Error("OWNER_REVIEW_DEV_ONLY");
  if (!HEX_64.test(input.targetVersion)) return false;
  if (!eligibleOwner(input.owner)) return false;
  // Never hold a database transaction over SMTP. Recheck the shared target
  // and Owner under lock in a new transaction after acceptance.
  return db.transaction(async (tx) => {
    const target = await readLockedTarget(tx);
    if (!target || !constantTimeHexEqual(getOwnerReviewTargetVersion(target), input.targetVersion)) return false;
    const currentOwner = await lockOwnerForUpdate(tx, input.owner.id);
    if (!eligibleOwner(currentOwner) ||
      currentOwner.email.trim().toLowerCase() !== input.owner.email.trim().toLowerCase()) return false;
    const result = await tx.execute(sql`UPDATE ai_platform.owner_review_otp_challenges
      SET transport_accepted_at = clock_timestamp()
      WHERE id = ${input.id}::uuid AND owner_user_id = ${input.owner.id}
        AND owner_email_fingerprint = ${fingerprintOwnerEmail(input.owner.email)}
        AND session_fingerprint = ${fingerprintOwnerSession(input.sessionCookie)}
        AND target_revision = ${target.targetRevision}::uuid
        AND review_id = ${target.reviewId} AND source_sha = ${target.sourceSha}
        AND manifest_sha256 = ${target.manifestSha256}
        AND reviewer_report_sha256 = ${target.reviewerReportSha256}
        AND reviewer_run_ref = ${target.reviewerRunRef}
        AND reviewer_verdict = ${target.reviewerVerdict}
        AND transport_accepted_at IS NULL AND consumed_at IS NULL
        AND invalidated_at IS NULL AND attempts < ${MAX_ATTEMPTS}
        AND expires_at > clock_timestamp()
      RETURNING id`);
    return result.rows.length === 1;
  });
}

export async function consumeOwnerReviewOtpChallenge(input: {
  id: string;
  code: string;
  owner: InternalUser;
  sessionCookie: string;
}): Promise<OwnerReviewReceiptResult> {
  if (process.env["APP_ENV"] !== "development")
    throw new Error("OWNER_REVIEW_DEV_ONLY");
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id) ||
    !/^\d{8}$/.test(input.code)
  ) {
    return { ok: false, reason: "wrong_code" };
  }
  const emailFingerprint = fingerprintOwnerEmail(input.owner.email);
  const sessionFingerprint = fingerprintOwnerSession(input.sessionCookie);

  return db.transaction(async (tx) => {
    // Lock order is shared target, Owner, then challenge. A target rotation
    // must finish before this read or wait for the receipt transaction.
    const target = await readLockedTarget(tx);
    const currentUser = await lockOwnerForUpdate(tx, input.owner.id);
    const lockedResult = await tx.execute(sql`
      SELECT id, owner_user_id, owner_email_fingerprint, session_fingerprint,
             project, environment, target_revision, review_id, source_sha, manifest_sha256,
             reviewer_report_sha256, reviewer_run_ref, reviewer_verdict,
             decision, purpose, otp_hmac, nonce_hash, attempts, expires_at,
             transport_accepted_at, consumed_at, invalidated_at, failed_attempts_at,
             clock_timestamp() AS db_now
      FROM ai_platform.owner_review_otp_challenges
      WHERE id = ${input.id}::uuid AND owner_user_id = ${input.owner.id}
        AND session_fingerprint = ${sessionFingerprint}
      FOR UPDATE
    `);
    const row = (lockedResult.rows as Array<Record<string, unknown>>)[0];
    if (!row) return { ok: false, reason: "not_found" } as const;
    if (
      row.owner_user_id !== input.owner.id ||
      row.owner_email_fingerprint !== emailFingerprint ||
      row.session_fingerprint !== sessionFingerprint ||
      row.project !== "CST-DEV" ||
      row.environment !== "development" ||
      row.purpose !== "DESIGN_ONLY"
    )
      return { ok: false, reason: "binding_mismatch" } as const;
    const invalidate = async () => {
      await tx.execute(sql`UPDATE ai_platform.owner_review_otp_challenges
        SET invalidated_at = clock_timestamp(), otp_hmac = ${"0".repeat(64)}
        WHERE id = ${input.id}::uuid AND owner_user_id = ${input.owner.id}
          AND session_fingerprint = ${sessionFingerprint}
          AND consumed_at IS NULL AND invalidated_at IS NULL`);
    };
    if (
      !eligibleOwner(currentUser) ||
      currentUser.email.trim().toLowerCase() !==
        input.owner.email.trim().toLowerCase()
    ) {
      if (!row.consumed_at && !row.invalidated_at) await invalidate();
      return { ok: false, reason: "owner_inactive" } as const;
    }
    if (row.consumed_at)
      return { ok: false, reason: "already_consumed" } as const;
    if (Number(row.attempts) >= MAX_ATTEMPTS)
      return { ok: false, reason: "attempts_exhausted" } as const;
    // Count failures from every challenge for this Owner and exact evidence
    // revision. The Owner row lock above serializes this check with issue and
    // confirm requests, preventing challenge replacement from resetting guesses.
    const budget = await tx.execute(sql`
      SELECT COALESCE(sum((SELECT count(*) FROM unnest(c.failed_attempts_at) AS f(failed_at)
        WHERE f.failed_at >= clock_timestamp() - interval '15 minutes')), 0)::int AS failed
      FROM ai_platform.owner_review_otp_challenges c
      WHERE owner_user_id = ${input.owner.id}
        AND review_id = ${String(row.review_id)}
        AND source_sha = ${String(row.source_sha)}
        AND created_at >= clock_timestamp() - interval '20 minutes'
    `);
    const failed = Number((budget.rows as Array<{ failed: number }>)[0]?.failed ?? 0);
    if (failed >= MAX_ATTEMPTS) {
      await invalidate();
      return { ok: false, reason: "attempts_exhausted" } as const;
    }
    if (row.invalidated_at)
      return { ok: false, reason: "invalidated" } as const;
    const dbNow = row.db_now instanceof Date ? row.db_now : new Date(String(row.db_now));
    const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(String(row.expires_at));
    if (
      !Number.isFinite(dbNow.getTime()) ||
      !Number.isFinite(expiresAt.getTime()) ||
      expiresAt.getTime() <= dbNow.getTime()
    ) {
      await invalidate();
      return { ok: false, reason: "expired" } as const;
    }
    if (!matchesCurrentTarget(row, target)) {
      await invalidate();
      return { ok: false, reason: "target_superseded" } as const;
    }
    if (!row.transport_accepted_at)
      return { ok: false, reason: "transport_not_accepted" } as const;

    const nonceHash = String(row.nonce_hash);
    const expected = otpDigest({
      id: String(row.id),
      ownerId: Number(row.owner_user_id),
      emailFingerprint: String(row.owner_email_fingerprint),
      sessionFingerprint: String(row.session_fingerprint),
      sourceSha: String(row.source_sha),
      manifestSha256: String(row.manifest_sha256),
      reportSha256: String(row.reviewer_report_sha256),
      targetRevision: String(row.target_revision),
      decision: String(row.decision),
      nonce: nonceHash,
      code: input.code,
    });
    const storedVerify = String(row.otp_hmac);
    if (!constantTimeHexEqual(storedVerify, expected)) {
      await tx.execute(sql`UPDATE ai_platform.owner_review_otp_challenges
        SET attempts = attempts + 1,
            failed_attempts_at = array_append(failed_attempts_at, clock_timestamp()),
            invalidated_at = CASE WHEN attempts + 1 >= ${MAX_ATTEMPTS} THEN clock_timestamp() ELSE invalidated_at END,
            otp_hmac = CASE WHEN attempts + 1 >= ${MAX_ATTEMPTS} THEN ${"0".repeat(64)} ELSE otp_hmac END
        WHERE id = ${input.id}::uuid AND owner_user_id = ${input.owner.id}
          AND session_fingerprint = ${sessionFingerprint}
          AND consumed_at IS NULL AND invalidated_at IS NULL`);
      return { ok: false, reason: "wrong_code" } as const;
    }

    const receiptId = randomUUID();
    const otpVerifiedAt = dbNow.toISOString();
    const payload = {
      authMethod: "email_otp_step_up",
      challengeId: String(row.id),
      decision: String(row.decision),
      environment: "development",
      issuedAt: otpVerifiedAt,
      manifestSha256: String(row.manifest_sha256),
      nonceHash,
      ownerEmailFingerprint: emailFingerprint,
      ownerUserId: input.owner.id,
      project: "CST-DEV",
      purpose: "DESIGN_ONLY",
      receiptId,
      reviewId: String(row.review_id),
      reviewerReportSha256: String(row.reviewer_report_sha256),
      reviewerRunRef: String(row.reviewer_run_ref),
      reviewerVerdict: String(row.reviewer_verdict),
      schemaVersion: 1,
      sessionFingerprint,
      sourceSha: String(row.source_sha),
      targetRevision: String(row.target_revision),
      verifier: "owner-review-receipt-v1",
    };
    const receipt = canonicalOwnerReceiptPayload(payload);
    const inserted = await tx.insert(ownerReviewDecisionReceiptsTable).values({
      id: receiptId,
      challengeId: String(row.id),
      ownerUserId: input.owner.id,
      decision: String(row.decision),
      purpose: "DESIGN_ONLY",
      sourceSha: String(row.source_sha),
      manifestSha256: String(row.manifest_sha256),
      reviewerReportSha256: String(row.reviewer_report_sha256),
      payloadCanonical: receipt.canonical,
      payloadSha256: receipt.sha256,
      issuedAt: dbNow,
    }).onConflictDoNothing({
      target: [
        ownerReviewDecisionReceiptsTable.sourceSha,
        ownerReviewDecisionReceiptsTable.manifestSha256,
        ownerReviewDecisionReceiptsTable.reviewerReportSha256,
      ],
    }).returning({ id: ownerReviewDecisionReceiptsTable.id });
    if (!inserted.length) {
      // Another challenge already recorded this revision. Never return its
      // receipt to a different owner/session or consume this losing OTP.
      await invalidate();
      return { ok: false, reason: "decision_already_recorded" } as const;
    }
    const consumed = await tx.execute(sql`UPDATE ai_platform.owner_review_otp_challenges
      SET consumed_at = clock_timestamp(), otp_hmac = ${"0".repeat(64)}
      WHERE id = ${input.id}::uuid AND owner_user_id = ${input.owner.id}
        AND session_fingerprint = ${sessionFingerprint}
        AND transport_accepted_at IS NOT NULL
        AND consumed_at IS NULL AND invalidated_at IS NULL
        AND expires_at > clock_timestamp()
      RETURNING id`);
    if (consumed.rows.length !== 1)
      throw new Error("OWNER_REVIEW_CONSUMPTION_NOT_COMMITTED");
    return {
      ok: true,
      receiptId,
      payloadSha256: receipt.sha256,
      payloadCanonical: receipt.canonical,
    } as const;
  });
}

/** Read back a committed receipt without replaying the one-time code. */
export async function getOwnerReviewReceiptByChallenge(input: {
  id: string;
  owner: InternalUser;
  sessionCookie: string;
}): Promise<Extract<OwnerReviewReceiptResult, { ok: true }> | null> {
  if (process.env["APP_ENV"] !== "development")
    throw new Error("OWNER_REVIEW_DEV_ONLY");
  const result = await db.execute(sql`
    SELECT r.id AS receipt_id, r.payload_sha256, r.payload_canonical, u.email AS current_owner_email
    FROM ai_platform.owner_review_decision_receipts r
    JOIN ai_platform.owner_review_otp_challenges c ON c.id = r.challenge_id
    JOIN ai_platform.internal_users u ON u.id = c.owner_user_id
    WHERE c.id = ${input.id}::uuid AND c.owner_user_id = ${input.owner.id}
      AND r.owner_user_id = c.owner_user_id
      AND c.owner_email_fingerprint = ${fingerprintOwnerEmail(input.owner.email)}
      AND c.session_fingerprint = ${fingerprintOwnerSession(input.sessionCookie)}
      AND u.role = 'owner' AND u.status = 'active' AND u.account_type = 'internal'
      AND u.must_change_password = false
      AND c.project = 'CST-DEV' AND c.environment = 'development'
      AND c.purpose = 'DESIGN_ONLY' AND c.consumed_at IS NOT NULL
  `);
  const row = (result.rows as Array<Record<string, unknown>>)[0];
  // The SQL snapshot already binds the current active Owner and receipt.
  // Normalize the database email with exactly the same JS semantics used
  // at issue, activation, confirmation and fingerprint construction.
  return row && typeof row.current_owner_email === "string" &&
    row.current_owner_email.trim().toLowerCase() === input.owner.email.trim().toLowerCase()
    ? {
        ok: true,
        receiptId: String(row.receipt_id),
        payloadSha256: String(row.payload_sha256),
        payloadCanonical: String(row.payload_canonical),
      }
    : null;
}
