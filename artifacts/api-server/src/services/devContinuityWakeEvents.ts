/** In-process signal only. The authenticated bridge response is the durable source. */
import { readDevWakeBinding, DEV_WAKE_VPS_WORKER, type DevWakeBinding } from "./devChatGptWakeBindingService.js";
import { devWakeAttestationExpected } from "./devChatGptWakeEvidenceService.js";
export const DEV_CONTINUITY_WORKER = "openclaw-travelintrips-dev" as const;
export const DEV_DELL_CONTINUITY_WORKER = "openclaw-dell-chatgpt-wake-dev" as const;
export const DEV_PC2_CONTINUITY_WORKER = "openclaw-pc-worker-2" as const;
export type DevContinuityWakeWorker = typeof DEV_CONTINUITY_WORKER | typeof DEV_DELL_CONTINUITY_WORKER | typeof DEV_PC2_CONTINUITY_WORKER | typeof DEV_WAKE_VPS_WORKER;
export function isDevContinuityWakeWorker(value: unknown): value is DevContinuityWakeWorker {
  return value === DEV_CONTINUITY_WORKER || value === DEV_DELL_CONTINUITY_WORKER ||
    value === DEV_PC2_CONTINUITY_WORKER || value === DEV_WAKE_VPS_WORKER;
}

export interface DevContinuityWakeResult {
  parentWatchCommandId: string;
  ownerChannel: string;
  eventId: string;
  jobId: string;
  childCommandId: string;
  workerId: DevContinuityWakeWorker;
  status: "COMPLETED" | "FAILED";
  details: Record<string, unknown>;
  wakeBinding?: DevWakeBinding;
  claimAttemptDigest?: string;
  configRevision?: string;
}

type Listener = (result: DevContinuityWakeResult) => void | Promise<void>;
const listeners = new Set<Listener>();
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const event = /^[a-f0-9]{64}$/;
const channel = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,199}$/;
const job = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Call only with a command returned by the claim-token guarded terminal UPDATE
 * after its response transaction commits, or its persisted equivalent on restore.
 * Routing/correlation always comes from that command, never callback body fields.
 */
export function devContinuityResultFromCommittedCommand(input: {
  id: unknown;
  source: unknown;
  commandType: unknown;
  metadata: unknown;
  authenticatedWorkerId: string;
  status: "COMPLETED" | "FAILED";
  details: Record<string, unknown>;
}): DevContinuityWakeResult | null {
  if (input.source !== "ai-core" || input.commandType !== "EXTERNAL_AGENT_WORK" ||
      !isDevContinuityWakeWorker(input.authenticatedWorkerId) || !record(input.metadata)) return null;
  const metadata = input.metadata;
  if ((input.authenticatedWorkerId === DEV_DELL_CONTINUITY_WORKER ||
       input.authenticatedWorkerId === DEV_PC2_CONTINUITY_WORKER) &&
      !devWakeAttestationExpected(metadata)) return null;
  const wakeBinding = readDevWakeBinding(metadata["wakeBinding"]);
  if (metadata["wakeBinding"] !== undefined && (!wakeBinding ||
      wakeBinding.ownerChannel !== metadata["conversationId"] ||
      wakeBinding.targetConversationId !== metadata["targetConversationId"] ||
      wakeBinding.workerId !== input.authenticatedWorkerId)) return null;
  const vps = input.authenticatedWorkerId === DEV_WAKE_VPS_WORKER;
  const claimAttemptDigest = metadata["vpsWakeCompletedAttemptDigest"];
  const configRevision = metadata["vpsWakeConfigRevision"];
  if (vps && (!wakeBinding || (input.status === "COMPLETED" &&
      (!devWakeAttestationExpected(metadata) || typeof claimAttemptDigest !== "string" || !event.test(claimAttemptDigest) ||
       typeof configRevision !== "string" || !event.test(configRevision))))) return null;
  const binding = metadata["devContinuity"];
  if (!record(binding) || metadata["assignedClientId"] !== input.authenticatedWorkerId ||
      metadata["completedBy"] !== input.authenticatedWorkerId ||
      metadata["capability"] !== "chatgpt:wake" || metadata["explicitWorkerTarget"] !== true) return null;
  const parent = binding["parentWatchCommandId"];
  const owner = binding["ownerChannel"];
  const eventId = binding["eventId"];
  const jobId = binding["jobId"];
  if (typeof input.id !== "string" || !uuid.test(input.id) ||
      typeof parent !== "string" || !uuid.test(parent) ||
      typeof owner !== "string" || !channel.test(owner) || metadata["conversationId"] !== owner ||
      typeof eventId !== "string" || !event.test(eventId) || metadata["eventId"] !== eventId ||
      typeof jobId !== "string" || !job.test(jobId)) return null;
  return { parentWatchCommandId: parent, ownerChannel: owner, eventId, jobId,
    childCommandId: input.id, workerId: input.authenticatedWorkerId,
    status: input.status, details: input.details, ...(wakeBinding ? { wakeBinding } : {}),
    ...(vps && typeof claimAttemptDigest === "string" && typeof configRevision === "string" ? { claimAttemptDigest, configRevision } : {}) };
}

export function subscribeDevContinuityWakeResults(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function emitDevContinuityWakeResult(result: DevContinuityWakeResult): Promise<void> {
  // A failed subscriber cannot undo the committed worker result. Startup restore
  // replays this exact durable child response into the passive watch state.
  const outcomes = await Promise.allSettled([...listeners].map(listener => Promise.resolve().then(() => listener(result))));
  if (outcomes.some(outcome => outcome.status === "rejected")) {
    console.warn("[dev-continuity] Callback signal persistence deferred; durable bridge response remains available for recovery");
  }
}
