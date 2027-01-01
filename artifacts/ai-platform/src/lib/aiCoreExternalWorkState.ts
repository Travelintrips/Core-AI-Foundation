export type ExternalJobStatus = "QUEUED" | "PROCESSING" | "COMPLETED" | "FAILED" | "UNKNOWN";

export function externalJobStatusLabel(status: ExternalJobStatus): string {
  switch (status) {
    case "QUEUED": return "Menunggu worker";
    case "PROCESSING": return "Sedang dikerjakan";
    case "COMPLETED": return "Selesai";
    case "FAILED": return "Gagal";
    case "UNKNOWN": return "Perlu diperiksa";
  }
}

export function isExternalJobTerminal(status: string): boolean {
  return status === "COMPLETED" || status === "FAILED";
}


export function externalWorkRouteLabel(route?: string | null): string | null {
  if (route === "EXTERNAL_AGENT") return "OpenClaw · job";
  if (route === "CHATGPT_DEV_WAKE") return "OpenClaw · browser wake";
  return null;
}

/** Only the existing owner-bound chat callback can be acknowledged by this client.
 * A terminal worker label is not a recipient receipt or a ChatGPT resume signal. */
export type ExternalWorkDeliveryState = {
  command: {
    id: string;
    source?: string;
    commandType?: string;
    status: string;
    metadataJson?: Record<string, unknown>;
  };
  latestResponse: {
    id: string;
    commandId: string;
    kind: string;
    acknowledgedAt?: string | null;
  } | null;
  callbackProcessingState: string;
};

export type ExternalWorkDelivery =
  "WAIT" | "IDENTITY_MISMATCH" | "UNBOUND" | "DISPLAY_ONLY" | "ACK_REQUIRED" | "ACKED";

export function resolveExternalWorkDelivery(
  state: ExternalWorkDeliveryState,
  commandId: string,
  conversationId: string,
): ExternalWorkDelivery {
  if (state.command.id !== commandId) return "IDENTITY_MISMATCH";
  const status = state.callbackProcessingState;
  if (!isExternalJobTerminal(status)) return "WAIT";
  const response = state.latestResponse;
  if (!response) return "WAIT";
  if (response.commandId !== commandId) return "IDENTITY_MISMATCH";
  if (response.kind !== status || state.command.status !== status) return "WAIT";
  const boundConversation = state.command.metadataJson?.conversationId;
  if (typeof boundConversation === "string" && boundConversation !== conversationId) return "IDENTITY_MISMATCH";
  if (state.command.source !== "ai-core-chat" || state.command.commandType !== "EXTERNAL_AGENT_WORK") {
    return "DISPLAY_ONLY";
  }
  const owner = state.command.metadataJson?.chatSubmissionOwnerId;
  if (!conversationId || boundConversation !== conversationId || typeof owner !== "string" || !owner.trim()) {
    return "UNBOUND";
  }
  return response.acknowledgedAt ? "ACKED" : "ACK_REQUIRED";
}

/** The existing ACK endpoint is idempotent; retry only ambiguous/transient failures. */
export function canRetryExternalWorkAck(attempts: number, error: unknown, httpStatus?: number): boolean {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts >= 3) return false;
  // A known HTTP status takes precedence over ambiguous transport failures.
  if (httpStatus !== undefined) return [502, 503, 504].includes(httpStatus);
  return error instanceof TypeError;
}

/** Stop polling when the existing callback endpoint explicitly denies or limits reads. */
export function isExternalWorkReadBlocked(httpStatus: number): boolean {
  return [400, 401, 403, 404, 409, 429].includes(httpStatus);
}

/** Recover only pending assistant commands, never create or replay work.
 * A previously observed response is reconciled read-only after a restart. */
export function recoverExternalWorkWatchers(
  messages: readonly { id?: unknown; role?: unknown; meta?: { commandId?: unknown; jobStatus?: unknown; responseId?: unknown } }[],
): { commandId: string; assistantId: string; previousResponseId?: string }[] {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const candidates = new Map<string, { commandId: string; assistantId: string; previousResponseId?: string }>();
  const ambiguous = new Set<string>();
  for (const message of messages) {
    if (!message || message.role !== "assistant" || typeof message.id !== "string") continue;
    const { commandId, jobStatus, responseId } = message.meta ?? {};
    if (typeof commandId !== "string" || !uuid.test(commandId)) continue;
    // Do not restart a command if any persisted row conflicts with the candidate.
    if (candidates.has(commandId)) ambiguous.add(commandId);
    if (jobStatus !== "QUEUED" && jobStatus !== "PROCESSING") { ambiguous.add(commandId); continue; }
    if (responseId !== undefined && (typeof responseId !== "string" || !uuid.test(responseId))) {
      ambiguous.add(commandId); continue;
    }
    candidates.set(commandId, { commandId, assistantId: message.id,
      ...(typeof responseId === "string" ? { previousResponseId: responseId } : {}) });
  }
  return [...candidates.values()].filter(item => !ambiguous.has(item.commandId));
}
