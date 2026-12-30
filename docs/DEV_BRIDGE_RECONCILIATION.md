# DEV Bridge Command Reconciliation

Status: PR #2064 and follow-up PR #2069 merged; DEV deployment and targeted CST-DEV privilege verification PASS.
Scope: DEV-only Owner-gated reconciliation for a stale, unclaimed GPT02 DELL browser-wake command. No real reconciliation record has been created; the ledger remains empty.
Deployed develop SHA: `77858d70df390f147d476fbd64184db647a8cfba`.
PROD baseline and post-deployment SHA: `1539dea1bdb833dcb28c6fd9ad03a4120320a9ec` (unchanged).

## SOP_READ
- Job: `DEV-BRIDGE-RECONCILIATION-20261229`
- Agent: ChatGPT (primary coder) with DeepSeek Chat as independent read-only reviewer via the dedicated DELL browser profile
- Read time: 2026-12-29 (Asia/Jakarta)
- Global policy: CST Global Development SOP v1.2.0, `CST-GLOBAL-DEVELOPMENT-SOP.md`, source commit `5926b134a5c7041b8f625cb805a0bae143f0eaec`
- Project guidance: `AGENTS.md` at the same base commit
- Communication contract: `docs/SOP_AI_CORE_CHATGPT_OPENCLAW_COMMUNICATION.md`, version 1.1
- Historical SOP_READ base: `develop` / `5926b134a5c7041b8f625cb805a0bae143f0eaec` (read baseline; not the deployed commit)

## Safety model

- The historical row in `ai_platform.ai_coding_bridge_commands` and all response rows remain immutable after reconciliation.
- Reconciliation is an append-only row in `ai_platform.ai_coding_bridge_reconciliation_ledger`.
- The only supported outcome is `CANCELLED_NOT_EXECUTED`; it is not a claim that the worker executed or delivered a result.
- Eligibility is fail-closed: exact DELL worker, GPT02 binding/profile, target conversation, event/correlation, attestation challenge, encoded instruction hash, exact bounded authority, one unconsumed ACK, no claim evidence, no linked task, `RECEIVED`, and minimum age.
- An Owner internal session with role `owner`, re-read from the user database by `requireAuth`, completed password-change gate, exact DEV host and same-origin POST is required to append the ledger row.
- The worker claim query excludes commands present in the ledger. The database command trigger rejects every UPDATE/DELETE to a reconciled command, including claim/status changes.
- **Current locking protocol:** Owner reconciliation first acquires the shared transaction advisory gate `(2075, 20261230)`, then locks only the per-command fence row. It reads command/response/actor state with READ COMMITTED MVCC and does not take command/response tuple locks. Every protected command/response writer acquires the same gate in a BEFORE STATEMENT trigger before row-level mutation; after the gate is acquired, the per-command fence serializes reconciliation and immutable-state checks reject changes to reconciled history. Native checkpoint ACK takes the same gate and uses `FOR UPDATE OF c, r NOWAIT`; SQLSTATE `55P03` returns `CHECKPOINT_BUSY_RETRY` rather than waiting on a tuple lock while holding the gate.
- Duplicate recording is idempotent only when command, snapshot fingerprint, outcome, reason, Owner user ID, and normalized Owner email all match the existing ledger row, including a concurrent same-fingerprint insert. A replay with a different reason or actor returns `ALREADY_RECONCILED`; a changed snapshot requires a new preview and is never silently accepted.
- **Historical protocol (superseded):** the earlier implementation locked command/response rows and relied on response inserts serializing on the parent command row. Do not use that lock-order description for current incident diagnosis or migration verification.

## Migration handling — DEV ONLY

ADR-006 specifies hand-written SQL migrations applied manually; there is no automatic migration runner. This file remains in the repository migration directory for consistency with ADR-006, but it is a one-off DEV-only migration.

- Target project ref: `xssrfshdrtdfupgqwfdw`.
- Apply only with `SUPABASE_DATABASE_URL_DEV` after verifying the active project in Supabase Dashboard.
- Never add this file to the production migration inventory and never run it with `SUPABASE_DATABASE_URL`.
- The production migration runbook inventory remains unchanged.
- Migration owner is expected to be the `postgres` role; the migration pins trigger-function ownership to `postgres` and grants explicit execution to `service_role`.
- Current CST-DEV read-only role inspection showed `postgres` and `service_role` have `rolbypassrls=true`; re-check the actual runtime principal before activation.

## Required activation order

The claim query references the ledger table. Therefore the DEV migration must be applied and verified **before** deploying the application source that contains the claim fence. Do not deploy code first.

