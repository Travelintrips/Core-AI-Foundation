import { handleJ04ReceiptConversation } from "../services/j04ReceiptConversationService.js";
import { readHandshakeSopSettings } from "../services/handshakeSopSettingsService.js";
import {
} from "../services/aiCoreCodingPolicyGuardService.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { resolveAiCoreInternalBaseUrl } from "../services/aiCoreWhatsappChatService.js";
import { isAllowedLocalMcpServiceToken } from "../services/mcpLocalServiceTokenService.js";
import { recordAiCoreMcpTerminalResult } from "../services/aiCoreMcpResultEventService.js";
import { readCodingBridgeSubscriptionHealth } from "../services/codingBridgeSubscriptionDiagnostics.js";
import { verifiedSignedCheckpointMcpEvent } from "../services/mcpSignedCheckpointEventService.js";
import {
  classifyAiCoreChatDispatch,
  isSafeDirectOpenClawPcCommand,
} from "../services/aiCoreChatIntentService.js";
import { recordChatLearningEvent } from "../services/aiCoreChatLearningService.js";
import {
  AI_CORE_TERMINAL_EVENT_NAME,
  McpCallbackEndpointError,
  subscribeAiCoreMcpEvent,
  unsubscribeAiCoreMcpEvent,
} from "../services/aiCoreMcpEventWebhookService.js";
import {
  oauthIssuer,
  oauthResource,
  verifyMcpAccessToken,
} from "../services/aiCoreMcpOAuthService.js";
import { logAudit } from "../services/aiAuditService.js";
import { dispatchExternalAgentWork, getExternalAgentWorkState } from "../services/externalAgentDispatchService.js";
import { isConfiguredDevWakeAccountTarget, isDevBrowserWakeAllowed, queueDevBrowserWake } from "../services/devChatGptWakeService.js";
import { allowedDevWakeOwners, DEV_WAKE_DELL_WORKER, isOwnedDevWakeProgressCommand } from "../services/devChatGptWakeBindingService.js";
import {
  isDevChatGptContinuityMessage, parseDevChatGptContinuityCommand,
} from "../services/devChatGptContinuityProtocol.js";
import {
  registerDevContinuityWatch, updateDevContinuityWatch, getDevContinuityWatchStatus,
} from "../services/devContinuityWatchService.js";
import {
  acknowledgeCodingBridgeResponseForConversation,
  listPendingCodingBridgeResponsesForConversation,
  subscribeCodingBridgeConversation,
  unsubscribeCodingBridgeConversation,
  getVerifiedMcpHandshakeEvidenceForConversation,
} from "../services/localCodingControlBridgeService.js";
import {
  acknowledgeDelegatedHistoricalMcpEvent,
  authorizeHistoricalMcpAckDelegation,
} from "../services/mcpEventAckDelegationService.js";

const router = Router();
// MCP Events require protocol 2026-07-28. Keep older ChatGPT MCP versions
// available for non-event clients and always echo an explicitly supported request.
const MCP_PROTOCOL_VERSION = "2026-07-28";
const COMPAT_MCP_PROTOCOL_VERSION = "2025-06-18";
const LEGACY_MCP_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "ai-core-direct-command", version: "1.7.0" };
const DEFAULT_CONVERSATION_EVENT_LEASE_SECONDS = 24 * 60 * 60;
const MAX_CONVERSATION_EVENT_LEASE_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_TERMINAL_EVENT_TYPES = [
  "COMPLETED",
  "FAILED",
  "BLOCKED",
  "MERGED",
  "DEPLOYED",
] as const;

const ReadOnlyQueryArgs = z.object({
  message: z.string().trim().min(1).max(50_000),
  modelPolicy: z.enum(["economy", "smart", "auto", "cloud"]).default("smart"),
  projectName: z.string().trim().min(1).max(200).default("Core AI Foundation"),
  repository: z.string().trim().min(1).max(500).default("Travelintrips/Core-AI-Foundation"),
  branch: z.string().trim().min(1).max(200).default("main"),
  conversationId: z.string().trim().min(1).max(200).optional(),
}).strict();

const SendCommandArgs = z.object({
  message: z.string().trim().min(1).max(50_000),
  modelPolicy: z.enum(["economy", "smart", "auto", "cloud"]).default("smart"),
  projectName: z.string().trim().min(1).max(200).default("Core AI Foundation"),
  repository: z.string().trim().min(1).max(500).default("Travelintrips/Core-AI-Foundation"),
  branch: z.string().trim().min(1).max(200).default("main"),
  priority: z.number().int().min(0).max(100).default(50),
  conversationId: z.string().trim().min(1).max(200).optional(),
  confirmed: z.boolean().default(false),
}).strict();

function readOnlyQueryMessage(message: string): string | null {
  const trimmed = message.trim();
  const withoutExecutionPrefix = trimmed.startsWith("@")
    ? trimmed.slice(1).trim()
    : trimmed;
  return withoutExecutionPrefix.length > 0 ? withoutExecutionPrefix : null;
}

function executionCommandMessage(
  message: string,
): { instruction: string; gatedMessage: string } | null {
  const trimmed = message.trim();
  const instruction = trimmed.startsWith("@")
    ? trimmed.slice(1).trim()
    : trimmed;
  if (!instruction) return null;

  // MCP tool selection is already an explicit execution intent. Keep the
  // canonical @ execution gate inside /ai/core-chat/messages, but inject it
  // server-side so ChatGPT/Codex callers do not need a magic prefix.
  return {
    instruction,
    gatedMessage: `@ ${instruction}`,
  };
}

function buildIntentConfirmation(instruction: string) {
  const decision = classifyAiCoreChatDispatch(instruction);
  return {
    kind: "intent_confirmation", route: "INTENT_CONFIRMATION", requiresConfirmation: true,
    understoodIntent: instruction, finalGoal: instruction,
    scope: { projectOrRepositoryChange: decision.kind === "CONTROL_PLANE", infrastructureChange: decision.kind === "INFRA_OPERATION", githubChange: decision.kind === "GITHUB_OPERATION", executionLane: decision.executionLane },
    willNotDo: ["Tidak membuat task atau menjalankan mutasi sebelum dikonfirmasi.", "Tidak memperluas scope di luar instruksi.", "Tidak membuat task duplikat untuk resume/retry task yang sama."],
    selectedRoute: decision.kind, selectedWorkload: decision.workload.workload,
    reply: `Pemahaman saya: ${instruction}\nTujuan akhir: menjalankan instruksi tersebut sesuai scope tanpa memperluas pekerjaan.\nRute yang dipilih: ${decision.kind} / ${decision.executionLane}.\nBelum ada eksekusi. Konfirmasi dengan perintah yang sama dan confirmed=true bila sudah sesuai.`,
  };
}
const TaskProgressArgs = z.object({
  taskId: z.string().uuid(),
}).strict();
const ExternalCommandProgressArgs = z.object({
  commandId: z.string().uuid(),
  ownerConversationId: z.string().trim().min(1).max(200).optional(),
}).strict();

const EventTypes = z.enum(["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED", "CHECKPOINT"]);
const SubscribeEventsArgs = z.object({
  conversationId: z.string().trim().min(1).max(200),
  eventTypes: z.array(EventTypes).min(1).max(6).default([...DEFAULT_TERMINAL_EVENT_TYPES]),
  j04ReceiptCommandId: z.string().uuid().optional(),
  leaseSeconds: z.number().int().min(30).max(MAX_CONVERSATION_EVENT_LEASE_SECONDS)
    .default(DEFAULT_CONVERSATION_EVENT_LEASE_SECONDS),
}).strict();
const ReadEventsArgs = z.object({
  conversationId: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(100).default(50),
}).strict();
const J04ReceiptAttestationArgs = z.object({
  version: z.literal(2), algorithm: z.literal("Ed25519"), keyId: z.literal("openclaw-pchp-dev-ed25519-v1"),
  workerId: z.literal("openclaw-pchp-dev"), conversationId: z.string().uuid(),
  eventId: z.string().regex(/^[a-f0-9]{64}$/), challenge: z.string().regex(/^[a-f0-9]{64}$/),
  assistantMessageId: z.string().uuid(), assistantResponseHash: z.string().regex(/^[a-f0-9]{64}$/),
  observedAt: z.string().max(30), signature: z.string().max(128),
  bindingFingerprint: z.string().regex(/^[a-f0-9]{64}$/), browserProfile: z.string().max(64),
}).strict();
const AckEventArgs = z.object({
  responseId: z.string().uuid(),
  conversationId: z.string().trim().min(1).max(200),
  j04ReceiptCommandId: z.string().uuid().optional(),
  j04Attestation: J04ReceiptAttestationArgs.optional(),
}).strict().refine(v => Boolean(v.j04ReceiptCommandId) === Boolean(v.j04Attestation), "J04 ACK requires both receipt command and signed observation");
const AuthorizeHistoricalAckDelegationArgs = z.object({
  responseIds: z.array(z.string().uuid()).min(1).max(3),
  reason: z.string().trim().max(200).optional(),
}).strict();
const UnsubscribeEventsArgs = z.object({
  conversationId: z.string().trim().min(1).max(200),
}).strict();

const NativeTerminalEventType = z.enum([
  "COMPLETED",
  "FAILED",
  "BLOCKED",
  "MERGED",
  "DEPLOYED",
]);
const NativeTerminalEventArguments = z.object({
  taskId: z.string().uuid().optional(),
  repository: z.string().trim().min(1).max(500).optional(),
  projectName: z.string().trim().min(1).max(200).optional(),
  eventTypes: z.array(NativeTerminalEventType).min(1).max(5).optional(),
}).strict();
const NativeEventSubscribeParams = z.object({
  name: z.literal(AI_CORE_TERMINAL_EVENT_NAME),
  arguments: NativeTerminalEventArguments.default({}),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().url(),
    secret: z.string().min(1).max(512),
  }).strict(),
  cursor: z.null().optional().default(null),
  ttlMs: z.union([z.number().int().positive(), z.null()]).optional(),
