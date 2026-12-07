# Issue #1947 — CST-DEV least-privilege target architecture and safe migration plan

**Date:** 2026-12-05 | **Target:** CST-DEV only (`xssrfshdrtdfupgqwfdw`) | **Type:** design-only | **Decision:** PROPOSED / NOT AUTHORIZED

This document proposes the target state after the read-only findings in the companion audit documents. It is not executable SQL, a deployment instruction, a database migration, a credential rotation request, or permission to change any live role, grant, bucket, container, worker, batch, GPT02 record or PROD system.

## 1. Security objectives

1. No general API, worker, reader or canary process uses PostgreSQL `postgres`, `service_role`, or another `BYPASSRLS` identity. Storage operations should prefer authenticated Supabase JWTs plus object-scoped Storage RLS. Any unavoidable privileged admin operation must be a short-lived, separately invoked migration/broker task with an exact allowlist—not a persistent general API process.
2. No generic AI Core runtime has broad `public` default privileges, schema CREATE outside its own controlled namespace, or inherited access to QRIS/Gmail, Sport Center or Finance functions.
3. B001 batch/job state and dispatch outbox can be changed only by a purpose-specific writer through narrowly constrained state transitions. General runtime cannot directly modify protected evidence, lease or delivery state.
4. Owner approvals are cryptographically verified at the application trust boundary and independently evidenced; a database text marker/hash-format check is not treated as signature verification.
5. Supabase service-role credentials are isolated to a narrow server-side broker for the operations that truly require them. They are not placed in general task API/reader containers or browser bundles.
6. Payment proofs are private by default. Public access is available only through an explicit, time-limited bearer link that resolves to a signed URL.
7. Database TLS validates the server certificate chain.
8. Every migration has a parallel cutover, rollback and no-effect verification plan.

## 2. Proposed identity and permission matrix

Names below are **proposed logical roles**, not live roles and not instructions to create them. Final names, owners and grants must be validated against actual source consumers first.

| Identity | Purpose | Target capability | Explicitly prohibited |
|---|---|---|---|
| `ai_task_api_dev_login` | Main AI Task API | Login, read/write only to approved task tables and columns under company/task RLS | BYPASSRLS, CREATEDB, CREATEROLE, schema CREATE, direct batch/outbox DML, cross-domain function execution |
| `ai_task_batch_observer_dev` | Batch/reader canary | SELECT on explicitly scoped batch/job rows only | Login to general API, DML, BYPASSRLS, outbox access |
| `ai_task_b00106_failure_writer_dev` | Failure receipt only | Exact B001-06 PENDING→FAILED transition and allowed evidence fields only if separately approved | Other batch IDs/job keys, ACK issuance, dispatch, DELETE, batch metadata writes |
| `ai_task_b00106_ack_writer_dev` | ACK receipt only | Exact B001-06 ACK write path after its intended contract is proven | General task writes, other batch IDs, direct dispatch/outbox mutation |
| `ai_task_dispatch_broker_dev` | Dispatch claim/confirm/enqueue | EXECUTE only on a narrow verified broker; no direct outbox table DML | Arbitrary status/lease edits, successor creation without PASS evidence |
| `ai_task_storage_broker_dev` | Exceptional Storage operation only if RLS-scoped JWTs cannot satisfy a proven use case | Prefer authenticated Supabase JWTs plus object-scoped Storage RLS; otherwise a separately invoked, short-lived broker limited to one authorized object/path and audited | Persistent service-role key in general API containers; bucket administration at app startup; list/read across private objects |
| `ai_task_migration_dba_dev` | Approved schema migrations | Short-lived migration-only access, opened only for a reviewed change window | Long-running app environment; worker/reader use; routine application requests |
| `aicore_dev_runtime` | AI Core service only | Only AI Core-specific tables/functions after consumer map | QRIS/Gmail inheritance, Sport Center check-in, Customer Portal Finance, general public schema grants |
| `qris_gmail_dev_runtime` | QRIS/Gmail integration | Only the integration's own approved objects | Membership inherited by unrelated AI Core runtime |
| `ai_task_hostinger` | Legacy Hostinger connector | To be identified; no use until purpose and live consumer are verified | BYPASSRLS runtime use, broad batch/outbox DML |
| `postgres` / `service_role` | Platform administration | Supabase/platform maintenance and isolated privileged broker only | Any persistent task API, reader, worker, canary or browser-facing service |

The existing B001-06 NOLOGIN roles are useful building blocks, but their exact write contract must be proven. Live catalog shows `postgres` has membership edges to the ACK writer, failure writer and observer roles with `ADMIN OPTION=true` (but `SET OPTION=false` and `INHERIT OPTION=false`). This is an administrative grant-management path, not proof that `postgres` can `SET ROLE` to those identities. No runtime login should have ADMIN OPTION on any application role. Keep role-administration authority only in a separately controlled migration process; remove ADMIN OPTION from non-administrative principals only after dependency and rollback review. Do not assume a role is safe solely because it is NOLOGIN; membership, admin option, SECURITY DEFINER functions, grants and connection identity all matter. The observer role itself is LOGIN and needs a separate consumer inventory.

## 3. Findings that must be addressed

### A. Privileged DEV task containers
Six running Node API containers are configured with `postgres` / `postgres.<project-ref>` DB usernames. The role is LOGIN, BYPASSRLS, CREATEDB and CREATEROLE (not PostgreSQL SUPERUSER). Five use the CST-DEV pooler and one uses the direct CST-DEV database hostname. Their DB client source selects the DEV DSN and disables TLS certificate verification by default. Do not reset credentials or stop containers as an exploratory action.

### B. Service-role API credential
Two task API containers have `SUPABASE_SERVICE_ROLE_KEY_DEV` present. The key is used server-side by the Supabase client and bucket helpers; the service_role DB role has BYPASSRLS. Keep any remaining service-role use in a dedicated broker and remove it from generic API images only after all Storage/PostgREST call sites and upload/payment flows are mapped.

### C. Broad AI Core runtime
`aicore_dev_runtime` inherits `qris_gmail_dev_runtime`, has CREATE on `public` and `ai_platform`, broad direct DML ACLs and default ACL grants for future public tables, sequences and functions. It can execute the Customer Portal finance resolver and PUBLIC Sport Center X904 check-in function. Remove unrelated inheritance and grants only after independent service consumers have moved.

