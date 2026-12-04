# Issue #1947 — CST-DEV effective privilege and Owner-approval boundary audit

**Date:** 2026-12-05 | **Target:** Supabase CST-DEV `xssrfshdrtdfupgqwfdw` | **Scope:** SELECT-only catalog audit / documentation | **Decision:** REVIEW BLOCKER / NO_GO

This is a read-only security finding. No GRANT/REVOKE, RLS, DDL, table rows, OAuth pairings, Owner challenges, approvals, worker or dispatch rows were changed or read. No function was invoked. It is not an authorization to change database privileges. Protect GPT02-1782, B001-06, B001-01..05 and PROD.

## A. Effective runtime role is broader than the coding-task schema

Live catalog confirms:
- `aicore_dev_runtime`: `LOGIN` runtime identity used by the running `core-ai-dev` container's DEV DB configuration (only the parsed username was observed; no credential value was read).
- Role membership: `aicore_dev_runtime` inherits `qris_gmail_dev_runtime` with `INHERIT OPTION=true`, `SET OPTION=true`, no admin option. This membership grants effective `USAGE` on `sport_center`; it does not grant schema CREATE there.
- `aicore_dev_runtime` has schema `USAGE+CREATE` on both `ai_platform` and `public`. It is not superuser, not `BYPASSRLS`, and not owner of the task table.
- Direct effective privileges on `ai_platform` include DML on **25 tables**; RLS is enabled on 21 of those. Four DML-capable tables have no RLS: `ai_core_chat_inbox_messages` (INSERT), `ai_core_mcp_event_deliveries` (INSERT/UPDATE), `ai_core_mcp_event_subscriptions` (INSERT/UPDATE), and `mcp_oauth_pairings` (SELECT/INSERT/UPDATE/DELETE).
- `ai_platform.mcp_oauth_pairings` is owned by `postgres`, RLS disabled, and includes OAuth state such as pairing code, status, client ID, redirect URI, approved user ID/time, scope, resource and expiry. No rows were read.

### Public-schema default ACL and effective grants

Catalog `pg_default_acl` for objects created by `postgres` in `public` grants `aicore_dev_runtime`:
- future tables: SELECT, INSERT, UPDATE, DELETE;
- future sequences: SELECT, UPDATE, USAGE;
- future functions: EXECUTE.

The role also has CREATE on `public`. This is an active **future privilege-expansion policy**, not merely historical per-table grants. It explains direct DML ACL entries for **843 existing public tables**.

RLS nuance:
- 842 of those 843 public tables currently have RLS enabled.
- Only **17** have a policy applicable to `aicore_dev_runtime` or its inherited role/PUBLIC; only **8** have an applicable write policy. For tables with RLS but no applicable policy, PostgreSQL defaults to deny. Therefore the 843 ACL grants do **not** prove unrestricted access to all 843 tables.
- One public table with DML privileges has RLS disabled: `public.autonomous_batch_dispatch_outbox`.

## B. Unprotected autonomous dispatch outbox

Live catalog:
- `public.autonomous_batch_dispatch_outbox`, owner `postgres`, RLS disabled, no custom triggers.
- `aicore_dev_runtime` has SELECT, INSERT, UPDATE and DELETE directly; grantor is `postgres`.
- Columns include `batch_id`, `job_key`, `trigger_job_key`, `status`, `created_at`, `delivered_at`, `lease_token`, `lease_until`.
- Three SECURITY INVOKER functions are executable by `aicore_dev_runtime`: `autonomous_batch_claim_dispatch`, `autonomous_batch_confirm_dispatch`, and `autonomous_batch_enqueue_verified_successor`. Their source bodies include job-state, evidence, sequence, bridge status and lease-token checks.
- Because the same runtime has direct table DML and the table has no RLS, direct SQL can bypass those function-level checks. This is a **verified capability gap**, not evidence of a dispatch was forged or any job was actually changed. No rows/functions were touched.

**Required remediation proposal (not applied):** make the outbox write path purpose-bound. Consider a dedicated role with only necessary function execution and no direct table DML; use a narrowly scoped SECURITY DEFINER broker with fixed search_path and exact batch/job/lease checks, or enforce row-level policies. Ensure no caller can forge `DELIVERED` or successor rows directly. Do not revoke grants until existing dispatch consumers and service dependencies have been inventoried and tested.