// MCP request envelopes may carry client metadata/extension fields. Ignore
// those fields; event arguments and webhook delivery remain strictly validated.
}).strip();
const NativeEventUnsubscribeParams = z.object({
  name: z.literal(AI_CORE_TERMINAL_EVENT_NAME),
  arguments: NativeTerminalEventArguments.default({}),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().url(),
  }).strict(),
}).strip();

const nativeEvents = [
  {
    name: AI_CORE_TERMINAL_EVENT_NAME,
    description:
      "Emitted when an AI Core coding task reaches a terminal or intervention-worthy lifecycle state so ChatGPT can report the result without polling.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: {
          type: "string",
          format: "uuid",
          description: "Optional AI Core task UUID to monitor.",
        },
        repository: {
          type: "string",
          description: "Optional repository filter such as Travelintrips/Core-AI-Foundation.",
        },
        projectName: {
          type: "string",
          description: "Optional AI Core project-name filter.",
        },
        eventTypes: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: {
            type: "string",
            enum: ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"],
          },
          description: "Optional lifecycle states to deliver.",
        },
      },
    },
    payloadSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "response_id",
        "task_id",
        "task_number",
        "project_name",
        "repository",
        "branch",
        "event_type",
        "status",
        "message",
        "result_summary",
        "workspace_url",
      ],
      properties: {
        response_id: { type: "string", format: "uuid" },
        task_id: { type: ["string", "null"], format: "uuid" },
        task_number: { type: ["string", "null"] },
        project_name: { type: ["string", "null"] },
        repository: { type: ["string", "null"] },
        branch: { type: ["string", "null"] },
        event_type: {
          type: "string",
          enum: ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"],
        },
        status: { type: "string" },
        message: { type: "string" },
        result_summary: { type: ["string", "null"] },
        workspace_url: { type: ["string", "null"] },
      },
    },
  },
] as const;

function classifyLifecycleEvent(input: {
  kind: string;
  commandId: string;
  message: string;
  checkpoint: Record<string, unknown>;
  metadata: Record<string, unknown>;
}): "COMPLETED" | "FAILED" | "BLOCKED" | "MERGED" | "DEPLOYED" | "CHECKPOINT" | null {
  if (input.kind === "CHECKPOINT") {
    // Never expose an unverified or worker-self-attested checkpoint as an MCP
    // lifecycle event. The actual server issuer signature must match the row.
    return verifiedSignedCheckpointMcpEvent({
      kind: input.kind, commandId: input.commandId,
      checkpoint: input.checkpoint, metadata: input.metadata,
      issuerPrivateKeyDerBase64: process.env["AI_CORE_DEV_CHECKPOINT_PRIVATE_KEY_PKCS8_DER_B64"],
    });
  }
  const explicit = [input.checkpoint["eventType"], input.metadata["eventType"]]
    .find((value) => typeof value === "string");
  if (
    typeof explicit === "string" &&
    ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"].includes(explicit)
  ) {
    return explicit as "COMPLETED" | "FAILED" | "BLOCKED" | "MERGED" | "DEPLOYED";
  }
  if (input.kind === "COMPLETED") return "COMPLETED";
  if (input.kind === "FAILED") return "FAILED";
  if (input.kind === "BLOCKER") return "BLOCKED";
  const haystack = `${input.message} ${JSON.stringify(input.checkpoint)} ${JSON.stringify(input.metadata)}`.toLowerCase();
  if (/\bmerge(?:d)?\b/.test(haystack)) return "MERGED";
  if (/\bdeploy(?:ed|ment)?\b/.test(haystack) && /(success|succeed|completed|selesai|deployed)/.test(haystack)) return "DEPLOYED";
  return null;
}

