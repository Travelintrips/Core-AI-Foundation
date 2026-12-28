# CST-DEV Owner Review Decision Receipt v1

Status: SOURCE IMPLEMENTED / REGRESSION VERIFICATION REQUIRED / NOT DEPLOYED / NO_GO.

## Purpose and authority

This implementation adds the existing Owner email-OTP step-up decision flow for CST-DEV. It records only one of:

- `APPROVED_DESIGN_ONLY`
- `REVISE`
- `REJECTED`

Every receipt has purpose `DESIGN_ONLY`. The API response always reports `releaseDecision=NO_GO`. This receipt cannot authorize implementation, merge, deployment, production promotion, worker dispatch, receiver activation or database mutation.

The Owner receipt is separate from the OpenClaw reviewer receipt. It does not satisfy, replace, fabricate or change the OpenClaw advisory verifier contract. Reviewer identity/run references and report digests are advisory evidence; they are not cryptographic signatures or proof of provider identity. The receipt payload digest is an integrity check, not a digital signature or non-repudiation.

## Server-owned target binding

The browser supplies only:

- the review ID already pinned by the server;
- the server-derived opaque `targetVersion` returned by the pending endpoint;
- the Owner's requested decision.

The server reads the exact review evidence from the **single shared DEV registry**
`ai_platform.owner_review_active_target`. The registry is empty by default and
contains the pinned review ID, source SHA, manifest/report SHA-256, reviewer run
reference and verdict. The database assigns a new random revision on each
insert/update, even if the evidence tuple is identical. No per-process
`OWNER_REVIEW_TARGET_*` environment values are used as authority.

The pending-review endpoint displays the pinned target and its database revision.
The server binds the opaque version to the complete target/revision using a
dedicated HMAC domain. It rejects a stale version even when the review ID is
unchanged, a review ID mismatch, malformed hashes, missing evidence or an approval
decision when the advisory verdict is not `PASS_SOURCE_ONLY`. Browser-supplied
hashes and reviewer metadata are not accepted.

A restricted fixed-query database function acquires a transaction-held SHARE lock
on the target row. The challenge issue, activation and confirmation transactions
use the same function, and the database independently locks and checks the
revision during the corresponding transitions. Rotation or deletion must wait
for in-flight transaction completion, or the transaction observes the new
revision and rejects the stale challenge. All application replicas must use this
same DEV database. The runtime role has no write authority on the target registry.

Provisioning/rotating the single target row is a separate, explicit DEV
administrative action after independently verifying the exact evidence. No
target row is seeded by the migration or API. Do not execute this migration or
provision an active target as part of source review.

## Owner interface boundary

This PR implements the authenticated DEV API and persistence layer only; it does not add a new Owner-facing page. The existing internal frontend must call the pending-target and CSRF endpoints, display the pinned evidence and decision scope, then call the challenge and confirmation endpoints. Until that UI integration and a separate DEV deployment are approved, no real Owner OTP can be requested through the product UI.

## Required DEV configuration

All are fail-closed requirements:

- `APP_ENV=development`
- `OWNER_REVIEW_ALLOWED_ORIGIN`: exact canonical HTTPS origin only (for example `https://dev.cstlogistic.co.id`, including a non-default port when used). Credentials, path, query, fragment, trailing slash, non-HTTPS schemes and noncanonical spellings are rejected.
- `OWNER_REVIEW_OTP_PEPPER`: dedicated random secret with at least 32 UTF-8 bytes. Do not reuse `SESSION_SECRET`, API keys, SMTP credentials or any other secret.
- a separately provisioned shared target row in the DEV database.

No secret or active target row is provisioned by this source-only change. If any required value is absent or invalid, no challenge is issued.

## Flow