## C. Cross-domain SECURITY DEFINER execution

1. `public.resolve_customer_portal_finance_config(integer,text,text,date)` is SECURITY DEFINER, owner `postgres`, search_path `pg_catalog, public`, and explicitly grants EXECUTE to `aicore_dev_runtime`. Its returned shape includes bank account number/name, payment configuration and COA mapping fields. The function body applies company/config/effective-date predicates, but this remains a cross-domain finance data access path for the AI runtime. It was **not executed** and no finance rows were read.
2. `sport_center.x904_apply_first_daily_checkin(text)` is SECURITY DEFINER, owner `postgres`, fixed search_path `pg_catalog, sport_center`, and EXECUTE is granted to **PUBLIC**. Because the runtime inherits `qris_gmail_dev_runtime` which has `USAGE` on `sport_center`, `has_function_privilege` confirms the AI runtime can execute it. The function can create/correct a daily X904 gym check-in after checking the exact device, date, active membership, device user role, confirmed payment and earliest scan. This is a cross-domain business action outside an obvious AI coding-task responsibility. No invocation or attendance change was performed.
3. `public.guard_canonical_settlement_match_root`, `sync_sport_payment_entry_metadata` and `sync_sport_payment_to_accounting` are trigger functions, not normal direct-call business endpoints. Their EXECUTE ACL is present, but direct trigger invocation is not being claimed. `public.resolve_customer_portal_finance_config` is the callable data-returning function in this set.

**Required remediation proposal (not applied):** separate database identities by business purpose (AI Core, QRIS/Gmail, Sport Center, Finance/Customer Portal). Remove unrelated inherited schema/function access from the AI runtime only after verifying actual service consumers. Revoke PUBLIC EXECUTE from business-effect functions unless explicitly required, granting it only to intended callers. Audit SECURITY DEFINER functions with writable search-path schemas and ensure referenced objects are qualified or protected.

## D. Existing GPT02 Owner approval ledger is purpose-bound, not an Engineering Intelligence approval anchor

Live catalog shows:
- Both `gpt02_owner_approval.gpt02_relock_owner_approval_challenges` and `gpt02_relock_owner_approval_decisions` are owned by `gpt02_relock_owner_approval_owner`, RLS enabled **and FORCE RLS**.
- `aicore_dev_runtime` has INSERT/SELECT/UPDATE on challenge rows and INSERT/SELECT on decision rows under RLS policies scoped to `GPT02_RELOCK_CST_DEV`, DEV, the CST-DEV project and fixed worker principal.
- Challenge trigger enforces immutable challenge fields, PENDING→CONSUMED/EXPIRED transition and expiry rules. Decision trigger is append-only and verifies a consumed matching challenge, scope, worker, Owner identity fields, manifest hash and literal `FRESH_CST_HUB_SIGNED_GOOGLE_OWNER_SESSION` approval method.
- The database constraints require `signed_session_sha256` to be 64 lowercase hex characters, but the inspected trigger does not cryptographically verify that hash/signature against an independently held signer key or a Google session. The DB policies permit the runtime role to insert a challenge with scoped metadata and later insert a matching APPROVED decision. The application/API may enforce live Owner session/signature verification before issuing those writes; that route-level enforcement has **not** been established by this catalog audit.

**Decision:** this GPT02-specific approval ledger must not be reused for Engineering Intelligence. A new Engineering Intelligence Owner decision needs a separate purpose-bound identity, server-verified fresh Owner session, independent reviewer provenance, nonce/manifest binding, and a durable receipt verified on readback. Do not infer that a string marker or syntactically valid hash is a cryptographic signature.

## E. Current task table is more constrained than the broader role

The live task table `ai_platform.ai_coding_tasks`:
- owner `postgres`; RLS enabled; not FORCE;
- runtime not owner, not superuser, `BYPASSRLS=false`;
- runtime has table/column UPDATE grants but current active UPDATE policy is only `aicore_dev_runtime_update_test_task` for a single legacy test task;
- no active broad `aicore_dev_runtime_reconcile` UPDATE policy on `ai_coding_tasks`. Historical migration `20261017_dev_runtime_reconcile_rls.sql` still contains a broad `USING(true) WITH CHECK(true)` policy and must not be re-applied without review.
- This does not negate the separate risks in Sections A–D.

