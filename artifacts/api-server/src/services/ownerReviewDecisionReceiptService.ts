import {
  createHmac,
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, internalUsersTable, type InternalUser } from "@workspace/db";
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

export type OwnerReviewDecisionInput = { reviewId: string; decision: string };
export type OwnerReviewTarget = {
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
        | "already_consumed";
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

export function getOwnerReviewTarget(reviewId?: string): OwnerReviewTarget {
  const target: OwnerReviewTarget = {
    reviewId: process.env["OWNER_REVIEW_TARGET_REVIEW_ID"] ?? "",
    sourceSha: process.env["OWNER_REVIEW_TARGET_SOURCE_SHA"] ?? "",
    manifestSha256: process.env["OWNER_REVIEW_TARGET_MANIFEST_SHA256"] ?? "",
    reviewerReportSha256:
      process.env["OWNER_REVIEW_TARGET_REVIEWER_REPORT_SHA256"] ?? "",
    reviewerRunRef: process.env["OWNER_REVIEW_TARGET_REVIEWER_RUN_REF"] ?? "",
    reviewerVerdict: process.env["OWNER_REVIEW_TARGET_REVIEWER_VERDICT"] ?? "",
    project: "CST-DEV",
    environment: "development",
  };
  if (
    !target.reviewId ||
    target.reviewId.length > 160 ||
    (reviewId !== undefined && reviewId !== target.reviewId) ||
    !SHA_40.test(target.sourceSha) ||
    !HEX_64.test(target.manifestSha256) ||
    !HEX_64.test(target.reviewerReportSha256) ||
    !target.reviewerRunRef ||
    target.reviewerRunRef.length > 200 ||
    !ALLOWED_VERDICTS.has(target.reviewerVerdict)
  ) {
    throw new Error("OWNER_REVIEW_TARGET_NOT_CONFIGURED_OR_MISMATCHED");
  }
  return target;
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
  const target = getOwnerReviewTarget(input.reviewId);
  validateDecision(target, input.decision);
  if (
    owner.role !== "owner" ||
    owner.status !== "active" ||
    owner.accountType !== "internal"
  ) {
    throw new Error("OWNER_REVIEW_OWNER_REQUIRED");
  }

  const id = randomUUID();
  const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
  const nonce = randomBytes(32).toString("base64url");
  const nonceHash = createHash("sha256").update(nonce).digest("hex");
  const emailFingerprint = fingerprintOwnerEmail(owner.email);
  const sessionFingerprint = fingerprintOwnerSession(sessionCookie);
  const otpHmac = otpDigest({
    id,
    ownerId: owner.id,
    emailFingerprint,
    sessionFingerprint,
    sourceSha: target.sourceSha,
    manifestSha256: target.manifestSha256,
    reportSha256: target.reviewerReportSha256,
    decision: input.decision,
    nonce: nonceHash,
    code,
  });
  let expiresAt: Date | null = null;

  await db.transaction(async (tx) => {
    const [currentOwner] = await tx
      .select()
      .from(internalUsersTable)
      .where(eq(internalUsersTable.id, owner.id))
      .for("update")
      .limit(1);
    if (
      !currentOwner ||
      currentOwner.status !== "active" ||
      currentOwner.accountType !== "internal" ||
      currentOwner.role !== "owner" ||
      currentOwner.email.trim().toLowerCase() !==
        owner.email.trim().toLowerCase()
    ) {
      throw new Error("OWNER_REVIEW_OWNER_REQUIRED");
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
        project, environment, review_id, source_sha, manifest_sha256,
        reviewer_report_sha256, reviewer_run_ref, reviewer_verdict,
        decision, purpose, otp_hmac, nonce_hash, attempts, expires_at
      ) VALUES (
        ${id}::uuid, ${owner.id}, ${emailFingerprint}, ${sessionFingerprint},
        'CST-DEV', 'development', ${input.reviewId}, ${target.sourceSha},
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
    expiresAt = parsedExpiry;
  });
  if (!expiresAt) throw new Error("OWNER_REVIEW_CHALLENGE_EXPIRY_UNAVAILABLE");
  return { id, code, expiresAt };
}

export async function invalidateOwnerReviewOtpChallenge(
  id: string,
  ownerId: number,
): Promise<void> {
  await db
    .update(ownerReviewOtpChallengesTable)
    .set({ invalidatedAt: new Date(), otpHmac: "0".repeat(64) })
    .where(
      sql`${ownerReviewOtpChallengesTable.id} = ${id} AND ${ownerReviewOtpChallengesTable.ownerUserId} = ${ownerId} AND ${ownerReviewOtpChallengesTable.consumedAt} IS NULL`,
    );
}

export async function consumeOwnerReviewOtpChallenge(input: {
  id: string;
  code: string;
  owner: InternalUser;
  sessionCookie: string;
}): Promise<OwnerReviewReceiptResult> {
  if (process.env["APP_ENV"] !== "development")
    throw new Error("OWNER_REVIEW_DEV_ONLY");
  if (!/^[0-9a-f-]{36}$/i.test(input.id) || !/^\d{8}$/.test(input.code)) {
    return { ok: false, reason: "wrong_code" };
  }
  const emailFingerprint = fingerprintOwnerEmail(input.owner.email);
  const sessionFingerprint = fingerprintOwnerSession(input.sessionCookie);

  return db.transaction(async (tx) => {
    // Global lock order: Owner row first, then challenge row. Challenge issuance
    // uses the same order, avoiding an Owner/challenge lock inversion deadlock.
    const currentUserResult = await tx
      .select()
      .from(internalUsersTable)
      .where(eq(internalUsersTable.id, input.owner.id))
      .for("update")
      .limit(1);
    const currentUser = currentUserResult[0];
    const lockedResult = await tx.execute(sql`
      SELECT id, owner_user_id, owner_email_fingerprint, session_fingerprint,
             project, environment, review_id, source_sha, manifest_sha256,
             reviewer_report_sha256, reviewer_run_ref, reviewer_verdict,
             decision, purpose, otp_hmac, nonce_hash, attempts, expires_at,
             consumed_at, invalidated_at, clock_timestamp() AS db_now
      FROM ai_platform.owner_review_otp_challenges
      WHERE id = ${input.id}::uuid
      FOR UPDATE
    `);
    const row = (lockedResult.rows as Array<Record<string, unknown>>)[0];
    if (!row) return { ok: false, reason: "not_found" } as const;
    if (
      !currentUser ||
      currentUser.status !== "active" ||
      currentUser.accountType !== "internal" ||
      currentUser.role !== "owner" ||
      currentUser.email.trim().toLowerCase() !==
        input.owner.email.trim().toLowerCase()
    ) {
      await tx.execute(
        sql`UPDATE ai_platform.owner_review_otp_challenges SET invalidated_at = clock_timestamp() WHERE id = ${input.id}::uuid`,
      );
      return { ok: false, reason: "owner_inactive" } as const;
    }
    if (
      row.owner_user_id !== input.owner.id ||
      row.owner_email_fingerprint !== emailFingerprint ||
      row.session_fingerprint !== sessionFingerprint ||
      row.project !== "CST-DEV" ||
      row.environment !== "development" ||
      row.purpose !== "DESIGN_ONLY"
    )
      return { ok: false, reason: "binding_mismatch" } as const;
    if (row.consumed_at)
      return { ok: false, reason: "already_consumed" } as const;
    if (Number(row.attempts) >= MAX_ATTEMPTS)
      return { ok: false, reason: "attempts_exhausted" } as const;
    if (row.invalidated_at)
      return { ok: false, reason: "invalidated" } as const;
    const dbNow = new Date(String(row.db_now));
    const expiresAt = new Date(String(row.expires_at));
    if (
      !Number.isFinite(dbNow.getTime()) ||
      !Number.isFinite(expiresAt.getTime()) ||
      expiresAt.getTime() <= dbNow.getTime()
    ) {
      await tx.execute(
        sql`UPDATE ai_platform.owner_review_otp_challenges SET invalidated_at = clock_timestamp() WHERE id = ${input.id}::uuid`,
      );
      return { ok: false, reason: "expired" } as const;
    }

    const nonceHash = String(row.nonce_hash);
    const expected = otpDigest({
      id: String(row.id),
      ownerId: Number(row.owner_user_id),
      emailFingerprint: String(row.owner_email_fingerprint),
      sessionFingerprint: String(row.session_fingerprint),
      sourceSha: String(row.source_sha),
      manifestSha256: String(row.manifest_sha256),
      reportSha256: String(row.reviewer_report_sha256),
      decision: String(row.decision),
      nonce: nonceHash,
      code: input.code,
    });
    const storedVerify = String(row.otp_hmac);
    if (!constantTimeHexEqual(storedVerify, expected)) {
      await tx.execute(sql`UPDATE ai_platform.owner_review_otp_challenges
        SET attempts = attempts + 1,
            invalidated_at = CASE WHEN attempts + 1 >= ${MAX_ATTEMPTS} THEN clock_timestamp() ELSE invalidated_at END
        WHERE id = ${input.id}::uuid`);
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
      verifier: "owner-review-receipt-v1",
    };
    const receipt = canonicalOwnerReceiptPayload(payload);
    await tx.insert(ownerReviewDecisionReceiptsTable).values({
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
    });
    await tx.execute(sql`UPDATE ai_platform.owner_review_otp_challenges
      SET consumed_at = clock_timestamp(), otp_hmac = ${"0".repeat(64)}
      WHERE id = ${input.id}::uuid AND consumed_at IS NULL AND invalidated_at IS NULL`);
    return {
      ok: true,
      receiptId,
      payloadSha256: receipt.sha256,
      payloadCanonical: receipt.canonical,
    } as const;
  });
}

[executed on device: srv1792369 (0891e23a-6a6b-4f8c-a16a-962e888e2014)]