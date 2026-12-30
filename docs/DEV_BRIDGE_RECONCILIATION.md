# DEV Bridge Command Reconciliation

Status: source-only candidate; not deployed.
Scope: one stale, unclaimed GPT02 DELL DEV browser-wake command.
Base: Core-AI-Foundation develop at `5926b134a5c7041b8f625cb805a0bae143f0eaec`.

## SOP_READ
- Job: `DEV-BRIDGE-RECONCILIATION-20261229`
- Agent: ChatGPT (primary coder) with DeepSeek Chat as independent read-only reviewer via the dedicated DELL browser profile
- Read time: 2026-12-29 (Asia/Jakarta)
- Global policy: CST Global Development SOP v1.2.0, `CST-GLOBAL-DEVELOPMENT-SOP.md`, source commit `5926b134a5c7041b8f625cb805a0bae143f0eaec`
- Project guidance: `AGENTS.md` at the same base commit
- Communication contract: `docs/SOP_AI_CORE_CHATGPT_OPENCLAW_COMMUNICATION.md`, version 1.1
- Base: `develop` / `5926b134a5c7041b8f625cb805a0bae143f0eaec`

## Safety model

- The historical row in `ai_platform.ai_coding_bridge_commands` and all response rows remain immutable after reconciliation.
- Reconciliation is an append-only row in `ai_platform.ai_coding_bridge_reconciliation_ledger`.
- The only supported outcome is `CANCELLED_NOT_EXECUTED`; it is not a claim that the worker executed or delivered a result.
- Eligibility is fail-closed: exact DELL worker, GPT02 binding/profile, target conversation, event/correlation, attestation challenge, encoded instruction hash, exact bounded authority, one unconsumed ACK, no claim evidence, no linked task, `RECEIVED`, and minimum age.
- An Owner internal session with role `owner`, re-read from the user database by `requireAuth`, completed password-change gate, exact DEV host and same-origin POST is required to append the ledger row.
- The worker claim query excludes commands present in the ledger. The database command trigger rejects every UPDATE/DELETE to a reconciled command, including claim/status changes.
- The reconciliation transaction locks the command and its response rows before evaluating the ACK snapshot. A response trigger serializes new response inserts on the parent command row and rejects all response INSERT/UPDATE/DELETE after reconciliation.
- Duplicate recording is idempotent for the same command and snapshot fingerprint, including a concurrent same-fingerprint insert. A changed snapshot requires a new preview and is never silently accepted.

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
6. Apply `src/migrations/20261230_dev_bridge_reconciliation_owner_rpc.sql` manually to CST-DEV. It adds only service-role-executable public SECURITY INVOKER RPC wrappers; privileged functions stay in the non-exposed `ai_platform` schema and re-read the active Owner from `ai_platform.internal_users`.
6. Verify RLS/role access, unique command constraint, append-only ledger, command immutability, response mutation fence, and function owner/execute grants.
7. Deploy the exact reviewed candidate to DEV only, with production unchanged.
8. Verify the Owner preview endpoint against the original command. It must return the exact fingerprint and eligible decision.
9. Obtain/confirm the separate Owner authorization to append the reconciliation record. Submit the same fingerprint and an audit reason.
10. Verify the immutable ledger row and confirm the original command remains `RECEIVED` with its original ACK, while command and response mutation/worker claim are fenced.
11. Only then proceed to a new synthetic E2E command. Never replay the historical command.

## Rollback

- Do not delete ledger rows or restore worker eligibility for a reconciled command.
- If the application candidate must be rolled back, preserve the database ledger and all command/response mutation triggers. The fences must remain active even if older application code is restored.
- The migration is not routinely rolled back by dropping the table. Preserve its audit history.
- The migration's embedded rollback note permits removal only when the ledger is empty and after a separate reviewed DEV-only rollback.
- Do not apply this migration or route to PROD as part of this task.

## Evidence boundary

Local Vitest, typecheck and isolated PostgreSQL migration tests are not CI, deployed DEV verification, a signed receiver receipt, or an E2E callback. Report each stage separately.
