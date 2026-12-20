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
// Distinct, reviewed one-time retest; never reset or reissue the original IDs.
export const UJI10_QA_RETEST_GRANT = "uji10-483-13-retest-20261220";
export const UJI10_QA_RETEST_ROLES = [
  { role: "coordinator", id: "a8de15fd-6bc8-49a4-95d4-e93f7d346add", name: "openclaw-uji10-13-retest-coordinator-dev", limit: 4 },
  { role: "reviewer", id: "976bb6f2-3fa9-4729-9c5b-62b8c8928cc1", name: "openclaw-uji10-13-retest-reviewer-dev", limit: 2 },
] as const;
// Distinct post-send observer retest. Both historical pairs must be retained revoked.
export const UJI10_QA_OBSERVER_RETEST_GRANT = "uji10-483-13-observer-retest-20261220";
export const UJI10_QA_OBSERVER_RETEST_ROLES = [
  { role: "coordinator", id: "4b58c81e-8e4e-4840-8af2-b47ff0f33242", name: "openclaw-uji10-13-observer-retest-coordinator-dev", limit: 4 },
  { role: "reviewer", id: "97e0311e-ae8f-4402-a8c1-7159b97d416d", name: "openclaw-uji10-13-observer-retest-reviewer-dev", limit: 2 },
] as const;
// Separate bounded #483 team pilot. No worker/lease/dispatch scope.
export const UJI10_QA_TEAM_GRANT = "uji10-483-team-pilot-20261221";
export const UJI10_QA_TEAM_ROLES = [
  {
    "role": "leader",
    "id": "af63ec11-4e06-4ab1-8b36-a8eacdbadb41",
    "name": "openclaw-483-leader-dev",
    "limit": 2
  },
  {
    "role": "team_a",
    "id": "7cf48224-ff41-44b5-995f-9e4de82bd811",
    "name": "openclaw-483-team-a-dev",
    "limit": 1
  },
  {
    "role": "team_b",
    "id": "757df9b6-47c8-4ae4-8e95-d4eacb20e522",
    "name": "openclaw-483-team-b-dev",
    "limit": 1
  },
  {
    "role": "team_c",
    "id": "8ddde4a0-cdda-414b-a571-3fe172615733",
    "name": "openclaw-483-team-c-dev",
    "limit": 1
  },
  {
    "role": "team_d",
    "id": "2aeba1a1-cf5c-4a1f-a9ad-e6cd99354844",
    "name": "openclaw-483-team-d-dev",
    "limit": 1
  }
] as const;
export const UJI10_QA_TEAM_RESUME_GRANT = "uji10-483-team-resume-20261221";
export const UJI10_QA_TEAM_RESUME_ROLES = [
  {
    "role": "leader",
    "id": "c4285a9c-9958-4af6-a233-c0f0c0d31596",
    "name": "openclaw-483-resume-leader-dev",
    "limit": 1
  },
  {
    "role": "team_a",
    "id": "41cd1800-c68f-4f52-9fcd-a780ae1923b2",
    "name": "openclaw-483-resume-team-a-dev",
    "limit": 1
  },
  {
    "role": "team_b",
    "id": "f129afba-de6f-4cc7-be54-30a7a0d098c4",
    "name": "openclaw-483-resume-team-b-dev",
    "limit": 1
  },
  {
    "role": "team_c",
    "id": "91c15e8f-c82e-4e67-b0ba-3cbbb9d324d2",
    "name": "openclaw-483-resume-team-c-dev",
    "limit": 1
  },
  {
    "role": "team_d",
    "id": "4f6bd9ac-e4a1-471d-aaed-8c0a7379ae39",
    "name": "openclaw-483-resume-team-d-dev",
    "limit": 1
  }
] as const;
const TEAM_RESUME = { id: UJI10_QA_TEAM_RESUME_GRANT, roles: UJI10_QA_TEAM_RESUME_ROLES } as const;
const TEAM = { id: UJI10_QA_TEAM_GRANT, roles: UJI10_QA_TEAM_ROLES } as const;
const ORIGINAL = { id: UJI10_QA_GRANT, roles: UJI10_QA_ROLES } as const;
const RETEST = { id: UJI10_QA_RETEST_GRANT, roles: UJI10_QA_RETEST_ROLES } as const;
const OBSERVER_RETEST = { id: UJI10_QA_OBSERVER_RETEST_GRANT, roles: UJI10_QA_OBSERVER_RETEST_ROLES } as const;
type Grant = typeof ORIGINAL | typeof RETEST | typeof OBSERVER_RETEST | typeof TEAM | typeof TEAM_RESUME;
type Principal = Grant["roles"][number];
const t = aiAgentServiceTokensTable;

