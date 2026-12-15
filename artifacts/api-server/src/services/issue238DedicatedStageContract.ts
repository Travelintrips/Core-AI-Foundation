/**
 * Source-only staging transaction boundary for Issue #1994 / #238.
 * Not an HTTP route, DB adapter, permit issuer, claim, or worker dispatch.
 * Runtime integration requires a separately reviewed, authorized custodian.
 */
import { ISSUE238_QA_TESTS, type TrustedReservedPair } from "./issue238QaOwnerOriginContract.js";
import { CST_DEV_PROJECT } from "./engineeringOwnerOtpCore.js";
import { resolveEngineeringOwnerSession, type EngineeringSessionPorts } from "./engineeringOwnerSession.js";
import { ISSUE238_RESERVED_TASK_STATE } from "./issue238TaskLifecycleFence.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SOURCE = "issue238-dedicated-owner-stage" as const;
const WAITING = ISSUE238_RESERVED_TASK_STATE;
const PURPOSE = "issue238-pg17-disposable-qa";
const MARKER = "issue238QaPurpose";

export class Issue238StageDenied extends Error {
  constructor(reason: string) { super(reason); this.name = "Issue238StageDenied"; }
}

/**
 * Server-only inputs for the existing Owner resolver, never HTTP JSON.
 * The dedicated scope/enablement and expected identity require independent
 * release-custodian configuration. No route or live binding is supplied.
 */
export type DedicatedStageIdentityBoundary = Readonly<{
  enabled?: boolean;
  appEnv: string | undefined;
  projectRef: string | undefined;
  scope: string;
  expectedOwnerId: number;
  /** Captured by a separately reviewed authenticated transport. */
  bearer: string | undefined;
  cookie?: string;
  existingSession: EngineeringSessionPorts;
}>;

type StageIntent = Readonly<{ requestId: string; selectedTest: string }>;
type StageKey = Readonly<StageIntent & { ownerId: number }>;

/**
 * A joined snapshot read inside the SAME transaction as any reservation.
 * The storage adapter must derive these fields from authoritative persisted
 * records, not from HTTP input, caller-supplied UUIDs or a generic worker.
 * No claim tokens, credentials, signatures or permits belong in this result.
 */
export type StageSnapshot = Readonly<{
  requestId: string;
  ownerId: number;
  selectedTest: string;
  source: string;
  environment: string;
  state: string;
  taskId: string;
  taskState: string;
  commandId: string;
  commandTaskId: string | null;
  commandState: string;
  commandMetadata: unknown;
}>;

export interface DedicatedStageTransaction {
  /**
   * Return existing matching reservation or create the dedicated reservation
   * and its pair atomically, with UNIQUE owner/request identity, locking and
   * FK enforcement. The adapter must never enqueue runnable ordinary work.
   * It must throw on conflicting intent; no overwrite, no repair-by-upsert.
   */
  reserveOrRead(key: StageKey): Promise<StageSnapshot | null>;
}
export interface DedicatedStageStore {
  /** Commit only after callback success; reject/rollback on any exception,
   * including commit failure. No actual adapter is shipped here. */
  transaction<T>(callback: (tx: DedicatedStageTransaction) => Promise<T>): Promise<T>;
}

export type DedicatedStageDependencies = Readonly<{
  /** Independently configured server boundary; not derived from request JSON. */
  identity: DedicatedStageIdentityBoundary;
  store: DedicatedStageStore;
}>;

function deny(reason: string): never { throw new Issue238StageDenied(reason); }
function uuid(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }
function parseIntent(input: unknown): StageIntent {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).sort().join(",") !== "requestId,selectedTest") deny("EXACT_STAGE_INTENT_REQUIRED");
  const row = input as Record<string, unknown>;
  if (!uuid(row.requestId) || typeof row.selectedTest !== "string" ||
      !ISSUE238_QA_TESTS.includes(row.selectedTest)) deny("INVALID_STAGE_INTENT");
  return Object.freeze({ requestId: row.requestId, selectedTest: row.selectedTest });
}
/**
 * Authenticate each call using the existing canonical Owner identity. This
 * returns only the internal numeric user ID, not an OTP, consent or permit.
 * A source-only candidate is never authority to enable the live boundary.
 */