### D. Batch state and dispatch
The runtime has broad permissive `USING(true) WITH CHECK(true)` policies on `autonomous_batches` and `autonomous_batch_jobs`, plus direct DML on the no-RLS dispatch outbox. A direct DML path bypasses the evidence/lease checks in SECURITY INVOKER functions. The role `ai_task_hostinger` is another LOGIN/BYPASSRLS identity with public schema USAGE+CREATE and direct DML on 842 public tables, including batch/outbox. It has connection limit 10, no CREATEDB/CREATEROLE, and no session was observed in the catalog snapshot. No running container in the audited VPS inventory was configured with this role, and no active database session was observed at the catalog snapshot. This does not rule out an external Hostinger consumer. Treat it as a separate unresolved privileged identity; no application may adopt it until its owner, host, purpose, consumer and rollback are proven.

### E. Owner approval
The GPT02 Owner ledger is purpose-bound and has RLS/trigger protections, but its DB trigger does not cryptographically verify a Google Owner signature. No route-level verification for this exact GPT02 approval ledger was established in this audit. The separately inspected AI Core MCP OAuth pairing route is a different feature and is not evidence for GPT02 Owner approval. Do not reuse this ledger for Engineering Intelligence.

### F. Storage privacy
Live CST-DEV `payment-proofs` bucket is public with 301 objects, although application source requests `public:false` when creating it. The existing bucket is not reconciled. Storage router source has no `requireAuth` on upload/signed-download endpoints and parent `extractUser` is soft/non-blocking; current external Nginx ingress for these endpoints is not established. Preserve existing payment proof URLs until a private-bucket compatibility plan is tested.

## 4. Migration sequence — design gates only

### Phase 0 — freeze and preserve
- Keep all current containers, credentials, database rows and bucket settings unchanged.
- No password reset, role revoke, grant mutation, RLS change, bucket privacy toggle, deploy, restart or batch dispatch.
- Capture current service health, image IDs, container labels, DB role catalog and protected B001/GPT02 no-effect baseline without reading sensitive row payloads.

### Phase 1 — consumer and provenance inventory
- For every running task/Core AI container, map image digest, source hash, DB username, Supabase API key presence, pool name, startup migration flag, feature flags, port/ingress and owner.
- Trace all SQL statements and Supabase client calls by service identity. Distinguish the main API, Google auth-only candidate, Task183 reconciliation, Task189/190 candidates, reader canary, OpenClaw and Hostinger connector.
- Locate the authoritative source/migration for broad B001 RLS policies and the outbox grants. Current source checkout did not contain the live policy names.
- Map every service-role Storage/PostgREST call, all upload/download/delete flows, and all consumers of public payment-proof URLs.
- Confirm the actual running image matches the reviewed source before relying on route-level controls.

### Phase 2 — disposable-role and cloned-schema tests
- Create proposed roles only in a disposable clone/project first, not in shared CST-DEV.
- Test role inheritance, default ACLs, RLS, column grants, function EXECUTE and effective privileges.
- Negative tests: general API cannot write B001 batch/job rows, alter evidence/checkpoints/status, directly edit outbox, execute X904 check-in, or call unrelated finance resolver.
- Positive tests: the exact authorized task writer can perform only its intended scoped transition; dispatch broker rejects missing evidence, expired lease and mismatched bridge callback.
- Validate Owner signature using a separate public-key verifier and tamper/replay tests; never accept a text marker or hash shape alone.

### Phase 3 — parallel service cutover
- Provision new purpose-specific credentials in parallel with existing services.
- Deploy one service at a time to DEV, with read-only observation and exact DB username readback.
- Verify no privileged `postgres` or `service_role` identity remains in persistent task/reader containers.
- Verify each API health endpoint, pool startup/reconnect, storage upload, payment-proof OCR, WhatsApp signed-link flow, batch read and authorized receipt path.
- Keep previous service configuration available for immediate rollback; do not revoke old identities until all consumer checks pass.

### Phase 4 — privilege tightening
- Remove broad public default ACLs and generic public schema CREATE only after the service inventory proves no dependency.
- Remove `aicore_dev_runtime` membership in `qris_gmail_dev_runtime`; give each service its own role and schema/function scope.
- Remove direct outbox DML from generic runtime and enforce a single broker/policy boundary.
- Replace broad FOR ALL true batch policies with purpose-specific SELECT/UPDATE/INSERT rules tied to exact job identity and allowed transitions.
- Keep RLS enabled and test under the actual non-owner/non-BYPASSRLS runtime identity.

### Phase 5 — Storage privacy and route controls
- Build a new disposable private payment-proof bucket; validate upload, OCR, short-link generation, WhatsApp, revocation and expiry with synthetic objects. Select Option A (bounded residual access, short-lived signed URL) or Option B (per-request proxy revocation) and pass the Section 8.6 cache/revocation tests before migration.
- Migrate object references in a controlled dual-read window; do not mass-change the existing bucket before the compatibility test and Owner approval.
- Require hard authentication or one-time scoped upload tokens for generic storage upload and signed-download routes; preserve intentional public short-link semantics.
- Only then set the live payment-proofs bucket private under an approved migration with rollback and verification that no public URL flow is relied on.

### Phase 6 — TLS and final verification
- Validate Supabase pooler and direct DB CA chain from the exact runtime image; enable certificate verification only after disposable connection/reconnect tests.
- Re-run effective role membership, schema/table/function privileges, default ACL, RLS and BYPASSRLS checks.
- Re-run no-effect checks for B001-06 and all prior protected PASS/ACK evidence. Do not inspect or rewrite those records unnecessarily.
- Record CI, image digest, source commit, reviewer provenance, Owner approval and DB readback in the final release receipt.

## 5. Acceptance criteria

No phase is PASS until all relevant checks are evidenced:
- zero long-running task API/worker/reader containers configured as `postgres` or `service_role`;
- no task runtime role has BYPASSRLS, CREATEDB, CREATEROLE or broad schema CREATE;
- no broad public default ACL grants to generic AI runtime;
- no generic runtime inheritance into QRIS/Gmail, Sport Center or Finance roles;
- no generic runtime direct DML on batch/job/outbox tables;
- batch transitions enforce exact task/job identity, state machine, evidence and lease checks;
- Owner approval signature verified cryptographically and bound to nonce + manifest + environment + purpose;
- payment proofs private, with signed URLs and explicit authorization; generic storage routes hard-authenticated;
- TLS server certificate validation enabled and proven;
- B001/GPT02 and PROD state unchanged throughout DEV cutover; rollback path verified;
- reviewer evidence available for Owner inspection, fresh Owner email OTP step-up and an append-only decision receipt with a verifiable SHA-256 integrity digest.

