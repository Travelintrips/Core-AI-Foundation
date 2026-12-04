# CST-DEV Issue #1947 — Stage-2 reviewer findings and design corrections

**Date:** 2026-12-05  
**Repository:** `Travelintrips/Core-AI-Foundation`  
**PR:** #1948 — DRAFT only  
**Reviewed source:** `develop` `6581745a9149ef5d6998b9f8ece11c697f5dba9c`  
**Target:** CST-DEV only (`xssrfshdrtdfupgqwfdw`)  
**State:** `REVISE / DESIGN-ONLY / NO_GO`

This addendum records a read-only technical review of the exact Stage-2 least-privilege design document. It does not authorize a database, role, bucket, container, source, merge, worker, or deployment change.

## 1. Reviewer disposition

OpenClaw `cst-engineering-reviewer` read the exact file:

- Path: `PR1948_LEAST_PRIVILEGE_TARGET_ARCHITECTURE_v6.md` on DELL
- Git blob: `bc724e2606880f1f652f36105d88a755cf9a6f10`
- DELL SHA-256: `6E2295C03243AF195605E5FC40E1514912F5BD049E26D83103040BF706372E3C`
- Read-only review session: `issue1947-stage2-live-tls-storage-canary-review-20261205`
- Verdict: **REVISE**

The reviewer output explicitly states:
- `reviewerSigningIdentityVerified=false`
- `superAdminApprovalRecorded=false`
- `implementationAuthorized=false`
- `releaseDecision=NO_GO`

The review was read-only. It is a technical recommendation, not a cryptographically authenticated reviewer attestation, GitHub formal review, or Super Admin decision.

## 2. Evidence boundaries and corrections

### A. PostgreSQL TLS canary is transport evidence, not least-privilege evidence

The recorded Node `pg` canary used the existing CST-DEV DSN configured as the `postgres` role for a single read-only `SELECT 1`. With the explicit Supabase Root 2021 CA and `rejectUnauthorized:true`, TLS validation succeeded; the wrong-hostname control was rejected.

This establishes a bounded TLS chain/hostname check for that connection. It does **not** establish least-privilege application access. The configured `postgres` role is privileged (`BYPASSRLS`, `CREATEDB`, and `CREATEROLE` were observed in the read-only role catalog). The canary did not exercise application writes or prove that the running application image has been hardened.

The application image/source still lacks the persistent CA integration and TLS verification cutover. The CA was streamed to a one-off process; no container or application configuration was changed.

**Correction to reviewer wording:** all follow-up work remains **CST-DEV only**. There is no authorization to test or change PROD.

**Required separation of tests:**
1. TLS transport acceptance: verify CA chain and hostname using a dedicated test connection.
2. Least-privilege acceptance: verify the exact application role, grants, RLS and negative cases independently on disposable PostgreSQL fixtures first.
3. A live CST-DEV low-privilege application canary is a later, separately approved cutover step after every consumer of the existing privileged DSN is mapped and rollback is proven.

Do not repeat the live privileged-DSN canary as a substitute for role testing. Do not create, rotate, reset, revoke, or replace a live credential during this design-only stage.

### B. Private Storage canary does not prove the payment-proof migration

The temporary CST-DEV canary established that:
- a temporary private bucket accepted a signed upload;
- signed download returned the synthetic content;
- public object access was denied;
- an expired short-lived signed URL was denied; and
- the temporary object and bucket were removed, with zero remaining catalog rows in the subsequent aggregate readback.

This proves only the bounded canary path. It does not prove the existing `payment-proofs` bucket is private, that the 301 existing objects have been migrated, or that application upload/download routes enforce the intended authorization.

The canary used a privileged DEV Storage API operation for a temporary test bucket. This must not be generalized into persistent service-role use in task API, worker, reader, or browser-facing processes.

### C. Deletion does not immediately revoke an already-issued signed URL

The test observed that a previously issued 60-second signed URL still returned HTTP 200 immediately after its object and temporary bucket were deleted.

This establishes that deletion did not immediately revoke that already-issued bearer URL in the observed test. It does **not** establish that CDN/cache behavior caused the result; no cache/CDN root cause was isolated.

Design consequence:
- Treat a signed URL as a bearer capability valid until its expiry or until the storage authorization layer actually rejects it.
- A short TTL limits the residual exposure window; it is not instant revocation.
- Rechecking an opaque link token before issuing a redirect does **not** recheck authorization on each later request to the storage URL.
- If immediate revocation is a requirement, do not redirect the client to a storage signed URL. Use an authenticated streaming/proxy endpoint that checks the opaque token's revoked/expiry state on every request before returning bytes.

## 3. Required Storage-link contract for the design

For the existing payment-proof flow, the proposed design must explicitly choose and document one of these guarantees:

**Option 1 — bounded residual access (redirect to signed URL):**
- Keep the bucket private.
- Store only a hash of the opaque link token; bind it to company/tenant, object path, purpose, creator, creation time, expiry and revocation state.
- Revalidate the opaque token at every link-resolution request before issuing a signed URL.
- Set a short signed-URL TTL (proposed maximum 60 seconds; target 30 seconds where compatible with the user flow), never longer than the opaque token's remaining lifetime.
- Set `Cache-Control: private, no-store` on the link-resolution response and verify CDN/cache behavior separately.
- Document that revocation after URL issuance is bounded by the remaining signed-URL lifetime and is not instantaneous.

**Option 2 — per-request revocation:**
- Keep the bucket private and never expose a storage signed URL to the browser.
- Stream the object through an authenticated server endpoint.
- Revalidate the opaque token, tenant/company binding, object scope, expiry and revocation state on every request.
- Return `Cache-Control: private, no-store`; prevent shared caching.
- Test that a request succeeds before revocation and is denied on the very next request after revocation.

The product/security owner must choose the guarantee before migration. Do not claim instant revocation for Option 1.

## 4. Required acceptance tests before any future cutover

- A revoked opaque token cannot obtain a new signed URL.
- An expired opaque token cannot obtain a new signed URL.
- Cross-company, cross-tenant, wrong-object and wrong-purpose tokens are denied.
- A previously issued signed URL remains usable only within its documented residual TTL; the test must not label deletion as immediate revocation.
- For proxy mode, revocation is enforced on the next request and no signed URL is returned to the client.
- Private bucket public URL access is denied.
- Upload and download compatibility is tested against synthetic data before migrating any existing payment-proof object.
- The 301 existing payment-proof objects remain unchanged until a separate approved migration plan, inventory verification, rollback and post-cutover readback are complete.
- TLS tests and least-privilege role tests report separate results and cannot substitute for one another.

## 5. Decision and next gate

Current findings remain:
- TLS transport canary: PASS, bounded to one read-only connection.
- Private Storage canary: 4/4 PASS, bounded to the temporary test bucket.
- Application CA/runtime cutover: NOT DONE.
- Existing payment-proof bucket migration: NOT DONE.
- Least-privilege runtime DSN cutover: NOT DONE.
- OpenClaw technical review: REVISE; reviewer signing identity not cryptographically verified.
- Authenticated CST-DEV Super Admin design decision: NOT RECORDED.
- Implementation, merge and deployment: **NO_GO**.

Next gate is to incorporate the chosen revocation guarantee and a separate low-privilege TLS/role test plan into the hash-pinned Owner packet, then obtain a fresh read-only technical review of the revised exact bytes. Any live role, credential, container, Storage bucket/object, route, database, B001/GPT02, or PROD change remains outside this authorization.

No credentials, database rows, Storage object contents, B001/GPT02 records, or PROD resources were read or changed by this review addendum.
