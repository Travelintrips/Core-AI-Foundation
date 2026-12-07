import { and, eq, sql } from "drizzle-orm";
import { db, internalUsersTable, aiAgentServiceTokensTable, aiAuditLogsTable } from "@workspace/db";
import { GPT02_WORKER_ATTESTATION_TARGET } from "./gpt02ReaderCustodyAttestation.js";
import {
  Gpt02CanonicalPublicationError, GPT02_CANONICAL_ACTION, GPT02_CANONICAL_DENIED_CAPABILITIES,
  type Gpt02CanonicalTransaction, type Gpt02CanonicalIntent,
} from "./gpt02CanonicalPublicationService.js";

function millis(value: unknown): number {
  // node-postgres returns int8 as strings; never silently truncate timestamps.
  const result = typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
    throw new Gpt02CanonicalPublicationError("CANONICAL_INTENT_UNAVAILABLE");
  }
  return result;
}
function intentRow(row: Record<string, unknown>): Gpt02CanonicalIntent {
  return {
    id: row.id, version: row.version, scope: row.scope, environment: row.environment,
    projectId: row.project_id, principal: row.principal, canonicalPath: row.canonical_path,
    ownerId: row.owner_id, credentialId: row.credential_id, credentialBinding: row.credential_binding,
    nonce: row.nonce, digest: row.digest, envelope: row.envelope, issuanceAuditId: row.issuance_audit_id,
    state: row.state, claimId: row.claim_id,
    ackVerifiedAt: millis(row.ack_verified_at), authorizedAt: millis(row.authorized_at), expiresAt: millis(row.expires_at),
    claimedAt: row.claimed_at === null ? null : millis(row.claimed_at),
    verifiedAt: row.verified_at === null ? null : millis(row.verified_at),
  } as Gpt02CanonicalIntent;
}

/** All values are parameterized, the relation is fixed to ai_platform, and
 * shared Owner/credential locks last through the transition plus audit commit.
 * This repository cannot update service credentials or the issuance audit. */
