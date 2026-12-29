# DEV Bridge Command Reconciliation

Status: source-only candidate; not deployed.
Scope: one stale, unclaimed GPT02 DELL DEV browser-wake command.
Base: Core-AI-Foundation develop at `5926b134a5c7041b8f625cb805a0bae143f0eaec`.

## SOP_READ
- Job: `DEV-BRIDGE-RECONCILIATION-20261229`
- Agent: ChatGPT (primary coder/self-reviewer for this ChatGPT-channel task)
- Read time: 2026-12-29 (Asia/Jakarta)
- Global policy: CST Global Development SOP v1.2.0, `CST-GLOBAL-DEVELOPMENT-SOP.md`, source commit `5926b134a5c7041b8f625cb805a0bae143f0eaec`
- Project guidance: `AGENTS.md` at the same base commit
- Communication contract: `docs/SOP_AI_CORE_CHATGPT_OPENCLAW_COMMUNICATION.md`, version 1.1
- Base: `develop` / `5926b134a5c7041b8f625cb805a0bae143f0eaec`

## Safety model

- The historical row in `ai_platform.ai_coding_bridge_commands` and all response rows remain immutable from this workflow.
- Reconciliation is an append-only row in `ai_platform.ai_coding_bridge_reconciliation_ledger`.
- The only supported outcome is `CANCELLED_NOT_EXECUTED`; it is not a claim that the worker executed or delivered a result.
- Eligibility is fail-closed: exact DELL worker, GPT02 binding/profile, target conversation, event/correlation, attestation challenge, encoded instruction hash, bounded authority, one unconsumed ACK, no claim evidence, no linked task, `RECEIVED`, and minimum age.
- An Owner internal session with role `owner`, completed password-change gate, exact DEV host and same-origin POST is required to append the ledger row.
- The worker claim query excludes commands present in the ledger. It uses the same command-row lock as the Owner record transaction, preventing a claim/reconciliation race.
- Duplicate recording is idempotent for the same command and snapshot fingerprint. A changed snapshot requires a new preview and is never silently accepted.

## Required activation order

The claim query references the ledger table. Therefore the DEV migration must be applied and verified **before** deploying the application source that contains the claim fence. Do not deploy code first.

1. Review the exact source SHA and migration with the required repository reviewers.
2. Obtain separate Owner approval for the CST-DEV database migration.
3. Apply `src/migrations/20261229_dev_bridge_reconciliation_ledger.sql` only to the verified CST-DEV project.
4. Verify RLS, `service_role` schema/table grants, unique command constraint, UPDATE/DELETE/TRUNCATE rejection, and the database trigger that rejects PROCESSING for reconciled commands.
5. Deploy the exact reviewed candidate to DEV only, with production unchanged.
6. Verify the Owner preview endpoint against the original command. It must return the exact fingerprint and eligible decision.
7. Obtain/confirm the separate Owner authorization to append the reconciliation record. Submit the same fingerprint and an audit reason.
8. Verify the immutable ledger row and confirm the original command remains `RECEIVED` with its original ACK, but is now excluded by the claim fence.
9. Only then proceed to a new synthetic E2E command. Never replay the historical command.

## Rollback

- Do not delete ledger rows or restore worker eligibility for a reconciled command.
- If the application candidate must be rolled back, preserve the database claim-fence trigger. It blocks a reconciled command from entering PROCESSING even if an older application build no longer contains the query-level NOT EXISTS. The append-only ledger and database trigger must remain in place.
- The append-only ledger migration is not rolled back by dropping the table. Preserve its audit history.
- Do not apply this migration or route to PROD as part of this task.

## Evidence boundary

Local Vitest, typecheck and isolated PostgreSQL migration tests are not CI, deployed DEV verification, a signed receiver receipt, or an E2E callback. Report each stage separately.
