import { and, eq, gt } from "drizzle-orm";
import { aiAgentServiceTokensTable, aiAuditLogsTable, db } from "@workspace/db";
import { AUTOMATED_OWNER_REVIEWER_CLIENT_ID, ownerReviewerRenewalExpiry } from "./automatedOwnerReviewerCredentialPolicy.js";
import { isAutomatedOwnerReviewEnabled } from "./automatedOwnerReviewReceipt.js";

export type OwnerReviewerRenewalOutcome = "renewed" | "not_applicable" | "cas_lost" | "denied";

/** A successful heartbeat may extend a previously Owner-delegated credential.
 * The authenticated token hash and current expiry are CAS guards against revocation/reissue/replay.
 * No token, scopes or renewal authorization are changed here.
 */
export async function renewDelegatedOwnerReviewerCredential(caller: {
  id?: string; name?: string; scopes?: unknown; expiresAt?: Date | null;
  authenticatedTokenHash?: string;
} | undefined): Promise<OwnerReviewerRenewalOutcome> {
  const now = Date.now();
  if (caller?.name !== AUTOMATED_OWNER_REVIEWER_CLIENT_ID ||
      !caller.id || !caller.authenticatedTokenHash || !(caller.expiresAt instanceof Date) ||
      caller.expiresAt.getTime() <= now ||
      caller.expiresAt.getTime() - now > 7 * 24 * 60 * 60 * 1000 ||
      process.env["APP_ENV"] !== "development" ||
      process.env["CST_AUTOMATED_OWNER_REVIEW_CREDENTIAL_RENEWAL_ENABLED"] !== "true" ||
      !isAutomatedOwnerReviewEnabled()) return "not_applicable";
  const { id, authenticatedTokenHash: tokenHash, expiresAt } = caller;
  return db.transaction(async tx => {
    const where = and(
      eq(aiAgentServiceTokensTable.id, id),
      eq(aiAgentServiceTokensTable.name, AUTOMATED_OWNER_REVIEWER_CLIENT_ID),
      eq(aiAgentServiceTokensTable.tokenHash, tokenHash),
      eq(aiAgentServiceTokensTable.isActive, true),
      eq(aiAgentServiceTokensTable.expiresAt, expiresAt),
    );
    const [current] = await tx.select({ metadata: aiAgentServiceTokensTable.metadata, scopes: aiAgentServiceTokensTable.scopes })
      .from(aiAgentServiceTokensTable).where(where).for("update").limit(1);
    if (!current) return "cas_lost";
    // Establish policy time only once the credential row is locked. A token
    // that expired while waiting cannot be revived.
    const lockedNow = Date.now();
    if (expiresAt.getTime() <= lockedNow) return "cas_lost";
    const next = ownerReviewerRenewalExpiry({
      principal: AUTOMATED_OWNER_REVIEWER_CLIENT_ID, scopes: current.scopes,
      expiresAt, metadata: current.metadata, now: lockedNow,
    });
    if (!next) return "denied";
    const [updated] = await tx.update(aiAgentServiceTokensTable).set({ expiresAt: next })
      .where(and(where, gt(aiAgentServiceTokensTable.expiresAt, new Date())))
      .returning({ id: aiAgentServiceTokensTable.id });
    if (!updated) return "cas_lost";
    const [audit] = await tx.insert(aiAuditLogsTable).values({
      module: "automated_owner_review", action: "renew_delegated_reviewer_credential",
      resourceId: updated.id, resourceType: "ai_agent_service_token",
      actorId: AUTOMATED_OWNER_REVIEWER_CLIENT_ID, actorType: "system",
      status: "success", details: { previousExpiresAt: expiresAt.toISOString(), expiresAt: next.toISOString() },
    }).returning({ id: aiAuditLogsTable.id });
    if (!audit || !Number.isSafeInteger(audit.id)) throw new Error("OWNER_REVIEWER_RENEWAL_AUDIT_NOT_CONFIRMED");
    return "renewed";
  });
}
