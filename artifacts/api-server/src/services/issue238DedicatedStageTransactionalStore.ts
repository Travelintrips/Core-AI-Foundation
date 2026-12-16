/**
 * Source-only transaction adapter for #1994. An independently authorized
 * PostgreSQL driver/transaction host and dedicated persistence repository
 * must be supplied by the release custodian. No runtime binding, pool,
 * queue SQL, credentials, issuer or dispatch is provided here.
 */
import {
  inspectIssue238StageSnapshotForReview,
  type DedicatedStageStore, type DedicatedStageTransaction, type StageSnapshot,
} from "./issue238DedicatedStageContract.js";

type StageKey = Parameters<DedicatedStageTransaction["reserveOrRead"]>[0];

export interface DedicatedPgTransactionHost<Tx> {
  /** Resolve ONLY after commit; reject on rollback or uncertain commit. */
  transaction<T>(callback: (tx: Tx) => Promise<T>): Promise<T>;
}
export type DedicatedPgReservationRepository<Tx> =
  (tx: Tx, key: StageKey) => Promise<StageSnapshot | null>;

/**
 * Require review-only readback validation inside the driver's transaction.
 * Exactly one awaited reservation is allowed. A swallowed repository or
 * validation error still rejects the transaction. Shape checks do not prove
 * authoritative persistence or grant execution authority. No uncertain retry.
 */
export function createDedicatedStageTransactionalStore<Tx>(
  host: DedicatedPgTransactionHost<Tx>,
  repository: DedicatedPgReservationRepository<Tx>,
): DedicatedStageStore {
  if (!host || typeof host.transaction !== "function" ||
      typeof repository !== "function") throw Error("DEDICATED_TRANSACTION_PORT_REQUIRED");
  return Object.freeze({
    async transaction<T>(callback: (tx: DedicatedStageTransaction) => Promise<T>): Promise<T> {
      return host.transaction(async client => {
        let active = true, used = false, settled = false, failed = false;
        let pending: Promise<StageSnapshot | null> | undefined;
        const tx: DedicatedStageTransaction = Object.freeze({
          reserveOrRead(key: StageKey): Promise<StageSnapshot | null> {
            if (!active || used) {
              failed = true;
              const rejection = Promise.reject<never>(Error("DEDICATED_TRANSACTION_CALL_DENIED")); void rejection.catch(() => {}); return rejection;
            }
            used = true;
            const requested = Object.freeze({
              requestId: key.requestId, selectedTest: key.selectedTest, ownerId: key.ownerId,
            });
            pending = Promise.resolve().then(() => repository(client, requested))
              .then(result => {
                inspectIssue238StageSnapshotForReview(
                  { requestId: requested.requestId, selectedTest: requested.selectedTest },
                  requested.ownerId, result,
                );
                return result;
              }).then(
                result => { settled = true; return result; },
                error => { failed = true; settled = true; throw error; },
              );
            // Keep a rejected unawaited call from escaping the transaction.
            void pending.catch(() => {});
            return pending;
          },
        });
        try {
          const result = await callback(tx);
          if (!used || !settled || failed) throw Error("DEDICATED_TRANSACTION_INCOMPLETE");
          return result;
        } finally {
          active = false;
          // Drain the single operation before the driver commits/rolls back.
          // The original callback/repository failure is not converted to PASS.
          if (pending && !settled) {
            try { await pending; } catch { /* transaction already rejected */ }
          }
        }
      });
    },
  });
}
