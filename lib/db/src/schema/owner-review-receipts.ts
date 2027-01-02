import {
  check,
  boolean,
  integer,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { appSchema } from "./_pg-schema";
import { internalUsersTable } from "./internal-users";

/** Shared DEV target; write access is reserved for separately authorized administration.
 * The migration rotates revision on every INSERT/UPDATE and grants only a locked read function
 * to the runtime role. No target is provisioned by this schema.
 */
export const ownerReviewActiveTargetTable = appSchema.table(
  "owner_review_active_target",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    revision: uuid("revision").notNull().defaultRandom(),
    reviewId: text("review_id").notNull(),
    sourceSha: text("source_sha").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    reviewerReportSha256: text("reviewer_report_sha256").notNull(),
    reviewerRunRef: text("reviewer_run_ref").notNull(),
    reviewerVerdict: text("reviewer_verdict").notNull(),
  },
  (table) => ({
    singletonCheck: check("owner_review_active_target_singleton_ck", sql`${table.singleton}`),
  }),
);

/**
 * DEV-only Owner step-up challenges. OTP material is stored only as an HMAC;
 * the raw OTP and raw session cookie are never persisted.
 */
export const ownerReviewOtpChallengesTable = appSchema.table(
  "owner_review_otp_challenges",
  {
    id: uuid("id").primaryKey(),
    ownerUserId: integer("owner_user_id")
      .notNull()
      .references(() => internalUsersTable.id),
    ownerEmailFingerprint: text("owner_email_fingerprint").notNull(),
    sessionFingerprint: text("session_fingerprint").notNull(),
    project: text("project").notNull(),
    environment: text("environment").notNull(),
    targetRevision: uuid("target_revision").notNull(),
    reviewId: text("review_id").notNull(),
    sourceSha: text("source_sha").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    reviewerReportSha256: text("reviewer_report_sha256").notNull(),
    reviewerRunRef: text("reviewer_run_ref").notNull(),
    reviewerVerdict: text("reviewer_verdict").notNull(),
    decision: text("decision").notNull(),
    purpose: text("purpose").notNull().default("DESIGN_ONLY"),
    otpHmac: text("otp_hmac").notNull(),
    nonceHash: text("nonce_hash").notNull(),
    attempts: smallint("attempts").notNull().default(0),
    failedAttemptsAt: timestamp("failed_attempts_at", { withTimezone: true }).array().notNull().default(sql.raw("'{}'::timestamptz[]")),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    transportAcceptedAt: timestamp("transport_accepted_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    nonceUnique: uniqueIndex("owner_review_otp_challenges_nonce_uq").on(
      table.nonceHash,
    ),
    activeChallengeUnique: uniqueIndex(
      "owner_review_otp_challenges_active_key_uq",
    )
      .on(table.ownerUserId, table.reviewId, table.sourceSha)
      .where(
        sql`${table.consumedAt} IS NULL AND ${table.invalidatedAt} IS NULL`,
      ),
    attemptsCheck: check(
      "owner_review_otp_challenges_attempts_ck",
      sql`${table.attempts} BETWEEN 0 AND 5`,
    ),
    projectCheck: check(
      "owner_review_otp_challenges_project_ck",
      sql`${table.project} = 'CST-DEV'`,
    ),
    environmentCheck: check(
      "owner_review_otp_challenges_environment_ck",
      sql`${table.environment} = 'development'`,
    ),
    purposeCheck: check(
      "owner_review_otp_challenges_purpose_ck",
      sql`${table.purpose} = 'DESIGN_ONLY'`,
    ),
  }),
);

/**
 * Immutable Owner decision receipt. The canonical payload is stored as exact
 * text so SHA-256 is reproducible without JSONB re-serialization.
 */
export const ownerReviewDecisionReceiptsTable = appSchema.table(
  "owner_review_decision_receipts",
  {
    id: uuid("id").primaryKey(),
    challengeId: uuid("challenge_id")
      .notNull()
      .references(() => ownerReviewOtpChallengesTable.id),
    ownerUserId: integer("owner_user_id")
      .notNull()
      .references(() => internalUsersTable.id),
    decision: text("decision").notNull(),
    purpose: text("purpose").notNull(),
    sourceSha: text("source_sha").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    reviewerReportSha256: text("reviewer_report_sha256").notNull(),
    payloadCanonical: text("payload_canonical").notNull(),
    payloadSha256: text("payload_sha256").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    challengeUnique: uniqueIndex(
      "owner_review_decision_receipts_challenge_uq",
    ).on(table.challengeId),
    revisionUnique: uniqueIndex(
      "owner_review_decision_receipts_revision_uq",
    ).on(table.sourceSha, table.manifestSha256, table.reviewerReportSha256),
    payloadHashCheck: check(
      "owner_review_decision_receipts_hash_ck",
      sql`${table.payloadSha256} ~ '^[a-f0-9]{64}$'`,
    ),
    purposeCheck: check(
      "owner_review_decision_receipts_purpose_ck",
      sql`${table.purpose} = 'DESIGN_ONLY'`,
    ),
  }),
);
