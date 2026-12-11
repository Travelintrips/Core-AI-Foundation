import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { aiAgentServiceTokensTable, aiAuditLogsTable, db } from "@workspace/db";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";
import { hashAgentServiceToken } from "../middleware/agentServiceAuth.js";

export const ISSUE1968_REVIEWER_CREDENTIAL_NAME = "openclaw-issue1968-reviewer-dev";
export const ISSUE1968_REVIEWER_CANDIDATE_SHA = "439574cc0954c3113f593050d908adeae9d6e201";
export const ISSUE1968_REVIEWER_TTL_MS = 10 * 60_000;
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

export function createIssue1968ReviewerCredentialRouter() {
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
          process.env["ISSUE1968_REVIEWER_CANDIDATE_SHA"] !== ISSUE1968_REVIEWER_CANDIDATE_SHA) {
        res.status(403).json({ error: "ISSUE1968_REVIEWER_ISSUANCE_DISABLED_OR_SHA_UNPINNED" });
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
      const expiresAt = new Date(now.getTime() + ISSUE1968_REVIEWER_TTL_MS);
      const token = randomBytes(48).toString("base64url");
      const existing = await db.select({
        id: aiAgentServiceTokensTable.id,
        isActive: aiAgentServiceTokensTable.isActive,
      }).from(aiAgentServiceTokensTable)
        .where(eq(aiAgentServiceTokensTable.name, ISSUE1968_REVIEWER_CREDENTIAL_NAME))
        .limit(1);

      let issued: { id: string; name: string; expiresAt: Date | null } | undefined;
      if (existing.length > 0) {
        if (existing[0]!.isActive) {
          res.status(409).json({ error: "ISSUE1968_REVIEWER_REVOKE_CURRENT_CREDENTIAL_FIRST" });
          return;
        }
        const [updated] = await db.update(aiAgentServiceTokensTable).set({
          tokenHash: hashAgentServiceToken(token),
          scopes: ["model:chat"],
          isActive: true,
          expiresAt,
          lastUsedAt: null,
          updatedAt: now,
          metadata: {
            source: "owner-issue1968-one-time-issuance",
            issuedAt: now.toISOString(),
            issue: 1968,
            environment: "CST-DEV",
            purpose: "source-only-review",
            reviewerAgent: "cst-engineering-reviewer",
            executorAgent: "gpt02-dev",
            candidateSha: ISSUE1968_REVIEWER_CANDIDATE_SHA,
            ownerId: owner.id,
          },
        }).where(and(
          eq(aiAgentServiceTokensTable.id, existing[0]!.id),
          eq(aiAgentServiceTokensTable.isActive, false),
        )).returning({
          id: aiAgentServiceTokensTable.id,
          name: aiAgentServiceTokensTable.name,
          expiresAt: aiAgentServiceTokensTable.expiresAt,
        });
        issued = updated;
      } else {
        const [created] = await db.insert(aiAgentServiceTokensTable).values({
          name: ISSUE1968_REVIEWER_CREDENTIAL_NAME,
          tokenHash: hashAgentServiceToken(token),
          scopes: ["model:chat"],
          isActive: true,
          expiresAt,
          metadata: {
            source: "owner-issue1968-one-time-issuance",
            issuedAt: now.toISOString(),
            issue: 1968,
            environment: "CST-DEV",
            purpose: "source-only-review",
            reviewerAgent: "cst-engineering-reviewer",
            executorAgent: "gpt02-dev",
            candidateSha: ISSUE1968_REVIEWER_CANDIDATE_SHA,
            ownerId: owner.id,
          },
        }).onConflictDoNothing({ target: aiAgentServiceTokensTable.name })
          .returning({
            id: aiAgentServiceTokensTable.id,
            name: aiAgentServiceTokensTable.name,
            expiresAt: aiAgentServiceTokensTable.expiresAt,
          });
        issued = created;
      }
      if (!issued || !issued.expiresAt) {
        res.status(409).json({ error: "ISSUE1968_REVIEWER_CREDENTIAL_CHANGED_REFRESH_AND_RETRY" });
        return;
      }
      try {
        await db.insert(aiAuditLogsTable).values({
          module: "agent_runtime_credentials",
          action: "issue_issue1968_reviewer_credential",
          resourceId: issued.id,
          resourceType: "ai_agent_service_token",
          actorId: String(owner.id),
          actorType: "internal_user",
          status: "success",
          details: {
            issue: 1968,
            environment: "CST-DEV",
            scopes: ["model:chat"],
            ttlMs: ISSUE1968_REVIEWER_TTL_MS,
            candidateSha: ISSUE1968_REVIEWER_CANDIDATE_SHA,
            delivery: "response_only",
            plaintextTokenPersisted: false,
          },
        });
      } catch {
        // Do not disclose a one-time token if the issuance audit cannot be persisted.
        try {
          await db.update(aiAgentServiceTokensTable)
            .set({ isActive: false, updatedAt: new Date() })
            .where(eq(aiAgentServiceTokensTable.id, issued.id));
        } catch {
          // The secret is still withheld; an orphaned hash is unusable without the response token.
        }
        res.status(503).json({ error: "ISSUE1968_REVIEWER_AUDIT_UNAVAILABLE" });
        return;
      }
      res.status(201).json({ ...issued, token });
    },
  );
  return router;
}
