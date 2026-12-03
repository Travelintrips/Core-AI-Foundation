import { Router, type RequestHandler, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";
import { requireAgentServiceScope } from "../middleware/agentServiceAuth.js";
import { SESSION_COOKIE_NAME } from "../services/internalAuthService.js";
import { gpt02CustodyCredentialBinding } from "../services/gpt02ReaderCustodyAttestation.js";
import { createDefaultGpt02CanonicalPublicationService } from "../services/gpt02CanonicalPublicationRuntime.js";
import {
  GPT02_CANONICAL_ACTION, Gpt02CanonicalPublicationError,
  type Gpt02CanonicalPublicationService, type Gpt02CanonicalWorker,
} from "../services/gpt02CanonicalPublicationService.js";

export const GPT02_CANONICAL_OWNER_ROUTE = "/ai/agent-runtime/credentials/:id/canonical-publication";
export const GPT02_CANONICAL_WORKER_ROUTE = "/gpt02-reader-custody/canonical-publication";
const HOST = "dev.cstlogistic.co.id";
const ORIGIN = "https://" + HOST;
const Id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const IntentBody = z.object({ expectedCredentialBinding: Digest, nonce: Nonce, digest: Digest,
  action: z.literal(GPT02_CANONICAL_ACTION) }).strict();
const ReadyQuery = z.object({ expectedCredentialBinding: Digest }).strict();
const ClaimBody = z.object({ intentId: Id, nonce: Nonce, digest: Digest }).strict();
const ClaimIdentity = z.object({ intentId: Id, claimId: Id }).strict();
const Empty = z.object({}).strict();

function deny(res: Response, error: unknown): void {
  const code = error instanceof Gpt02CanonicalPublicationError ? error.code : "CANONICAL_PUBLICATION_UNAVAILABLE";
  const status = code === "CANONICAL_PUBLICATION_DISABLED" ? 404
    : code === "CANONICAL_INVALID_REQUEST" ? 400
    : code === "CANONICAL_OWNER_REQUIRED" ? 403
    : ["CANONICAL_CREDENTIAL_UNAVAILABLE", "CANONICAL_CREDENTIAL_CHANGED", "CANONICAL_ACK_NOT_READY",
      "CANONICAL_PROVENANCE_REQUIRED", "CANONICAL_INTENT_ALREADY_USED", "CANONICAL_INTENT_UNAVAILABLE",
      "CANONICAL_INTENT_EXPIRED", "CANONICAL_INTENT_AMBIGUOUS", "CANONICAL_CLAIM_MISMATCH", "CANONICAL_READBACK_NOT_VERIFIED"].includes(code) ? 409 : 503;
  res.status(status).json({ error: code });
}
function boundedAuth(guard: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    try { await guard(req, res, next); }
    catch (error) { if (!res.headersSent) deny(res, error); }
  };
}
/** Rejection filter only. Actual signature/expiry/current-user validation is
 * still performed by the existing requireAuth middleware immediately after. */
const requireOwnerSessionPurpose: RequestHandler = (req, res, next) => {
  try {
    const token = (req.cookies as Record<string, unknown> | undefined)?.[SESSION_COOKIE_NAME];
    const decoded = typeof token === "string" && token.length <= 4096 ? jwt.decode(token) : null;
    const value = decoded && typeof decoded === "object" ? decoded as Record<string, unknown> : null;
    if (!value || Object.keys(value).length !== 3 || Object.keys(value).some(k => !["sub", "iat", "exp"].includes(k)) ||
        typeof value.sub !== "number" || !Number.isSafeInteger(value.sub) || value.sub < 1 ||
        typeof value.iat !== "number" || !Number.isSafeInteger(value.iat) || value.iat < 0 ||
        typeof value.exp !== "number" || !Number.isSafeInteger(value.exp) || value.exp <= value.iat) {
      res.status(401).json({ error: "CANONICAL_OWNER_SESSION_REQUIRED" }); return;
    }
    next();
  } catch { res.status(401).json({ error: "CANONICAL_OWNER_SESSION_REQUIRED" }); }
};
function worker(res: Response): Gpt02CanonicalWorker {
  const service = res.locals["aiAgentService"] as { id?: unknown; name?: unknown; credentialBinding?: unknown } | undefined;
  if (!service || service.name !== "openclaw-vps-dev-consumer" ||
      !Id.safeParse(service.id).success || !Digest.safeParse(service.credentialBinding).success) {
    throw new Gpt02CanonicalPublicationError("CANONICAL_CREDENTIAL_UNAVAILABLE");
  }
  return { credentialId: service.id as string, credentialBinding: service.credentialBinding as string };
}

/** Only exact new routes are matched. No catch-all exemption, new OTP, user
 * selected identity, admin-key substitute, signing endpoint, or pilot rewrite. */