1. Existing internal authentication middleware resolves the current internal user. The route requires active internal role `owner`, password-change completion, the exact configured HTTPS origin and a session-bound CSRF token.
2. The Owner reads `GET /internal/owner-review/pending` and `GET /internal/owner-review/csrf` in the same-origin session. Both responses are `no-store`.
3. The Owner requests a challenge with `POST /internal/owner-review/challenges`, sending only `reviewId`, `targetVersion` and `decision`, plus `x-cst-owner-csrf`.
4. The server locks and verifies the shared target, locks and re-reads the Owner row including password-change requirement, invalidates a previous active challenge for that same revision, generates an eight-digit OTP and a random nonce, and stores only HMAC/fingerprint values for confidential challenge material, initially with no transport acceptance. The challenge expires after five minutes according to the PostgreSQL clock and permits at most five attempts. In addition, the service locks the Owner row before issuing or confirming challenges and enforces a shared rolling 15-minute budget across all challenges for the same Owner and exact review/source revision: no more than five failed OTP guesses counted by their database-recorded verification timestamps in the rolling 15-minute window, and no more than eight challenge issuances. Replacing a challenge invalidates the prior code but does not reset the accumulated failed-guess or issuance budget. The Owner-row lock serializes this accounting across application replicas using the shared DEV database.
5. The existing email transport sends the code to the email address re-read from the current Owner row. A transport `ok=true` means accepted by the transport, not proven delivery. The email includes the exact target revision, manifest/report digests, reviewer run and verdict. The challenge becomes eligible only after transport acceptance has been recorded; if sending fails, invalidation is attempted, but even a cleanup failure leaves the challenge ineligible.
6. The Owner confirms with `POST /internal/owner-review/challenges/confirm`, sending only the challenge ID and OTP with the same session-bound CSRF header.
7. The transaction locks the shared target first, then Owner, then challenge row (consistent lock order); it revalidates Owner status/role/password-change flag/email/session/source bindings, the current target revision, transport acceptance, attempt count and DB-time expiry. It inserts one immutable receipt and consumes the challenge atomically. A unique revision index prevents a second receipt for the same source/manifest/reviewer-report digest tuple.

8. If a committed confirmation response is lost, retrieve the receipt using `GET /internal/owner-review/receipts/:challengeId` in the same authenticated Owner session; no OTP replay or new receipt is required. Both confirmation and readback return the exact `payloadCanonical` string and `payloadSha256` alongside the parsed receipt, so clients can hash its UTF-8 bytes directly.

## Storage and integrity

Migration:
`artifacts/api-server/src/migrations/20261227_dev_owner_review_decision_receipts.sql`

Tables:

- `ai_platform.owner_review_active_target`: singleton DEV target with database-generated rotating revision; no runtime writes.
- `ai_platform.owner_review_otp_challenges`: short-lived challenge state; stores HMAC and fingerprints, never plaintext OTP or raw session cookie.
- `ai_platform.owner_review_decision_receipts`: append-only Owner decision receipt.

This is a fresh-install migration, not an idempotent schema repair: any pre-existing protected table, index or function aborts the migration before changes, even when administrator-owned, so inline constraints cannot be skipped. Use the migration ledger to prevent replay; never create these protected tables using Drizzle schema push. Separately authorize reconciliation of legacy or partial objects. The receipt stores canonical JSON text and SHA-256 over those exact bytes. Database triggers reject UPDATE, DELETE and TRUNCATE on the receipt table. Deferred constraints require the matching consumed challenge and receipt in the same transaction, reconstruct the only allowed canonical JSON from typed row values, compare exact text and digest (rejecting duplicate keys, alternate encodings and whitespace), and block mutation of terminal challenges. Transition guards check actual database time, target revision and attempts for activation/consumption even for direct service-role SQL. Table RLS is enabled; before re-granting the allowlist, the migration revokes broad default privileges from the runtime role, PUBLIC, anon and authenticated. The shared ai_platform schema ACL is never modified or constrained to feature-specific roles: existing runtime USAGE is a migration prerequisite, unrelated schema access is preserved, and any missing privilege requires separately authorized administration. Protected table, column and function ACLs still fail closed. The challenge policies allow only SELECT, INSERT and UPDATE (not DELETE); `service_role` receives only the restricted target lock function, challenge SELECT/INSERT and state-column UPDATE, and receipt SELECT/INSERT. Effective inherited privileges or privileges reachable through PostgreSQL 17 SET ROLE that violate the allowlist cause migration failure. This includes any browser-facing role that inherits or can assume runtime access. The migration also rejects role administration authority (including ADMIN-only memberships with INHERIT and SET disabled, superuser and CREATEROLE on the actor or an assumable role) and grant options on runtime object privileges, effective ownership of the containing schema/database or any protected table/trigger/lock function (newly created objects), and effective SET or ALTER SYSTEM privileges on session_replication_role; the restricted roles cannot delegate or acquire access through those paths. This is a point-in-time migration gate, not a guarantee against subsequent administrator changes; re-audit the role graph and ACLs before activation. The migration never changes role memberships; an authorized administrator must resolve a conflicting membership separately. The runtime role is trusted for OTP verification and transport acceptance; the database enforces state/target/payload consistency, not external delivery proof. Database superusers can still override database protections; do not claim cryptographic non-repudiation.

