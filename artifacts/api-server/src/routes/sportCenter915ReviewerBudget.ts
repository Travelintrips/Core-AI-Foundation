/** Atomic budget for Issue #1986 reviewer gateway candidate; live activation remains OFF. */
import { and, eq, sql } from "drizzle-orm";
import { aiAgentServiceTokensTable, db } from "@workspace/db";
import {
  SC915_MAX_CALLS, SC915_PATCH_SHA256, SC915_REVIEWER_NAME,
  SC915_TARGET_PR, SC915_TARGET_REPO, SC915_TARGET_SHA,
} from "./sportCenter915ReviewerScope.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isSc915BudgetClaim(input: unknown): input is { serviceId: string; tokenHash: string; generationId: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const q = input as Record<string, unknown>;
  return typeof q.serviceId === "string" && UUID.test(q.serviceId) &&
    typeof q.generationId === "string" && UUID.test(q.generationId) &&
    typeof q.tokenHash === "string" && /^[a-f0-9]{64}$/.test(q.tokenHash) &&
    Object.keys(q).sort().join("|") === "generationId|serviceId|tokenHash";
}
/** Must be called only AFTER middleware authenticates token hash from server custody.
 * Transaction/UPDATE is atomic; no model upstream may be attempted before true.
 * The dedicated gateway calls this before its one provider attempt.
 */
export async function consumeSc915ReviewerBudget(input: unknown,
  database: Pick<typeof db, "update"> = db): Promise<boolean> {
  if (!isSc915BudgetClaim(input)) return false;
  try {
    const count = sql<number>`COALESCE((${aiAgentServiceTokensTable.metadata}->>'modelRequestsUsed')::integer, 0)`;
    const metadata = aiAgentServiceTokensTable.metadata;
    const [updated] = await database.update(aiAgentServiceTokensTable)
      .set({ metadata: sql`${metadata} || jsonb_build_object('modelRequestsUsed', ${count} + 1)`,
        updatedAt: new Date() })
      .where(and(
        eq(aiAgentServiceTokensTable.id, input.serviceId),
        eq(aiAgentServiceTokensTable.tokenHash, input.tokenHash),
        eq(aiAgentServiceTokensTable.name, SC915_REVIEWER_NAME),
        eq(aiAgentServiceTokensTable.isActive, true),
        sql`${aiAgentServiceTokensTable.expiresAt} > now()`,
        sql`${metadata}->>'generationId' = ${input.generationId}`,
        sql`${metadata}->>'reviewTargetRepo' = ${SC915_TARGET_REPO}`,
        sql`${metadata}->>'reviewTargetPr' = ${String(SC915_TARGET_PR)}`,
        sql`${metadata}->>'reviewTargetSha' = ${SC915_TARGET_SHA}`,
        sql`${metadata}->>'reviewTargetPatchSha256' = ${SC915_PATCH_SHA256}`,
        sql`${metadata}->>'source' = 'owner-sc915-one-time-issuance'`,
        sql`${metadata}->>'environment' = 'CST-DEV'`,
        sql`${metadata}->>'purpose' = 'source-only-review'`,
        sql`jsonb_typeof(${metadata}->'modelRequestsUsed')='number'`,
        sql`${count} >= 0 AND ${count} < ${SC915_MAX_CALLS}`,
      ))
      .returning({ id: aiAgentServiceTokensTable.id });
    return !!updated;
  } catch {
    // Database unavailable or malformed metadata: DENY, never fall back.
    return false;
  }
}