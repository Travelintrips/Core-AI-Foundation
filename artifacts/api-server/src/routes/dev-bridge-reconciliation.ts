import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";
import {
  previewDevBridgeCommandReconciliation,
  recordDevBridgeCommandReconciliation,
} from "../services/devBridgeCommandReconciliationService.js";

const router = Router();
const HOST = "dev.cstlogistic.co.id";
const ORIGIN = "https://" + HOST;
const Uuid = z.string().uuid();
const PreviewParams = z.object({ commandId: Uuid }).strict();
const RecordParams = z.object({ commandId: Uuid }).strict();
const RecordBody = z.object({
  expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(10).max(500),
}).strict();

const runtimeGate: RequestHandler = (req, res, next) => {
  res.setHeader("Cache-Control", "no-store, private");
  if (process.env["APP_ENV"] !== "development" ||
      process.env["NODE_ENV"] !== "development" ||
      req.hostname.toLowerCase() !== HOST) {
    res.status(404).json({ error: "DEV_BRIDGE_RECONCILIATION_UNAVAILABLE" });
    return;
  }
  if (req.method === "POST" && req.headers.origin !== ORIGIN) {
    res.status(403).json({ error: "DEV_BRIDGE_RECONCILIATION_SAME_ORIGIN_REQUIRED" });
    return;
  }
  if (req.method === "POST" && !req.is("application/json")) {
    res.status(415).json({ error: "DEV_BRIDGE_RECONCILIATION_JSON_REQUIRED" });
    return;
  }
  next();
};

const ownerAuth = [
  runtimeGate,
  requireAuth,
  requireInternalRole("owner"),
  requirePasswordChanged,
] as const;

router.get(
  "/internal/bridge-reconciliation/:commandId/preview",
  ...ownerAuth,
  async (req, res): Promise<void> => {
    const params = PreviewParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: "INVALID_COMMAND_ID" });
      return;
    }
    try {
      const result = await previewDevBridgeCommandReconciliation(params.data.commandId);
      if (!result.found) {
        res.status(404).json({ error: "BRIDGE_COMMAND_NOT_FOUND" });
        return;
      }
      res.status(200).json(result);
    } catch {
      res.status(503).json({ error: "DEV_BRIDGE_RECONCILIATION_PREVIEW_UNAVAILABLE" });
    }
  },
);

router.post(
  "/internal/bridge-reconciliation/:commandId/record",
  ...ownerAuth,
  async (req, res): Promise<void> => {
    const params = RecordParams.safeParse(req.params);
    const body = RecordBody.safeParse(req.body ?? {});
    if (!params.success || !body.success) {
      res.status(400).json({ error: "INVALID_RECONCILIATION_REQUEST" });
      return;
    }
    const actor = req.internalUser;
    if (!actor || actor.role !== "owner") {
      res.status(403).json({ error: "OWNER_SESSION_REQUIRED" });
      return;
    }
    try {
      const result = await recordDevBridgeCommandReconciliation({
        commandId: params.data.commandId,
        expectedFingerprint: body.data.expectedFingerprint,
        reason: body.data.reason,
        actor: { id: actor.id, email: actor.email, role: actor.role },
      });
      if (result.recorded) {
        res.status(result.alreadyRecorded ? 200 : 201).json(result);
        return;
      }
      const status = result.code === "NOT_FOUND" ? 404
        : result.code === "STALE_SNAPSHOT" || result.code === "ALREADY_RECONCILED" ? 409
        : 422;
      res.status(status).json(result);
    } catch {
      res.status(503).json({ error: "DEV_BRIDGE_RECONCILIATION_RECORD_UNAVAILABLE" });
    }
  },
);

export default router;
