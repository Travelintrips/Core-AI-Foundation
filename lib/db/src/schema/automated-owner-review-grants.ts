import { appSchema } from "./_pg-schema";
import { index, integer, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const automatedOwnerReviewGrantsTable = appSchema.table(
  "ai_automated_owner_review_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repository: text("repository").notNull(),
    pullRequestNumber: integer("pull_request_number").notNull(),
    baseSha: text("base_sha").notNull(),
    headSha: text("head_sha").notNull(),
    diffSha256: text("diff_sha256").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    commandId: uuid("command_id"),
  },
  (table) => [
    index("ai_automated_owner_review_grants_expiry_idx").on(table.expiresAt),
    index("ai_automated_owner_review_grants_target_idx")
      .on(table.repository, table.pullRequestNumber, table.headSha),
  ],
);
