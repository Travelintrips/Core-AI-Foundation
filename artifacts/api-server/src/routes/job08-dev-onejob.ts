/** Core-owned one-job DEV Owner admission only. No worker claim, queue, provider, or shell endpoint. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Router, urlencoded, type Request, type Response, type NextFunction } from "express";
import jwt from "jsonwebtoken";
import { pool, resolveDatabaseUrl } from "@workspace/db";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";
import { SESSION_COOKIE_NAME } from "../services/internalAuthService.js";
import { ownerFormToken, validOwnerForm, ownerApprovalHtml } from "../services/job08OwnerApprovalPage.js";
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
// Browser form uses the same Owner guards, exact purpose, DB reservation and
// deployment pin. No cross-origin popup, raw session or Hub approval reference.
function page(res: Response, status: number, view: "approve" | "committed" | "hold", jobId?: string, csrf?: string) {
  res.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).type("html").send(ownerApprovalHtml(view, jobId, csrf));
}
router.get(base + "/approval", ...guards, async (req, res) => {
  const token = freshOwner(req);
  if (!token) { page(res, 401, "hold"); return; }
  const { jobId, sha } = res.locals.job08 as { jobId: string; sha: string };
  try {
    const result = await pool.query("SELECT job08_dev.source_snapshot($1::uuid) AS source", [jobId]);
    const source = result.rows[0]?.source;
    if (!source || source.job_id !== jobId || source.purpose !== JOB08_PURPOSE) { page(res, 409, "hold"); return; }
    if (source.source_state !== "RESERVED") {
      page(res, source.core_release_sha === sha && !!source.task_id && !!source.command_id ? 200 : 409,
        source.core_release_sha === sha && !!source.task_id && !!source.command_id ? "committed" : "hold"); return;
    }
    if (!(Date.parse(source.approval_deadline) > Date.parse(source.db_now))) { page(res, 409, "hold"); return; }
    page(res, 200, "approve", jobId, ownerFormToken(process.env.SESSION_SECRET!, token, jobId, sha));
  } catch { page(res, 503, "hold"); }
});
router.post(base + "/approval", ...guards, urlencoded({ extended: false, limit: "1kb", parameterLimit: 3 }), async (req, res) => {
  const token = freshOwner(req);
  if (!token) { page(res, 401, "hold"); return; }
  if (req.get("origin") !== "https://" + JOB08_DEV_HOST || !req.is("application/x-www-form-urlencoded")) {
    page(res, 403, "hold"); return;
  }
  const { jobId, sha } = res.locals.job08 as { jobId: string; sha: string };
  if (!validOwnerForm(req.body, jobId, ownerFormToken(process.env.SESSION_SECRET!, token, jobId, sha))) {
    page(res, 400, "hold"); return;
  }
  const approver = "core-owner:" + String(req.internalUser!.id);
  const sessionDigest = createHash("sha256").update(JSON.stringify([JOB08_PURPOSE, jobId, sha, approver, token])).digest("hex");
  try {
    const result = await pool.query("SELECT job08_dev.admit_from_reserved($1::uuid,$2::text,$3::text,$4::text) AS source", [jobId, approver, sha, sessionDigest]);
    const source = result.rows[0]?.source;
    if (!source || source.job_id !== jobId || source.core_release_sha !== sha || !source.task_id || !source.command_id) { page(res, 409, "hold"); return; }
    page(res, 202, "committed");
  } catch { page(res, 409, "hold"); }
});
export default router;