## 6. Current decision

`SIMPLE_OWNER_EMAIL_OTP_DESIGN_ACCEPTED` / `REVIEWER_EVIDENCE_ADVISORY_ONLY` / `NO_REVIEWER_SIGNER_REQUIRED` / `NO_APPROVAL_SIGNER_REQUIRED` / `OWNER_AUTHENTICATED_RECEIPT_NOT_IMPLEMENTED` / `NO_LIVE_PRIVILEGE_CHANGES` / `NO_CREDENTIAL_ROTATION` / `NO_BUCKET_MUTATION` / `NO_CONTAINER_RESTART` / `B001_GPT02_PRESERVED` / `IMPLEMENTATION_NO_GO` / `MERGE_NO_GO` / `DEPLOY_NO_GO`.

This plan intentionally stops before any production-like mutation. It requires an explicit Owner decision on payment-proof privacy and a separate authorization for each DEV cutover.

## 7. Additional implementation detail required before any future approval

### Service-role separation roadmap
- First migrate Storage user flows to authenticated Supabase JWTs and Storage RLS policies scoped by bucket, owner/company, and exact object path. The API should request signed upload/download URLs only after proving the caller owns or is authorized for that object.
- Move bucket creation, listing and policy administration out of application startup and into an approved migration/deployment workflow. The ordinary API must not call listBuckets/createBucket.
- Remove SUPABASE_SERVICE_ROLE_KEY_DEV from task API container environments after the authenticated Storage flow is verified on a disposable bucket. No persistent general-purpose service-role broker is the default design.
- If a specific operation cannot be expressed with RLS, require a separate threat-model and Owner exception: a short-lived isolated function with a fixed operation allowlist, one object path bound to a verified user/task, strict size/MIME checks, no arbitrary bucket/object list, no caller-supplied storage bucket, audit receipt and automatic expiry. This exception is not an open-ended service-role API.
- Validate that the app's custom internal JWT is not treated as a Supabase Auth JWT. If a Supabase JWT is needed, issue it through an approved identity exchange or use a server-side short-lived broker; never fabricate trusted auth.uid claims.

### Simple Owner approval contract

Use the existing internal Owner account and existing login. Treat `internal_session` only as a locator; because password, email magic-link, DEV device-login and local DEV-login can issue the same cookie shape, require a fresh email OTP for every approval method. Send only to the email re-read from the current internal-user row.

Bind the OTP challenge to the current Owner ID, DB-derived email fingerprint, server-computed session fingerprint, exact review/source/manifest digest, project, environment, decision and one-time nonce. Use DB-time expiry, attempt limits, rate limits and atomic single-use consumption. Email send failure is fail-closed. No password reset, TOTP, new Owner account or new identity provider.

The reviewer supplies read-only evidence only: exact source and file digests, run/session reference, tool/method, verdict, findings, timestamp and report SHA-256. The reviewer does not sign, issue authority or hold a dedicated signing key. Its identity/run metadata is not cryptographic proof and is not represented as OS-level isolation. The Owner must inspect the actual report and evidence; the executor cannot approve its own work.

After valid OTP confirmation, store an append-only decision receipt containing Owner identity reference, OTP step-up metadata, exact decision scope, source/manifest hashes, reviewer evidence digest, nonce hash, DB timestamp and verifier version. Canonicalize the payload and calculate SHA-256 over its exact bytes. This digest is an integrity check, **not a digital signature** and not cryptographic non-repudiation. No separate Owner approval signer or reviewer signer is required. The dedicated receipt ledger—not best-effort `ai_audit_logs`—is authoritative. Its writer has INSERT-only access; no UPDATE/DELETE. A database superuser can still rewrite both payload and digest, which must remain an explicit limitation.

Detailed flow, OTP controls, evidence format, receipt fields and synthetic acceptance tests are specified in `engineeringIntelligenceStage2.OWNER_REVIEWER_ATTESTATION_PROTOCOL.md`. The protocol is design-only and has not been implemented.

### B001 role administration and safe use
- The current postgres ADMIN OPTION membership edges on the three B001 roles must be included in the admin threat model. The B001 roles are not safe merely because some are NOLOGIN.
- The observer role is LOGIN and SELECT-only at the checked batch tables; verify its exact host, user and intended reader before retaining it.
- The ACK writer currently has no direct INSERT/UPDATE privilege on the checked batch/job/outbox tables; do not label it an effective ACK writer until its actual write path is identified.
- The failure writer has a narrow RLS transition for B001-06 PENDING→FAILED and column UPDATE privileges on status/checkpoint/evidence/updated_at; verify actual consumer, column contract and proof validation before use.
- No generic runtime or application role may hold ADMIN OPTION on these roles. Role-admin operations belong to the isolated migration authority and must be logged/reviewed.

## 8. Concrete verification and migration contracts (still design-only)

### 8.1 Owner approval and reviewer-evidence flow

**A. Owner identity and email step-up**
- Reuse the existing authenticated internal session and exact current Owner/Super Admin account. Re-read the user row and verify current status, account type and role on every request.
- Do not assume Google OIDC is the deployed Owner login. The inspected `internal-auth.ts` supports password, email magic-link, DEV mTLS device and local DEV login; all can issue the same `internal_session` shape.
- Treat every session as a locator only. Require a fresh one-time email OTP for every session method, sent only to the email re-read from the internal-user row. The Owner ID, email, role, project, environment and requested digests are derived server-side.
- Bind OTP to Owner ID, current email fingerprint, server-computed session fingerprint, exact source SHA, manifest/report digest, CST-DEV project/environment, selected decision and one-time nonce.
- Require CSRF, exact HTTPS Origin, DB-time expiry, attempt/rate limits, same-session confirmation and atomic one-time consumption. Email send failure returns fail-closed. No TOTP, password reset, new account or new identity provider.

**B. Reviewer evidence**
- The reviewer supplies the exact reviewed source/document digests, read-only tool/method, run reference, verdict, findings, timestamp and report digest.
- Reviewer output is advisory evidence, not a signature or authorization. Do not require or provision reviewer signing keys. Do not claim cryptographic or OS-level reviewer/executor isolation.
- The Owner inspects the actual review report and supporting evidence before approving. A reviewer verdict by itself never authorizes a change.