export async function canonicalPublicationTransaction<T>(
  operation: (transaction: Gpt02CanonicalTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async tx => operation({
    async readOwnerForShare(id) {
      const [row] = await tx.select({
        id: internalUsersTable.id, role: internalUsersTable.role, status: internalUsersTable.status,
        accountType: internalUsersTable.accountType, mustChangePassword: internalUsersTable.mustChangePassword,
      }).from(internalUsersTable).where(eq(internalUsersTable.id, id)).limit(1).for("share");
      return row ?? null;
    },
    async readCredentialForShare(id) {
      const [row] = await tx.select({
        id: aiAgentServiceTokensTable.id, name: aiAgentServiceTokensTable.name,
        tokenHash: aiAgentServiceTokensTable.tokenHash, scopes: aiAgentServiceTokensTable.scopes,
        isActive: aiAgentServiceTokensTable.isActive, expiresAt: aiAgentServiceTokensTable.expiresAt,
      }).from(aiAgentServiceTokensTable).where(eq(aiAgentServiceTokensTable.id, id)).limit(1).for("share");
      return row ?? null;
    },
    async readIssuanceAuditId(input) {
      const target = GPT02_WORKER_ATTESTATION_TARGET;
      const rows = await tx.select({ id: aiAuditLogsTable.id }).from(aiAuditLogsTable).where(and(
        eq(aiAuditLogsTable.module, "gpt02_reader_custody"),
        eq(aiAuditLogsTable.action, "issue_worker_custody_attestation"),
        eq(aiAuditLogsTable.resourceType, "ai_agent_service_token"),
        eq(aiAuditLogsTable.resourceId, input.credentialId),
        eq(aiAuditLogsTable.actorType, "internal_user"),
        eq(aiAuditLogsTable.actorId, String(input.ownerId)),
        eq(aiAuditLogsTable.status, "success"),
        sql`${aiAuditLogsTable.details}->>'audience' = ${target.audience}`,
        sql`${aiAuditLogsTable.details}->>'project' = ${target.project}`,
        sql`${aiAuditLogsTable.details}->>'scope' = ${target.scope}`,
        sql`${aiAuditLogsTable.details}->>'principal' = ${target.principal}`,
        sql`${aiAuditLogsTable.details}->>'service' = ${target.service}`,
        sql`${aiAuditLogsTable.details}->>'delivery' = 'publisher_handoff_requested'`,
        sql`${aiAuditLogsTable.details}->'activeProofPublished' = 'false'::jsonb`,
        sql`${aiAuditLogsTable.details}->>'credentialBinding' = ${input.expectedCredentialBinding}`,
        sql`${aiAuditLogsTable.details}->>'workerAttestationSha256' = ${input.proof.digest}`,
        sql`${aiAuditLogsTable.details}->>'attestorPublicKeySha256' = ${input.attestorPublicKeySha256}`,
        sql`${aiAuditLogsTable.details}->'notBefore' = ${JSON.stringify(input.proof.notBefore)}::jsonb`,
        sql`${aiAuditLogsTable.details}->'expiresAt' = ${JSON.stringify(input.proof.expiresAt)}::jsonb`,
      )).limit(2);
      return rows.length === 1 ? rows[0]!.id : null;
    },
    async hasIntentForNonce(credentialId, nonce) {
      const result = await tx.execute(sql`
        SELECT id FROM ai_platform.gpt02_canonical_publication_intents
        WHERE credential_id = ${credentialId}::uuid AND nonce = ${nonce} LIMIT 1
      `);
      return result.rows.length !== 0;
    },
    async readIntent(id, forUpdate) {
      const result = await tx.execute(sql`
        SELECT id, version, scope, environment, project_id, principal, canonical_path,
          owner_id, credential_id, credential_binding, nonce, digest, envelope, issuance_audit_id,
          ack_verified_at, authorized_at, expires_at, state, claim_id, claimed_at, verified_at
        FROM ai_platform.gpt02_canonical_publication_intents WHERE id = ${id}::uuid
        ${forUpdate ? sql`FOR UPDATE` : sql`FOR SHARE`}
      `);
      return result.rows.length === 1 ? intentRow(result.rows[0] as Record<string, unknown>) : null;
    },
    async readAuthorizedIntentsForWorker(worker, now) {
      const result = await tx.execute(sql`
        SELECT id, version, scope, environment, project_id, principal, canonical_path,
          owner_id, credential_id, credential_binding, nonce, digest, envelope, issuance_audit_id,
          ack_verified_at, authorized_at, expires_at, state, claim_id, claimed_at, verified_at
        FROM ai_platform.gpt02_canonical_publication_intents
        WHERE credential_id = ${worker.credentialId}::uuid AND credential_binding = ${worker.credentialBinding}
          AND state = 'AUTHORIZED' AND expires_at > ${now}
        ORDER BY authorized_at, id LIMIT 2 FOR SHARE
      `);
      return result.rows.map(row => intentRow(row as Record<string, unknown>));
    },
    async insertIntent(intent) {
      const result = await tx.execute(sql`
        INSERT INTO ai_platform.gpt02_canonical_publication_intents
          (id, version, scope, environment, project_id, principal, canonical_path,
           owner_id, credential_id, credential_binding, nonce, digest, envelope, issuance_audit_id,
           ack_verified_at, authorized_at, expires_at, state, claim_id, claimed_at, verified_at)
        VALUES (${intent.id}::uuid, ${intent.version}, ${intent.scope}, ${intent.environment},
          ${intent.projectId}, ${intent.principal}, ${intent.canonicalPath}, ${intent.ownerId},
          ${intent.credentialId}::uuid, ${intent.credentialBinding}, ${intent.nonce}, ${intent.digest},
          ${JSON.stringify(intent.envelope)}::jsonb, ${intent.issuanceAuditId},
          ${intent.ackVerifiedAt}, ${intent.authorizedAt}, ${intent.expiresAt}, 'AUTHORIZED', NULL, NULL, NULL)
        ON CONFLICT (credential_id, nonce) DO NOTHING
      `);
      return result.rowCount === 1;
    },
    async claimIntent(id, claimId, claimedAt) {
      const result = await tx.execute(sql`
        UPDATE ai_platform.gpt02_canonical_publication_intents
        SET state = 'CLAIMED', claim_id = ${claimId}::uuid, claimed_at = ${claimedAt}
        WHERE id = ${id}::uuid AND state = 'AUTHORIZED' AND claim_id IS NULL
          AND authorized_at <= ${claimedAt} AND expires_at > ${claimedAt}
      `);
      return result.rowCount === 1;
    },
    async verifyIntent(id, claimId, verifiedAt) {
      const result = await tx.execute(sql`
        UPDATE ai_platform.gpt02_canonical_publication_intents SET state = 'VERIFIED', verified_at = ${verifiedAt}
        WHERE id = ${id}::uuid AND state = 'CLAIMED' AND claim_id = ${claimId}::uuid
          AND claimed_at <= ${verifiedAt} AND expires_at > ${verifiedAt}
      `);
      return result.rowCount === 1;
    },
    async insertAudit({ action, intent }) {
      try {
        const ownerAction = action === "authorize_canonical_worker_publication";
        const result = await tx.insert(aiAuditLogsTable).values({
          module: "gpt02_reader_custody", action, resourceId: intent.id,
          resourceType: "gpt02_canonical_publication_intent",
          actorId: ownerAction ? String(intent.ownerId) : intent.credentialId,
          actorType: ownerAction ? "internal_user" : "agent_service", status: "success",
          details: {
            action: GPT02_CANONICAL_ACTION, version: intent.version, scope: intent.scope,
            environment: intent.environment, project: intent.projectId, principal: intent.principal,
            canonicalPath: intent.canonicalPath, ownerId: intent.ownerId, credentialId: intent.credentialId,
            credentialBinding: intent.credentialBinding, nonce: intent.nonce, digest: intent.digest,
            issuanceAuditId: intent.issuanceAuditId, ackVerifiedAt: intent.ackVerifiedAt,
            authorizedAt: intent.authorizedAt, expiresAt: intent.expiresAt,
            state: intent.state, claimId: intent.claimId, claimedAt: intent.claimedAt, verifiedAt: intent.verifiedAt,
            ...GPT02_CANONICAL_DENIED_CAPABILITIES,
          },
        }).execute();
        // Canonical audit actions remain INSERT-only. No RETURNING/SELECT
        // policy is added merely to prove that this audit insert succeeded.
        if (result.rowCount !== 1) throw new Error("AUDIT_NOT_COMMITTED");
      } catch { throw new Gpt02CanonicalPublicationError("CANONICAL_AUDIT_UNAVAILABLE"); }
    },
  }));
}
