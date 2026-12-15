/**
 * Source-only staging transaction boundary for Issue #1994 / #238.
 * Not an HTTP route, DB adapter, permit issuer, claim, or worker dispatch.
 * Runtime integration requires a separately reviewed, authorized custodian.
 */
import { ISSUE238_QA_TESTS, type TrustedReservedPair } from "./issue238QaOwnerOriginContract.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SOURCE = "issue238-dedicated-owner-stage" as const;
const WAITING = "AWAITING_OWNER_APPROVAL" as const;
const PURPOSE = "issue238-pg17-disposable-qa";
const MARKER = "issue238QaPurpose";

export class Issue238StageDenied extends Error {
  constructor(reason: string) { super(reason); this.name = "Issue238StageDenied"; }
}

/** Must be resolved by a trusted server-side session/authorization adapter. */
export type DedicatedOwnerContext = Readonly<{
  principalId: string;
  role: "owner";
  environment: "dev";
  scope: "issue238:stage";
}>;

type StageIntent = Readonly<{ requestId: string; selectedTest: string }>;
type StageKey = Readonly<StageIntent & { ownerId: string }>;

/**
 * A joined snapshot read inside the SAME transaction as any reservation.
 * The storage adapter must derive these fields from authoritative persisted
 * records, not from HTTP input, caller-supplied UUIDs or a generic worker.
 * No claim tokens, credentials, signatures or permits belong in this result.
 */
export type StageSnapshot = Readonly<{
  requestId: string;
  ownerId: string;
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
  /** Independently authenticated owner context; not derived from request JSON. */
  getOwnerContext: () => Promise<DedicatedOwnerContext | null>;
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
function ownerContext(value: DedicatedOwnerContext | null): DedicatedOwnerContext {
  if (!value || !uuid(value.principalId) || value.role !== "owner" ||
      value.environment !== "dev" || value.scope !== "issue238:stage") deny("DEDICATED_OWNER_CONTEXT_REQUIRED");
  return Object.freeze({ principalId:value.principalId, role:value.role, environment:value.environment, scope:value.scope });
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
  const owner = ownerContext(await deps.getOwnerContext());
  const intent = parseIntent(input);
  const key = Object.freeze({ ...intent, ownerId: owner.principalId });
  return deps.store.transaction(async tx => validateSnapshot(await tx.reserveOrRead(key), key));
}
