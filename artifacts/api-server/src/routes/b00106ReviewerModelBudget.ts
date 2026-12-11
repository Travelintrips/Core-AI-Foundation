/**
 * Atomic request budget for the dedicated, expiring B001-06 DEV reviewer.
 *
 * A source-only OpenClaw review with one read tool needs at least two
 * model turns (tool request and final result). Cap outbound POST requests;
 * do not pretend that a request budget authenticates the source or job.
 *
 * PostgreSQL's UPDATE row lock + WHERE predicate is the concurrency gate.
 * clock_timestamp() is intentional: now() is transaction-start time and can
 * remain stale after waiting for a row lock near the lease expiry boundary.
 * No local cache, client-supplied claim or retry/fallback can grant credit.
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

// Only 0..3 are valid before a request. Bounding the text before the cast
// prevents oversized JSON numbers from throwing integer-overflow/503 errors.
const priorCount = sql<number | null>`CASE
  WHEN NOT (${t.metadata} ? ${B00106_REVIEWER_COUNTER_KEY}) THEN 0
  WHEN jsonb_typeof(${t.metadata}->${B00106_REVIEWER_COUNTER_KEY}) = 'number'
    AND (${t.metadata}->>${B00106_REVIEWER_COUNTER_KEY}) ~ '^(0|1|2|3)$'
    THEN (${t.metadata}->>${B00106_REVIEWER_COUNTER_KEY})::integer
  ELSE NULL
END`;

export async function consumeB00106ReviewerModelRequest(
  serviceId: unknown,
  database: Pick<typeof db, "update"> = db,
): Promise<boolean> {
  if (typeof serviceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serviceId)) {
    return false;
  }

  const [row] = await database.update(t).set({
    metadata: sql`jsonb_set(
      ${t.metadata}, '{b00106_model_requests_used}',
      to_jsonb(${priorCount} + 1), true
    )`,
    // Immediately revoke after the final permitted model request.
    isActive: sql`(${priorCount} + 1 < ${B00106_REVIEWER_MAX_MODEL_REQUESTS})`,
    updatedAt: new Date(),
  }).where(and(
    eq(t.id, serviceId),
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
}