function configuredGrant(env = process.env): Grant | null {
  if (env.UJI10_QA_OPENAI_GRANT_ID === ORIGINAL.id) return ORIGINAL;
  if (env.UJI10_QA_OPENAI_GRANT_ID === RETEST.id && env.UJI10_QA_VPS_MOBILE_ENABLED === "true") return RETEST;
  if (env.UJI10_QA_OPENAI_GRANT_ID === OBSERVER_RETEST.id && env.UJI10_QA_VPS_MOBILE_ENABLED === "true") return OBSERVER_RETEST;
  if (env.UJI10_QA_OPENAI_GRANT_ID === TEAM_RESUME.id && env.UJI10_QA_VPS_MOBILE_ENABLED === "true") return TEAM_RESUME;
  if (env.UJI10_QA_OPENAI_GRANT_ID === TEAM.id && env.UJI10_QA_VPS_MOBILE_ENABLED === "true") return TEAM;
  return null;
}
function principalGrant(principal: Principal): Grant {
  if (TEAM_RESUME.roles.some(role => role.id === principal.id)) return TEAM_RESUME;
  if (TEAM.roles.some(role => role.id === principal.id)) return TEAM;
  if (OBSERVER_RETEST.roles.some(role => role.id === principal.id)) return OBSERVER_RETEST;
  return RETEST.roles.some(role => role.id === principal.id) ? RETEST : ORIGINAL;
}
type Service = { id?: unknown; name?: unknown; scopes?: unknown; createdAt?: unknown; expiresAt?: unknown; authenticatedTokenHash?: unknown };

function asService(value: unknown): Service | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Service : null;
}

export function isUji10QaIdentity(value: unknown): boolean {
  const service = asService(value);
  return !!service && [...ORIGINAL.roles, ...RETEST.roles, ...OBSERVER_RETEST.roles, ...TEAM.roles, ...TEAM_RESUME.roles].some(role => role.id === service.id || role.name === service.name);
}

export function uji10QaEnabled(host: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  return host === UJI10_QA_HOST &&
    env["APP_ENV"] === "development" &&
    configuredGrant(env) !== null &&
    (configuredGrant(env) === ORIGINAL || env.B00106_REVIEWER_ISSUANCE_ENABLED === "false") &&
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
  return configuredGrant(env)?.roles.find(role => role.id === service.id && role.name === service.name) ?? null;
}

/** Reserve before upstream dispatch; the lock makes retries/concurrency and
 * process restarts share the same durable credit. Failed upstreams cost a
 * credit; a final credit disables that principal. No recovery/rotation. */
