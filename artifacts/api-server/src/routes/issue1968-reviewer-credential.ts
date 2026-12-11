import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, lte, or, sql } from "drizzle-orm";
import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { aiAgentServiceTokensTable, aiAuditLogsTable, db } from "@workspace/db";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";
import { hashAgentServiceToken } from "../middleware/agentServiceAuth.js";
import {
  ISSUE1968_REVIEWER_NAME as ISSUE1968_REVIEWER_CREDENTIAL_NAME,
  ISSUE1968_REVIEW_TARGET_REPO,
  ISSUE1968_REVIEW_TARGET_PR,
  ISSUE1968_REVIEW_TARGET_SHA,
  ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
  ISSUE1968_REVIEWER_TTL_MS,
} from "./issue1968ReviewerContract.js";

export { ISSUE1968_REVIEWER_NAME as ISSUE1968_REVIEWER_CREDENTIAL_NAME, ISSUE1968_REVIEW_TARGET_REPO, ISSUE1968_REVIEW_TARGET_PR, ISSUE1968_REVIEW_TARGET_SHA, ISSUE1968_REVIEW_TARGET_PATCH_SHA256, ISSUE1968_REVIEWER_TTL_MS } from "./issue1968ReviewerContract.js";
const DEV_HOST = "dev.cstlogistic.co.id";
const DEV_ORIGIN = "https://" + DEV_HOST;

function sameOrigin(req: Request, res: Response, next: NextFunction): void {
  if (req.headers.host !== DEV_HOST || req.headers.origin !== DEV_ORIGIN) {
    res.status(403).json({ error: "ISSUE1968_REVIEWER_SAME_ORIGIN_REQUIRED" });
    return;
  }
  next();
}

const EmptyRequest = z.object({}).strict();
const ReviewerRevokeRequest = z.object({ generationId: z.string().uuid() }).strict();

export type Issue1968ReviewerCredentialDatabase = Pick<typeof db, "transaction">;

