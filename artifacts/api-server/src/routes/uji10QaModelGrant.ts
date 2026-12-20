/**
 * One-time UJI-10 / #483 QA grant. Separate from B001-06; disabled unless
 * the exact DEV deployment explicitly enables this grant. Two distinct
 * principals have disjoint, non-renewable request budgets (4 + 2).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { aiAgentServiceTokensTable, aiAuditLogsTable, db } from "@workspace/db";
import { Router } from "express";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";
import { hashAgentServiceToken } from "../middleware/agentServiceAuth.js";
import { isB00106ReviewerIdentity } from "./agentRuntimeOpenAiPolicy.js";

export const UJI10_QA_GRANT = "uji10-483-20261220";
export const UJI10_QA_LEASE_MS = 15 * 60_000;
export const UJI10_QA_HOST = "dev.cstlogistic.co.id";
export const UJI10_QA_ROLES = [
  { role: "coordinator", id: "db8e6550-a13a-4bbf-a52a-a71ed0348492", name: "openclaw-uji10-coordinator-dev", limit: 4 },
  { role: "reviewer", id: "5558c732-0c4f-4dda-ab94-98bc8959ab2a", name: "openclaw-uji10-reviewer-dev", limit: 2 },
] as const;
const t = aiAgentServiceTokensTable;
type Principal = (typeof UJI10_QA_ROLES)[number];
type Service = { id?: unknown; name?: unknown; scopes?: unknown; createdAt?: unknown; expiresAt?: unknown; authenticatedTokenHash?: unknown };

function asService(value: unknown): Service | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Service : null;
}

export function isUji10QaIdentity(value: unknown): boolean {
  const service = asService(value);
  return !!service && UJI10_QA_ROLES.some(role => role.id === service.id || role.name === service.name);
}

export function uji10QaEnabled(host: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  return host === UJI10_QA_HOST &&
    env["APP_ENV"] === "development" &&
    env["UJI10_QA_OPENAI_GRANT_ID"] === UJI10_QA_GRANT &&
    env["AI_DISPATCHER_ENABLED"] === "false" &&
    env["AI_DEV_SAFE_WORKERS_ENABLED"] === "false" &&
    env["AI_PRODUCTION_WORKERS_ALLOWED"] === "false";
}

export function authorizeUji10Qa(value: unknown, host: unknown, nowMs = Date.now(), env = process.env): Principal | null {
  const service = asService(value);
  if (!service || !uji10QaEnabled(host, env) ||
      isB00106ReviewerIdentity(service, env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"]) ||
      !Array.isArray(service.scopes) || service.scopes.length !== 1 || service.scopes[0] !== "model:chat" ||
      typeof service.authenticatedTokenHash !== "string" || !/^[a-f0-9]{64}$/.test(service.authenticatedTokenHash) ||
      !(service.createdAt instanceof Date) || !(service.expiresAt instanceof Date)) return null;
  const start = service.createdAt.getTime();
  const end = service.expiresAt.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(nowMs) ||
      start > nowMs || end <= nowMs || end <= start || end - start > UJI10_QA_LEASE_MS) return null;
  return UJI10_QA_ROLES.find(role => role.id === service.id && role.name === service.name) ?? null;
}

/** Reserve before upstream dispatch; the lock makes retries/concurrency and
 * process restarts share the same durable credit. Failed upstreams cost a
 * credit; a final credit disables that principal. No recovery/rotation. */
