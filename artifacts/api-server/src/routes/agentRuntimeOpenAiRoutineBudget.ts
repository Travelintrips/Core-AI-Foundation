/** Atomic, daily request budget for the one approved routine OpenClaw DEV service. */
import { and, eq, sql } from "drizzle-orm";
import { aiAgentServiceTokensTable, db } from "@workspace/db";
import { OPENCLAW_ROUTINE_DEV_SERVICE_ID, OPENCLAW_ROUTINE_DEV_SERVICE_NAME } from "./agentRuntimeOpenAiPolicy.js";

export const OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY = 30;
export const OPENCLAW_ROUTINE_DEV_COUNTER_KEY = "openclaw_routine_openai_requests_used";
export const OPENCLAW_ROUTINE_DEV_DATE_KEY = "openclaw_routine_openai_budget_date";
const t = aiAgentServiceTokensTable;

type AuthenticatedRoutineService = { id?: unknown; name?: unknown; scopes?: unknown; authenticatedTokenHash?: unknown };
type BudgetMetadata = Record<string, unknown>;

function isRecord(value: unknown): value is BudgetMetadata {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUtcDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Reserve one credit before paid upstream dispatch. Row locking serializes callers.
 * One UTC date is captured after the lock and reused for validation and persistence.
 * Only a wholly absent counter pair initializes; malformed/future state fails closed. */
export async function consumeOpenClawRoutineDevRequest(
  value: unknown,
  database: Pick<typeof db, "transaction"> = db,
  now?: () => Date,
): Promise<boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value) || process.env["APP_ENV"] !== "development") return false;
  const service = value as AuthenticatedRoutineService;
  if (service.id !== OPENCLAW_ROUTINE_DEV_SERVICE_ID || service.name !== OPENCLAW_ROUTINE_DEV_SERVICE_NAME ||
      !Array.isArray(service.scopes) || service.scopes.length !== 1 || service.scopes[0] !== "model:chat" ||
      typeof service.authenticatedTokenHash !== "string" || !/^[a-f0-9]{64}$/.test(service.authenticatedTokenHash)) return false;

  const identity = and(eq(t.id, OPENCLAW_ROUTINE_DEV_SERVICE_ID), eq(t.name, OPENCLAW_ROUTINE_DEV_SERVICE_NAME),
    eq(t.tokenHash, service.authenticatedTokenHash), eq(t.isActive, true),
    sql`${t.scopes} = ARRAY['model:chat']::text[]`);

  return database.transaction(async tx => {
    const [locked] = await tx.select({ id: t.id, metadata: t.metadata, expiresAt: t.expiresAt }).from(t).where(identity).for("update").limit(1);
    if (locked?.id !== OPENCLAW_ROUTINE_DEV_SERVICE_ID || process.env["APP_ENV"] !== "development" ||
        !isRecord(locked.metadata)) return false;

    // Use the database's wall clock after the row lock, not a replica's clock
    // or transaction-start time. Injection is only for deterministic tests.
    let reservationTime: Date;
    if (now) {
      reservationTime = now();
    } else {
      // Explicit epoch milliseconds avoids driver-dependent timestamp parsing.
      const raw = (await tx.execute<{ reservation_ms: string }>(
        sql`SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text AS reservation_ms`,
      )).rows[0]?.reservation_ms;
      if (typeof raw !== "string" || !/^[0-9]{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) return false;
      reservationTime = new Date(Number(raw));
    }
    if (!(reservationTime instanceof Date) || !Number.isFinite(reservationTime.getTime())) return false;
    if (locked.expiresAt !== null && (!(locked.expiresAt instanceof Date) ||
        !Number.isFinite(locked.expiresAt.getTime()) || locked.expiresAt.getTime() <= reservationTime.getTime())) return false;
    const today = reservationTime.toISOString().slice(0, 10);
    const metadata = locked.metadata;
    const hasDate = Object.prototype.hasOwnProperty.call(metadata, OPENCLAW_ROUTINE_DEV_DATE_KEY);
    const hasCount = Object.prototype.hasOwnProperty.call(metadata, OPENCLAW_ROUTINE_DEV_COUNTER_KEY);
    let priorCount = 0;

    if (hasDate !== hasCount) return false;
    if (hasDate && hasCount) {
      const storedDate = metadata[OPENCLAW_ROUTINE_DEV_DATE_KEY];
      const storedCount = metadata[OPENCLAW_ROUTINE_DEV_COUNTER_KEY];
      if (!isUtcDate(storedDate) || storedDate > today ||
          typeof storedCount !== "number" || !Number.isSafeInteger(storedCount) ||
          storedCount < 0 || storedCount > OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY) return false;
      priorCount = storedDate === today ? storedCount : 0;
    }

    if (priorCount >= OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY) return false;
    const nextMetadata: BudgetMetadata = {
      ...metadata,
      [OPENCLAW_ROUTINE_DEV_DATE_KEY]: today,
      [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: priorCount + 1,
    };
    const [updated] = await tx.update(t).set({ metadata: nextMetadata, updatedAt: reservationTime })
      .where(identity).returning({ id: t.id });
    return updated?.id === OPENCLAW_ROUTINE_DEV_SERVICE_ID;
  });
}
