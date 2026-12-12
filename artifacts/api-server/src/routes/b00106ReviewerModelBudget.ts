/**
 * Atomic request budget for the dedicated, expiring B001-06 DEV reviewer.
 *
 * Authentication resolves the token hash from the database. The debit must
 * carry that exact hash into its own transaction so an old request waiting
 * behind rotation cannot spend the replacement generation's budget.
 */
import { and, eq, sql } from "drizzle-orm";
import { aiAgentServiceTokensTable, db } from "@workspace/db";
import {
  B00106_REVIEWER_NAME,
  B00106_REVIEWER_ISSUER_SOURCE,
  B00106_REVIEWER_LEGACY_ISSUER_SOURCE,
  B00106_REVIEWER_MAX_LEASE_MINUTES,
} from "./agentRuntimeOpenAiPolicy.js";

export const B00106_REVIEWER_SOURCE_COMMIT =
  "700ee8ecb121c56dc830cf0d8552277b1a3f4aa5";
export const B00106_REVIEWER_SOURCE_BUNDLE_SHA256 =
  "3788683299d5a9d037b69170d225e0a87a283c3e7b0f7a7a8dd27594c674a963";
export const B00106_REVIEWER_MAX_MODEL_REQUESTS = 4;
export const B00106_REVIEWER_COUNTER_KEY = "b00106_model_requests_used";

const t = aiAgentServiceTokensTable;
const reviewerPrincipalName = eq(t.name, B00106_REVIEWER_NAME);

// Missing counters are a compatibility allowance for the already-approved
// legacy row only. Modern generations must have an explicit integer counter.
const priorCount = sql<number | null>`CASE
  WHEN NOT (${t.metadata} ? ${B00106_REVIEWER_COUNTER_KEY})
    AND ${t.metadata}->>'source' = ${B00106_REVIEWER_LEGACY_ISSUER_SOURCE}
    AND NOT (${t.metadata} ? 'generationId')
    THEN 0
  WHEN jsonb_typeof(${t.metadata}->${B00106_REVIEWER_COUNTER_KEY}) = 'number'
    AND (${t.metadata}->>${B00106_REVIEWER_COUNTER_KEY}) ~ '^(0|1|2|3)(\\.0+)?$'
    THEN (${t.metadata}->>${B00106_REVIEWER_COUNTER_KEY})::numeric::integer
  ELSE NULL
END`;

export async function consumeB00106ReviewerModelRequest(
  serviceId: unknown,
  authenticatedTokenHash: unknown,
  database: Pick<typeof db, "transaction"> = db,
): Promise<boolean> {
  if (process.env["APP_ENV"] !== "development" ||
      typeof serviceId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serviceId) ||
      typeof authenticatedTokenHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(authenticatedTokenHash)) {
    return false;
  }

  return database.transaction(async (tx) => {
    // Acquire the row lock before evaluating the lease. The UPDATE below
    // therefore checks clock_timestamp() after any lock wait has completed.
    const [locked] = await tx.select({ id: t.id }).from(t).where(and(
      eq(t.id, serviceId),
      eq(t.tokenHash, authenticatedTokenHash),
      reviewerPrincipalName,
      eq(t.isActive, true),
      sql`${t.scopes} = ARRAY['model:chat']::text[]`,
    )).for("update").limit(1);

    if (!locked) return false;

    const [row] = await tx.update(t).set({
      metadata: sql`jsonb_set(
        ${t.metadata}, '{b00106_model_requests_used}',
        to_jsonb(${priorCount} + 1), true
      )`,
      // Immediately revoke after the final permitted model request.
      isActive: sql`(${priorCount} + 1 < ${B00106_REVIEWER_MAX_MODEL_REQUESTS})`,
      updatedAt: new Date(),
    }).where(and(
      eq(t.id, serviceId),
      eq(t.tokenHash, authenticatedTokenHash),
      reviewerPrincipalName,
      eq(t.isActive, true),
      sql`${t.scopes} = ARRAY['model:chat']::text[]`,
      sql`${t.createdAt} <= clock_timestamp()`,
      sql`${t.expiresAt} IS NOT NULL AND ${t.expiresAt} > clock_timestamp()`,
      sql`${t.expiresAt} <= ${t.createdAt} + make_interval(mins => ${B00106_REVIEWER_MAX_LEASE_MINUTES})`,
      sql`(
        (
          ${t.metadata}->>'source' = ${B00106_REVIEWER_ISSUER_SOURCE}
          AND ${t.metadata}->>'generationId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          AND ${t.metadata} ? ${B00106_REVIEWER_COUNTER_KEY}
        )
        OR (
          ${t.metadata}->>'source' = ${B00106_REVIEWER_LEGACY_ISSUER_SOURCE}
          AND NOT (${t.metadata} ? 'generationId')
        )
      )`,
      sql`${t.metadata}->>'purpose' = 'source-only-review'`,
      sql`${t.metadata}->>'candidateSha' = ${B00106_REVIEWER_SOURCE_COMMIT}`,
      sql`${t.metadata}->>'sourceBundleSha256' = ${B00106_REVIEWER_SOURCE_BUNDLE_SHA256}`,
      sql`${priorCount} BETWEEN 0 AND ${B00106_REVIEWER_MAX_MODEL_REQUESTS - 1}`,
    )).returning({ id: t.id });

    return row?.id === serviceId;
  });
}
