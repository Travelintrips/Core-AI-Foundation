/** Issue #1986 source-only candidate. NOT mounted in agent-runtime.ts. */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Router, type Request, type Response, type NextFunction } from "express";
import { aiAgentServiceTokensTable, aiAuditLogsTable, db } from "@workspace/db";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";
import { hashAgentServiceToken } from "../middleware/agentServiceAuth.js";
import { canIssueSc915ReviewerInDev } from "./sportCenter915ReviewerIssuerGate.js";
import {
  SC915_REVIEWER_NAME, SC915_REVIEWER_AGENT, SC915_TARGET_REPO,
  SC915_TARGET_PR, SC915_TARGET_SHA, SC915_PATCH_SHA256, SC915_MAX_LEASE_MS,
} from "./sportCenter915ReviewerScope.js";

const REVIEWER_ENDPOINT = "/ai/agent-runtime/credentials/sc915-reviewer";
const DEV_HOST = "dev.cstlogistic.co.id";
const DEV_ORIGIN = `https://${DEV_HOST}`;

function sameOrigin(req: Request, res: Response, next: NextFunction): void {
  if (req.headers.host !== DEV_HOST || req.headers.origin !== DEV_ORIGIN) {
    res.status(403).json({ error: "SC915_SAME_ORIGIN_REQUIRED" });
    return;
  }
  next();
}

/** Router factory exists only for isolated test construction, not runtime import.
 * First generation only; renewal/revoke/atomic budget must be reviewed separately.
 * Never enable this candidate without a reviewed revoke/usage-budget integration.
 */