export async function consumeUji10QaRequest(value: unknown, host: unknown, database: Pick<typeof db, "transaction"> = db): Promise<boolean> {
  const principal = authorizeUji10Qa(value, host);
  const service = asService(value);
  if (!principal || !service || typeof service.authenticatedTokenHash !== "string") return false;
  const tokenHash = service.authenticatedTokenHash;
  const identity = and(eq(t.id, principal.id), eq(t.name, principal.name), eq(t.tokenHash, tokenHash), eq(t.isActive, true),
    sql`${t.scopes} = ARRAY['model:chat']::text[]`,
    sql`${t.metadata}->>'grant' = ${UJI10_QA_GRANT}`,
    sql`${t.metadata}->>'role' = ${principal.role}`);
  const count = sql<number | null>`CASE WHEN jsonb_typeof(${t.metadata}->'requestsUsed') = 'number'
    AND (${t.metadata}->>'requestsUsed') ~ '^[0-6]$'
    THEN (${t.metadata}->>'requestsUsed')::integer ELSE NULL END`;
  return database.transaction(async tx => {
    const [locked] = await tx.select({ id: t.id }).from(t).where(identity).for("update").limit(1);
    if (locked?.id !== principal.id || !uji10QaEnabled(host)) return false;
    const [updated] = await tx.update(t).set({
      metadata: sql`jsonb_set(${t.metadata}, '{requestsUsed}', to_jsonb(${count} + 1), true)`,
      isActive: sql`${count} + 1 < ${principal.limit}`,
      updatedAt: new Date(),
    }).where(and(identity,
      sql`${t.createdAt} <= clock_timestamp()`,
      sql`${t.expiresAt} > clock_timestamp()`,
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '15 minutes'`,
      sql`${count} >= 0 AND ${count} < ${principal.limit}`,
    )).returning({ id: t.id });
    return updated?.id === principal.id;
  });
}

class GrantAlreadyExists extends Error {}
const MOBILE_ENABLE = "UJI10_QA_VPS_MOBILE_ENABLED";
const MOBILE_EXPIRES = "UJI10_QA_VPS_APPROVAL_EXPIRES_AT";
const MOBILE_HASHES = ["UJI10_QA_VPS_COORDINATOR_TOKEN_SHA256", "UJI10_QA_VPS_REVIEWER_TOKEN_SHA256", "UJI10_QA_VPS_REVOKE_TOKEN_SHA256"] as const;
const MOBILE_PATH = "/ai/agent-runtime/credentials/uji10-qa/vps";
type MobileCommitments = { coordinator: string; reviewer: string; revoke: string; deadline: number };
type RoleCommitment = (typeof UJI10_QA_ROLES)[number] & { tokenHash: string };

function mobileCommitments(host: unknown, now: number, cleanup = false, env = process.env): MobileCommitments | null {
  if (host !== UJI10_QA_HOST || env.APP_ENV !== "development" || env[MOBILE_ENABLE] !== "true" ||
      env.UJI10_QA_OPENAI_GRANT_ID !== UJI10_QA_GRANT ||
      (!cleanup && (!uji10QaEnabled(host, env) || env.B00106_REVIEWER_ISSUANCE_ENABLED !== "false"))) return null;
  const [coordinator, reviewer, revoke] = MOBILE_HASHES.map(k => env[k] ?? "");
  const deadline = Date.parse(env[MOBILE_EXPIRES] ?? "");
  if (![coordinator, reviewer, revoke].every(x => /^[a-f0-9]{64}$/.test(x)) ||
      new Set([coordinator, reviewer, revoke]).size !== 3 ||
      !Number.isFinite(deadline) || deadline > now + UJI10_QA_LEASE_MS ||
      now >= deadline + (cleanup ? UJI10_QA_LEASE_MS : 0)) return null;
  return { coordinator, reviewer, revoke, deadline };
}
function emptyBody(value: unknown): boolean {
  return value === undefined || (value !== null && typeof value === "object" &&
    !Array.isArray(value) && Object.keys(value).length === 0);
}
function verifiedCleanupProof(authorization: unknown, hash: string): boolean {
  if (typeof authorization !== "string" || !/^Bearer [A-Za-z0-9_-]{64}$/.test(authorization)) return false;
  return timingSafeEqual(Buffer.from(hashAgentServiceToken(authorization.slice(7)), "hex"), Buffer.from(hash, "hex"));
}
function mobileRoleCommitments(c: MobileCommitments): RoleCommitment[] {
  return UJI10_QA_ROLES.map(role => ({ ...role, tokenHash: c[role.role] }));
}

/** Reuse the same atomic, non-renewable fixed identities and audit transaction. */
async function insertGrant(actorId: string, roles: RoleCommitment[], mobile: boolean, expiresBefore?: number) {
  return db.transaction(async tx => {
    const now = new Date();
    if (mobile && (expiresBefore === undefined || now.getTime() >= expiresBefore)) throw new Error("QA_MOBILE_APPROVAL_EXPIRED");
    const expiresAt = new Date(now.getTime() + UJI10_QA_LEASE_MS);
    const rows = await tx.insert(t).values(roles.map(role => ({
      id: role.id, name: role.name, scopes: ["model:chat"], tokenHash: role.tokenHash,
      isActive: true, createdAt: now, updatedAt: now, expiresAt,
      metadata: { grant: UJI10_QA_GRANT, role: role.role, requestsUsed: 0, ...(mobile ? { delivery: "vps-mobile" } : {}) },
    }))).onConflictDoNothing().returning({ id: t.id });
    if (rows.length !== UJI10_QA_ROLES.length) throw new GrantAlreadyExists();
    const audit = await tx.insert(aiAuditLogsTable).values({
      module: "uji10_qa", action: "issue_one_time_qa_grant", resourceId: UJI10_QA_GRANT,
      resourceType: "qa_model_grant", actorId, actorType: "internal_user", status: "success",
      details: { expiresAt: expiresAt.toISOString(), limits: { coordinator: 4, reviewer: 2 }, scopes: ["model:chat"],
        ...(mobile ? { delivery: "vps-mobile" } : {}) },
    }).execute();
    if (audit.rowCount !== 1) throw new Error("UJI10_QA_AUDIT_NOT_CONFIRMED");
    return expiresAt.toISOString();
  });
}
async function revokeGrant(actorId: string, actorType: "internal_user" | "worker", commitments?: MobileCommitments) {
  return db.transaction(async tx => {
    let count = 0;
    for (const role of UJI10_QA_ROLES) {
      const mobileOnly = commitments ? [
        eq(t.tokenHash, commitments[role.role]),
        sql`${t.metadata}->>'delivery' = 'vps-mobile'`,
      ] : [];
      const result = await tx.update(t).set({ isActive: false, updatedAt: new Date() }).where(and(
        eq(t.id, role.id), eq(t.name, role.name), eq(t.isActive, true),
        sql`${t.metadata}->>'grant' = ${UJI10_QA_GRANT}`, sql`${t.metadata}->>'role' = ${role.role}`,
        ...mobileOnly,
      )).returning({ id: t.id });
      count += result.length;
    }
    const audit = await tx.insert(aiAuditLogsTable).values({
      module: "uji10_qa", action: "revoke_qa_grant", resourceId: UJI10_QA_GRANT,
      resourceType: "qa_model_grant", actorId, actorType, status: "success",
      details: { revoked: count, ...(commitments ? { delivery: "vps-mobile" } : {}) },
    }).execute();
    if (audit.rowCount !== 1) throw new Error("UJI10_QA_REVOKE_AUDIT_NOT_CONFIRMED");
    return count;
  });
}
/** Owner-only one-time issuance. Fixed UUIDs AND names, atomically inserted,
 * never upserted or reset. Token values are returned once over HTTPS and
 * only their hashes are stored. No agent:work or agent:presence scope. */
export function createUji10QaCredentialRouter() {
  const router = Router();
  router.post("/ai/agent-runtime/credentials/uji10-qa",
    requireAuth, requireInternalRole("owner"), requirePasswordChanged,
    async (req, res): Promise<void> => {
      res.setHeader("Cache-Control", "no-store, private");
      if (!uji10QaEnabled(req.headers.host) || req.headers.origin !== "https://" + UJI10_QA_HOST || !req.internalUser) {
        res.status(403).json({ error: "Exact Owner-authorized DEV QA grant and same origin required." }); return;
      }
      // While the VPS mobile path is armed, no legacy plaintext token delivery is allowed.
      if (process.env[MOBILE_ENABLE] === "true") {
        res.status(403).json({ error: "Use the Owner DEV mobile approval route." }); return;
      }
      if (!emptyBody(req.body)) {
        res.status(400).json({ error: "Empty body required." }); return;
      }
      if (UJI10_QA_ROLES.some(role => isB00106ReviewerIdentity(role))) {
        res.status(403).json({ error: "QA principal conflicts with reserved identity." }); return;
      }
      try {
        const roles = UJI10_QA_ROLES.map(role => ({ ...role, token: randomBytes(48).toString("base64url") }));
        const expiresAt = await insertGrant(String(req.internalUser.id), roles.map(role => ({
          ...role, tokenHash: hashAgentServiceToken(role.token),
        })), false);
        res.status(201).json({ grant: UJI10_QA_GRANT, expiresAt, roles });
      } catch (error) {
        if (error instanceof GrantAlreadyExists) {
          res.status(409).json({ error: "One-time QA grant already exists; no rotation or renewal allowed." }); return;
        }
        res.status(503).json({ error: "QA grant issuance could not be confirmed." });
      }
    });
  // Owner can terminate early. No reset/re-issue; revocation remains available
  // after the enable flag is removed, and never touches any other principal.
  router.post("/ai/agent-runtime/credentials/uji10-qa/revoke",
    requireAuth, requireInternalRole("owner"), requirePasswordChanged,
    async (req, res): Promise<void> => {
      res.setHeader("Cache-Control", "no-store, private");
      if (process.env["APP_ENV"] !== "development" || req.headers.host !== UJI10_QA_HOST ||
          req.headers.origin !== "https://" + UJI10_QA_HOST || !req.internalUser) {
        res.status(403).json({ error: "Exact Owner DEV origin required." }); return;
      }
      try {
        const revoked = await revokeGrant(String(req.internalUser.id), "internal_user");
        res.json({ revoked });
      } catch { res.status(503).json({ error: "QA revocation could not be confirmed." }); }
    });
  // Only an authenticated Owner can see readiness or approve the pre-pinned VPS pair.
  // No token, cookie, credential hash, or transport secret is returned to the browser.
  router.get(MOBILE_PATH + "/status", requireAuth, requireInternalRole("owner"), requirePasswordChanged,
    (req, res): void => {
      res.setHeader("Cache-Control", "no-store, private");
      if (req.headers.host !== UJI10_QA_HOST || process.env.APP_ENV !== "development") {
        res.sendStatus(403); return;
      }
      const c = mobileCommitments(req.headers.host, Date.now());
      res.json({ grant: UJI10_QA_GRANT, ready: !!c, approvalExpiresAt: c ? new Date(c.deadline).toISOString() : null,
        maxRequests: 6, leaseMinutes: 15 });
    });
  router.post(MOBILE_PATH + "/approve", requireAuth, requireInternalRole("owner"), requirePasswordChanged,
    async (req, res): Promise<void> => {
      res.setHeader("Cache-Control", "no-store, private");
      const c = mobileCommitments(req.headers.host, Date.now());
      if (!c || req.headers.origin !== "https://" + UJI10_QA_HOST || !req.internalUser ||
          UJI10_QA_ROLES.some(role => isB00106ReviewerIdentity(role))) {
        res.sendStatus(403); return;
      }
      if (!emptyBody(req.body)) { res.sendStatus(400); return; }
      try {
        const expiresAt = await insertGrant(String(req.internalUser.id), mobileRoleCommitments(c), true, c.deadline);
        res.status(201).json({ grant: UJI10_QA_GRANT, expiresAt, roles: UJI10_QA_ROLES });
      } catch (error) {
        res.sendStatus(error instanceof GrantAlreadyExists ? 409 : 503);
      }
    });
  // A separate pre-pinned 384-bit proof permits ONLY early cleanup of this exact
  // mobile pair. It does not grant model or worker access or confer Owner identity.
  // TTL still applies if cleanup is unavailable or deployment restarts.
  router.post(MOBILE_PATH + "/revoke", async (req, res): Promise<void> => {
    res.setHeader("Cache-Control", "no-store, private");
    const c = mobileCommitments(req.headers.host, Date.now(), true);
    if (!c || !verifiedCleanupProof(req.headers.authorization, c.revoke)) { res.sendStatus(403); return; }
    if (!emptyBody(req.body)) { res.sendStatus(400); return; }
    try {
      const revoked = await revokeGrant("uji10-qa-vps-cleanup", "worker", c);
      res.json({ revoked });
    } catch { res.sendStatus(503); }
  });
  return router;
}
