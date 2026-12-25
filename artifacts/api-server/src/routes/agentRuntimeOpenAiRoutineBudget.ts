/** Atomic, daily request budget for the one approved routine OpenClaw DEV service. */
import { and, eq, sql } from "drizzle-orm";
import { aiAgentServiceTokensTable, db } from "@workspace/db";
import { OPENCLAW_ROUTINE_DEV_SERVICE_ID, OPENCLAW_ROUTINE_DEV_SERVICE_NAME } from "./agentRuntimeOpenAiPolicy.js";

export const OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY = 30;
export const OPENCLAW_ROUTINE_DEV_COUNTER_KEY = "openclaw_routine_openai_requests_used";
export const OPENCLAW_ROUTINE_DEV_DATE_KEY = "openclaw_routine_openai_budget_date";
const t = aiAgentServiceTokensTable;

type AuthenticatedRoutineService = { id?: unknown; name?: unknown; scopes?: unknown; authenticatedTokenHash?: unknown };

/** Reserve one credit before paid upstream dispatch. Row locking and UPDATE are
 * in one transaction so parallel requests and restarts share the same budget.
 * A malformed counter for the current UTC day fails closed. */
export async function consumeOpenClawRoutineDevRequest(
  value: unknown,
  database: Pick<typeof db, "transaction"> = db,
): Promise<boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value) || process.env["APP_ENV"] !== "development") return false;
  const service = value as AuthenticatedRoutineService;
  if (service.id !== OPENCLAW_ROUTINE_DEV_SERVICE_ID || service.name !== OPENCLAW_ROUTINE_DEV_SERVICE_NAME ||
      !Array.isArray(service.scopes) || service.scopes.length !== 1 || service.scopes[0] !== "model:chat" ||
      typeof service.authenticatedTokenHash !== "string" || !/^[a-f0-9]{64}$/.test(service.authenticatedTokenHash)) return false;
  const identity = and(eq(t.id, OPENCLAW_ROUTINE_DEV_SERVICE_ID), eq(t.name, OPENCLAW_ROUTINE_DEV_SERVICE_NAME),
    eq(t.tokenHash, service.authenticatedTokenHash), eq(t.isActive, true),
    sql`${t.scopes} = ARRAY['model:chat']::text[]`);
  const priorCount = sql<number | null>`CASE
    WHEN ${t.metadata}->>${OPENCLAW_ROUTINE_DEV_DATE_KEY} = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD')
      AND (${t.metadata}->>${OPENCLAW_ROUTINE_DEV_COUNTER_KEY}) ~ '^(0|[1-9][0-9]*)$'
      THEN (${t.metadata}->>${OPENCLAW_ROUTINE_DEV_COUNTER_KEY})::integer
    WHEN COALESCE(${t.metadata}->>${OPENCLAW_ROUTINE_DEV_DATE_KEY}, '') <> to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD')
      THEN 0
    ELSE NULL END`;
  return database.transaction(async tx => {
    const [locked] = await tx.select({ id: t.id }).from(t).where(identity).for("update").limit(1);
    if (locked?.id !== OPENCLAW_ROUTINE_DEV_SERVICE_ID || process.env["APP_ENV"] !== "development") return false;
    const [updated] = await tx.update(t).set({
      metadata: sql`jsonb_set(jsonb_set(${t.metadata}, ARRAY[${OPENCLAW_ROUTINE_DEV_DATE_KEY}], to_jsonb(to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD')), true), ARRAY[${OPENCLAW_ROUTINE_DEV_COUNTER_KEY}], to_jsonb(${priorCount} + 1), true)`,
      updatedAt: new Date(),
    }).where(and(identity, sql`${priorCount} >= 0 AND ${priorCount} < ${OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY}`))
      .returning({ id: t.id });
    return updated?.id === OPENCLAW_ROUTINE_DEV_SERVICE_ID;
  });
}
