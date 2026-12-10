/**
 * Atomic request budget for the dedicated, expiring B001-06 DEV reviewer.
 *
 * A source-only OpenClaw review with one read tool needs at least two
 * model turns (tool request and final result). Cap outbound POST requests;
 * do not pretend that a request budget authenticates the source or job.
 *
 * PostgreSQL's UPDATE row lock + WHERE predicate is the concurrency gate.
 * No local cache, client-supplied claim or retry/fallback can grant credit.
 */
import { and, eq, sql } from "drizzle-orm";
import { aiAgentServiceTokensTable, db } from "@workspace/db";
import { B00106_REVIEWER_NAME } from "./agentRuntimeOpenAiPolicy.js";

export const B00106_REVIEWER_SOURCE_COMMIT =
  "700ee8ecb121c56dc830cf0d8552277b1a3f4aa5";
export const B00106_REVIEWER_SOURCE_BUNDLE_SHA256 =
  "3788683299d5a9d037b69170d225e0a87a283c3e7b0f7a7a8dd27594c674a963";
export const B00106_REVIEWER_MAX_MODEL_REQUESTS = 4;
export const B00106_REVIEWER_COUNTER_KEY = "b00106_model_requests_used";

const t = aiAgentServiceTokensTable;
// Malformed counter makes the UPDATE fail closed rather than resetting credit.
const priorCount = sql<number | null>`CASE
  WHEN NOT (${t.metadata} ? ${B00106_REVIEWER_COUNTER_KEY}) THEN 0
  WHEN jsonb_typeof(${t.metadata}->${B00106_REVIEWER_COUNTER_KEY}) = 'number'
    AND (${t.metadata}->>${B00106_REVIEWER_COUNTER_KEY}) ~ '^(0|[1-9][0-9]*)$'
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
    eq(t.name, B00106_REVIEWER_NAME),
    eq(t.isActive, true),
    sql`${t.scopes} = ARRAY['model:chat']::text[]`,
    sql`${t.createdAt} <= now()`,
    sql`${t.expiresAt} IS NOT NULL AND ${t.expiresAt} > now()`,
    sql`${t.expiresAt} <= ${t.createdAt} + interval '15 minutes'`,
    sql`${t.metadata}->>'source' = 'owner-b00106-one-time-issuance'`,
    sql`${t.metadata}->>'purpose' = 'source-only-review'`,
    sql`${t.metadata}->>'candidateSha' = ${B00106_REVIEWER_SOURCE_COMMIT}`,
    sql`${t.metadata}->>'sourceBundleSha256' = ${B00106_REVIEWER_SOURCE_BUNDLE_SHA256}`,
    sql`${priorCount} BETWEEN 0 AND ${B00106_REVIEWER_MAX_MODEL_REQUESTS - 1}`,
  )).returning({ id: t.id });

  return row?.id === serviceId;
}