**C. Owner decision receipt**
- On valid Owner OTP, write an append-only receipt bound to the exact decision, source/manifest hashes, reviewer evidence digest, project/environment, Owner ID, nonce hash, DB timestamp and verifier version.
- Canonicalize the exact payload and store its SHA-256 digest. This is an integrity digest, not a digital signature or non-repudiation proof. No separate approval-issuer key is required.
- The dedicated receipt ledger is authoritative; generic best-effort `ai_audit_logs` is not. The receipt writer must have INSERT-only access, with no UPDATE/DELETE. A database superuser can still rewrite both payload and digest; retain this limitation in the threat model.
- `APPROVED_DESIGN_ONLY` never means implementation, merge or deploy approval. Each later implementation scope needs a separate explicit Owner decision and fresh nonce.

This is a target contract only. No OTP was sent, no receipt was created, no table/route/key was provisioned and no database or application configuration was changed.

### 8.1.1 Simple Owner/reviewer protocol addendum

The complete simplified protocol is specified in `engineeringIntelligenceStage2.OWNER_REVIEWER_ATTESTATION_PROTOCOL.md`. It replaces the previous two-signer design. No reviewer signer, approval signer, new Windows account, separate signer process, KMS/HSM or new infrastructure is required by this design.

The draft modules remain unmounted. Do not wire them into the runtime until the simple OTP and append-only receipt design has been independently reviewed and a separate implementation authorization is recorded.

### 8.2 Service-role removal sequence

1. Remove bucket provisioning from API startup. A deployment migration provisions bucket names, privacy flags, size limits and MIME policies.
2. For browser/user uploads, issue short-lived signed upload URLs under an authenticated Supabase JWT and a Storage RLS policy bound to user/company + one object path. The JWT must be a genuine Supabase Auth token; the AI Task custom session JWT is not interchangeable.
3. For downloads, require a verified owner/tenant relationship and generate a short-lived signed URL only for that exact object. Do not expose generic arbitrary-path signing.
4. For deletes, require the same object ownership check and a one-object DELETE policy. Payment-proof short-link token remains opaque, hashed at rest, single-purpose, expiring and revocable.
5. If any flow cannot be expressed with Supabase Auth + Storage RLS, document the exact operation and use a separately invoked, short-lived KMS-backed broker. It must accept only a pre-authorized object ID/path resolved server-side; callers cannot supply arbitrary bucket/path. It must not expose listBuckets/createBucket or generic Storage admin methods.
6. Remove SUPABASE_SERVICE_ROLE_KEY_DEV from both task API containers only after all old routes have migrated and tests prove no upload/OCR/WhatsApp/portal dependency remains. Verify no browser bundles, source maps, logs or API responses contain the key. Do not rotate the key until a parallel cutover and rollback are proven.

### 8.3 B001 role membership and authority

- The catalog snapshot shows postgres is a member of ai_task_b00106_ack_writer_dev, ai_task_b00106_failure_writer_dev and ai_task_b00106_observer_dev with ADMIN OPTION=true, SET OPTION=false, INHERIT OPTION=false. This is a role-administration relationship; it is not an observed application session or proof that postgres executed a B001 role.
- The design does not require granting any B001 role to a general runtime. The privileged migration administrator remains separate and must not be present in an API/worker environment. No application runtime gets ADMIN OPTION.
- The ACK writer has no DML on public autonomous_batch_jobs/autonomous_batches/outbox, but it does have INSERT on ai_task_bridge.job_events and column-level UPDATE on ai_task_bridge.jobs for status, callback_received_at, result_verified_at and updated_at. Its RLS policy is scoped to one fixed B001-06 bridge job, WAITING_FOR_ACK→COMPLETED, and requires callback_received_at/result_verified_at to be non-null. The INSERT policy allows kind=CALLBACK_ACK and sender<>gpt02-dev. There are no user-defined triggers on ai_task_bridge.jobs or job_events; the DB policy does not cryptographically verify the callback or prove those timestamps came from an external verifier. The role is NOLOGIN and has no application membership observed (only postgres has ADMIN OPTION); it is a dormant prepared capability, not an observed active writer.
- The failure writer has column-level UPDATE on public.autonomous_batch_jobs for status/checkpoint/evidence/updated_at under a fixed B001-06 PENDING→FAILED RLS transition. It also has column-level UPDATE on ai_task_bridge.jobs for status/result_summary/updated_at under a fixed bridge-job RUNNING→FAILED transition, plus INSERT on ai_task_bridge.job_events limited by RLS to B00106_POSTNATIVE_NONCE_USED from cst-dev-postnative-writer or WORKER_FAILED from gpt02-dev. No user-defined triggers were found on these tables; constraints only enforce shape/status/FK/unique conditions. The policies bind row identity and transition, but do not independently verify the event payload or cryptographic worker evidence. The role is NOLOGIN with no application membership observed (only postgres has ADMIN OPTION); treat as dormant and require disposable tests plus an independent evidence verifier before any membership is granted.
- The observer is LOGIN, no BYPASSRLS, connection limit 1, valid until 2026-12-05 06:50:16 UTC (13:50:16 WIB), and SELECT-only on the fixed B001-06 batch/job and bridge job/job_events rows. No active session was observed at the catalog snapshot. It needs a verified consumer, endpoint, credential owner, expiry/renewal decision and row-scope proof; do not renew automatically.
- The current broad aicore_dev_runtime FOR ALL policies are not an acceptable compatibility fallback. If a cutover needs a temporary bridge, it must be row- and column-scoped, time-limited, logged, Owner-approved and removed automatically at the end of the window.

### 8.4 ai_task_hostinger role resolution gate

- Live catalog shows LOGIN=true, BYPASSRLS=true, CREATEDB=false, CREATEROLE=false, connection limit 10, no expiry (rolvaliduntil=NULL), public schema USAGE+CREATE and SELECT/INSERT/UPDATE/DELETE on 842 public tables. PostgreSQL default ACLs also grant this role future public-table SELECT/INSERT/UPDATE/DELETE and future sequence SELECT/UPDATE/USAGE. No active session was observed at the snapshot, and no running container in the audited VPS inventory was configured with this username; an external Hostinger consumer remains possible.
- No active session was observed at the catalog snapshot and no running container in the audited VPS inventory used this username. An external Hostinger consumer is still possible.
- Before disabling or rotating it, the database owner must identify the Hostinger app/worker, connection host, deploy secret source, last successful use window and rollback route. If no legitimate consumer is confirmed after a bounded observation window, propose NOLOGIN/revocation in a separate Owner-approved change with a tested rollback. Never assume the role is unused from a single zero-session snapshot.

