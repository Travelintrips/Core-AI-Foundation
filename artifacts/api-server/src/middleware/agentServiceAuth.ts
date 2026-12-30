import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Request, Response, NextFunction } from "express";
import { aiAgentServiceTokensTable, db, withTransientDatabaseRetry } from "@workspace/db";
import { logger } from "../lib/logger.js";
import { isDedicatedAgentServiceRequestAllowed } from "../services/automatedOwnerReviewerCredentialPolicy.js";

const MAX_TOKEN_LENGTH = 512;
const TOKEN_USAGE_UPDATE_INTERVAL_MS = 60_000;
const TOKEN_USAGE_CACHE_TTL_MS = 10 * 60_000;
const TOKEN_USAGE_CACHE_PRUNE_INTERVAL_MS = 60_000;
const TOKEN_USAGE_CACHE_MAX_ENTRIES = 2048;
const lastTokenUsageUpdateAt = new Map<string, number>();

export function pruneAgentTokenUsageCache(nowMs = Date.now()): number {
  let removed = 0;
  for (const [candidate, timestamp] of lastTokenUsageUpdateAt) {
    if (nowMs - timestamp > TOKEN_USAGE_CACHE_TTL_MS) {
      lastTokenUsageUpdateAt.delete(candidate);
      removed += 1;
    }
  }
  return removed;
}

export function rememberAgentTokenUsageUpdate(key: string, updatedAt: number): void {
  lastTokenUsageUpdateAt.set(key, updatedAt);
  if (lastTokenUsageUpdateAt.size > TOKEN_USAGE_CACHE_MAX_ENTRIES) {
    pruneAgentTokenUsageCache(updatedAt);
  }
  while (lastTokenUsageUpdateAt.size > TOKEN_USAGE_CACHE_MAX_ENTRIES) {
    const oldest = lastTokenUsageUpdateAt.keys().next().value;
    if (oldest === undefined) break;
    lastTokenUsageUpdateAt.delete(oldest);
  }
}

export function hasAgentTokenUsageUpdate(key: string): boolean {
  return lastTokenUsageUpdateAt.has(key);
}

// Expire entries on a fixed cadence even when request volume is low. unref()
// ensures this maintenance timer never keeps an otherwise-idle process alive.
const tokenUsageCachePruneTimer = setInterval(
  () => pruneAgentTokenUsageCache(),
  TOKEN_USAGE_CACHE_PRUNE_INTERVAL_MS,
);
tokenUsageCachePruneTimer.unref?.();

function safeDatabaseErrorCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : null;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)
    ? code
    : "UNKNOWN";
}

export function hashAgentServiceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function buildTokenUsageTelemetryWhere(serviceId: string, tokenHash: string) {
  return and(
    eq(aiAgentServiceTokensTable.id, serviceId),
    eq(aiAgentServiceTokensTable.tokenHash, tokenHash),
    eq(aiAgentServiceTokensTable.isActive, true),
  );
}

function readAgentToken(req: Request): string | null {
  const direct = req.headers["x-ai-agent-token"];
  if (typeof direct === "string" && direct.trim()) return direct.trim();

  const authorization = req.headers.authorization;
  if (authorization?.startsWith("Bearer ")) {
    const token = authorization.slice(7).trim();
    return token || null;
  }
  return null;
}

export function requireAgentServiceScope(requiredScope: string, credentialBinding?: (tokenHash: string) => string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = readAgentToken(req);
    if (!token || token.length > MAX_TOKEN_LENGTH) {
      res.status(401).json({ error: "Invalid or missing AI agent service token" });
      return;
    }

    try {
      const tokenHash = hashAgentServiceToken(token);
      const [record] = await withTransientDatabaseRetry(() => db
        .select()
        .from(aiAgentServiceTokensTable)
        .where(and(
          eq(aiAgentServiceTokensTable.tokenHash, tokenHash),
          eq(aiAgentServiceTokensTable.isActive, true),
        ))
        .limit(1), { attempts: 4, baseDelayMs: 250 });

      if (!record) {
        res.status(401).json({ error: "Invalid or inactive AI agent service token" });
        return;
      }

      if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
        res.status(401).json({ error: "AI agent service token has expired" });
        return;
      }

      const scopes = Array.isArray(record.scopes) ? record.scopes : [];
      if (!scopes.includes("*") && !scopes.includes(requiredScope)) {
        res.status(403).json({ error: "AI agent service token scope is insufficient" });
        return;
      }

      if (!isDedicatedAgentServiceRequestAllowed({
        principal: record.name,
        environment: process.env["APP_ENV"],
        method: req.method,
        route: typeof req.route?.path === "string" ? req.route.path : undefined,
        model: req.body?.model,
      })) {
        res.status(403).json({ error: "DEDICATED_AGENT_SERVICE_ROUTE_DENIED" });
        return;
      }

      res.locals["aiAgentService"] = {
        id: record.id,
        name: record.name,
        scopes,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        // Server-internal proof of which token hash authenticated this request.
        // Never serialize this object or expose the hash in API responses.
        authenticatedTokenHash: tokenHash,
        ...(credentialBinding && { credentialBinding: credentialBinding(tokenHash) }),
      };

      // Usage telemetry is best-effort and intentionally throttled. Agent
      // heartbeats can be frequent, and writing last_used_at on every request
      // doubles database pressure exactly when the connection pool is busy.
      const usageUpdateAt = Date.now();
      // A credential rotation keeps the approved service UUID stable but replaces
      // its token hash. Throttle per token generation, and bind the best-effort
      // telemetry write to the exact hash that authenticated this request.
      const usageUpdateKey = `${record.id}:${tokenHash}`;
      const previousUsageUpdateAt = lastTokenUsageUpdateAt.get(usageUpdateKey) ?? 0;
      if (usageUpdateAt - previousUsageUpdateAt >= TOKEN_USAGE_UPDATE_INTERVAL_MS) {
        rememberAgentTokenUsageUpdate(usageUpdateKey, usageUpdateAt);
        void withTransientDatabaseRetry(() => db
          .update(aiAgentServiceTokensTable)
          .set({ lastUsedAt: new Date(usageUpdateAt), updatedAt: new Date(usageUpdateAt) })
          .where(buildTokenUsageTelemetryWhere(record.id, tokenHash)), {
            attempts: 2,
            baseDelayMs: 250,
          })
          .catch((error) => {
            if (lastTokenUsageUpdateAt.get(usageUpdateKey) === usageUpdateAt) {
              lastTokenUsageUpdateAt.delete(usageUpdateKey);
            }
            logger.warn(
              { errorCode: safeDatabaseErrorCode(error), service: record.name },
              "[agent-runtime] failed to update scoped token usage telemetry",
            );
          });
      }

      next();
    } catch (error) {
      logger.error(
        { errorCode: safeDatabaseErrorCode(error) },
        "[agent-runtime] scoped token authentication failed",
      );
      res.status(503).json({ error: "AI agent service authentication temporarily unavailable" });
    }
  };
}
