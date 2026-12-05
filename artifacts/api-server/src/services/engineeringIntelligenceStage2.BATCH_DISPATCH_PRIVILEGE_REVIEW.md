# Issue #1947 — B001 dispatch and batch-row RLS scope review

**Date:** 2026-12-05 | **Environment:** CST-DEV only | **Severity:** HIGH / SECURITY GATE | **State:** DOCUMENTATION / NO_GO

This is a read-only catalog review. No batch/job/outbox rows were read, no status/evidence/lease changed, no claim/ACK/dispatch performed, no DDL or grant changed. Preserve Batch 001-06 and all earlier B001-01..05 evidence.

## A. Confirmed effective runtime capability

Live CST-DEV PostgreSQL catalog shows `aicore_dev_runtime` has direct SELECT, INSERT, UPDATE and DELETE privileges on:
- `public.autonomous_batches` (RLS enabled, FORCE RLS false; owner postgres);
- `public.autonomous_batch_jobs` (RLS enabled, FORCE RLS false; owner postgres);
- `public.autonomous_batch_dispatch_outbox` (RLS disabled; owner postgres).

For the first two tables, there are **permissive FOR ALL RLS policies explicitly assigned to `aicore_dev_runtime`**:
- `b00106_keep_existing_core_batch_jobs` on `autonomous_batch_jobs`: `USING (true) WITH CHECK (true)`;
- `b00106_keep_existing_core_batches` on `autonomous_batches`: `USING (true) WITH CHECK (true)`.

Therefore, for this runtime role, RLS currently provides **no row-level restriction** on either batch table. Combined with table DML grants, it can insert/update/delete all batch and job rows, subject to ordinary constraints. Job columns include `status`, `assigned_worker`, `ai_task_id`, `core_task_id`, `checkpoint`, `evidence`, `bridge_job_id` and `bridge_callback_id`. This is a real capability, not proof of a modification. No row contents were queried.

The role is configured in the live `core-ai-dev` container, so the capability is in the runtime's effective privilege envelope. It is not an isolated DBA-only privilege.

## B. Dispatch outbox gate can be bypassed by direct DML

`public.autonomous_batch_dispatch_outbox` has no RLS and no custom triggers. Runtime has SELECT/INSERT/UPDATE/DELETE. Its checks only enforce:
- foreign keys to existing batch/job and trigger-job keys;
- `job_key <> trigger_job_key`;
- status in `PENDING / CLAIMED / DELIVERED / FAILED`;
- unique key `(batch_id, job_key)`.

Three SECURITY INVOKER functions are executable by `aicore_dev_runtime`:
- `autonomous_batch_enqueue_verified_successor`: validates trigger job PASS with evidence, next job PENDING, ordering and no running/partial/failed/blocked jobs before enqueue;
- `autonomous_batch_claim_dispatch`: claims pending/expired row and creates lease token;
- `autonomous_batch_confirm_dispatch`: requires the lease token, unexpired lease and matching queued bridge callback before marking DELIVERED.

But because the same role can issue direct DML on the no-RLS outbox, it can bypass those function checks, including lease-token and successor-evidence conditions. No actual direct write was attempted.

### Aggregate operational readback only

A SELECT aggregate (no batch/job keys or row payloads returned) found **4 outbox rows, all status DELIVERED**, with creation timestamps between 1–3 December 2026. No PENDING or CLAIMED row was observed at that snapshot. No batch job rows or evidence were read. Function usage statistics were unavailable because `track_functions=none`; this is not proof the functions are unused.

## C. Source/ownership gap

- Active local Core-AI Foundation checkout at deployed repository commit `695a787eb911944a0839fc220c5be681c6d047fe` did not contain the exact policy names `b00106_keep_existing_core_batch_jobs` or `b00106_keep_existing_core_batches` in the scanned tracked source.
- The policy origin is **unresolved**: it may be in another repository, an out-of-band SQL change, or a different deployment artifact. Do not infer manual application without provenance.
- No migration is being applied or replayed. Before any remediation, locate the authoritative migration, its intended service role, all current consumers and rollback.

## D. Impact and required gate

The current policy permits the shared AI Core runtime to modify protected B001 batch/job evidence and dispatch state. This directly conflicts with the invariant that unrelated Engineering Intelligence work must preserve B001-06 and earlier B001 PASS/ACK evidence. The audit did **not** inspect any protected row, so it makes no claim that B001-06 has been changed.

Required before Stage 2 can pass:
1. Identify why `aicore_dev_runtime` was given FOR ALL true policies on both batch tables; map all legitimate service consumers and role connection sources.
2. Replace shared broad policy with a purpose-specific writer identity and exact batch/job/transition constraints; isolate B001-06 writer from general AI Core runtime. Do not change existing data.
3. Remove direct outbox DML from generic runtime after a dedicated narrow broker/role and consumer cutover are independently tested. Enforce lease and evidence checks at the only write boundary.
4. Add catalog regression checks that fail if any generic runtime receives broad `USING(true) WITH CHECK(true)` on batch/job/outbox tables.
5. Test negative cases on disposable cloned tables/roles only: generic runtime cannot alter protected job status/evidence/lease; cannot insert a successor without PASS evidence; cannot mark delivered without matching lease; cannot delete batch/job rows; exact authorized writer can perform only its scoped transition.
6. Obtain authenticated Super Admin approval and independent cryptographic reviewer sign-off before any migration or role/grant change.

**Gate:** `BATCH_JOB_RLS_ALL_ROWS_FOR_AICORE_CONFIRMED` / `OUTBOX_NO_RLS_DIRECT_DML_CONFIRMED` / `B001_PROTECTED_EVIDENCE_NOT_READ_OR_MUTATED` / `POLICY_SOURCE_PROVENANCE_UNRESOLVED` / `SUPERADMIN_APPROVAL_NOT_RECORDED` / `IMPLEMENTATION_NO_GO` / `MERGE_NO_GO` / `DEPLOY_NO_GO`.

No B001, GPT02, database, worker, PROD or application state changed.
