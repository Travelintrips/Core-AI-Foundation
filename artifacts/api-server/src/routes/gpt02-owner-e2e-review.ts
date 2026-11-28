import { Router, type Request, type Response } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@workspace/db";
import { requireAuth, requireInternalRole, requirePasswordChanged } from "../middleware/internalAuth.js";

export const GPT02_OWNER_E2E_REVIEW_ROUTE = "/ai/core-chat/gpt02-owner-e2e-review";
export const GPT02_OWNER_E2E_REVIEW_IDS = [
  "19a5f595-6a33-4fa0-a598-ae3fccb667d5",
  "ca371626-7345-4f50-883a-d789237a60df",
  "85ababa3-9ece-4d6d-8644-229d8b4eb95c",
] as const;
const DEV_HOST = "dev.cstlogistic.co.id";
const DEV_ORIGIN = "https://dev.cstlogistic.co.id";
const OWNER_EMAIL = "admcst001@gmail.com";
const CONVERSATION_ID = "6ae4dd6b-a5f4-83ec-8fbc-dc9526e21a96";
const OWNER_REVIEW_CODE = "OWNER_REVIEWED_E2E_NOT_MCP_ACK";

const RequestBody = z.object({
  confirmation: z.literal(OWNER_REVIEW_CODE),
}).strict();

type ReviewRow = {
  response_id: string;
  response_kind: string;
  acknowledged_at: Date | string | null;
  response_e2e: string | null;
  verified_assistant_reply: string | null;
  browser_pairing_verified: string | null;
  chatgpt_submitted: string | null;
  delivery_code: string | null;
  command_status: string;
  command_type: string;
  command_source: string;
  capability: string | null;
  owner_channel: string | null;
  target_conversation: string | null;
  command_e2e: string | null;
  command_delivery: string | null;
};

export function validateGpt02OwnerReviewRows(rows: ReviewRow[]): boolean {
  if (rows.length !== GPT02_OWNER_E2E_REVIEW_IDS.length) return false;
  const byId = new Map(rows.map((row) => [row.response_id, row]));
  return GPT02_OWNER_E2E_REVIEW_IDS.every((id) => {
    const row = byId.get(id);
    return Boolean(row &&
      row.response_kind === "COMPLETED" &&
      row.acknowledged_at === null &&
      row.response_e2e === "E2E_VERIFIED" &&
      row.verified_assistant_reply === "true" &&
      row.browser_pairing_verified === "true" &&
      row.chatgpt_submitted === "true" &&
      row.delivery_code === "DELIVERY_CONFIRMED" &&
      row.command_status === "COMPLETED" &&
      row.command_type === "EXTERNAL_AGENT_WORK" &&
      row.command_source === "ai-core" &&
      row.capability === "chatgpt:wake" &&
      row.owner_channel === "ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86" &&
      row.target_conversation === CONVERSATION_ID &&
      row.command_e2e === "E2E_VERIFIED" &&
      row.command_delivery === "DELIVERY_CONFIRMED");
  });
}