export function createSc915ReviewerIssuerRouter(database: Pick<typeof db, "transaction"> = db) {
  const router = Router();
  router.post(REVIEWER_ENDPOINT,
    requireAuth,
    requireInternalRole("owner"),
    requirePasswordChanged,
    sameOrigin,
    async (req, res): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      const owner = req.internalUser as { id?: unknown } | undefined;
      if (!canIssueSc915ReviewerInDev({
        appEnv: process.env.APP_ENV,
        enabled: process.env.SC915_REVIEWER_ISSUANCE_ENABLED,
        approvedSha: process.env.SC915_REVIEW_TARGET_SHA,
        approvedPatch: process.env.SC915_REVIEW_TARGET_PATCH_SHA256,
        host: req.headers.host, origin: req.headers.origin,
        ownerId: owner?.id, requestBody: req.body ?? {},
      })) {
        res.status(403).json({ error: "SC915_ISSUANCE_NOT_AUTHORIZED" });
        return;
      }
      const now = new Date();
      const token = randomBytes(48).toString("base64url");
      const generationId = randomUUID();
      const expiresAt = new Date(now.getTime() + SC915_MAX_LEASE_MS);
      const metadata = {
        issue: 1986, environment: "CST-DEV",
        source: "owner-sc915-one-time-issuance", purpose: "source-only-review",
        reviewerAgent: SC915_REVIEWER_AGENT,
        reviewTargetRepo: SC915_TARGET_REPO, reviewTargetPr: SC915_TARGET_PR,
        reviewTargetSha: SC915_TARGET_SHA,
        reviewTargetPatchSha256: SC915_PATCH_SHA256,
        generationId, issuedAt: now.toISOString(),
        modelRequestsUsed: 0, maxModelRequests: 4,
        ownerId: owner!.id,
      };
      try {
        const row = await database.transaction(async (tx) => {
          // Unique name protects against concurrent issuance and credential reuse.
          // No fallback to broad worker / Issue #1968 credentials.
          const [created] = await tx.insert(aiAgentServiceTokensTable).values({
            name: SC915_REVIEWER_NAME,
            tokenHash: hashAgentServiceToken(token), scopes: ["model:chat"],
            isActive: true, expiresAt, metadata,
          }).onConflictDoNothing({ target: aiAgentServiceTokensTable.name })
            .returning({ id: aiAgentServiceTokensTable.id, name: aiAgentServiceTokensTable.name });
          if (!created) return null;
          // If audit fails, transaction must roll back and token is never returned.
          await tx.insert(aiAuditLogsTable).values({
            module: "agent_runtime_credentials", action: "issue_sc915_reviewer_credential",
            resourceId: created.id, resourceType: "ai_agent_service_token",
            actorId: String(owner!.id), actorType: "internal_user", status: "success",
            details: { issue: 1986, generationId, environment: "CST-DEV",
              reviewTargetRepo: SC915_TARGET_REPO, reviewTargetPr: SC915_TARGET_PR,
              reviewTargetSha: SC915_TARGET_SHA,
              reviewTargetPatchSha256: SC915_PATCH_SHA256,
              scopes: ["model:chat"], ttlMs: SC915_MAX_LEASE_MS,
              delivery: "response_only", plaintextTokenPersisted: false },
          });
          return created;
        });
        if (!row) { res.status(409).json({ error: "SC915_REVIEWER_ALREADY_ISSUED" }); return; }
        res.status(201).json({ id: row.id, name: row.name, generationId, expiresAt, token });
      } catch {
        res.status(503).json({ error: "SC915_ISSUANCE_TRANSACTION_FAILED" });
      }
    },
  );
  router.post(`${REVIEWER_ENDPOINT}/:id/revoke`,
    requireAuth,
    requireInternalRole("owner"),
    requirePasswordChanged,
    sameOrigin,
    async (req, res): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      const owner = req.internalUser as { id?: unknown } | undefined;
      const id = req.params["id"];
      const body = req.body;
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (process.env.APP_ENV !== "development" ||
          !Number.isSafeInteger(owner?.id) || Number(owner!.id) < 1 ||
          typeof id !== "string" || !UUID.test(id) ||
          !body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== 1 ||
          typeof body.generationId !== "string" || !UUID.test(body.generationId)) {
        res.status(403).json({ error: "SC915_REVOCATION_NOT_AUTHORIZED" });
        return;
      }
      try {
        const revoked = await database.transaction(async (tx) => {
          const [row] = await tx.update(aiAgentServiceTokensTable)
            .set({ isActive: false, updatedAt: new Date() })
            .where(and(
              eq(aiAgentServiceTokensTable.id, id),
              eq(aiAgentServiceTokensTable.name, SC915_REVIEWER_NAME),
              eq(aiAgentServiceTokensTable.isActive, true),
              sql`${aiAgentServiceTokensTable.metadata}->>'generationId' = ${body.generationId}`,
              sql`${aiAgentServiceTokensTable.metadata}->>'reviewTargetSha' = ${SC915_TARGET_SHA}`,
              sql`${aiAgentServiceTokensTable.metadata}->>'reviewTargetPatchSha256' = ${SC915_PATCH_SHA256}`,
            ))
            .returning({ id: aiAgentServiceTokensTable.id });
          if (!row) return null;
          await tx.insert(aiAuditLogsTable).values({
            module: "agent_runtime_credentials",
            action: "revoke_sc915_reviewer_credential",
            resourceId: row.id, resourceType: "ai_agent_service_token",
            actorId: String(owner!.id), actorType: "internal_user",
            status: "success",
            details: { issue: 1986, generationId: body.generationId,
              reviewTargetRepo: SC915_TARGET_REPO, reviewTargetPr: SC915_TARGET_PR,
              reviewTargetSha: SC915_TARGET_SHA,
              reviewTargetPatchSha256: SC915_PATCH_SHA256 },
          });
          return row;
        });
        if (!revoked) { res.status(404).json({ error: "SC915_REVIEWER_NOT_ACTIVE_OR_WRONG_GENERATION" }); return; }
        res.json({ revoked: true, id: revoked.id, generationId: body.generationId });
      } catch {
        res.status(503).json({ error: "SC915_REVOCATION_TRANSACTION_FAILED" });
      }
    },
  );  return router;
}