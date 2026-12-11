/**
 * Atomic request budget for the dedicated Issue #1968 DEV reviewer.
 * Independent from B001-06: distinct token name, metadata namespace and counter.
 * Four model POSTs maximum; the final accepted request revokes the token.
 */
import { and, eq, sql } from "drizzle-orm";
import { aiAgentServiceTokensTable, db } from "@workspace/db";
import {
  ISSUE1968_REVIEWER_NAME,
  ISSUE1968_REVIEW_TARGET_REPO,
  ISSUE1968_REVIEW_TARGET_PR,
  ISSUE1968_REVIEW_TARGET_SHA,
  ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
  ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS,
  ISSUE1968_REVIEWER_COUNTER_KEY,
  ISSUE1968_REVIEWER_MAX_LEASE_MINUTES,
  ISSUE1968_REVIEWER_TTL_MS,
} from "./issue1968ReviewerContract.js";
export { ISSUE1968_REVIEWER_NAME, ISSUE1968_REVIEW_TARGET_REPO, ISSUE1968_REVIEW_TARGET_PR, ISSUE1968_REVIEW_TARGET_SHA, ISSUE1968_REVIEW_TARGET_PATCH_SHA256, ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS, ISSUE1968_REVIEWER_COUNTER_KEY, ISSUE1968_REVIEWER_MAX_LEASE_MINUTES, ISSUE1968_REVIEWER_TTL_MS } from "./issue1968ReviewerContract.js";


const t = aiAgentServiceTokensTable;
const priorCount = sql<number>`COALESCE((${t.metadata}->>${ISSUE1968_REVIEWER_COUNTER_KEY})::integer, 0)`;

export async function consumeIssue1968ReviewerModelRequest(
  serviceId: unknown,
  authenticatedTokenHash: unknown,
  database: Pick<typeof db, "transaction"> = db,
): Promise<boolean> {
  if (typeof serviceId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serviceId) ||
      typeof authenticatedTokenHash !== "string" || !/^[0-9a-f]{64}$/i.test(authenticatedTokenHash)) {
    return false;
  }

  return database.transaction(async (tx) => {
    // Acquire the row lock first. The subsequent UPDATE evaluates clock_timestamp()
    // after any lock wait, so a lease cannot be admitted using a stale statement time.
    const [locked] = await tx.select({ id: t.id })
      .from(t)
      .where(eq(t.id, serviceId))
      .limit(1)
      .for("update");
    if (!locked) return false;

    const [row] = await tx.update(t).set({
      metadata: sql`jsonb_set(
        ${t.metadata}, ARRAY[${ISSUE1968_REVIEWER_COUNTER_KEY}]::text[],
        to_jsonb(${priorCount} + 1), true
      )`,
      isActive: sql`(${priorCount} + 1 < ${ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS})`,
      updatedAt: new Date(),
    }).where(and(
      eq(t.id, serviceId),
      eq(t.tokenHash, authenticatedTokenHash),
      eq(t.name, ISSUE1968_REVIEWER_NAME),
      eq(t.isActive, true),
      sql`${t.scopes} = ARRAY['model:chat']::text[]`,
      sql`${t.createdAt} <= clock_timestamp()`,
      sql`${t.expiresAt} IS NOT NULL AND ${t.expiresAt} > clock_timestamp()`,
      sql`${t.metadata}->>'generationId' IS NOT NULL`,
      sql`${t.metadata}->>'issuedAt' IS NOT NULL`,
      sql`(${t.metadata}->>'issuedAt')::timestamptz <= clock_timestamp()`,
      sql`${t.expiresAt} <= ((${t.metadata}->>'issuedAt')::timestamptz + (${ISSUE1968_REVIEWER_MAX_LEASE_MINUTES} * interval '1 minute'))`,
      sql`${t.metadata}->>'source' = 'owner-issue1968-one-time-issuance'`,
      sql`${t.metadata}->>'issue' = '1968'`,
      sql`${t.metadata}->>'environment' = 'CST-DEV'`,
      sql`${t.metadata}->>'purpose' = 'source-only-review'`,
      sql`${t.metadata}->>'reviewerAgent' = 'cst-engineering-reviewer'`,
      sql`${t.metadata}->>'executorAgent' = 'gpt02-dev'`,
      sql`${t.metadata}->>'reviewTargetRepo' = ${ISSUE1968_REVIEW_TARGET_REPO}` ,
      sql`(${t.metadata}->>'reviewTargetPr')::integer = ${ISSUE1968_REVIEW_TARGET_PR}` ,
      sql`${t.metadata}->>'reviewTargetSha' = ${ISSUE1968_REVIEW_TARGET_SHA}`,
      sql`${t.metadata}->>'reviewTargetPatchSha256' = ${ISSUE1968_REVIEW_TARGET_PATCH_SHA256}`,
      sql`${priorCount} BETWEEN 0 AND ${ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS - 1}`,
    )).returning({ id: t.id });

    return row?.id === serviceId;
  });
}