## Verification

Fast tests:

```sh
pnpm --filter @workspace/api-server exec vitest run \
  src/services/__tests__/internalAuthService.test.ts \
  src/routes/__tests__/owner-review-receipts.test.ts \
  src/services/__tests__/ownerReviewDecisionReceiptService.test.ts
```

Disposable PostgreSQL 17 integration:

```sh
OWNER_REVIEW_PG17_URL='<disposable-local-PG17-only>' \
OWNER_REVIEW_PG17_RUN_ID='<unique-run-id>' \
pnpm --filter @workspace/api-server exec vitest run \
  src/services/__tests__/ownerReviewDecisionReceiptService.pg17.test.ts
```

The integration test is skipped unless the explicit disposable test URL is provided. It additionally requires loopback host 127.0.0.1, database/user `qa`, PostgreSQL 17, superuser QA role, and a dedicated loopback port (default 55497; set `OWNER_REVIEW_PG17_PORT` when that port is occupied, matching the port in `OWNER_REVIEW_PG17_URL`), and the database comment marker `OWNER_REVIEW_PG17_TEST_RUN:<run-id>`. The operator must set that marker only on the disposable QA database before running tests. In that disposable fixture, use only the dedicated PostgreSQL backend port configured for this run, create the test roles `service_role`, `anon` and `authenticated`, grant existing `USAGE ON SCHEMA ai_platform` to `service_role`, and intentionally set `ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT ALL ON TABLES TO service_role, anon, authenticated` **before applying the candidate migration**. The suite verifies the broad default ACL exists and tests that DELETE/TRUNCATE and other unneeded privileges are removed. Twenty-two negative fixtures create fresh databases on the verified disposable PG17 instance and prove INHERIT-only, SET-only, ADMIN-only, indirect administrative and delegable ACL paths, schema/database ownership and trigger-suppression authority abort the migration and roll back all newly created Owner-review objects; pre-existing-object tests verify ownership, function bodies and an administrator-owned table lacking constraints are preserved on rejection. The grant-option fixture seeds a single otherwise allowed SELECT with grant option just before the unchanged ACL gate in the disposable migration transaction. A separate positive fixture confirms pre-existing PUBLIC and unrelated-role schema ACL/access remain unchanged while protected-object access is denied. A missing-runtime-schema-USAGE fixture proves rollback without expanding shared access. Test-only memberships, roles and databases are removed before continuing. Test environment stubs are restored at teardown. It runs the application using the restricted service role, not the QA superuser. The disposable fixture must also provision the existing `ai_platform.internal_users` Owner identity table and verify that `service_role` has SELECT on `internal_users` and EXECUTE on the fixed SECURITY DEFINER Owner-row lock function, with no UPDATE privilege on `internal_users`; do not broaden shared-schema ACLs or grant browser roles access to the Owner table merely to make the test pass. If the existing DEV role/RLS contract cannot provide that access, stop and obtain a separate database review rather than weakening the migration's ACL checks. Never point it at a live or shared database. The PG17 run verifies Owner revalidation/demotion, HMAC-only storage, one-time consume/replay denial, concurrent consume serialization, five-attempt lockout, session binding, expiry, rollback after receipt insertion, replacement of an earlier active challenge, stale evidence, pending transport, cross-Owner isolation, revision race, receipt readback, direct invalid receipt insertion, shared-target rotation/locking and no runtime target writes, noncanonical payload rejection, direct expiry/attempt checks and password-change revalidation, caller-controlled search-path isolation, consistent Unicode email readback normalization and rejection after an email change.

## Deployment and release boundary

This PR does not run the migration, set environment variables, send an OTP, create a real receipt, alter a live database, activate a worker, modify a receiver, change a gateway, merge, deploy or touch PROD.

Before any DEV deployment, obtain separate approval for:

1. the DEV-only migration;
2. provisioning the dedicated OTP pepper and exact origin;
3. provisioning or rotating the reviewed singleton target via authorized DEV database administration (no runtime write privilege);
4. verifying the existing Owner email and email transport configuration;
5. running the full disposable PG17 suite and the application CI.

Even after a valid Owner design receipt is created, the decision remains design-only and the release gate remains NO_GO until all independent OpenClaw and release-governance gates are satisfied.
