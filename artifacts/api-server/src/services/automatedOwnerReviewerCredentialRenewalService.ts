import { and, eq, gt } from "drizzle-orm";
import { aiAgentServiceTokensTable, aiAuditLogsTable, db } from "@workspace/db";
import { AUTOMATED_OWNER_REVIEWER_CLIENT_ID, ownerReviewerRenewalExpiry } from "./automatedOwnerReviewerCredentialPolicy.js";
import { isAutomatedOwnerReviewEnabled } from "./automatedOwnerReviewReceipt.js";

/** A successful heartbeat may extend a previously Owner-delegated credential.
 * The authenticated token hash and current expiry are CAS guards against revocation/reissue/replay.
 * No token, scopes or renewal authorization are changed here.
 */
export async function renewDelegatedOwnerReviewerCredential(caller: {
  id?: string; name?: string; scopes?: unknown; expiresAt?: Date | null;
  authenticatedTokenHash?: string;
} | undefined): Promise<void> {
  const now = Date.now();
  if (caller?.name !== AUTOMATED_OWNER_REVIEWER_CLIENT_ID ||
      !caller.id || !caller.authenticatedTokenHash || !(caller.expiresAt instanceof Date) ||
      caller.expiresAt.getTime() <= now ||
      caller.expiresAt.getTime() - now > 7 * 24 * 60 * 60 * 1000 ||
      process.env["APP_ENV"] !== "development" ||
      process.env["CST_AUTOMATED_OWNER_REVIEW_CREDENTIAL_RENEWAL_ENABLED"] !== "true" ||
      !isAutomatedOwnerReviewEnabled()) return;
  const { id, authenticatedTokenHash: tokenHash, expiresAt } = caller;
  await db.transaction(async tx => {
    const where = and(
      eq(aiAgentServiceTokensTable.id, id),
      eq(aiAgentServiceTokensTable.name, AUTOMATED_OWNER_REVIEWER_CLIENT_ID),
      eq(aiAgentServiceTokensTable.tokenHash, tokenHash),
      eq(aiAgentServiceTokensTable.isActive, true),
      eq(aiAgentServiceTokensTable.expiresAt, expiresAt),
      gt(aiAgentServiceTokensTable.expiresAt, new Date(now)),
    );
    const [current] = await tx.select({ metadata: aiAgentServiceTokensTable.metadata, scopes: aiAgentServiceTokensTable.scopes })
      .from(aiAgentServiceTokensTable).where(where).for("update").limit(1);
    if (!current) return;
    const next = ownerReviewerRenewalExpiry({
      principal: AUTOMATED_OWNER_REVIEWER_CLIENT_ID, scopes: current.scopes,
      expiresAt, metadata: current.metadata, now: Date.now(),
    });
    if (!next) return;
    const [updated] = await tx.update(aiAgentServiceTokensTable).set({ expiresAt: next })
      .where(and(where, gt(aiAgentServiceTokensTable.expiresAt, new Date())))
      .returning({ id: aiAgentServiceTokensTable.id });
    if (!updated) return;
    const audit = await tx.insert(aiAuditLogsTable).values({
      module: "automated_owner_review", action: "renew_delegated_reviewer_credential",
      resourceId: updated.id, resourceType: "ai_agent_service_token",
      actorId: AUTOMATED_OWNER_REVIEWER_CLIENT_ID, actorType: "system",
      status: "success", details: { previousExpiresAt: expiresAt.toISOString(), expiresAt: next.toISOString() },
    }).execute();
    if (audit.rowCount !== 1) throw new Error("OWNER_REVIEWER_RENEWAL_AUDIT_NOT_CONFIRMED");
  });
}