### 8.5 Payment-proof private-bucket migration contract

- Provision a new private bucket in a disposable DEV project first; verify Storage RLS and object-level signed upload/download/delete behavior.
- For the 301 existing payment-proof objects, migration must preserve exact bytes and metadata; compute source and destination SHA-256 in a controlled job without displaying object names or content in the audit report.
- Update only the canonical database references/short-link rows in a transactionally controlled batch. Preserve existing opaque short-link tokens where possible, but point them to the private bucket and issue short-lived signed URLs after token validation.
- Run compatibility tests for intake upload, payment-proof OCR, Customer Portal, WhatsApp/Fonnte, payment reconciliation and revocation/expiry. Confirm no API or browser flow depends on permanent public object URLs.
- After every reference is verified, set the old bucket private and verify public retrieval is denied for a known test object while the signed short-link flow still succeeds. Keep a time-bounded rollback plan; do not restore public access as an automatic fallback without Owner approval.
- Before migration, choose and document the signed-link guarantee: bounded residual access via short-lived signed URL, or per-request revocation via authenticated proxy. A redirect flow must never be described as instant revocation.

### 8.6 Signed-link, cache and test-provenance acceptance contract

**Choose the guarantee before any live payment-proof cutover:**

**Option A — redirect to a short-lived signed URL (bounded residual access):**
- Keep the bucket private and bind each opaque token to company/tenant, exact object, purpose, expiry and revocation state; store only a token hash.
- Revalidate the opaque token at every link-resolution request before issuing a signed URL.
- Proposed signed-URL lifetime: no more than 60 seconds, targeting 30 seconds where the Storage service accepts it; never exceed the opaque token's remaining lifetime. If the service cannot enforce the required maximum, do not use this option.
- Set `Cache-Control: private, no-store` on the link-resolution response and ensure the Storage object response cannot be shared-cached. Verify actual response headers and CDN behavior rather than assuming them.
- State explicitly that revoking the opaque token prevents **new** signed URLs, but does not revoke a URL already issued. Residual access can continue until that signed URL expires or the Storage authorization layer rejects it.

**Option B — authenticated proxy/streaming (per-request revocation):**
- Do not return a Storage signed URL to the browser.
- On every download request, revalidate the opaque token hash, revoked/expiry state, company/tenant, purpose and exact object before streaming bytes.
- Use `Cache-Control: private, no-store`; bypass shared caches.
- If immediate revocation is a hard requirement, this is the required design. The next request after revocation must be denied.

**Environment and evidence provenance:**

| Test or evidence | Environment | What it proves | What it does not prove |
|---|---|---|---|
| PostgreSQL 17 role/RLS fixtures | Disposable TEST container, isolated/no network | Synthetic grants, RLS and state-transition behavior | Live Supabase schema equivalence and live application role safety; reviewer cryptographic identity is not required by the simplified model |
| Node `pg` TLS canary | LIVE CST-DEV; one read-only `SELECT 1` using the existing configured `postgres` DSN | CA chain and hostname validation for that connection | Least-privilege access, app-image CA installation, persistent runtime TLS cutover |
| Private Storage canary | LIVE CST-DEV; temporary bucket and synthetic object, privileged DEV Storage API operation | Private-bucket signed upload/download, public denial, short-URL expiry and cleanup for that canary | Migration of the existing `payment-proofs` bucket, its 301 objects, application-route authentication, or persistent service-role isolation |
| Bucket/role catalog audit | LIVE CST-DEV; metadata/aggregate read only | Catalog settings, grants and aggregate counts at the observed snapshot | Object contents, unauthorized reads, exploitation or complete service-session attribution |
| PROD | NOT ACCESSED | Nothing | No PROD health, authorization or acceptance claim |

**Required cache and revocation tests on synthetic objects only:**
1. Record status, `Cache-Control`, `Expires`, `Age`, `ETag`, `Via` and available CDN-specific headers for the same URL from a fresh client before and after object deletion. Compare the direct Storage response with any public ingress/CDN route. If the cache layer cannot be isolated, record the cause as UNKNOWN.
2. For Option A, prove expired/revoked/wrong-tenant/wrong-purpose/wrong-object opaque tokens cannot obtain a **new** signed URL; verify signed-URL TTL is within the approved maximum and the documented residual access window is no longer than the URL's remaining lifetime.
3. For Option A, test a previously issued URL after token revocation and object deletion. Do not expect instant revocation; assert only the measured residual lifetime and expiry behavior.
4. For Option B, prove the next request after token revocation returns 403 (or the approved denial status), no signed URL is exposed, and no shared cache returns prior content.
5. In both modes, public bucket/object access is denied; upload/download authorization is company/tenant and object scoped; token and signed URL values never appear in logs.
6. Keep the existing 301 payment-proof objects and references unchanged during tests. Any migration requires exact byte/hash verification, dual-read compatibility, a rollback plan, a separate approved window and post-cutover no-effect readback for B001/GPT02.

**Operational controls:** audit token issuance/expiry/revocation without recording bearer values; alert on public bucket configuration, unexpected long URL TTL, cacheable payment-proof responses, and cross-tenant denial failures. Document the chosen guarantee and its residual-risk statement in the API contract and operator runbook.

- Do not access or copy live payment proof objects until a separate Owner-authorized migration window is approved.

## 8.7 DEV service-consumer to target-role mapping

The following is an explicit **configuration-level migration map** derived from the read-only container/role inventory. It is not a verified SQL call graph, per-container authenticated-session attribution, or permission to create/alter roles. All target names are proposed logical identities, not live PostgreSQL roles.

