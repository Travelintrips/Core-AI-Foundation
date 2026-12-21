/** Core-owned one-job DEV Owner admission only. No worker claim, queue, provider, or shell endpoint. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Router, type Request, type Response, type NextFunction } from "express";
import jwt from "jsonwebtoken";
import { pool, resolveDatabaseUrl } from "@workspace/db";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";
import { SESSION_COOKIE_NAME } from "../services/internalAuthService.js";
import { exactJob08Scope, exactJob08Intent, JOB08_DEV_HOST, JOB08_PURPOSE } from "../services/job08DevOneJobScope.js";

const router = Router();
const base = "/ai/agent-runtime/dev/job08-onejob";
function scope(req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  try {
    const sha = readFileSync(resolve(process.cwd(), ".cst-build-sha"), "utf8").trim();
    const allowed = exactJob08Scope(process.env, sha, req.get("host") ?? "", resolveDatabaseUrl());
    if (!allowed) { res.sendStatus(404); return; }
    res.locals.job08 = allowed;
    next();
  } catch { res.sendStatus(404); }
}
function freshOwner(req: Request): string | null {
  const user = req.internalUser;
  const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE_NAME];
  const secret = process.env.SESSION_SECRET;
  if (!user || user.role !== "owner" || user.status !== "active" ||
      user.accountType !== "internal" || user.mustChangePassword ||
      typeof token !== "string" || !secret || secret.length < 32) return null;
  try {
    const claims = jwt.verify(token, secret, { algorithms: ["HS256"], maxAge: "15m" });
    if (typeof claims !== "object" || claims === null) return null;
    const c = claims as Record<string, unknown>;
    if (c.sub !== user.id || typeof c.iat !== "number" || typeof c.exp !== "number" ||
      Object.hasOwn(c, "purpose")) return null;
    const age = Date.now() - c.iat * 1000;
    return age >= 0 && age <= 900_000 ? token : null;
  } catch { return null; }
}
const guards = [scope, requireAuth, requireInternalRole("owner"), requirePasswordChanged];
router.get(base, ...guards, async (req, res) => {
  if (!freshOwner(req)) { res.status(401).json({ error: "FRESH_OWNER_SESSION_REQUIRED" }); return; }
  const { jobId } = res.locals.job08 as { jobId: string };
  try {
    const r = await pool.query("SELECT job08_dev.source_snapshot($1::uuid) AS source", [jobId]);
    if (!r.rows[0]?.source) { res.sendStatus(404); return; }
    res.json({ purpose: JOB08_PURPOSE, source: r.rows[0].source, genericDispatchPermitted: false });
  } catch { res.status(503).json({ error: "JOB08_SOURCE_UNAVAILABLE" }); }
});
router.post(base + "/admit", ...guards, async (req, res) => {
  if (req.get("origin") !== "https://" + JOB08_DEV_HOST) {
    res.status(403).json({ error: "SAME_ORIGIN_OWNER_REQUIRED" }); return;
  }
  const token = freshOwner(req);
  if (!token) { res.status(401).json({ error: "FRESH_OWNER_SESSION_REQUIRED" }); return; }
  const { jobId, sha } = res.locals.job08 as { jobId: string; sha: string };
  if (!exactJob08Intent(req.body, jobId)) {
    res.status(400).json({ error: "EXACT_ONE_JOB_INTENT_REQUIRED" }); return;
  }
  const approver = "core-owner:" + String(req.internalUser!.id);
  const approval = req.body.ownerApprovalRef as string;
  // No raw session token is persisted or returned. The DB enforces singleton
  // reservation, deadline, consumed-state and immutable release bindings.
  const admissionRef = createHash("sha256").update(JSON.stringify([
    JOB08_PURPOSE, jobId, sha, approval, approver, token,
  ])).digest("hex");
  try {
    const r = await pool.query(
      "SELECT job08_dev.admit($1::uuid,$2::text,$3::text,$4::text,$5::text) AS source",
      [jobId, approval, approver, sha, admissionRef],
    );
    if (!r.rows[0]?.source) { res.status(409).json({ error: "JOB08_ADMISSION_NOT_COMMITTED" }); return; }
    res.status(202).json({ source: r.rows[0].source, purpose: JOB08_PURPOSE, genericDispatchPermitted: false });
  } catch { res.status(409).json({ error: "JOB08_ADMISSION_NOT_COMMITTED" }); }
});
export default router;