export function createGpt02CanonicalPublicationRouter(
  service: Gpt02CanonicalPublicationService = createDefaultGpt02CanonicalPublicationService(),
) {
  const router = Router();
  const gate = (owner: boolean): RequestHandler => (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try { service.verifyRuntimeIsolation(); }
    catch (error) { deny(res, error); return; }
    if (req.headers.host !== HOST ||
        (owner && req.method === "POST" ? req.headers.origin !== ORIGIN : req.headers.origin !== undefined && req.headers.origin !== ORIGIN)) {
      res.status(403).json({ error: "CANONICAL_SAME_ORIGIN_REQUIRED" }); return;
    }
    if (req.method === "POST" && !req.is("application/json")) {
      res.status(415).json({ error: "CANONICAL_JSON_REQUIRED" }); return;
    }
    next();
  };
  const ownerAuth = [gate(true), requireOwnerSessionPurpose, boundedAuth(requireAuth),
    boundedAuth(requireInternalRole("owner")), boundedAuth(requirePasswordChanged)];
  const workerAuth = [gate(false), boundedAuth(requireAgentServiceScope("agent:presence", gpt02CustodyCredentialBinding))];
  router.get(GPT02_CANONICAL_OWNER_ROUTE + "/ready", ...ownerAuth, async (req, res) => {
    const id = Id.safeParse(req.params.id), query = ReadyQuery.safeParse(req.query);
    if (!id.success || !query.success || !req.internalUser) {
      res.status(400).json({ error: "CANONICAL_INVALID_REQUEST" }); return;
    }
    try {
      res.json(await service.ready({ ownerId: req.internalUser.id, credentialId: id.data,
        expectedCredentialBinding: query.data.expectedCredentialBinding }));
    } catch (error) { deny(res, error); }
  });
  router.post(GPT02_CANONICAL_OWNER_ROUTE + "/intent", ...ownerAuth, async (req, res) => {
    const id = Id.safeParse(req.params.id), body = IntentBody.safeParse(req.body);
    if (!id.success || !body.success || !Empty.safeParse(req.query).success || !req.internalUser) {
      res.status(400).json({ error: "CANONICAL_INVALID_REQUEST" }); return;
    }
    try { res.status(201).json(await service.authorize({ ...body.data, ownerId: req.internalUser.id, credentialId: id.data })); }
    catch (error) { deny(res, error); }
  });
  router.get(GPT02_CANONICAL_WORKER_ROUTE + "/pending", ...workerAuth, async (req, res) => {
    if (!Empty.safeParse(req.query).success || req.headers["transfer-encoding"] !== undefined ||
        (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0")) {
      res.status(400).json({ error: "CANONICAL_INVALID_REQUEST" }); return;
    }
    try {
      const pending = await service.pending(worker(res));
      if (!pending) { res.status(204).end(); return; }
      res.json(pending);
    } catch (error) { deny(res, error); }
  });
  router.post(GPT02_CANONICAL_WORKER_ROUTE + "/claim", ...workerAuth, async (req, res) => {
    const body = ClaimBody.safeParse(req.body);
    if (!body.success || !Empty.safeParse(req.query).success) { res.status(400).json({ error: "CANONICAL_INVALID_REQUEST" }); return; }
    try { res.json(await service.claim(worker(res), body.data)); }
    catch (error) { deny(res, error); }
  });
  router.get(GPT02_CANONICAL_WORKER_ROUTE + "/claims/:intentId/:claimId", ...workerAuth, async (req, res) => {
    const params = ClaimIdentity.safeParse(req.params);
    if (!params.success || !Empty.safeParse(req.query).success) { res.status(400).json({ error: "CANONICAL_INVALID_REQUEST" }); return; }
    try { res.json(await service.checkClaim(worker(res), params.data)); }
    catch (error) { deny(res, error); }
  });
  /** Read-only intent projection, behind the same installed-worker token and
   * credential binding as claim/readback. It never authorizes opening a reader. */
  router.get(GPT02_CANONICAL_WORKER_ROUTE + "/verified-source/:intentId/:claimId", ...workerAuth, async (req, res) => {
    const params = ClaimIdentity.safeParse(req.params);
    if (!params.success || !Empty.safeParse(req.query).success ||
        req.headers["transfer-encoding"] !== undefined ||
        (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0")) {
      res.status(400).json({ error: "CANONICAL_INVALID_REQUEST" }); return;
    }
    try { res.json(await service.verifiedSource(worker(res), params.data)); }
    catch (error) { deny(res, error); }
  });
  router.post(GPT02_CANONICAL_WORKER_ROUTE + "/readback", ...workerAuth, async (req, res) => {
    const body = ClaimIdentity.safeParse(req.body);
    if (!body.success || !Empty.safeParse(req.query).success) { res.status(400).json({ error: "CANONICAL_INVALID_REQUEST" }); return; }
    try { res.json(await service.readback(worker(res), body.data)); }
    catch (error) { deny(res, error); }
  });
  return router;
}