## F. Stage-2 acceptance blockers and next safe steps

1. Map why the AI runtime needs 843 public table ACLs, PUBLIC/default EXECUTE grants, CREATE on public, direct OAuth-pairing CRUD, the unprotected dispatch outbox, and the QRIS role membership.
2. Trace all actual consumers of the outbox functions and table, finance resolver, X904 function, and OAuth pairing operations. Read-only source/call-graph only; do not invoke them.
3. Propose a least-privilege role separation matrix and rollback plan. Use disposable DB roles/tables for negative tests; do not mutate the shared CST-DEV grants.
4. Review GPT02 Owner approval route-level verification separately, preserving the existing ledger and protected jobs. Do not re-use it for Issue #1947.
5. Continue the full external writer and migration inventory. The prior 163 SQL / 432 script counts are path counts only; the earlier lazy-blob scan was cancelled, so full writer coverage remains uncertified.

**Gate:** `CST_DEV_EFFECTIVE_PRIVILEGE_SCOPE_EXPANDED` / `UNPROTECTED_OUTBOX_DIRECT_DML_CONFIRMED` / `CROSS_DOMAIN_FUNCTION_EXECUTION_CONFIRMED` / `OWNER_APPROVAL_DB_TRIGGER_NOT_CRYPTO_VERIFIER` / `APP_ROUTE_VERIFICATION_PENDING` / `SUPERADMIN_APPROVAL_NOT_RECORDED` / `IMPLEMENTATION_NO_GO` / `MERGE_NO_GO` / `DEPLOY_NO_GO`.

No database, application, Docker, dispatch, approval, PROD or protected GPT02/B001 state changed.

## G. MCP OAuth service-consumer trace and source/live-schema mismatch (bounded)

A **VPS repository checkout** at `/opt/core-ai-dev` HEAD `695a787eb911944a0839fc220c5be681c6d047fe` was inspected; this is **not proven byte-identical to the running `core-ai-dev` container image**. The following source identities were fetched at that checkout:
- `aiCoreMcpPairingService.ts`, blob `8ecc4976f76076145c3c8960de100ed98334bf4c`: uses the backend `pool` to SELECT/INSERT/UPDATE/DELETE `ai_platform.mcp_oauth_pairings` (expired-row cleanup, new pairing, approval update and retrieval).
- `ai-core-mcp-oauth.ts`, blob `01069397326c5aec4794bb81a9b0789b81fd59d8`: its pair-approval POST calls `resolveSessionUser(req)`; that helper calls `verifySessionToken`, looks up the internal user, and requires `status='active'` and `accountType='internal'` before calling `approveMcpOauthPairing`. This is source-level route authorization evidence, **not proof that the deployed container is running this exact route**.
- `aiCoreMcpEventWebhookService.ts`, blob `a168784ebbb12f2a23e7e598e6790264fadf9d7d`, and `aiCoreChatInboxService.ts`, blob `5ebe53bbd5823019d3a76078c590c9a0b05b9364`, also use the shared DB client to perform DML on the MCP event subscription/delivery and chat inbox tables.

Live catalog readback confirms `anon` and `authenticated` have **no direct SELECT or INSERT** on the four internal tables (`mcp_oauth_pairings`, MCP event subscriptions, MCP event deliveries, chat inbox). The no-RLS state is therefore not proof of direct anonymous Data API exposure. It does mean the privileged backend role is the main enforcement boundary for those server-side tables.

**Migration drift / compatibility issue:** source migration `20261007_ai_core_internal_rls.sql` (blob `4675dabd6ea5d8c233edb7785943699d0f474739`) says ENABLE RLS and creates `service_role_only` policies for those tables, whereas live catalog shows RLS disabled and no policies on the four tables. The same source service uses the `aicore_dev_runtime` pool, not a confirmed `service_role` connection. Blindly replaying that migration could break the current backend service, while leaving the current state preserves broad direct runtime DML. The correct action is a **separately reviewed least-privilege migration plan**, not a blind migration replay.

No pairing rows, OAuth codes, user records or inbox/event payloads were read. No OAuth endpoint or service was called.