async function ownerContext(boundary: DedicatedStageIdentityBoundary): Promise<number> {
  const id = boundary?.expectedOwnerId;
  const bearer = boundary?.bearer;
  const ports = boundary?.existingSession;
  if (!boundary || boundary.enabled !== true || boundary.appEnv !== "development" ||
      boundary.projectRef !== CST_DEV_PROJECT || boundary.scope !== "issue238:stage" ||
      !Number.isSafeInteger(id) || id <= 0 || !ports || ports.expectedOwnerId !== id ||
      boundary.cookie !== undefined || typeof bearer !== "string" ||
      bearer.length < 48 || bearer.length > 4096 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(bearer)) {
    deny("DEDICATED_OWNER_CONTEXT_REQUIRED");
  }
  // Deliberately reuse the genuine resolver; no caller-supplied resolution
  // function or fallback to cookie, role flags, or previous approval.
  const resolved = await resolveEngineeringOwnerSession(undefined, bearer, ports);
  if (!resolved || resolved.method !== "VERIFIED_HUB_GOOGLE_BEARER" ||
      resolved.sessionToken !== bearer || resolved.owner.id !== id ||
      resolved.owner.role !== "owner" || resolved.owner.accountType !== "internal" ||
      resolved.owner.status !== "active" || resolved.owner.mustChangePassword !== false) {
    deny("DEDICATED_OWNER_CONTEXT_REQUIRED");
  }
  return resolved.owner.id;
}
function validateSnapshot(row: StageSnapshot | null, key: StageKey): TrustedReservedPair {
  if (!row || row.requestId !== key.requestId || row.ownerId !== key.ownerId ||
      row.selectedTest !== key.selectedTest) deny("AUTHORITATIVE_STAGE_INTENT_MISMATCH");
  if (row.source !== SOURCE || row.environment !== "dev" || row.state !== WAITING ||
      row.taskState !== WAITING || row.commandState !== WAITING) deny("NON_RUNNABLE_STAGE_REQUIRED");
  if (!uuid(row.taskId) || !uuid(row.commandId) || row.taskId === row.commandId ||
      row.commandTaskId !== row.taskId) deny("DURABLE_PAIR_LINK_REQUIRED");
  const metadata = row.commandMetadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
      !Object.prototype.hasOwnProperty.call(metadata, MARKER) ||
      (metadata as Record<string,unknown>)[MARKER] !== PURPOSE) deny("DEDICATED_QUARANTINE_REQUIRED");
  // Staged commands cannot carry a pre-existing worker claim or permit.
  for (const name of ["claimToken", "claimedBy", "claimLeaseExpiresAt", "assignedClientId", "permit", "ownerApproval"]) {
    if (Object.prototype.hasOwnProperty.call(metadata, name)) deny("UNEXPECTED_EXECUTION_METADATA");
  }
  if (Object.keys(metadata).length !== 1) deny("UNREVIEWED_STAGE_METADATA");
  return Object.freeze({ commandId:row.commandId, jobId:row.taskId, source:SOURCE, state:WAITING, selectedTest:key.selectedTest });
}

/**
 * Candidate service for a future reviewed adapter. Authentication precedes
 * all storage access. A bad joined snapshot throws inside the transaction.
 * This returns identity only after commit; it never authorizes execution.
 */
export async function reserveIssue238Stage(
  input: unknown, deps: DedicatedStageDependencies,
): Promise<TrustedReservedPair> {
  const ownerId = await ownerContext(deps.identity);
  const intent = parseIntent(input);
  const key = Object.freeze({ ...intent, ownerId });
  return deps.store.transaction(async tx => validateSnapshot(await tx.reserveOrRead(key), key));
}