| Current DEV consumer | Configured DB identity at audit snapshot | Proposed target identity | Verified / unresolved boundary |
|---|---|---|---|
| `ai-task-development` | `postgres.xssrfshdrtdfupgqwfdw` via CST-DEV pooler | `ai_task_api_dev_login` | Node API process confirmed; exact query/RPC/Storage call graph and minimum DML still need source-image matching |
| `ai-task-dev-google-direct-authonly-20261121` | `postgres.xssrfshdrtdfupgqwfdw` via CST-DEV pooler | `ai_task_google_auth_dev_login` | Container name suggests auth-only; actual scope is unverified and must not be inferred from its name |
| `ai-task190-scoped-dev` | `postgres.xssrfshdrtdfupgqwfdw` via CST-DEV pooler | `ai_task_task190_dev_login` | Container name identifies task 190; exact tables, RPCs and transitions are unverified |
| `ai-task189-scoped-dev-2e2c774a-direct` | `postgres.xssrfshdrtdfupgqwfdw` via CST-DEV pooler | `ai_task_task189_dev_login` | Container name identifies task 189; exact tables, RPCs and transitions are unverified |
| `ai-task-dev-task183-reconciliation-7a4442b` | `postgres` via CST-DEV direct DB host | `ai_task_task183_reconciliation_dev_login` | Container name identifies reconciliation; exact read/write set and transaction boundaries are unverified |
| `oc-task183-reader-canary` | `postgres.xssrfshdrtdfupgqwfdw` via CST-DEV pooler | `ai_task_batch_observer_dev` | Name suggests reader canary, but configured identity is privileged. Target must be SELECT-only, no BYPASSRLS, no batch/outbox DML and exact task scope |
| `core-ai-dev` | `aicore_dev_runtime.xssrfshdrtdfupgqwfdw` | Existing `aicore_dev_runtime`, narrowed to AI Core objects only | Current role has cross-domain inheritance/function paths that require consumer mapping and separate purpose identities |
| Legacy `ai_task_hostinger` | Role exists; no container using it was found in the audited VPS inventory; no active session at that snapshot | **Unassigned / unresolved** | External Hostinger consumer, deploy secret source and last-use window are unknown; do not disable, revoke or rotate based on this snapshot |

**Hard cutover rules:**
1. These mappings are candidates only. For each service, pin the exact running image digest and source commit, then map every SQL statement, RPC/SECURITY DEFINER call, Storage/PostgREST operation, background job and state transition from that exact image.
2. Confirm the current Supavisor identity cannot be attributed to a specific container from one pooled session snapshot. Do not claim per-container live authentication until a dedicated application-name/connection marker or another safe attribution method is proven.
3. A service may share a target role only when its complete call graph, data scope and transition requirements are identical. Otherwise retain separate purpose roles.
4. Every general API, task worker, reader and canary target role must have `BYPASSRLS=false`, `CREATEDB=false`, `CREATEROLE=false`, no unrelated schema `CREATE`, no broad future default ACL, and no unrelated cross-domain function execution.
5. The reader canary must have no DML. B001 ACK/failure roles remain fixed-job, narrow-transition capabilities; do not grant their membership or ADMIN OPTION until their evidence-verification contracts are independently proven.
6. The general AI Core runtime must not directly write batch/job/outbox state. The dispatch broker is the sole future write boundary; generic runtime direct DML must be removed only after consumer mapping, disposable negative tests, parallel cutover and rollback are approved.
7. `ai_task_hostinger` remains unresolved. Identify the actual Hostinger app/worker, connection host, deploy secret source and consumer call graph before proposing a separate Owner-approved disable/revoke plan.
8. Do not create any of these proposed roles, change a DSN, grant/revoke membership, rotate credentials or restart a container under this design-only packet.

## 8.8 Payment-proof migration sequence and rollback cut-offs

The existing public `payment-proofs` bucket and its 301 objects remain untouched. The temporary private canary is not a migration. The source-level Storage routes include upload, private-object and public-object paths; the audited upload/download routes lack a hard application-auth gate in source, while external Nginx reachability remains unconfirmed. The exact running image and ingress must be matched before relying on route controls.

**Pre-migration inventory (no object content access):**
1. Enumerate all database references and URL formats for payment proofs without returning object names or contents in the audit report.
2. Map all producer/consumer paths: intake upload, OCR, payment reconciliation, Customer Portal, WhatsApp/Fonnte, tenant/admin views, deletion/revocation and any external clients.
3. Resolve the actual Nginx/API ingress for each route and match the running image digest to the reviewed source.
4. Record current bucket flags, object count, metadata policy, link/token TTL and current direct-public URL dependencies. Do not infer that opaque-token validation protects a direct public object URL.

**Private-bucket migration (future, separately authorized):**
1. Provision a new private DEV bucket in a disposable canary scope. Validate object-scoped Storage RLS or the selected narrow server-side operation; do not put a persistent service-role key in a general API container.
2. Build a migration manifest containing a stable source-object identifier, destination identifier, byte length, content type, metadata and SHA-256 for each object. Never log bearer tokens, signed URLs, object content or customer-identifying paths.
3. Copy the 301 objects only in an approved migration window. Require source/destination count equality, byte-for-byte SHA-256 equality and metadata checks before updating canonical references.
4. Add a compatibility resolver for existing short links. It must bind the opaque token hash to tenant/company, purpose and exact object; preserve existing link identifiers where possible; and route to the selected Section 8.6 redirect or proxy guarantee.
5. Exercise upload, OCR, Customer Portal, WhatsApp/Fonnte, reconciliation, download, expiry and revocation using synthetic data first, then a separately approved limited DEV canary. A successful canary does not authorize the 301-object migration.
6. Switch canonical references only after all destination objects and consumer tests pass. Then set the old bucket private under the approved cutover and verify direct public access is denied while intended compatibility links still work.
7. Observe all consumers for an agreed period. Retire old objects only in a later separately approved operation; preserve a verified mapping and source backup until then.

**Storage rollback cut-offs:**
- Before reference switch: stop the migration and leave the original bucket, objects and references unchanged; delete only disposable canary data.
- After reference switch but before old-bucket privacy change: restore the prior canonical-reference mapping and route configuration from the signed migration manifest; do not copy unverified bytes back.
- After old-bucket privacy change: rollback by restoring the prior route/reference mapping only if the original object bytes and metadata are verified. Do **not** automatically make the bucket public. If compatibility cannot be restored privately, stop the affected download path and request an explicit Owner decision rather than silently reopening public access.
- At every cut-off, compare the 301-object inventory, canonical reference counts and application health; confirm B001/GPT02 protected evidence has no effect. No rollback step may alter PROD.

## 9. Explicit non-authorization

The architecture is not a claim that any role has been migrated or any issue fixed. It does not authorize role DDL, grants, bucket privacy changes, credential removal/rotation, service restart, deployment, B001 worker execution, Owner approval or PROD change. The current security findings remain open until a separate approved implementation and independent readback pass.

