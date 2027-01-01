/** A restored browser history entry is not authorization to read a command. */
export function canReadRestoredExternalWork(
  command: { source?: unknown; commandType?: unknown; metadataJson?: unknown },
  authenticatedOwnerId: unknown,
  conversationId: unknown,
): boolean {
  if (typeof authenticatedOwnerId !== "string" || !authenticatedOwnerId.trim() ||
      typeof conversationId !== "string" || !conversationId.trim() || conversationId.length > 200 ||
      command.source !== "ai-core-chat" || command.commandType !== "EXTERNAL_AGENT_WORK") return false;
  const metadata = command.metadataJson;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const bound = metadata as Record<string, unknown>;
  return bound.chatSubmissionOwnerId === authenticatedOwnerId && bound.conversationId === conversationId;
}