function safeEqualSecret(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function bearerToken(req: Request): string {
  const header = String(req.headers.authorization ?? "").trim();
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

type McpIdentity =
  | { kind: "dev_relay"; connectorKey: string; scopes: Set<string>; user: null }
  | { kind: "legacy"; connectorKey: string; scopes: Set<string>; user: null }
  | {
      kind: "oauth";
      connectorKey: string;
      scopes: Set<string>;
      user: Awaited<ReturnType<typeof verifyMcpAccessToken>>["user"];
      clientId: string;
    };

async function authenticate(req: Request): Promise<McpIdentity | null> {
  const supplied = bearerToken(req);
  if (!supplied) return null;

  const connectorKey = process.env["AI_CORE_CHAT_CONNECTOR_KEY"]?.trim() ?? "";
  // Separate server-to-server DEV relay credential. This token is deliberately
  // not an OAuth token, never authorizes PROD, and cannot be used for profile.
  const relayKey = process.env["AI_CORE_DEV_RELAY_KEY"]?.trim() ?? "";
  if (process.env["APP_ENV"] === "development" && relayKey &&
      connectorKey && safeEqualSecret(supplied, relayKey)) {
    return { kind: "dev_relay", connectorKey,
      scopes: new Set(["ai_core.command", "ai_core.progress", "ai_core.events"]), user: null };
  }
  if (connectorKey && safeEqualSecret(supplied, connectorKey)) {
    return {
      kind: "legacy",
      connectorKey,
      scopes: new Set(["ai_core.command", "ai_core.progress", "ai_core.events", "profile"]),
      user: null,
    };
  }

  if (isAllowedLocalMcpServiceToken(supplied)) {
    return {
      kind: "legacy",
      connectorKey: supplied,
      scopes: new Set(["ai_core.command", "ai_core.progress", "ai_core.events", "profile"]),
      user: null,
    };
  }

  try {
    const verified = await verifyMcpAccessToken(supplied);
    // OAuth profile authentication must not depend on the optional legacy
    // connector key. Commands using the internal connector still fail closed
    // downstream when that key is absent.
    return {
      kind: "oauth",
      connectorKey,
      scopes: verified.scopes,
      user: verified.user,
      clientId: verified.clientId,
    };
  } catch {
    return null;
  }
}

/** Server-derived OAuth user/client event channel; NOT a verified ChatGPT conversation ID. */
function oauthEventChannel(identity: McpIdentity): string | null {
  if (identity.kind !== "oauth" || !identity.user || !identity.clientId) return null;
  const digest = createHash("sha256")
    .update(JSON.stringify([oauthIssuer(), identity.user.id, identity.clientId]))
    .digest("hex");
  return "ai-engine-oauth:" + digest;
}

function eventChannelArgs<T extends { conversationId?: string }>(identity: McpIdentity, args: T): T {
  const channel = oauthEventChannel(identity);
  if (!channel) return args;
  // Prevent an authenticated OAuth client from reading/ACKing another caller's channel.
  return { ...args, conversationId: channel };
}

function identityPrincipalId(identity: McpIdentity): string {
  if (identity.kind === "oauth" && identity.user) {
    return `oauth:${identity.user.id}`;
  }
  return `legacy:${createHash("sha256")
    .update(identity.connectorKey)
    .digest("hex")
    .slice(0, 40)}`;
}

function setDiscoveryHeaders(res: import("express").Response): void {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Vary", "Authorization");
  res.setHeader("X-MCP-Server-Version", SERVER_INFO.version);
}

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: unknown, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function authChallenge(_scope: string) {
  const metadata = `${oauthIssuer()}/.well-known/oauth-protected-resource`;
  // Request the complete configured AI Core MCP permission set during reauthorization.
  // Per-tool enforcement still uses requiredScope in the tools/call handler.
  const requestedScopes = ["profile", "ai_core.progress", "ai_core.events", "ai_core.command", "offline_access"].join(" ");
  return `Bearer resource_metadata="${metadata}", scope="${requestedScopes}", error="insufficient_scope", error_description="Authenticate to AI Core to continue"`;
}

function authRequiredResult(id: unknown, scope: string) {
  return rpcResult(id, {
    content: [{ type: "text", text: "Authentication required to use this AI Core tool." }],
    _meta: { "mcp/www_authenticate": [authChallenge(scope)] },
    isError: true,
  });
}

const tools = [
  {
    name: "query_ai_core",
    description:
      "Ask AI Core a read-only question or inspect status. Use this for checks such as cek, readiness, worker/task status, and explanations. This tool never creates coding tasks and never changes code, configuration, deployments, databases, or infrastructure; a leading @ is accepted only for backward compatibility.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["message"],
      properties: {
        message: { type: "string", minLength: 1, maxLength: 50000 },
        modelPolicy: { type: "string", enum: ["economy", "smart", "auto", "cloud"], default: "smart" },
        projectName: { type: "string", default: "Core AI Foundation" },
        repository: { type: "string", default: "Travelintrips/Core-AI-Foundation" },
        branch: { type: "string", default: "main" },
        conversationId: { type: "string" },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.progress"] }],
    annotations: {
      title: "Query AI Core",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "send_ai_core_command",
    description:
      "Send an authenticated operational instruction to AI Core. Routing is intent-dependent: read-only operations, GitHub-direct-required source changes, explicitly requested coding control-plane work, infrastructure operations, or bounded external-agent delegation. No @ prefix is required. A returned command/job ID is not proof of execution or a ChatGPT round-trip ACK. This tool can cause code, configuration, deployment, or other operational changes; critical gates still apply.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["message"],
      properties: {
        message: { type: "string", minLength: 1, maxLength: 50000 },
        modelPolicy: { type: "string", enum: ["economy", "smart", "auto", "cloud"], default: "smart" },
        projectName: { type: "string", default: "Core AI Foundation" },
        repository: { type: "string", default: "Travelintrips/Core-AI-Foundation" },
        branch: { type: "string", default: "main" },
        priority: { type: "integer", minimum: 0, maximum: 100, default: 50 },
        conversationId: { type: "string" },
        confirmed: { type: "boolean", default: false, description: "Set true only after explicit user confirmation of the intent summary." },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.command"] }],
    annotations: {
      title: "Send AI Core Command",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "get_ai_core_task_progress",
    description:
      "Read the current status, latest run, result summary, and workspace URL for an AI Core coding task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["taskId"],
      properties: {
        taskId: { type: "string", format: "uuid" },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.progress"] }],
    annotations: {
      title: "Get AI Core Task Progress",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_external_agent_command_progress",
    description:
      "Read status and latest result for an AI Core external-agent command such as OpenClaw, OpenHands, or n8n.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["commandId"],
      properties: {
        commandId: { type: "string", format: "uuid" },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.progress"] }],
    annotations: {
      title: "Get External Agent Command Progress",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "subscribe_ai_core_events",
    description:
      "Create or renew a durable lifecycle-event subscription for this ChatGPT conversation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["conversationId"],
      properties: {
        conversationId: { type: "string", minLength: 1, maxLength: 200 },
        eventTypes: {
          type: "array",
          items: { type: "string", enum: ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED", "CHECKPOINT"] },
          minItems: 1,
          maxItems: 6,
          default: ["COMPLETED", "FAILED", "BLOCKED", "MERGED", "DEPLOYED"],
        },
        j04ReceiptCommandId: { type: "string", format: "uuid", description: "Optional explicit DEV-only J04 receipt offer; direct owner OAuth required; does not subscribe to work or dispatch." },
        leaseSeconds: {
          type: "integer",
          minimum: 30,
          maximum: MAX_CONVERSATION_EVENT_LEASE_SECONDS,
          default: DEFAULT_CONVERSATION_EVENT_LEASE_SECONDS,
        },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.events"] }],
    annotations: {
      title: "Subscribe AI Core Events",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "read_ai_core_events",
    description:
      "Read pending durable AI Core lifecycle events for a ChatGPT conversation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["conversationId"],
      properties: {
        conversationId: { type: "string", minLength: 1, maxLength: 200 },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.events"] }],
    annotations: {
      title: "Read AI Core Events",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "authorize_historical_ack_delegation",
    description:
      "Owner-only DEV action. Create a one-time, 15-minute grant for at most three exact historical GPT02 response IDs that already have verified OpenClaw attestation and delivery evidence. The grant is scoped to this authenticated OAuth client and does not change the original conversation owner channel.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["responseIds"],
      properties: {
        responseIds: { type: "array", items: { type: "string", format: "uuid" }, minItems: 1, maxItems: 3 },
        reason: { type: "string", maxLength: 200 },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.events"] }],
    annotations: {
      title: "Authorize One-time Historical ACK Delegation",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "ack_ai_core_event",
    description:
      "Acknowledge one durable AI Core lifecycle event after it has been delivered.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["responseId", "conversationId"],
      properties: {
        responseId: { type: "string", format: "uuid" },
        conversationId: { type: "string", description: "Exact conversation ID used for event subscription." },
        j04ReceiptCommandId: { type: "string", format: "uuid", description: "Optional exact J04 receipt-only command; requires signed receipt-specific observation, direct DEV owner OAuth." },
        j04Attestation: { type: "object", additionalProperties: false,
          required: ["version","algorithm","keyId","workerId","conversationId","eventId","challenge","assistantMessageId","assistantResponseHash","observedAt","signature","bindingFingerprint","browserProfile"],
          properties: {
            version: { type: "integer", enum: [2] }, algorithm: { type: "string", enum: ["Ed25519"] },
            keyId: { type: "string", enum: ["openclaw-pchp-dev-ed25519-v1"] }, workerId: { type: "string", enum: ["openclaw-pchp-dev"] },
            conversationId: { type: "string", format: "uuid" }, eventId: { type: "string", maxLength: 64 },
            challenge: { type: "string", maxLength: 64 }, assistantMessageId: { type: "string", format: "uuid" },
            assistantResponseHash: { type: "string", maxLength: 64 }, observedAt: { type: "string", maxLength: 30 },
            signature: { type: "string", maxLength: 128 }, bindingFingerprint: { type: "string", maxLength: 64 },
            browserProfile: { type: "string", maxLength: 64 },
          } },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.events"] }],
    annotations: {
      title: "Acknowledge AI Core Event",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "unsubscribe_ai_core_events",
    description:
      "Disable the lifecycle-event subscription for a ChatGPT conversation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["conversationId"],
      properties: {
        conversationId: { type: "string", minLength: 1, maxLength: 200 },
      },
    },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.events"] }],
    annotations: {
      title: "Unsubscribe AI Core Events",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "handshake_ai_core",
    description: "Discover authenticated AI Core capabilities and protocol limitations. Does not claim to know the current ChatGPT conversation URL or register a browser session.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    securitySchemes: [{ type: "oauth2", scopes: ["ai_core.progress"] }],
    annotations: { title: "Handshake AI Core", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_profile",
    description:
      "Return the internal AI Core profile represented by the current OAuth connection.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, pattern: "\\S" },
        name: { type: "string" },
        email: { type: "string" },
        nickname: { type: "string" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    securitySchemes: [{ type: "oauth2", scopes: ["profile"] }],
    annotations: {
      title: "Get AI Core Profile",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { "openai/profile": true },
  },
];

function isProductionDeploymentEvidenceQuery(message: string): boolean {
  // Exact diagnostic status checks need authoritative GitHub + production
  // health data, not an LLM-generated SHA. Conceptual integration-readiness
  // questions must still go through the OpenAI-first semantic router.
  const value = message.trim().toLowerCase().replace(/\s+/g, " ");
  if (/\b(?:audit|kesiapan|readiness|integrasi|integration|ai task)\b/.test(value)) return false;
  return /^(?:cek|check|periksa|verify|verifikasi|lihat|show)\s+(?:(?:status|bukti|evidence)\s+)?(?:(?:live|current)\s+)?(?:deploy(?:ment)?|production|produksi|prod)\b/.test(value) ||
    /^(?:cek|check|periksa|verify|verifikasi|lihat|show)\s+(?:live\s+)?(?:deployment|production)\s+(?:evidence|bukti|sha|commit)\b/.test(value);
}

type DeploymentEndpointEvidence = {
  domain: string;
  httpStatus: number | null;
  commitSha: string | null;
  error?: string;
};

async function readProductionHealth(domain: string): Promise<DeploymentEndpointEvidence> {
  try {
    const response = await fetch(`https://${domain}/api/healthz`, {
      method: "HEAD",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    const rawSha = response.headers.get("x-cst-commit-sha");
    const commitSha = rawSha && /^[a-f0-9]{40}$/i.test(rawSha) ? rawSha.toLowerCase() : null;
    return { domain, httpStatus: response.status, commitSha };
  } catch {
    return { domain, httpStatus: null, commitSha: null, error: "Health endpoint unavailable" };
  }
}

async function readGitHubMainSha(): Promise<string | null> {
  try {
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    const response = await fetch(
      "https://api.github.com/repos/Travelintrips/Core-AI-Foundation/git/ref/heads/main",
      {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "ai-core-deployment-evidence",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!response.ok) return null;
    const payload = (await response.json()) as { object?: { sha?: unknown } };
    const sha = payload.object?.sha;
    return typeof sha === "string" && /^[a-f0-9]{40}$/i.test(sha) ? sha.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function buildDeploymentEvidencePayload() {
  const [internal, customer, mainSha] = await Promise.all([
    readProductionHealth("aicore.cstlogistic.co.id"),
    readProductionHealth("aifront.cstlogistic.co.id"),
    readGitHubMainSha(),
  ]);
  const endpoints = [internal, customer];
  const verified = Boolean(
    mainSha &&
    endpoints.every((endpoint) => endpoint.httpStatus === 200 && endpoint.commitSha === mainSha),
  );
  const summary = verified
    ? "Kedua domain production sehat dan commit SHA cocok dengan GitHub main."
    : "Deployment belum dapat diverifikasi sepenuhnya; lihat bukti per domain dan GitHub main.";
  return {
    kind: "answer",
    route: "DEPLOYMENT_EVIDENCE_LIVE",
    provider: null,
    model: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    estimatedCostUsd: 0,
    workload: "DETERMINISTIC",
    costClass: "ZERO",
    verified,
    requiresApproval: false,
    evidence: {
      checkedAt: new Date().toISOString(),
      mainSha,
      endpoints,
      source: "LIVE_HEALTHZ_AND_GITHUB_REF",
      e2eVerified: false,
    },
    reply: `${summary} GitHub main: ${mainSha ?? "tidak tersedia"}. ${endpoints.map((endpoint) => `${endpoint.domain}: HTTP ${endpoint.httpStatus ?? "unavailable"}, SHA ${endpoint.commitSha ?? "tidak tersedia"}`).join("; ")}. Hasil E2E belum diverifikasi oleh pemeriksaan ini.`,
  };
}

function isMcpDiscoveryQuery(message: string): boolean {
  const value = message.toLowerCase().replace(/\s+/g, " ").trim();
  if (!/\bmcp\b/.test(value)) return false;

  const asksDiscovery =
    /\b(discovery|discover|tools?|tooling|capabilit(?:y|ies))\b/.test(value);
  const asksStatus =
    /\b(cek|check|status|aktif|active|terhubung|connected|exposed|expose|jumlah|count|nama|names?|list|daftar|berapa|which|apa saja)\b/.test(value);

  return asksDiscovery && asksStatus;
}

function buildMcpDiscoveryPayload() {
  const toolNames = tools.map((tool) => tool.name);
  const eventNames = nativeEvents.map((event) => event.name);
  return {
    kind: "answer",
    route: "MCP_DISCOVERY",
    provider: null,
    model: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    estimatedCostUsd: 0,
    workload: "CONTROL_PLANE_STATUS",
    costClass: "ZERO",
    reply:
      `AI Core MCP ${SERVER_INFO.version} aktif dengan ${toolNames.length} tools: ${toolNames.join(", ")}.` +
      (eventNames.length > 0 ? ` Native events: ${eventNames.join(", ")}.` : ""),
    serverInfo: SERVER_INFO,
    toolCount: toolNames.length,
    tools: toolNames,
    events: eventNames,
    source: "LIVE_MCP_TOOL_REGISTRY",
  };
}

const ISOLATED_DEV_WORKERS = [
  "openclaw-travelintrips-dev",
  "openclaw-pc-worker-dev",
  "openclaw-vps-dev-consumer",
] as const;
function explicitIsolatedDevWorkers(message: string): string[] {
  return ISOLATED_DEV_WORKERS.filter((worker) => new RegExp("\\b" + worker + "\\b", "i").test(message));
}
function devRelayEnabled(): boolean {
  return Boolean(process.env["AI_CORE_DEV_RELAY_KEY"]?.trim() && process.env["AI_CORE_DEV_RELAY_URL"]?.trim());
}
async function callDevMcpTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const key = process.env["AI_CORE_DEV_RELAY_KEY"]?.trim() ?? "";
  const url = process.env["AI_CORE_DEV_RELAY_URL"]?.trim() ?? "";
  // Never let deployment configuration turn the DEV relay into an arbitrary
  // URL fetcher or accidentally route to the shared PROD endpoint.
  if (key.length < 32 || !/^https:\/\/dev(?:-aicore)?\.cstlogistic\.co\.id\/api\/ai\/core-chat\/mcp$/.test(url)) {
    throw new Error("SCOPED_DEV_RELAY_UNAVAILABLE");
  }
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } }),
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error("SCOPED_DEV_RELAY_HTTP_" + response.status);
  const envelope = await response.json() as { error?: { code?: number }; result?: { isError?: boolean; structuredContent?: unknown } };
  const payload = envelope.result?.structuredContent;
  if (envelope.error || !payload || typeof payload !== "object") {
    throw new Error("SCOPED_DEV_RELAY_INVALID_RESPONSE");
  }
  if (envelope.result?.isError) {
    return { ...(payload as Record<string, unknown>), isError: true };
  }
  return payload as Record<string, unknown>;
}

async function callAiCore(path: string, init: RequestInit, key: string) {
  const baseUrl = resolveAiCoreInternalBaseUrl().replace(/\/$/, "");
  const response = await fetch(`${baseUrl}/api${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-ai-core-connector-key": key,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  let payload: unknown = text;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    // Keep text payload when upstream is not JSON.
  }
  if (!response.ok) {
    throw new Error(
      `AI Core upstream HTTP ${response.status}: ${typeof payload === "string" ? payload.slice(0, 500) : JSON.stringify(payload)}`,
    );
  }
  return payload;
}

// Dedicated REST intake for an explicitly authorized DEV browser wake.
// It reuses the same allowlist, deterministic event key, and DELL attestation
// pipeline as MCP, without accepting client-supplied ownership or challenges.
router.post("/ai/dev/chatgpt-wake/jobs", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  if (process.env["APP_ENV"] !== "development") {
    res.status(404).json({ error: "DEV_ONLY" }); return;
  }
  const identity = await authenticate(req);
  if (!identity || identity.kind !== "oauth" || !identity.scopes.has("ai_core.command")) {
    res.status(401).json({ error: "DEV_WAKE_OAUTH_REQUIRED" }); return;
  }
  const channel = oauthEventChannel(identity);
  const schema = z.object({
    conversationId: z.string().uuid(),
    eventId: z.string().regex(/^[a-f0-9]{64}$/i),
    correlationId: z.string().regex(/^[a-zA-Z0-9:_-]{1,160}$/),
    confirmed: z.literal(true),
  }).strict();
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || !channel ||
      !await isDevBrowserWakeAllowed({ ownerChannel: channel, targetConversationId: parsed.data.conversationId, requestHost: req.hostname })) {
    res.status(403).json({ error: "DEV_WAKE_NOT_AUTHORIZED" }); return;
  }
  try {
    const job = await queueDevBrowserWake({
      ownerChannel: channel,
      targetConversationId: parsed.data.conversationId,
      eventId: parsed.data.eventId,
      correlationId: parsed.data.correlationId,
      requestHost: req.hostname,
    });
    res.status(job.created ? 202 : 200).json({
      commandId: job.commandId, correlationId: parsed.data.correlationId,
      workerId: job.clientId, status: job.created ? "QUEUED" : "ALREADY_QUEUED",
      executionEnvironment: "DEV", callbackVerified: false, finalAckVerified: false,
    });
  } catch {
    res.status(503).json({ error: "DEV_WAKE_UNAVAILABLE", callbackVerified: false, finalAckVerified: false });
  }
});

router.post(["/ai/core-chat/mcp", "/ai/core-chat/mcp-v2"], async (req, res): Promise<void> => {
  const body = req.body as {
    jsonrpc?: unknown;
    id?: unknown;
    method?: unknown;
    params?: unknown;
  };

  if (body?.jsonrpc !== "2.0" || typeof body?.method !== "string") {
    res.status(400).json(rpcError(body?.id ?? null, -32600, "Invalid Request"));
    return;
  }

  if (body.method === "notifications/initialized") {
    res.status(202).end();
    return;
  }

  if (body.method === "server/discover") {
    setDiscoveryHeaders(res);
    res.status(200).json(
      rpcResult(body.id ?? null, {
        resultType: "complete",
        supportedVersions: [
          MCP_PROTOCOL_VERSION,
          COMPAT_MCP_PROTOCOL_VERSION,
          LEGACY_MCP_PROTOCOL_VERSION,
        ],
        capabilities: {
          tools: {},
          events: {},
        },
        serverInfo: SERVER_INFO,
      }),
    );
    return;
  }

  if (body.method === "initialize") {
    setDiscoveryHeaders(res);
    const requestedProtocolVersion =
      body.params &&
      typeof body.params === "object" &&
      "protocolVersion" in body.params &&
      typeof (body.params as { protocolVersion?: unknown }).protocolVersion === "string"
        ? (body.params as { protocolVersion: string }).protocolVersion
        : COMPAT_MCP_PROTOCOL_VERSION;
    const negotiatedProtocolVersion =
      requestedProtocolVersion === MCP_PROTOCOL_VERSION ||
      requestedProtocolVersion === COMPAT_MCP_PROTOCOL_VERSION ||
      requestedProtocolVersion === LEGACY_MCP_PROTOCOL_VERSION
        ? requestedProtocolVersion
        : COMPAT_MCP_PROTOCOL_VERSION;
    res.status(200).json(
      rpcResult(body.id ?? null, {
        protocolVersion: negotiatedProtocolVersion,
        capabilities: {
          tools: { listChanged: true },
          events: {},
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
      }),
    );
    return;
  }

  if (body.method === "ping") {
    res.status(200).json(rpcResult(body.id ?? null, {}));
    return;
  }

  if (body.method === "tools/list") {
    setDiscoveryHeaders(res);
    res.status(200).json(rpcResult(body.id ?? null, { tools }));
    return;
  }

  // Like tools/list, this is a static catalog, not account or task data.
  // Plugin scanning can precede OAuth and must be able to discover the event.
  // Creating/removing subscriptions still requires ai_core.events below.
  if (body.method === "events/list") {
    setDiscoveryHeaders(res);
    res.status(200).json(rpcResult(body.id ?? null, {
      events: nativeEvents,
      nextCursor: null,
    }));
    return;
  }

  if (
    body.method === "events/subscribe" ||
    body.method === "events/unsubscribe"
  ) {
    // Record arrival before auth/parameter validation so a missing subscription
    // can be distinguished from a request that never reached this endpoint.
    // Never include params: delivery contains a signing secret and callback URL.
    await logAudit({
      module: "mcp-events",
      action: "native_event_request_received",
      resourceId: body.method,
      resourceType: "mcp_event_request",
      status: "success",
      details: {
        method: body.method,
        userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300),
      },
    });
    const identity = await authenticate(req);
    // A scoped DEV relay must never register native webhook delivery URLs.
    // It may only use the authenticated, conversation-bound tools/call path.
    if (!identity || identity.kind === "dev_relay" || !identity.scopes.has("ai_core.events")) {
      await logAudit({
        module: "mcp-events",
        action: "native_event_auth_denied",
        resourceId: body.method,
        resourceType: "mcp_event_request",
        status: "warning",
        details: {
          method: body.method,
          authenticated: Boolean(identity),
          hasEventsScope: Boolean(identity?.scopes.has("ai_core.events")),
          userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300),
        },
      });
      res.setHeader("WWW-Authenticate", authChallenge("ai_core.events"));
      res.status(401).json(authRequiredResult(body.id ?? null, "ai_core.events"));
      return;
    }

    try {
      if (body.method === "events/subscribe") {
        const parsed = NativeEventSubscribeParams.parse(body.params ?? {});
        await logAudit({
          module: "mcp-events",
          action: "native_subscription_requested",
          resourceId: AI_CORE_TERMINAL_EVENT_NAME,
          resourceType: "mcp_event_subscription",
          status: "success",
          details: {
            callbackHost: (() => {
              try {
                return new URL(parsed.delivery.url).hostname.slice(0, 255);
              } catch {
                return "invalid-url";
              }
            })(),
            userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300),
            eventTypes: parsed.arguments.eventTypes ?? [],
          },
        });
        const subscription = await subscribeAiCoreMcpEvent({
          principalId: identityPrincipalId(identity),
          eventName: parsed.name,
          arguments: parsed.arguments,
          callbackUrl: parsed.delivery.url,
          secret: parsed.delivery.secret,
          ttlMs: parsed.ttlMs,
        });
        res.status(200).json(
          rpcResult(body.id ?? null, {
            id: subscription.id,
            refreshBefore: subscription.refreshBefore,
            cursor: null,
            truncated: false,
          }),
        );
        return;
      }

      const parsed = NativeEventUnsubscribeParams.parse(body.params ?? {});
      await unsubscribeAiCoreMcpEvent({
        principalId: identityPrincipalId(identity),
        eventName: parsed.name,
        arguments: parsed.arguments,
        callbackUrl: parsed.delivery.url,
      });
      res.status(200).json(rpcResult(body.id ?? null, {}));
      return;
    } catch (error) {
      await logAudit({
        module: "mcp-events",
        action: "native_event_request_failed",
        resourceId: body.method,
        resourceType: "mcp_event_request",
        status: "failure",
        details: {
          method: body.method,
          reason: error instanceof McpCallbackEndpointError
            ? error.reason
            : error instanceof z.ZodError ? "invalid_params" : "internal_error",
          ...(error instanceof z.ZodError
            ? { issues: error.issues.map((issue) => ({ path: issue.path, code: issue.code })) }
            : {}),
        },
      });
      if (error instanceof McpCallbackEndpointError) {
        res.status(200).json(
          rpcError(
            body.id ?? null,
            -32015,
            "CallbackEndpointError",
            { reason: error.reason },
          ),
        );
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(200).json(
          rpcError(body.id ?? null, -32602, "Invalid params", {
            issues: error.issues,
          }),
        );
        return;
      }
      const message =
        error instanceof Error ? error.message : "MCP event request failed";
      res.status(200).json(
        rpcError(body.id ?? null, -32603, "Internal error", {
          message: message.slice(0, 500),
        }),
      );
      return;
    }
  }

  // ChatGPT/Codex currently probes the standard MCP discovery methods even
  // when this server only exposes tools. Return valid empty collections
  // instead of -32601 so the host keeps the MCP connection healthy and
  // continues through tool discovery.
  if (body.method === "resources/list") {
    res.status(200).json(rpcResult(body.id ?? null, { resources: [] }));
    return;
  }

  if (body.method === "resources/templates/list") {
    res.status(200).json(rpcResult(body.id ?? null, { resourceTemplates: [] }));
    return;
  }

  if (body.method === "prompts/list") {
    res.status(200).json(rpcResult(body.id ?? null, { prompts: [] }));
    return;
  }

  if (body.method !== "tools/call") {
    res.status(200).json(rpcError(body.id ?? null, -32601, "Method not found"));
    return;
  }

  const params = (body.params ?? {}) as { name?: unknown; arguments?: unknown };
  if (typeof params.name !== "string") {
    res.status(200).json(rpcError(body.id ?? null, -32602, "Invalid params"));
    return;
  }

  const requiredScope =
    (params.name === "query_ai_core" || params.name === "handshake_ai_core")
      ? "ai_core.progress"
      : params.name === "send_ai_core_command"
        ? "ai_core.command"
        : params.name === "get_ai_core_task_progress" || params.name === "get_external_agent_command_progress"
          ? "ai_core.progress"
        : ["subscribe_ai_core_events", "read_ai_core_events", "ack_ai_core_event", "unsubscribe_ai_core_events", "authorize_historical_ack_delegation"].includes(params.name)
          ? "ai_core.events"
          : params.name === "get_profile"
            ? "profile"
            : "";

  if (!requiredScope) {
    res.status(200).json(rpcError(body.id ?? null, -32602, `Unknown tool: ${params.name}`));
    return;
  }

  const identity = await authenticate(req);
  if (!identity || !identity.scopes.has(requiredScope)) {
    res.setHeader("WWW-Authenticate", authChallenge(requiredScope));
    res.status(401).json(authRequiredResult(body.id ?? null, requiredScope));
    return;
  }

  // Scoped relay cannot access profile, infrastructure or other generic MCP tools.
  if (identity.kind === "dev_relay" &&
      !["send_ai_core_command", "get_external_agent_command_progress",
        "subscribe_ai_core_events", "read_ai_core_events", "ack_ai_core_event",
        "unsubscribe_ai_core_events"].includes(params.name)) {
    res.status(403).json(rpcError(body.id ?? null, -32603, "SCOPED_DEV_RELAY_DENIED"));
    return;
  }
  try {
    let payload: unknown;
    if (params.name === "handshake_ai_core") {
      const handshakeId = randomUUID();
      const ownerChannel = oauthEventChannel(identity);
      const verifiedEvidence = ownerChannel
        ? await getVerifiedMcpHandshakeEvidenceForConversation(ownerChannel, { requestHost: req.hostname }).catch(() => null)
        : null;
      payload = {
        protocol: "ai-core-communication/v1",
        operationalSop: (await readHandshakeSopSettings()).operationalSop,
        authenticated: true,
        handshakeId,
        handshakeAck: { received: true, handshakeId, source: "ai_core_mcp_server" },
        chatSessionId: verifiedEvidence?.targetConversationId ?? null,
        chatSessionIdVerified: Boolean(verifiedEvidence),
        aiEngineSessionId: ownerChannel,
        aiEngineSessionVerified: ownerChannel !== null,
        conversationAckVerified: verifiedEvidence?.conversationAckVerified ?? false,
        capabilities: tools.filter((tool) => tool.name !== "get_profile").map((tool) => ({
          name: tool.name,
          description: tool.description,
          scope: tool.securitySchemes?.[0]?.scopes?.[0] ?? null,
        })),
        conversationBinding: "requires_verified_explicit_conversation_id",
        conversationBindingStatus: verifiedEvidence
          ? "VERIFIED_DURABLE_E2E_ATTESTATION"
          : "UNVERIFIED_NO_TRUSTED_CHATGPT_ATTESTATION",
        eventChannelBinding: "OAUTH_PRINCIPAL_CLIENT_CHANNEL",
        browserPairingRequired: true,
        conversationUrlKnown: false,
        browserWakeVerified: verifiedEvidence?.browserWakeVerified ?? false,
        ...(verifiedEvidence ? {
          verifiedConversationId: verifiedEvidence.targetConversationId,
          verifiedWorkerId: verifiedEvidence.workerId,
          verifiedEventId: verifiedEvidence.eventId,
          verifiedCommandId: verifiedEvidence.commandId,
          verifiedResponseId: verifiedEvidence.responseId,
          verifiedAcknowledgedAt: verifiedEvidence.acknowledgedAt,
        } : {}),
        notes: verifiedEvidence
          ? "Handshake verification is derived from durable owner-bound MCP ACK plus revalidated Ed25519 browser evidence."
          : "MCP does not expose the current ChatGPT conversation URL automatically. Never dispatch a session callback without verified pairing.",
      };
    } else if (params.name === "query_ai_core") {
      const parsed = ReadOnlyQueryArgs.parse(params.arguments ?? {});
      const message = readOnlyQueryMessage(parsed.message);
      if (!message) {
        res.status(200).json(
          rpcResult(body.id ?? null, {
            content: [{ type: "text", text: "Read-only query cannot be empty." }],
            structuredContent: { blocked: true, reason: "empty_readonly_query" },
            isError: true,
          }),
        );
        return;
      }
      if (isMcpDiscoveryQuery(message)) {
        payload = buildMcpDiscoveryPayload();
      } else if (isProductionDeploymentEvidenceQuery(message)) {
        payload = await buildDeploymentEvidencePayload();
      } else {
        payload = await callAiCore(
          "/ai/core-chat/messages",
          {
            method: "POST",
            body: JSON.stringify({
              ...parsed,
              message,
              mode: "ask",
              source: "text",
            }),
          },
          identity.connectorKey,
        );
      }
    } else if (params.name === "send_ai_core_command") {
      const parsed = eventChannelArgs(identity, SendCommandArgs.parse(params.arguments ?? {}));
      const command = executionCommandMessage(parsed.message);
      if (!command) {
        res.status(200).json(
          rpcResult(body.id ?? null, {
            content: [{ type: "text", text: "Execution blocked: command cannot be empty." }],
            structuredContent: { blocked: true, reason: "empty_execution_command" },
            isError: true,
          }),
        );
        return;
      }
      const namedDevWorkers = explicitIsolatedDevWorkers(command.instruction);
      const targetsIsolatedDevWorker = namedDevWorkers.length > 0;
      const routedInternalUrl = resolveAiCoreInternalBaseUrl();
      const prodGatewayToDev = targetsIsolatedDevWorker &&
        /(?:^|\/\/)ai-core-prod-api(?::|\/|$)/i.test(routedInternalUrl);
      // A callback to the originating ChatGPT session cannot be verified without
      // an explicit conversation binding. Do not enqueue a job that promises an
      // ACK or delivery to an unknown session.
      const requestsChatCallback = /(?:callback|balasan|reply|kirim hasil|send result)[\s\S]{0,180}(?:chatgpt|sesi|session|conversation)|(?:chatgpt|sesi|session|conversation)[\s\S]{0,180}(?:callback|balasan|reply|ack)/i.test(command.instruction);
      if (requestsChatCallback && !parsed.conversationId) {
        res.status(200).json(rpcResult(body.id ?? null, {
          content: [{ type: "text", text: "CHATGPT_CONVERSATION_ID_REQUIRED: Provide the actual originating conversationId before requesting an E2E ChatGPT callback. No command was dispatched." }],
          structuredContent: { blocked: true, reason: "CHATGPT_CONVERSATION_ID_REQUIRED", deliveryVerified: false, dispatched: false },
          isError: true,
        }));
        return;
      }
      // Compatibility for MCP clients whose cached tool schema predates the
      // confirmed boolean. They can echo "confirmed=true" in the message after
      // the user explicitly confirms. Strip the marker before forwarding so it
      // never becomes part of the operational instruction.
      const inlineConfirmation = /^@?\s*confirmed=true\b[\s:,-]*/i.test(parsed.message);
      const effectiveConfirmed = parsed.confirmed || inlineConfirmation;
      if (inlineConfirmation) {
        const cleanMessage = parsed.message.replace(/^(@?\s*)confirmed=true\b[\s:,-]*/i, "$1");
        const cleanCommand = executionCommandMessage(cleanMessage);
        if (cleanCommand) {
          command.instruction = cleanCommand.instruction;
          command.gatedMessage = cleanCommand.gatedMessage;
        }
      }
      // Only strict, owner-bound DEV control records enter the deadline service.
      // Registration arms a passive watch; it never dispatches browser work here.
      if (isDevChatGptContinuityMessage(command.instruction)) {
        const continuity = parseDevChatGptContinuityCommand(command.instruction);
        const ownerChannel = parsed.conversationId ?? "";
        const allowedChannels = new Set(await allowedDevWakeOwners(req.hostname));
        const authorized = identity.kind === "dev_relay" && process.env["APP_ENV"] === "development" &&
          /^ai-engine-oauth:[a-f0-9]{64}$/.test(ownerChannel) && allowedChannels.has(ownerChannel) &&
          !!continuity && (continuity.kind === "status" || effectiveConfirmed) &&
          (continuity.kind !== "register" || await isDevBrowserWakeAllowed({
            ownerChannel, targetConversationId: continuity.targetConversationId, requestHost: req.hostname,
          }));
        if (!continuity || !authorized) {
          const reason = !continuity ? "DEV_CHATGPT_CONTINUITY_INVALID" : "DEV_CHATGPT_CONTINUITY_DENIED";
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: reason }],
            structuredContent: { blocked: true, reason, dispatched: false, executionEnvironment: "DEV" },
            isError: true,
          }));
          return;
        }
        try {
          const result = continuity.kind === "register"
            ? await registerDevContinuityWatch({ ownerChannel,
              targetConversationId: continuity.targetConversationId, jobId: continuity.jobId,
              checkpointSha: continuity.checkpointSha, idleSeconds: continuity.idleSeconds, ttlSeconds: continuity.ttlSeconds })
            : continuity.kind === "checkpoint"
              ? await updateDevContinuityWatch({ ownerChannel, jobId: continuity.jobId,
                expectedRevision: continuity.expectedRevision, checkpointSha: continuity.checkpointSha, state: continuity.state })
              : await getDevContinuityWatchStatus({ ownerChannel, jobId: continuity.jobId });
          const response = { ...result, executionEnvironment: "DEV" };
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: JSON.stringify(response) }],
            structuredContent: response, isError: "blocked" in result && result.blocked === true,
          }));
        } catch (error) {
          // Do not expose SQL, credentials, checkpoints or arbitrary service error text.
          const message = error instanceof Error ? error.message : "";
          const reason = /^DEV_(?:CHATGPT_)?CONTINUITY_[A-Z0-9_]{1,80}$/.test(message)
            ? message : "DEV_CHATGPT_CONTINUITY_UNAVAILABLE";
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: reason }],
            structuredContent: { blocked: true, reason, executionEnvironment: "DEV" },
            isError: true,
          }));
        }
        return;
      }
      // Explicit DEV-only browser wake capability. An OAuth channel is an owner
      // fence, NOT proof of a ChatGPT session. The paired worker must verify
      // the logged-in browser and exact allowlisted tab before any keypress.
      // Never open this exception to natural language, legacy credentials or PROD.
      if (/^DEV_CHATGPT_WAKE_V1(?:\s|$)/i.test(command.instruction)) {
        const wake = /^DEV_CHATGPT_WAKE_V1 conversation=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}) event=([0-9a-f]{64})$/i.exec(command.instruction);
        const principalChannel = parsed.conversationId ?? "";
        const allowed = (identity.kind === "dev_relay" || identity.kind === "oauth") && effectiveConfirmed && !!wake &&
          await isDevBrowserWakeAllowed({ ownerChannel: principalChannel, targetConversationId: wake[1]!, requestHost: req.hostname });
        if (!allowed || !wake) {
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: "DEV_CHATGPT_WAKE_DENIED: only confirmed, paired, allowlisted DEV wake events are permitted." }],
            structuredContent: { blocked: true, reason: "DEV_CHATGPT_WAKE_DENIED", dispatched: false, browserWakeVerified: false },
            isError: true,
          }));
          return;
        }
        // Stable per owner+event ID, so a repeated MCP call cannot create a
        // second work command. The worker also checks marker visibility.
        const wakeEventId = wake[2]!.toLowerCase();
        const destinationConversationId = wake[1]!.toLowerCase();
        const isGpt02Target = await isConfiguredDevWakeAccountTarget({
          accountAlias: "GPT02",
          ownerChannel: principalChannel,
          targetConversationId: destinationConversationId,
          requestHost: req.hostname,
        });
        if (isGpt02Target) {
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: "GPT02_V2_INSTRUCTION_REQUIRED: GPT02 DEV wake must carry an explicit bounded instruction." }],
            structuredContent: {
              blocked: true,
              reason: "GPT02_V2_INSTRUCTION_REQUIRED",
              dispatched: false,
              browserWakeVerified: false,
            },
            isError: true,
          }));
          return;
        }
        try {
          const queued = await queueDevBrowserWake({ ownerChannel: principalChannel,
            targetConversationId: destinationConversationId, eventId: wakeEventId, requestHost: req.hostname });
          const result = {
            kind: "chatgpt_wake", status: queued.created ? "RECEIVED" : "ALREADY_QUEUED",
            commandId: queued.commandId, clientId: queued.clientId,
            created: queued.created, executionEnvironment: "DEV",
            browserWakeVerified: false, deliveryVerified: false,
            reply: "DEV wake queued. Verify worker browser callback; queue ACK is not a ChatGPT reply.",
          };
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result, isError: false,
          }));
        } catch {
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: "DEV_CHATGPT_WAKE_WORKER_UNAVAILABLE: no browser wake was confirmed." }],
            structuredContent: { blocked: true, reason: "DEV_CHATGPT_WAKE_WORKER_UNAVAILABLE", browserWakeVerified: false },
            isError: true,
          }));
        }
        return;
      }
      // Narrow, opt-in DEV delegation for diagnostic jobs only. No arbitrary
      // instructions, production actions, credentials, shell or deployments.
      // Confirmation, named worker and owner-bound event channel remain required.
      const scopedDevDiagnostic = process.env["AI_CORE_DEV_SCOPED_DIAGNOSTICS_ENABLED"] === "true" &&
        process.env["APP_ENV"] === "development" && effectiveConfirmed &&
        /^ai-engine-oauth:[a-f0-9]{64}$/.test(parsed.conversationId ?? "") &&
        /^(?:delegasikan|delegate) openclaw-dell-(?:chatgpt-wake|admcst001)-dev (?:audit callback|verifikasi heartbeat|periksa checkpoint) DEV$/i.test(command.instruction) &&
        namedDevWorkers.length === 1;
      if (identity.kind === "dev_relay" && !scopedDevDiagnostic && (
        namedDevWorkers.length !== 1 ||
        !/\b(?:hostname|host name|cek status|read.only)\b/i.test(command.instruction) ||
        /\b(?:delete|hapus|deploy|merge|password|secret|token|restart|shell|terminal|ssh|powershell)\b/i.test(command.instruction)
      )) {
        res.status(200).json(rpcResult(body.id ?? null, {
          content: [{ type: "text", text: "SCOPED_DEV_RELAY_DENIED: only an explicitly named, bounded read-only DEV task is permitted." }],
          structuredContent: { blocked: true, reason: "SCOPED_DEV_RELAY_DENIED", dispatched: false },
          isError: true,
        }));
        return;
      }
      if (prodGatewayToDev) {
        // OAuth is verified on the public issuer first. The DEV backend accepts
        // only a separate dedicated relay credential, never the PROD OAuth JWT.
        // The conversation channel is derived from the authenticated principal.
        const channel = oauthEventChannel(identity);
        // Public OAuth authentication is not sufficient to authorize access
        // to a separate DEV environment. An explicit admin allowlist is
        // required and defaults to deny-all when unconfigured.
        const allowedDevPrincipals = new Set(
          (process.env["AI_CORE_DEV_RELAY_ALLOWED_USER_IDS"] ?? "")
            .split(",").map((id) => id.trim()).filter(Boolean),
        );
        const principalAllowed = identity.kind === "oauth" &&
          Boolean(identity.user) &&
          allowedDevPrincipals.has(String(identity.user?.id));
        if (!principalAllowed || identity.kind !== "oauth" || namedDevWorkers.length !== 1 ||
            !channel || !effectiveConfirmed || !devRelayEnabled()) {
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: "DEV_TARGET_REQUIRES_SCOPED_DELEGATION: no DEV job was dispatched." }],
            structuredContent: { blocked: true, reason: "DEV_TARGET_REQUIRES_SCOPED_DELEGATION", dispatched: false },
            isError: true,
          }));
          return;
        }
        try {
          const relayPayload = await callDevMcpTool("send_ai_core_command", {
            ...parsed, message: command.instruction, confirmed: true, conversationId: channel,
          });
          payload = relayPayload;
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: JSON.stringify(relayPayload) }],
            structuredContent: relayPayload,
            isError: relayPayload["isError"] === true,
          }));
        } catch {
          res.status(200).json(rpcResult(body.id ?? null, {
            content: [{ type: "text", text: "SCOPED_DEV_RELAY_UNAVAILABLE: failed closed; no PROD fallback." }],
            structuredContent: { blocked: true, reason: "SCOPED_DEV_RELAY_UNAVAILABLE", dispatched: false },
            isError: true,
          }));
        }
        return;
      }
      // Deny prohibited coding immediately, even before MCP intent confirmation:
      // a policy prohibition must never be described as missing workers.
      const safeDirectPcCommand = isSafeDirectOpenClawPcCommand(command.instruction);
      if (!effectiveConfirmed) {
        if (!safeDirectPcCommand) {
          payload = buildIntentConfirmation(command.instruction);
          await recordChatLearningEvent({ role: "assistant", content: JSON.stringify(payload), scope: { sessionId: parsed.conversationId ?? null, projectName: parsed.projectName, repository: parsed.repository, branch: parsed.branch }, metadata: { kind: "intent_confirmation", status: "awaiting_confirmation", originalInstruction: command.instruction } }).catch(() => undefined);
          res.status(200).json(rpcResult(body.id ?? null, { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError: false }));
          return;
        }
        await recordChatLearningEvent({
          role: "user",
          content: command.instruction,
          scope: { sessionId: parsed.conversationId ?? null, projectName: parsed.projectName, repository: parsed.repository, branch: parsed.branch },
          metadata: {
            kind: "direct_openclaw_pc_command",
            status: "auto_confirmed_safe_pc_action",
            confirmed: true,
          },
        }).catch(() => undefined);
      } else {
        await recordChatLearningEvent({
          role: "user",
          content: command.instruction,
          scope: { sessionId: parsed.conversationId ?? null, projectName: parsed.projectName, repository: parsed.repository, branch: parsed.branch },
          metadata: {
            kind: "intent_confirmation",
            status: "confirmed",
            confirmed: true,
          },
        }).catch(() => undefined);
      }
      let eventSubscription:
        | {
            subscribed: true;
            conversationId: string;
            eventTypes: readonly string[];
            leaseExpiresAt: Date | string;
            clientId: string;
          }
        | {
            subscribed: false;
            conversationId: string;
            error: string;
          }
        | null = null;

      if (parsed.conversationId) {
        try {
          const subscription = await subscribeCodingBridgeConversation({
            conversationId: parsed.conversationId,
            eventTypes: [...DEFAULT_TERMINAL_EVENT_TYPES],
            leaseSeconds: DEFAULT_CONVERSATION_EVENT_LEASE_SECONDS,
          });
          eventSubscription = {
            subscribed: true,
            conversationId: parsed.conversationId,
            eventTypes: DEFAULT_TERMINAL_EVENT_TYPES,
            leaseExpiresAt: subscription.leaseExpiresAt,
            clientId: subscription.clientId,
          };
        } catch (error) {
          eventSubscription = {
            subscribed: false,
            conversationId: parsed.conversationId,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      // "confirmed" is an MCP-only execution-gate field. The downstream
      // /ai/core-chat/messages request uses ChatRequest.strict(), so forwarding
      // confirmed would make every confirmed MCP command fail with HTTP 400.
      const { confirmed: _confirmed, ...forwardedCommand } = parsed;
      payload = await callAiCore(
        "/ai/core-chat/messages",
        {
          method: "POST",
          body: JSON.stringify({
            ...forwardedCommand,
            message: command.gatedMessage,
            mode: "auto",
            source: "text",
          }),
        },
        identity.connectorKey,
      );
      // A model-generated claim of external-agent dispatch is not execution evidence.
      // Fail closed when there is no persisted bridge command to track.
      if (payload && typeof payload === "object") {
        const response = payload as Record<string, unknown>;
        const reply = typeof response.reply === "string" ? response.reply : "";
        const lane = typeof response.executionLane === "string" ? response.executionLane : "";
        const claimsDispatch = /(?:command\s*id|commandid|perintah.{0,30}dikirim|dispatch.{0,30}(?:succeeded|berhasil))/i.test(reply);
        const mentionsExternalWorker = /(?:openclaw|open\s*claw|external.agent|worker)/i.test(command.instruction);
        if (claimsDispatch && mentionsExternalWorker) {
          const ids = [...reply.matchAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi)].map((match) => match[0]);
          let verified = false;
          if (lane !== "NO_WORKER") {
            for (const id of ids) {
              const persisted = await getExternalAgentWorkState(id);
              if (persisted) { verified = true; break; }
            }
          }
          if (!verified) {
            payload = {
              kind: "dispatch_unverified",
              status: "BLOCKED",
              reason: lane === "NO_WORKER" ? "NO_WORKER" : "EXTERNAL_COMMAND_NOT_PERSISTED",
              reply: "AI Core did not produce a verifiable external-agent command. No successful dispatch or browser callback can be claimed.",
              isError: true,
            };
          }
        }
      }
      if (
        payload &&
        typeof payload === "object" &&
        (payload as Record<string, unknown>).kind === "agent"
      ) {
        const commandResult = payload as Record<string, unknown>;
        const taskId = commandResult.taskId;
        const taskNumber = commandResult.taskNumber;
        if (typeof taskId !== "string" || typeof taskNumber !== "string") {
          throw new Error(
            "AI Core coding command did not return taskId/taskNumber; progress tracking would be impossible.",
          );
        }
        payload = {
          ...commandResult,
          task: {
            id: taskId,
            taskNumber,
            status: commandResult.status ?? null,
            workspaceUrl: commandResult.workspaceUrl ?? null,
          },
          ...(eventSubscription ? { eventSubscription } : {}),
        };
      } else if (payload && typeof payload === "object" && eventSubscription) {
        payload = {
          ...(payload as Record<string, unknown>),
          eventSubscription,
        };
      }
      await recordAiCoreMcpTerminalResult({
        conversationId: parsed.conversationId,
        instruction: command.instruction,
        payload,
      }).catch((eventError: unknown) => {
        // Preserve the completed command result so clients do not retry execution.
        // Never log command contents or credentials.
        req.log?.error?.({
          errorName: eventError instanceof Error ? eventError.name : "UnknownError",
          conversationBound: Boolean(parsed.conversationId),
          eventStage: "mcp_terminal_result_persistence",
        }, "[mcp-events] durable result persistence failed");
        payload = { ...(payload as Record<string, unknown>), eventDeliveryError: "The command returned, but its durable event could not be saved." };
      });
    } else if (params.name === "get_ai_core_task_progress") {
      const parsed = TaskProgressArgs.parse(params.arguments ?? {});
      payload = await callAiCore(
        `/ai/core-chat/tasks/${encodeURIComponent(parsed.taskId)}/progress`,
        { method: "GET" },
        identity.connectorKey,
      );
    } else if (params.name === "get_external_agent_command_progress") {
      const parsed = ExternalCommandProgressArgs.parse(params.arguments ?? {});
      let state = await getExternalAgentWorkState(parsed.commandId);
      // The DEV gateway may only expose a command belonging to the signed
      // principal's conversation channel, never another user's UUID.
      if (identity.kind === "dev_relay") {
        const meta = state?.command.metadataJson as Record<string, unknown> | null | undefined;
        if (!parsed.ownerConversationId || meta?.["conversationId"] !== parsed.ownerConversationId ||
            (!ISOLATED_DEV_WORKERS.includes(meta?.["assignedClientId"] as typeof ISOLATED_DEV_WORKERS[number]) &&
             !(state && isOwnedDevWakeProgressCommand(state.command, parsed.ownerConversationId)))) {
          state = null;
        }
      }
      // The dedicated browser worker is readable only through its authenticated owner.
      if (identity.kind === "oauth" && state &&
          (state.command.metadataJson as Record<string, unknown> | null)?.["assignedClientId"] === DEV_WAKE_DELL_WORKER &&
          !isOwnedDevWakeProgressCommand(state.command, oauthEventChannel(identity) ?? "")) state = null;
      if (identity.kind === "oauth" && devRelayEnabled()) {
        const ownerConversationId = oauthEventChannel(identity);
        if (ownerConversationId) {
          try {
            const devProgress = await callDevMcpTool("get_external_agent_command_progress",
              { commandId: parsed.commandId, ownerConversationId });
            if (devProgress["found"] === true && devProgress["assignedClientId"] &&
                (ISOLATED_DEV_WORKERS.includes(devProgress["assignedClientId"] as typeof ISOLATED_DEV_WORKERS[number]) ||
                 (devProgress["assignedClientId"] === DEV_WAKE_DELL_WORKER && devProgress["devWakeOwnerVerified"] === true &&
                  devProgress["ownerConversationId"] === ownerConversationId))) {
              payload = devProgress;
              state = null;
            }
          } catch {
            // PROD progress is still available. A DEV-only UUID remains NOT_FOUND.
          }
        }
      }
      if (payload) {
        // Matched and ownership-verified DEV progress above.
      } else if (!state) {
        payload = {
          found: false,
          commandId: parsed.commandId,
          status: "NOT_FOUND",
          latestResponse: null,
        };
      } else {
        payload = {
          found: true,
          ...(identity.kind === "dev_relay" && parsed.ownerConversationId &&
              isOwnedDevWakeProgressCommand(state.command, parsed.ownerConversationId)
            ? { devWakeOwnerVerified: true, ownerConversationId: parsed.ownerConversationId } : {}),
          commandId: parsed.commandId,
          status: state.command.status,
          statusCode: (state.command.metadataJson as Record<string, unknown> | null)?.["statusCode"] ??
            (state.command.status === "COMPLETED" ? "JOB_COMPLETED" :
              state.command.status === "FAILED" ? "FAILED" : "UNKNOWN_UNVERIFIED"),
          deliveryCode: (state.command.metadataJson as Record<string, unknown> | null)?.["deliveryCode"] ?? "UNKNOWN_UNVERIFIED",
          e2eCode: (state.command.metadataJson as Record<string, unknown> | null)?.["e2eCode"] ?? "UNKNOWN_UNVERIFIED",
          callbackProcessingState: state.callbackProcessingState,
          progressSource: "bridge_database",
          externalCommandId: state.command.externalCommandId,
          commandType: state.command.commandType,
          taskId: state.command.taskId ?? null,
          assignedClientId:
            state.command.metadataJson && typeof state.command.metadataJson === "object"
              ? (state.command.metadataJson as Record<string, unknown>)["assignedClientId"] ?? null
              : null,
          receivedAt: state.command.receivedAt ?? null,
          processedAt: state.command.processedAt ?? null,
          latestResponse: state.latestResponse
            ? {
                id: state.latestResponse.id,
                kind: state.latestResponse.kind,
                message: state.latestResponse.message,
                checkpoint: state.latestResponse.checkpointJson ?? {},
                metadata: state.latestResponse.metadataJson ?? {},
                createdAt: state.latestResponse.createdAt,
              }
            : null,
        };
      }
    } else if (params.name === "subscribe_ai_core_events") {
      const parsed = eventChannelArgs(identity, SubscribeEventsArgs.parse(params.arguments ?? {}));
      if (parsed.j04ReceiptCommandId) {
        const ownerChannel = oauthEventChannel(identity);
        const eligible = identity.kind === "oauth" && identity.user?.status === "active" &&
          identity.user.accountType === "internal" && identity.user.role === "owner" && ownerChannel;
        const result = eligible && ownerChannel
          ? await handleJ04ReceiptConversation({ host: req.hostname, ownerChannel, commandId: parsed.j04ReceiptCommandId, operation: "offer" })
          : { blocked: true, reason: "J04_DIRECT_OWNER_OAUTH_REQUIRED" };
        res.status(200).json(rpcResult(body.id ?? null, { content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result, isError: result.offered !== true }));
        return;
      }
      const subscription = await subscribeCodingBridgeConversation(parsed);
      payload = {
        subscribed: true,
        conversationId: parsed.conversationId,
        chatSessionIdVerified: false,
        conversationAckVerified: false,
        bindingStatus: identity.kind === "oauth" ? "OAUTH_PRINCIPAL_CLIENT_CHANNEL" : "UNVERIFIED_CLIENT_SUPPLIED_CONVERSATION_ID",
        requestedConversationId: typeof (params.arguments as { conversationId?: unknown } | undefined)?.conversationId === "string" ? (params.arguments as { conversationId: string }).conversationId : null,
        conversationIdAccepted: (params.arguments as { conversationId?: unknown } | undefined)?.conversationId === parsed.conversationId,
        browserPairingVerified: false,
        eventTypes: parsed.eventTypes,
        leaseExpiresAt: subscription.leaseExpiresAt,
        clientId: subscription.clientId,
      };
    } else if (params.name === "read_ai_core_events") {
      const parsed = eventChannelArgs(identity, ReadEventsArgs.parse(params.arguments ?? {}));
      // A read-only event query must not create or renew a subscription.
      // Subscriptions require an explicit subscribe_ai_core_events call.
      // Filter lifecycle rows IN the owner-scoped query before applying LIMIT.
      // Otherwise a large backlog of worker ACKs can starve real terminal
      // results and indefinitely block a ChatGPT-side Final ACK.
      const subscription = await readCodingBridgeSubscriptionHealth(parsed.conversationId).catch(() => ({
        state: "UNAVAILABLE" as const,
        renewalRequired: false,
        expiresAt: null,
        pendingCount: null,
      }));
      const rows = await listPendingCodingBridgeResponsesForConversation({
        ...parsed, lifecycleOnly: true,
        // Do not alter existing terminal-only reads. Signed checkpoints are
        // returned only to an ACTIVE exact-owner MCP subscription that opted in.
        ...( "wantsSignedCheckpoints" in subscription && subscription.wantsSignedCheckpoints === true
          ? { includeSignedCheckpoints: true } : {}),
      });
      let devEvents: unknown[] = [];
      if (identity.kind === "oauth" && devRelayEnabled()) {
        try {
          const fromDev = await callDevMcpTool("read_ai_core_events", parsed);
          if (Array.isArray(fromDev["events"])) devEvents = fromDev["events"];
        } catch {
          // Do not claim DEV delivery when DEV is unavailable.
        }
      }
      const handshakeEvidence = await getVerifiedMcpHandshakeEvidenceForConversation(parsed.conversationId, { requestHost: req.hostname }).catch(() => null);
      payload = {
        conversationId: parsed.conversationId,
        subscription,
        ...(subscription.renewalRequired ? { advisory: "SUBSCRIPTION_EXPIRED_OR_INACTIVE: authenticate via MCP and explicitly call subscribe_ai_core_events; pending events are preserved. Reading does not renew a lease or authorize an ACK." } : {}),
        handshakeEvidence,
        events: [...rows
          .map((row) => ({
            ...row,
            eventType: classifyLifecycleEvent({
              kind: row.kind,
              commandId: row.commandId,
              message: row.message,
              checkpoint: row.checkpoint,
              metadata: row.metadata,
            }),
          }))
          .filter((row) => row.eventType !== null), ...devEvents].slice(0, parsed.limit),
      };
    } else if (params.name === "authorize_historical_ack_delegation") {
      const parsed = AuthorizeHistoricalAckDelegationArgs.parse(params.arguments ?? {});
      const user = identity.kind === "oauth" ? identity.user : null;
      const delegateChannel = identity.kind === "oauth" ? oauthEventChannel(identity) : null;
      if (!user || user.status !== "active" || user.accountType !== "internal" || user.role !== "owner" || !delegateChannel) {
        res.status(200).json(rpcResult(body.id ?? null, {
          content: [{ type: "text", text: "OWNER_OAUTH_REQUIRED_FOR_HISTORICAL_ACK_DELEGATION" }],
          structuredContent: { authorized: false, reason: "OWNER_OAUTH_REQUIRED", executionEnvironment: "DEV" },
          isError: true,
        }));
        return;
      }
      const result = await authorizeHistoricalMcpAckDelegation({
        responseIds: parsed.responseIds,
        delegateChannel,
        approvedByUserId: user.id,
        requestHost: req.hostname,
        ...(parsed.reason ? { reason: parsed.reason } : {}),
      });
      await logAudit("ai_core_mcp", "historical_ack_delegation_authorized", "ai_core_mcp_ack_delegations", "response_batch", "success", {
        approvedByUserId: user.id,
        responseCount: result.responseIds.length,
        delegateChannel,
        expiresAt: result.expiresAt,
      });
      payload = { ...result, executionEnvironment: "DEV", ownerApprovalRequired: false };
    } else if (params.name === "ack_ai_core_event") {
      const requested = AckEventArgs.parse(params.arguments ?? {});
      const parsed = eventChannelArgs(identity, requested);
      if (parsed.j04ReceiptCommandId) {
        const ownerChannel = oauthEventChannel(identity);
        const eligible = identity.kind === "oauth" && identity.user?.status === "active" &&
          identity.user.accountType === "internal" && identity.user.role === "owner" && ownerChannel;
        const result = eligible && ownerChannel
          ? await handleJ04ReceiptConversation({ host: req.hostname, ownerChannel, commandId: parsed.j04ReceiptCommandId,
            operation: "ack", responseId: parsed.responseId, attestation: parsed.j04Attestation })
          : { blocked: true, reason: "J04_DIRECT_OWNER_OAUTH_REQUIRED" };
        res.status(200).json(rpcResult(body.id ?? null, { content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result, isError: result.acknowledged !== true }));
        return;
      }
      let acknowledged = false;
      if (identity.kind === "oauth" && devRelayEnabled()) {
        try {
          const fromDev = await callDevMcpTool("ack_ai_core_event", parsed);
          acknowledged = fromDev["acknowledged"] === true;
        } catch {
          // An unavailable DEV relay never authorizes an ACK.
        }
      }
      if (!acknowledged) acknowledged = Boolean(await acknowledgeCodingBridgeResponseForConversation(parsed));
      if (!acknowledged && identity.kind === "oauth" && identity.user?.role === "owner") {
        const delegateChannel = oauthEventChannel(identity);
        if (delegateChannel) {
          acknowledged = await acknowledgeDelegatedHistoricalMcpEvent({
            responseId: requested.responseId,
            sourceChannel: requested.conversationId,
            delegateChannel,
            ownerUserId: identity.user.id,
            requestHost: req.hostname,
          });
        }
      }
      payload = { acknowledged, responseId: parsed.responseId };
    } else if (params.name === "unsubscribe_ai_core_events") {
      const parsed = eventChannelArgs(identity, UnsubscribeEventsArgs.parse(params.arguments ?? {}));
      const unsubscribed = await unsubscribeCodingBridgeConversation(parsed.conversationId);
      payload = { unsubscribed, conversationId: parsed.conversationId };
    } else {
      if (!identity.user) {
        res.setHeader("WWW-Authenticate", authChallenge("profile"));
        res.status(401).json(authRequiredResult(body.id ?? null, "profile"));
        return;
      }
      payload = {
        id: `internal-${identity.user.id}`,
        email: identity.user.email,
        nickname: identity.user.email,
      };
    }

    res.status(200).json(
      rpcResult(body.id ?? null, {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: false,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "MCP tool call failed";
    res.status(200).json(
      rpcResult(body.id ?? null, {
        content: [{ type: "text", text: message }],
        isError: true,
      }),
    );
  }
});

router.get(["/ai/core-chat/mcp", "/ai/core-chat/mcp-v2"], (_req, res): void => {
  res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${oauthIssuer()}/.well-known/oauth-protected-resource"`);
  res.status(405).json({
    error: "Use MCP Streamable HTTP POST requests.",
    resource: oauthResource(),
  });
});

export default router;