- The public autonomous_batch_jobs table has no user-defined triggers; its constraints require evidence to be a JSON array and non-empty only when status=PASS. A non-empty array is not a cryptographic evidence check. The failure writer can change checkpoint/evidence while moving the one fixed B001-06 row from PENDING to FAILED. This may be an intended failure receipt, but must be independently validated before a login/membership can use it.

## 10. First implementation preflight — disposable PostgreSQL 17 contract test

Owner authorized staged CST-DEV implementation on 2026-12-05. The first step was deliberately confined to a disposable local PostgreSQL 17.12 container with `--network none`; no shared CST-DEV database was changed.

A reproducible fixture was added:
- `scripts/security/stage2-least-privilege-sandbox.pg17.sql`
- Git blob `39b262100eaced9c8b1fa13173c28d4bc674086e`
- It creates synthetic roles/tables and illustrative RLS policies; it is **not** a production migration and contains no real project credentials or data.

Independent fresh-container replay:
- PostgreSQL version: 17.12
- generic API role cannot read/update protected batch jobs;
- ACK role can see/update only the fixed synthetic B001-06 bridge job and cannot update a second job;
- dispatch broker cannot update an out-of-scope outbox row but can update its single scoped test row;
- result: `SANDBOX_POLICY_NEGATIVE_AND_POSITIVE_TESTS_PASS`, psql exit code 0.

The first draft of the negative test incorrectly expected an RLS-filtered UPDATE to raise an error; PostgreSQL correctly returned zero affected rows. The test was corrected to assert `ROW_COUNT=0` and then passed on a fresh container. This correction is retained in the fixture.

Both temporary PostgreSQL 17 containers were stopped and auto-removed after replay. No persistent sandbox container remains. No live role, grant, RLS policy, database credential, task row, batch evidence, dispatch lease, bucket, object, application container or PROD state changed.

**What this proves:** the illustrative target policy pattern can be exercised on PostgreSQL 17 and rejects the tested out-of-scope operations.

**What it does not prove:** production schema parity, completeness of the final role matrix, cryptographic verification of evidence, migration correctness, service compatibility, or authorization to cut over. The next implementation step must derive exact policies and grants from current schema/source consumers, add disposable TLS CA-verification and private-Storage compatibility tests, then obtain independent review before any CST-DEV mutation.

Current Draft PR #1948 CI Verify for head `79aa28831f4b5888b178f48669b2034f5b7b6b7f` was still IN_PROGRESS at the time this note was written; no CI PASS claim is made.

## 11. Second disposable PostgreSQL 17 contract suite — evidence, ACK, nonce and dispatch

A second reproducible fixture was added:
- `scripts/security/stage2-evidence-nonce-dispatch.pg17.sql`
- Current Git blob before this architecture update: `ad4792d64e4f2be25ca5925a06dbd5f06ab5b8cd`.
- Fresh PostgreSQL **17.12** container, `--network none`, synthetic roles/tables only; no Supabase credentials, no production data, no live project DB.

Verified in a clean replay:
1. Failure writer cannot move the fixed B001-06 job to FAILED without a matching failure receipt.
2. Failure writer cannot submit a forged/unbound evidence JSON reference, cannot insert its own verifier receipt, and cannot modify a different job.
3. With a synthetic receipt from the separately scoped verifier role matching the exact job + manifest, the failure transition succeeds.
4. ACK writer cannot complete the bridge job without the matching callback receipt; with the exact receipt bound by ID + job + manifest, the one scoped ACK transition succeeds.
5. Generic dispatch broker cannot directly UPDATE the outbox table, cannot dispatch an out-of-scope job, and cannot claim a job without PASS evidence.
6. With matching PASS receipt, the narrow broker function creates a lease; a wrong lease token is rejected; a callback receipt bound to that lease permits confirmation and the outbox becomes DELIVERED.
7. Owner nonce consumer rejects wrong scope and expired nonce.
8. Two concurrent PostgreSQL sessions consuming the same nonce produced exactly one `true` and one `false`; a third replay was rejected; exactly one durable consumed row remained.

Result:
- Fixture setup and policy/evidence/ACK/dispatch assertions completed with psql exit code 0.
- Atomic nonce race: `ATOMIC_NONCE_CONCURRENCY_PASS winner_count=1 loser_count=1 replay_denied=true durable_consumed_rows=1`.
- Temporary container `ei-stage2-evidence-pg17-r9-20261205` was stopped and auto-removed; follow-up inventory found no remaining `ei-stage2-*` sandbox container.
- Live `core-ai-dev` and `ai-task-development` containers remained healthy. No live database role, grant, RLS policy, task, batch, evidence, lease, bucket, object, credential, application container or PROD state changed.

**Cryptographic boundary:** this is a database authorization/receipt-binding test only. The fixture's `ei_evidence_verifier` role is a synthetic trusted principal and the `signature_verified` boolean is a test assertion. PostgreSQL does **not** cryptographically verify the worker signature in this fixture. Production must implement and independently verify the external signature verifier, key custody, manifest binding and reviewer/Owner signatures before any evidence can be trusted.

**Fixture correction history:** iterative runs caught and corrected synthetic fixture-only issues (bridge receipt NULL arity, RLS WITH CHECK rejection behavior, ACK receipt column grant, verifier policy scope, and PL/pgSQL dollar quoting). The final clean replay on a fresh container passed; earlier failed runs are not counted as passing tests.

**Current CI:** latest Draft PR head at the time of this update is `702817574acbf2c65c71b378e946ef4cec9cfe8c`; exact-head CI Verify run `47421712436` was IN_PROGRESS. No PASS claim is made for this latest head. Deployment remains skipped.

**Next sandbox gates:** TLS root-CA and hostname verification for the exact Supabase pooler host; Storage private-bucket policy and signed upload/download compatibility; then independent review of exact fixture/source bytes. No shared CST-DEV privilege, TLS or Storage change is authorized by these sandbox results.

## 12. TLS verification and private Storage RLS sandbox — 2026-12-05

### PostgreSQL pooler TLS
A repeatable read-only probe was added at `scripts/security/stage2-pooler-tls-verify.sh`, Git blob `bc4f951497084dc2ab1b43f0787ba2b68d416894`.

Executed from VPS `srv1792369` against the exact configured DEV pooler host `aws-1-ap-southeast-2.pooler.supabase.com:5432`:
- CA-chain verification with system CA store: `Verification: OK`, `Verify return code: 0 (ok)`.
- Correct hostname verification: PASS.
- Deliberately incorrect hostname `wrong.invalid`: rejected with `Verify return code: 62 (hostname mismatch)`.
- Final result: `TLS_CA_AND_HOSTNAME_VERIFICATION_PASS`.