export function createIssue1968ReviewerCredentialRouter(database: Issue1968ReviewerCredentialDatabase = db) {
  const router = Router();
  router.post(
    "/ai/agent-runtime/credentials/issue1968-reviewer",
    requireAuth,
    requireInternalRole("owner"),
    requirePasswordChanged,
    sameOrigin,
    async (req, res): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      if (process.env["APP_ENV"] !== "development") {
        res.status(403).json({ error: "ISSUE1968_REVIEWER_DEV_ONLY" });
        return;
      }
      if (process.env["ISSUE1968_REVIEWER_ISSUANCE_ENABLED"] !== "true" ||
          process.env["ISSUE1968_REVIEW_TARGET_SHA"] !== ISSUE1968_REVIEW_TARGET_SHA) {
        res.status(403).json({ error: "ISSUE1968_REVIEWER_ISSUANCE_DISABLED_OR_TARGET_UNPINNED" });
        return;
      }
      if (!EmptyRequest.safeParse(req.body ?? {}).success) {
        res.status(400).json({ error: "ISSUE1968_REVIEWER_EMPTY_BODY_REQUIRED" });
        return;
      }
      const owner = req.internalUser as { id?: unknown } | undefined;
      if (!owner || !Number.isSafeInteger(owner.id) || (owner.id as number) < 1) {
        res.status(401).json({ error: "ISSUE1968_REVIEWER_OWNER_SESSION_REQUIRED" });
        return;
      }

      const now = new Date();
      const issuedAt = now.toISOString();
      const generationId = randomUUID();
      const expiresAt = new Date(now.getTime() + ISSUE1968_REVIEWER_TTL_MS);
      const token = randomBytes(48).toString("base64url");
      try {
        const issued = await database.transaction(async (tx) => {
          const existing = await tx.select({
            id: aiAgentServiceTokensTable.id,
            isActive: aiAgentServiceTokensTable.isActive,
            expiresAt: aiAgentServiceTokensTable.expiresAt,
            generationId: sql<string | null>`${aiAgentServiceTokensTable.metadata}->>'generationId'`,
          }).from(aiAgentServiceTokensTable)
            .where(eq(aiAgentServiceTokensTable.name, ISSUE1968_REVIEWER_CREDENTIAL_NAME))
            .limit(1);

          const metadata = {
            source: "owner-issue1968-one-time-issuance",
            issuedAt,
            generationId,
            issue: 1968,
            environment: "CST-DEV",
            purpose: "source-only-review",
            reviewerAgent: "cst-engineering-reviewer",
            executorAgent: "gpt02-dev",
            reviewTargetRepo: ISSUE1968_REVIEW_TARGET_REPO,
            reviewTargetPr: ISSUE1968_REVIEW_TARGET_PR,
            reviewTargetSha: ISSUE1968_REVIEW_TARGET_SHA,
            reviewTargetPatchSha256: ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
            ownerId: owner.id,
          };
          let row: { id: string; name: string; expiresAt: Date | null; generationId: string | null } | undefined;

          if (existing.length > 0) {
            const current = existing[0]!;
            const currentUnexpired = !!current.expiresAt && current.expiresAt.getTime() > now.getTime();
            if (current.isActive && (!current.expiresAt || currentUnexpired)) return null;
            const [updated] = await tx.update(aiAgentServiceTokensTable).set({
              tokenHash: hashAgentServiceToken(token),
              scopes: ["model:chat"],
              isActive: true,
              expiresAt,
              lastUsedAt: null,
              updatedAt: now,
              metadata,
            }).where(and(
              eq(aiAgentServiceTokensTable.id, current.id),
              sql`${aiAgentServiceTokensTable.metadata}->>'generationId' IS NOT DISTINCT FROM ${current.generationId}`,
              or(
                eq(aiAgentServiceTokensTable.isActive, false),
                lte(aiAgentServiceTokensTable.expiresAt, now),
              ),
            )).returning({
              id: aiAgentServiceTokensTable.id,
              name: aiAgentServiceTokensTable.name,
              expiresAt: aiAgentServiceTokensTable.expiresAt,
              generationId: sql<string>`${aiAgentServiceTokensTable.metadata}->>'generationId'`,
            });
            row = updated;
          } else {
            const [created] = await tx.insert(aiAgentServiceTokensTable).values({
              name: ISSUE1968_REVIEWER_CREDENTIAL_NAME,
              tokenHash: hashAgentServiceToken(token),
              scopes: ["model:chat"],
              isActive: true,
              expiresAt,
              metadata,
            }).onConflictDoNothing({ target: aiAgentServiceTokensTable.name })
              .returning({
                id: aiAgentServiceTokensTable.id,
                name: aiAgentServiceTokensTable.name,
                expiresAt: aiAgentServiceTokensTable.expiresAt,
                generationId: sql<string>`${aiAgentServiceTokensTable.metadata}->>'generationId'`,
              });
            row = created;
          }

          if (!row || !row.expiresAt || row.generationId !== generationId) return null;
          await tx.insert(aiAuditLogsTable).values({
            module: "agent_runtime_credentials",
            action: "issue_issue1968_reviewer_credential",
            resourceId: row.id,
            resourceType: "ai_agent_service_token",
            actorId: String(owner.id),
            actorType: "internal_user",
            status: "success",
            details: {
              issue: 1968,
              environment: "CST-DEV",
              scopes: ["model:chat"],
              ttlMs: ISSUE1968_REVIEWER_TTL_MS,
              reviewTargetRepo: ISSUE1968_REVIEW_TARGET_REPO,
              reviewTargetPr: ISSUE1968_REVIEW_TARGET_PR,
              reviewTargetSha: ISSUE1968_REVIEW_TARGET_SHA,
              reviewTargetPatchSha256: ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
              delivery: "response_only",
              plaintextTokenPersisted: false,
            },
          });
          return row;
        });
        if (!issued) {
          res.status(409).json({ error: "ISSUE1968_REVIEWER_CREDENTIAL_ACTIVE_OR_CHANGED_REFRESH_AND_RETRY" });
          return;
        }
        res.status(201).json({ ...issued, token });
      } catch {
        res.status(503).json({ error: "ISSUE1968_REVIEWER_ISSUANCE_TRANSACTION_FAILED" });
      }
    },
  );

  router.post(
    "/ai/agent-runtime/credentials/issue1968-reviewer/:id/revoke",
    requireAuth,
    requireInternalRole("owner"),
    requirePasswordChanged,
    sameOrigin,
    async (req, res): Promise<void> => {
      if (process.env["APP_ENV"] !== "development") {
        res.status(403).json({ error: "ISSUE1968_REVIEWER_DEV_ONLY" });
        return;
      }
      const id = z.string().uuid().safeParse(req.params["id"]);
      const request = ReviewerRevokeRequest.safeParse(req.body ?? {});
      if (!id.success || !request.success) {
        res.status(400).json({ error: "Invalid reviewer credential ID or generation" });
        return;
      }
      const owner = req.internalUser as { id?: unknown } | undefined;
      if (!owner || !Number.isSafeInteger(owner.id) || (owner.id as number) < 1) {
        res.status(401).json({ error: "ISSUE1968_REVIEWER_OWNER_SESSION_REQUIRED" });
        return;
      }
      try {
        const revoked = await database.transaction(async (tx) => {
          const [row] = await tx.update(aiAgentServiceTokensTable)
            .set({ isActive: false, updatedAt: new Date() })
            .where(and(
              eq(aiAgentServiceTokensTable.id, id.data),
              eq(aiAgentServiceTokensTable.name, ISSUE1968_REVIEWER_CREDENTIAL_NAME),
              eq(aiAgentServiceTokensTable.isActive, true),
              sql`${aiAgentServiceTokensTable.metadata}->>'generationId' = ${request.data.generationId}`,
            ))
            .returning({ id: aiAgentServiceTokensTable.id, name: aiAgentServiceTokensTable.name });
          if (!row) return null;

          await tx.insert(aiAuditLogsTable).values({
            module: "agent_runtime_credentials",
            action: "revoke_issue1968_reviewer_credential",
            resourceId: row.id,
            resourceType: "ai_agent_service_token",
            actorId: String(owner.id),
            actorType: "internal_user",
            status: "success",
            details: {
              issue: 1968,
              environment: "CST-DEV",
              generationId: request.data.generationId,
              reviewTargetRepo: ISSUE1968_REVIEW_TARGET_REPO,
              reviewTargetPr: ISSUE1968_REVIEW_TARGET_PR,
              reviewTargetSha: ISSUE1968_REVIEW_TARGET_SHA,
              reviewTargetPatchSha256: ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
            },
          });
          return row;
        });
        if (!revoked) {
          res.status(404).json({ error: "Issue #1968 reviewer credential not found or already revoked" });
          return;
        }
        res.json({ revoked: true, id: revoked.id, generationId: request.data.generationId });
      } catch {
        res.status(503).json({ error: "ISSUE1968_REVIEWER_REVOCATION_TRANSACTION_FAILED" });
      }
    },
  );
  return router;
}