export async function consumeUji10QaRequest(value: unknown, host: unknown, database: Pick<typeof db, "transaction"> = db): Promise<boolean> {
  const principal = authorizeUji10Qa(value, host);
  const service = asService(value);
  if (!principal || !service || typeof service.authenticatedTokenHash !== "string") return false;
  const tokenHash = service.authenticatedTokenHash;
  const grant = principalGrant(principal);
  const identity = and(eq(t.id, principal.id), eq(t.name, principal.name), eq(t.tokenHash, tokenHash), eq(t.isActive, true),
    sql`${t.scopes} = ARRAY['model:chat']::text[]`,
    sql`${t.metadata}->>'grant' = ${grant.id}`,
    sql`${t.metadata}->>'role' = ${principal.role}`);
  const count = sql<number | null>`CASE WHEN jsonb_typeof(${t.metadata}->'requestsUsed') = 'number'
    AND (${t.metadata}->>'requestsUsed') ~ '^[0-6]$'
    THEN (${t.metadata}->>'requestsUsed')::integer ELSE NULL END`;
  return database.transaction(async tx => {
    const [locked] = await tx.select({ id: t.id }).from(t).where(identity).for("update").limit(1);
    if (locked?.id !== principal.id || !uji10QaEnabled(host) || configuredGrant() !== grant) return false;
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
const MOBILE_HASH_PREFIX = "UJI10_QA_VPS_";
const MOBILE_PATH = "/ai/agent-runtime/credentials/uji10-qa/vps";
type MobileCommitments = { tokenHashes: Record<string, string>; revoke: string; deadline: number; grant: Grant };
type RoleCommitment = Principal & { tokenHash: string };

function mobileCommitments(host: unknown, now: number, cleanup = false, env = process.env): MobileCommitments | null {
  const grant = configuredGrant(env);
  if (host !== UJI10_QA_HOST || env.APP_ENV !== "development" || env[MOBILE_ENABLE] !== "true" ||
      !grant ||
      (!cleanup && (!uji10QaEnabled(host, env) || env.B00106_REVIEWER_ISSUANCE_ENABLED !== "false"))) return null;
  const tokenHashes = Object.fromEntries(grant.roles.map(role => [role.role, env[MOBILE_HASH_PREFIX + role.role.toUpperCase() + "_TOKEN_SHA256"] ?? ""]));
  const revoke = env[MOBILE_HASH_PREFIX + "REVOKE_TOKEN_SHA256"] ?? "";
  const commitments = [...Object.values(tokenHashes), revoke];
  const deadline = Date.parse(env[MOBILE_EXPIRES] ?? "");
  if (!commitments.every(x => /^[a-f0-9]{64}$/.test(x)) ||
      new Set(commitments).size !== grant.roles.length + 1 ||
      !Number.isFinite(deadline) || deadline > now + UJI10_QA_LEASE_MS ||
      now >= deadline + (cleanup ? UJI10_QA_LEASE_MS : 0)) return null;
  return { tokenHashes, revoke, deadline, grant };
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
  return c.grant.roles.map(role => ({ ...role, tokenHash: c.tokenHashes[role.role] }));
}

/** Reuse the same atomic, non-renewable fixed identities and audit transaction. */
async function insertGrant(actorId: string, roles: RoleCommitment[], mobile: boolean, expiresBefore?: number, grant: Grant = ORIGINAL) {
  return db.transaction(async tx => {
    const now = new Date();
    if (grant === RETEST) {
      if (!mobile || configuredGrant() !== RETEST) throw new Error("QA_RETEST_MOBILE_ONLY");
      // A separate trial is eligible only when the two original fixed rows exist and are revoked.
      // Never mutate, delete, renew, or exchange the original credentials.
      const originals = await tx.select({ id: t.id, name: t.name, isActive: t.isActive }).from(t)
        .where(sql`${t.id} IN (${ORIGINAL.roles[0].id}::uuid, ${ORIGINAL.roles[1].id}::uuid)`).for("update");
      if (originals.length !== 2 || !ORIGINAL.roles.every(role => originals.some(row => row.id === role.id && row.name === role.name && row.isActive === false))) {
        throw new Error("QA_ORIGINAL_NOT_REVOKED");
      }
    }
    if (grant === OBSERVER_RETEST) {
      if (!mobile || configuredGrant() !== OBSERVER_RETEST) throw new Error("QA_OBSERVER_RETEST_MOBILE_ONLY");
      // Lock all four retired identities; never renew, reset, delete, exchange, or reuse them.
      const historical = [...ORIGINAL.roles, ...RETEST.roles];
      const prior = await tx.select({ id: t.id, name: t.name, isActive: t.isActive }).from(t)
        .where(sql`${t.id} IN (${ORIGINAL.roles[0].id}::uuid, ${ORIGINAL.roles[1].id}::uuid, ${RETEST.roles[0].id}::uuid, ${RETEST.roles[1].id}::uuid)`).for("update");
      if (prior.length !== 4 || !historical.every(role => prior.some(row => row.id === role.id && row.name === role.name && row.isActive === false))) {
        throw new Error("QA_HISTORICAL_PAIRS_NOT_REVOKED");
      }
    }
    if (grant === TEAM) {
      if (!mobile || configuredGrant() !== TEAM) throw new Error("QA_TEAM_MOBILE_ONLY");
      const historical = [...ORIGINAL.roles, ...RETEST.roles, ...OBSERVER_RETEST.roles];
      const prior = await tx.select({ id: t.id, name: t.name, isActive: t.isActive }).from(t)
        .where(sql`${t.id} IN (${ORIGINAL.roles[0].id}::uuid, ${ORIGINAL.roles[1].id}::uuid, ${RETEST.roles[0].id}::uuid, ${RETEST.roles[1].id}::uuid, ${OBSERVER_RETEST.roles[0].id}::uuid, ${OBSERVER_RETEST.roles[1].id}::uuid)`).for("update");
      if (prior.length !== 6 || !historical.every(role => prior.some(row => row.id === role.id && row.name === role.name && row.isActive === false))) {
        throw new Error("QA_TEAM_HISTORICAL_NOT_REVOKED");
      }
    }
    if (grant === TEAM_RESUME) {
      if (!mobile || configuredGrant() !== TEAM_RESUME) throw new Error("QA_TEAM_RESUME_MOBILE_ONLY");
      const historical = [...ORIGINAL.roles, ...RETEST.roles, ...OBSERVER_RETEST.roles, ...TEAM.roles];
      const prior = await tx.select({ id: t.id, name: t.name, isActive: t.isActive }).from(t)
        .where(sql`${t.id} IN (${sql.join(historical.map(role => sql`${role.id}::uuid`), sql`, `)})`).for("update");
      if (prior.length !== 11 || !historical.every(role => prior.some(row => row.id === role.id && row.name === role.name && row.isActive === false))) {
        throw new Error("QA_TEAM_RESUME_HISTORICAL_NOT_REVOKED");
      }
    }
    if (mobile && (expiresBefore === undefined || now.getTime() >= expiresBefore)) throw new Error("QA_MOBILE_APPROVAL_EXPIRED");
    const expiresAt = new Date(now.getTime() + UJI10_QA_LEASE_MS);
    const rows = await tx.insert(t).values(roles.map(role => ({
      id: role.id, name: role.name, scopes: ["model:chat"], tokenHash: role.tokenHash,
      isActive: true, createdAt: now, updatedAt: now, expiresAt,
      metadata: { grant: grant.id, role: role.role, requestsUsed: 0, ...(mobile ? { delivery: "vps-mobile" } : {}) },
    }))).onConflictDoNothing().returning({ id: t.id });
    if (rows.length !== grant.roles.length) throw new GrantAlreadyExists();
    const audit = await tx.insert(aiAuditLogsTable).values({
      module: "uji10_qa", action: "issue_one_time_qa_grant", resourceId: grant.id,
      resourceType: "qa_model_grant", actorId, actorType: "internal_user", status: "success",
      details: { expiresAt: expiresAt.toISOString(), limits: Object.fromEntries(grant.roles.map(role => [role.role, role.limit])), scopes: ["model:chat"],
        ...(mobile ? { delivery: "vps-mobile" } : {}) },
    }).execute();
    if (audit.rowCount !== 1) throw new Error("UJI10_QA_AUDIT_NOT_CONFIRMED");
    return expiresAt.toISOString();
  });
}
async function revokeGrant(actorId: string, actorType: "internal_user" | "worker", commitments?: MobileCommitments, grant: Grant = commitments?.grant ?? ORIGINAL) {
  return db.transaction(async tx => {
    let count = 0;
    for (const role of grant.roles) {
      const mobileOnly = commitments ? [
        eq(t.tokenHash, commitments.tokenHashes[role.role]),
        sql`${t.metadata}->>'delivery' = 'vps-mobile'`,
      ] : [];
      const result = await tx.update(t).set({ isActive: false, updatedAt: new Date() }).where(and(
        eq(t.id, role.id), eq(t.name, role.name), eq(t.isActive, true),
        sql`${t.metadata}->>'grant' = ${grant.id}`, sql`${t.metadata}->>'role' = ${role.role}`,
        ...mobileOnly,
      )).returning({ id: t.id });
      count += result.length;
    }
    const audit = await tx.insert(aiAuditLogsTable).values({
      module: "uji10_qa", action: "revoke_qa_grant", resourceId: grant.id,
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
      if (process.env[MOBILE_ENABLE] === "true" || configuredGrant() !== ORIGINAL) {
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
  for (const [path, grant] of [["/ai/agent-runtime/credentials/uji10-qa/revoke", ORIGINAL], ["/ai/agent-runtime/credentials/uji10-qa/retest/revoke", RETEST], ["/ai/agent-runtime/credentials/uji10-qa/observer-retest/revoke", OBSERVER_RETEST], ["/ai/agent-runtime/credentials/uji10-qa/team/revoke", TEAM], ["/ai/agent-runtime/credentials/uji10-qa/team-resume/revoke", TEAM_RESUME]] as const) {
  router.post(path,
    requireAuth, requireInternalRole("owner"), requirePasswordChanged,
    async (req, res): Promise<void> => {
      res.setHeader("Cache-Control", "no-store, private");
      if (process.env["APP_ENV"] !== "development" || req.headers.host !== UJI10_QA_HOST ||
          req.headers.origin !== "https://" + UJI10_QA_HOST || !req.internalUser) {
        res.status(403).json({ error: "Exact Owner DEV origin required." }); return;
      }
      try {
        const revoked = await revokeGrant(String(req.internalUser.id), "internal_user", undefined, grant);
        res.json({ revoked });
      } catch { res.status(503).json({ error: "QA revocation could not be confirmed." }); }
    });
  }
  // Only an authenticated Owner can see readiness or approve the pre-pinned VPS pair.
  // No token, cookie, credential hash, or transport secret is returned to the browser.
  router.get(MOBILE_PATH + "/status", requireAuth, requireInternalRole("owner"), requirePasswordChanged,
    (req, res): void => {
      res.setHeader("Cache-Control", "no-store, private");
      if (req.headers.host !== UJI10_QA_HOST || process.env.APP_ENV !== "development") {
        res.sendStatus(403); return;
      }
      const c = mobileCommitments(req.headers.host, Date.now());
      res.json({ grant: c?.grant.id ?? configuredGrant()?.id ?? UJI10_QA_GRANT, ready: !!c, approvalExpiresAt: c ? new Date(c.deadline).toISOString() : null,
        maxRequests: (c?.grant ?? configuredGrant() ?? ORIGINAL).roles.reduce((total, role) => total + role.limit, 0), leaseMinutes: 15 });
    });
  for (const [suffix, expectedGrant] of [["/approve", ORIGINAL], ["/retest/approve", RETEST], ["/observer-retest/approve", OBSERVER_RETEST], ["/team/approve", TEAM], ["/team-resume/approve", TEAM_RESUME]] as const) {
  router.post(MOBILE_PATH + suffix, requireAuth, requireInternalRole("owner"), requirePasswordChanged,
    async (req, res): Promise<void> => {
      res.setHeader("Cache-Control", "no-store, private");
      const c = mobileCommitments(req.headers.host, Date.now());
      if (!c || c.grant !== expectedGrant || req.headers.origin !== "https://" + UJI10_QA_HOST || !req.internalUser ||
          c.grant.roles.some(role => isB00106ReviewerIdentity(role))) {
        res.sendStatus(403); return;
      }
      if (!emptyBody(req.body)) { res.sendStatus(400); return; }
      try {
        const expiresAt = await insertGrant(String(req.internalUser.id), mobileRoleCommitments(c), true, c.deadline, c.grant);
        res.status(201).json({ grant: c.grant.id, expiresAt, roles: c.grant.roles });
      } catch (error) {
        res.sendStatus(error instanceof GrantAlreadyExists ? 409 : 503);
      }
    });
  }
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