This proves the current VPS can validate the pooler's certificate chain and hostname using OpenSSL. It does **not** prove the Node pg pool in the six task containers is configured to do so; their source still sets `rejectUnauthorized:false`. A separate app-image canary with the actual Node pg version, CA bundle and pooler configuration is required before any runtime setting change.

### Private Storage RLS contract
A disposable PostgreSQL 17 fixture was added at `scripts/security/stage2-private-storage-rls.pg17.sql`, Git blob `a6f4788b3e335f0d2ba6fe458bd26ad7c2d9c908`.

Fresh replay in isolated PostgreSQL 17.12 container with `--network none`:
- user A sees only its own synthetic payment-proof object;
- user A cannot update user B's object;
- user A cannot insert an object under user B's owner/path;
- user A can insert within its own bucket/path;
- user B sees only its own synthetic object.
- Result: `PRIVATE_STORAGE_RLS_NEGATIVE_AND_POSITIVE_TESTS_PASS`, psql exit code 0.

The first replay exposed a fixture-only psql directive escaping issue; it was corrected, then the clean final replay passed with `ON_ERROR_STOP` enabled. The temporary container was stopped and removed; final inventory found no `ei-stage2-*` sandbox containers. Live `core-ai-dev` and `ai-task-development` remained healthy; VPS disk usage was 71%.

**Limits:** this fixture models object-level RLS using synthetic tables; it is not a live Supabase Storage service test. It does not prove Storage API signed upload/download behavior, CDN caching, token expiry/revocation, or compatibility with payment-proof OCR/WhatsApp/Customer Portal. No live Storage bucket/object, 301 existing payment proofs, credential, DB role, application container, batch, GPT02 or PROD state was changed.

### Exact PR state at time of this note
Draft PR #1948 remains open and unmerged at head `53dde4105ce3b8070ce224a922ce2207eabf790b`. Exact-head CI Verify run `47427236101` was QUEUED; no PASS claim is made. Deployment remains skipped.

## 13. Node pg TLS canary and real Supabase Storage private-bucket canary — 2026-12-05

### Node pg TLS verification in the running CST-DEV API image

A repeatable read-only script was added:
- `scripts/security/stage2-node-pg-tls-canary.cjs`
- Git blob `2ce9cc16192becd1047c6ee0fa36e4b93de33cdf`.

It was run inside the existing `ai-task-development` container using its installed Node.js v24.23.0 and node-postgres **pg 8.20.0**. The trusted CST-DEV Supabase root PEM was streamed from the VPS host to the canary process over stdin; no certificate file was written into the container, and no DSN/password/CA bytes were printed.

Results:
- `SUPABASE_DATABASE_URL_DEV` was guarded to the CST-DEV project ref.
- `Pool({ ssl: { rejectUnauthorized: true, ca } })` successfully executed only `SELECT 1`; result role was postgres (the existing configured DEV DSN, used read-only for this canary).
- A separate Node TLS PostgreSQL STARTTLS negative control with `servername=wrong.invalid` was rejected as `ERR_TLS_CERT_ALTNAME_INVALID`.
- Result: `NODE_PG_TLS_CA_AND_HOSTNAME_CANARY`, `positiveReadOnlyQuery=true`, `wrongHostnameRejected=true`, `databaseWrites=false`.

The first Node attempt with built-in roots alone failed `SELF_SIGNED_CERT_IN_CHAIN`; the application image has no system CA bundle. The trusted CST-DEV Supabase root certificate is installed on the VPS host at `/etc/ssl/certs/cst-dev-supabase-root.crt` (1367 bytes), which allowed the explicit-CA Node test to pass.

**Remaining implementation detail:** the production image currently lacks this CA file and its source defaults to `rejectUnauthorized:false`. A reviewed image build must package/mount the approved root CA at a stable read-only path, configure pg with `rejectUnauthorized:true` and that CA, then canary/restart one non-critical DEV instance with rollback. Do not change all six task containers until the new image is verified and a least-privilege DB login is used; this successful read-only test still used the existing privileged postgres DEV DSN.

### Real Supabase Storage private-bucket API canary

A reproducible guarded script was added:
- `scripts/security/stage2-supabase-storage-private-canary.cjs`
- Git blob `bc36843e9a1313e5f0fa2799e6928245cb20fc7f`.
- It refuses non-development NODE_ENV, missing DEV credentials, or a Supabase URL outside CST-DEV. It prints no service-role key or object contents and creates only the exact dedicated canary bucket `ei-stage2-private-canary-20261205`.

Executed against the actual CST-DEV Supabase Storage API from the running DEV API container:
- private bucket creation verified (`public=false`);
- signed upload URL issued and synthetic text object uploaded;
- signed download returned HTTP 200 with exact synthetic test content;
- public object URL was denied (HTTP 400);
- a 2-second signed URL expired and was denied (HTTP 400);
- cleanup removed the object and bucket successfully.

Final independent catalog readback: **0 canary bucket rows, 0 canary object rows**. The canary script was removed from the application container. `ai-task-development` and `core-ai-dev` remained healthy; VPS disk usage 71%. No payment-proof bucket or existing object was touched.

**Important revocation discovery:** in the first run, a previously issued 60-second signed URL still returned HTTP 200 immediately after its object was deleted and the canary bucket was deleted. Therefore deletion did **not** immediately revoke that already-issued signed URL in the observed test. The mechanism responsible is **unknown**; this test did not isolate CDN, cache, token, or storage-authorization behavior. The repeatable script intentionally does not assert immediate revocation. A short-link request can revalidate an opaque token before issuing a signed URL, but this does not revalidate the storage request after redirect. If the browser receives a signed URL, treat it as a bearer capability valid until its own expiry or until the storage authorization layer rejects it. A short TTL bounds residual exposure but is not immediate revocation. For immediate revocation, use an authenticated proxy/streaming endpoint that checks token expiry and revocation on every request and never returns the storage signed URL.

No changes were made to `payment-proofs`, its 301 existing objects, live app routes, database roles/grants/RLS, task containers, protected B001/GPT02 evidence or PROD.

### Exact-head status
The two canary scripts are test-only; no application source or deployment workflow was changed. Current Draft PR #1948 remains open/draft/unmerged. CI for the next documentation head must be checked separately; no live cutover is authorized by these canary results.