1. Review the exact source SHA and migration with the required repository reviewers.
2. Obtain separate Owner approval for the CST-DEV database migration.
3. Verify the Supabase Dashboard project ref is exactly `xssrfshdrtdfupgqwfdw`; use only `SUPABASE_DATABASE_URL_DEV`.
4. Apply `src/migrations/20261229_dev_bridge_reconciliation_ledger.sql` manually to CST-DEV.
5. Apply `src/migrations/20261230_dev_bridge_reconciliation_owner_rpc.sql` manually to CST-DEV. It adds only service-role-executable public SECURITY INVOKER RPC wrappers; privileged functions stay in the non-exposed `ai_platform` schema and re-read the active Owner from `ai_platform.internal_users`.
6. Apply `src/migrations/20261230_dev_bridge_reconciliation_preview_rpc.sql` manually to CST-DEV. It adds a read-only SECURITY DEFINER snapshot function and public SECURITY INVOKER wrapper, executable only by `service_role`. The API invokes it only after the authenticated Owner route gates pass. It does not grant runtime SELECT or change RLS policies.
7. In the same dedicated CST-DEV migration session, set `ai_core.dev_migration_authorized = 'true'` and apply `scripts/migrations/20261108_gpt02_dev_recovery_reservations.sql`. Verify its ownership/RLS preconditions; this migration creates the reservation schema only and does not create a reservation or dispatch work.
8. Keep the same explicitly authorized DEV session and apply `scripts/migrations/20261108_gpt02_dev_recovery_lineage_lease.sql`. Verify the reservation table owner, RLS state, lineage constraints and triggers.
9. Keep the same explicitly authorized DEV session and apply `scripts/migrations/20261109_gpt02_dev_generic_claim_candidate_barrier.sql`. Verify the runtime has no SELECT on either recovery table and the generic claim exclusion is installed.
10. Quiesce all CST-DEV bridge writers, confirm the exact reviewed migration SHA, and apply `src/migrations/20261230_dev_bridge_reconciliation_p1_hardening.sql` manually. This is the final migration in the sequence: it first commits revocation of direct ledger INSERT, then in a second transaction installs the global write gate, backfills and verifies the per-command fence, and updates the Owner record RPC. It uses a 10-second lock timeout and fails closed.
11. Before unquiescing writers, verify: all six Owner RPC signatures exist; public wrappers are owned by `postgres`; `service_role` has the required EXECUTE privileges; no application principal (including inherited membership or `SET ROLE service_role`) has effective EXECUTE; `service_role` has no direct ledger INSERT; every command has exactly one fence; fence state agrees with the ledger; append-only/RLS and command/response immutability remain enabled. Confirm ordinary bridge DML serializes behind the shared gate, and the native ACK path uses `FOR UPDATE ... NOWAIT` and returns `CHECKPOINT_BUSY_RETRY` rather than waiting on a pre-locked command/response row while holding the gate.
12. Deploy the exact reviewed candidate to DEV only, with production unchanged. Unquiesce bridge writers only after the post-migration checks pass.
13. Verify the Owner preview endpoint against the original command. It must return the exact fingerprint and eligible decision.
14. Obtain/confirm the separate Owner authorization to append the reconciliation record. Submit the same fingerprint and an audit reason.
15. Verify the immutable ledger row and confirm the original command remains `RECEIVED` with its original ACK, while command and response mutation/worker claim are fenced.
16. Only then proceed to a new synthetic E2E command. Never replay the historical command.

## Rollback

- Do not delete ledger rows or restore worker eligibility for a reconciled command.
- If the application candidate must be rolled back, preserve the database ledger and all command/response mutation triggers. The fences must remain active even if older application code is restored.
- The hardening migration commits table-level and column-level direct ledger INSERT revocations in phase 1 **before** checking for residual effective privileges in phase 2. If phase 2 detects an inherited capability such as membership in `pg_write_all_data`, phase 2 rolls back while phase-1 revocations remain committed. Keep bridge writers quiesced and fail closed; remove the out-of-scope predefined-role membership through a separately authorized role change, verify effective table/column INSERT is absent, then resume/reapply the reviewed phase-2 migration. Do not restore direct `service_role` ledger INSERT as a workaround.
- If phase 2 or later DDL fails for any other reason, keep direct INSERT revoked and the bridge fail-closed; diagnose and resume/reapply the reviewed migration after confirming its idempotent preconditions.
- Native checkpoint ACK does not wait on pre-locked command/response tuples while holding the advisory gate. SQLSTATE `55P03` from its `NOWAIT` read maps to `CHECKPOINT_BUSY_RETRY`; retry the ACK after the competing writer commits.
- The migration is not routinely rolled back by dropping the table. Preserve its audit history.
- The migration's embedded rollback note permits removal only when the ledger is empty and after a separate reviewed DEV-only rollback.
- Do not apply this migration or route to PROD as part of this task.

## Deployment and database closeout — 2026-12-30

- PR #2064 merged; PR #2069 merged after independent `bizportal` approval and the required OpenClaw advisory check passed.
- CI Verify, PostgreSQL integration, build, test suite, TypeScript checks, and Fast DEV Verify passed for merge commit `77858d70df390f147d476fbd64184db647a8cfba`.
- Hostinger DEV deployment completed successfully. Public `https://dev.cstlogistic.co.id/api/healthz` returned HTTP 200 and the exact deployed SHA matched the merge commit. DEV frontend asset returned HTTP 200; anonymous dashboard access returned HTTP 401; authoritative DEV DNS resolved to the configured DEV VPS.
- PROD health remained HTTP 200 and PROD SHA remained `1539dea1bdb833dcb28c6fd9ad03a4120320a9ec` before and after the DEV deployment.
- Read-only CST-DEV catalog audit confirmed all four Owner RPC functions exist; `service_role` can execute them; `aicore_dev_runtime`, `anon`, and `authenticated` cannot. Runtime has no SELECT/INSERT/UPDATE/DELETE privilege on the ledger; RLS is enabled; append-only ledger triggers and command/response mutation fences are present.
- Ledger row count is 0. No real Owner reconciliation was submitted, no synthetic positive transaction was fabricated, and no Final ACK exists for a positive transaction.
- Supabase migration inventory lists the ledger migration but not the Owner RPC file. The Owner RPC objects are present in the live database and verified by catalog inspection. Do not hand-edit `supabase_migrations.schema_migrations`; reconcile this inventory through the approved migration procedure if required by the repository's ADR-006 process.

## Evidence boundary

Local tests, CI, deployed DEV health/SHA checks, database privilege inspection, signed receiver receipts, and positive-transaction Final ACK are distinct evidence classes. This closeout establishes source merge, CI, DEV deployment, and database privilege state only. It does not claim a real reconciliation, a signed receiver receipt, a positive transaction, or Final ACK.
