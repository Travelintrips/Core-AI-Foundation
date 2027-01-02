import { appSchema } from "./_pg-schema";
import { index, integer, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export const automatedOwnerReviewReceiptsTable = appSchema.table(
  "ai_automated_owner_review_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reviewerPrincipal: text("reviewer_principal").notNull(),
    nonceHash: text("nonce_hash").notNull(),
    receiptDigest: text("receipt_digest").notNull(),
    repository: text("repository").notNull(),
    pullRequestNumber: integer("pull_request_number").notNull(),
    baseSha: text("base_sha").notNull(),
    headSha: text("head_sha").notNull(),
    diffSha256: text("diff_sha256").notNull(),
    verdict: text("verdict").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("ai_automated_owner_review_receipts_nonce_uidx")
      .on(table.reviewerPrincipal, table.nonceHash),
    uniqueIndex("ai_automated_owner_review_receipts_digest_uidx")
      .on(table.receiptDigest),
    index("ai_automated_owner_review_receipts_expiry_idx")
      .on(table.expiresAt),
    index("ai_automated_owner_review_receipts_target_idx")
      .on(table.repository, table.pullRequestNumber, table.headSha),
  ],
);
