/**
 * Minimal metadata-only accounting for agent-runtime upstream calls.
 * This is deliberately not a billing system: reported usage may be absent,
 * especially for streaming responses. Client job labels are untrusted claims.
 */
export interface AgentRuntimeUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

function safeToken(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 ? value : null;
}

export function extractAgentRuntimeUsage(payload: unknown): AgentRuntimeUsage {
  const usage =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)["usage"]
      : null;
  const object =
    usage && typeof usage === "object" && !Array.isArray(usage)
      ? usage as Record<string, unknown>
      : {};
  return {
    promptTokens: safeToken(object["prompt_tokens"]),
    completionTokens: safeToken(object["completion_tokens"]),
    totalTokens: safeToken(object["total_tokens"]),
  };
}

export function sanitizeClientJobClaim(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 96) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(value) ? value : null;
}

export function sanitizeUpstreamRequestId(value: string | null): string | null {
  return value && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}