export function createGpt02OwnerE2eReviewRouter(database = db) {
  const router = Router();
  router.post(
    GPT02_OWNER_E2E_REVIEW_ROUTE,
    (req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      if (req.get("host") !== DEV_HOST || req.get("origin") !== DEV_ORIGIN) {
        res.status(403).json({ error: "GPT02_OWNER_REVIEW_DEV_ORIGIN_REQUIRED" });
        return;
      }
      if (!req.is("application/json")) {
        res.status(415).json({ error: "GPT02_OWNER_REVIEW_JSON_REQUIRED" });
        return;
      }
      next();
    },
    requireAuth,
    requireInternalRole("owner", "admin"),
    requirePasswordChanged,
    async (req: Request, res: Response): Promise<void> => {
      const body = RequestBody.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: "GPT02_OWNER_REVIEW_CONFIRMATION_REQUIRED" });
        return;
      }
      const actor = req.internalUser;
      if (!actor || actor.status !== "active" || actor.accountType !== "internal" ||
          actor.email.trim().toLowerCase() !== OWNER_EMAIL) {
        res.status(403).json({ error: "GPT02_PRIMARY_OWNER_REQUIRED" });
        return;
      }

      try {
        const result = await database.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('gpt02-owner-e2e-review-20261129'))`);
          const rowsResult = await tx.execute(sql`
            SELECT
              response.id::text AS response_id,
              response.kind AS response_kind,
              response.acknowledged_at,
              COALESCE(response.checkpoint_json->>'e2eCode', response.metadata_json->>'e2eCode') AS response_e2e,
              response.metadata_json->>'verifiedAssistantReply' AS verified_assistant_reply,
              response.metadata_json->>'browserPairingVerified' AS browser_pairing_verified,
              response.metadata_json->>'chatgptSubmitted' AS chatgpt_submitted,
              response.metadata_json->>'deliveryCode' AS delivery_code,
              command.status AS command_status,
              command.command_type,
              command.source AS command_source,
              command.metadata_json->>'capability' AS capability,
              command.metadata_json->>'conversationId' AS owner_channel,
              command.metadata_json->>'targetConversationId' AS target_conversation,
              command.metadata_json->>'e2eCode' AS command_e2e,
              command.metadata_json->>'deliveryCode' AS command_delivery
            FROM ai_platform.ai_coding_bridge_responses response
            JOIN ai_platform.ai_coding_bridge_commands command ON command.id = response.command_id
            WHERE response.id IN (
              '19a5f595-6a33-4fa0-a598-ae3fccb667d5'::uuid,
              'ca371626-7345-4f50-883a-d789237a60df'::uuid,
              '85ababa3-9ece-4d6d-8644-229d8b4eb95c'::uuid
            )
          `);
          const rows = (rowsResult.rows ?? []) as ReviewRow[];
          if (!validateGpt02OwnerReviewRows(rows)) {
            return { ok: false as const, code: "GPT02_E2E_EVIDENCE_CHANGED_OR_INCOMPLETE" };
          }

          const existing = await tx.execute(sql`
            SELECT id, created_at
            FROM ai_platform.ai_audit_logs
            WHERE module = 'gpt02_owner_reconciliation'
              AND action = 'owner_reviewed_e2e_not_mcp_ack'
              AND resource_id = ${CONVERSATION_ID}
            ORDER BY id DESC LIMIT 1
          `);
          const previous = existing.rows?.[0] as { id?: number; created_at?: Date | string } | undefined;
          if (previous) {
            return {
              ok: true as const,
              alreadyRecorded: true,
              auditId: Number(previous.id),
              recordedAt: previous.created_at ? new Date(previous.created_at).toISOString() : null,
            };
          }

          const inserted = await tx.execute(sql`
            INSERT INTO ai_platform.ai_audit_logs
              (module, action, resource_id, resource_type, actor_id, actor_type, details, status)
            VALUES (
              'gpt02_owner_reconciliation',
              'owner_reviewed_e2e_not_mcp_ack',
              ${CONVERSATION_ID},
              'gpt02_historical_e2e_review',
              ${String(actor.id)},
              'internal_user',
              ${JSON.stringify({
                classification: OWNER_REVIEW_CODE,
                responseIds: GPT02_OWNER_E2E_REVIEW_IDS,
                verifiedCount: GPT02_OWNER_E2E_REVIEW_IDS.length,
                mcpAckVerified: false,
                acknowledgedAtWritten: false,
                commandOrResponseRowsMutated: false,
                ownerEmail: OWNER_EMAIL,
                ownerUserId: actor.id,
                sourceConversation: CONVERSATION_ID,
              })}::jsonb,
              'success'
            )
            RETURNING id, created_at
          `);
          const row = inserted.rows?.[0] as { id?: number; created_at?: Date | string } | undefined;
          if (!row) throw new Error("GPT02_OWNER_REVIEW_AUDIT_INSERT_FAILED");
          return {
            ok: true as const,
            alreadyRecorded: false,
            auditId: Number(row.id),
            recordedAt: row.created_at ? new Date(row.created_at).toISOString() : null,
          };
        });

        if (!result.ok) {
          res.status(409).json({ error: result.code, mcpAckVerified: false });
          return;
        }
        res.status(200).json({
          status: OWNER_REVIEW_CODE,
          auditId: result.auditId,
          recordedAt: result.recordedAt,
          alreadyRecorded: result.alreadyRecorded,
          responseCount: GPT02_OWNER_E2E_REVIEW_IDS.length,
          acknowledgedAtWritten: false,
          mcpAckVerified: false,
          note: "Owner E2E review is an audit-only record and is not an MCP Final ACK.",
        });
      } catch {
        res.status(503).json({ error: "GPT02_OWNER_REVIEW_UNAVAILABLE", mcpAckVerified: false });
      }
    },
  );
  return router;
}

export default createGpt02OwnerE2eReviewRouter();
