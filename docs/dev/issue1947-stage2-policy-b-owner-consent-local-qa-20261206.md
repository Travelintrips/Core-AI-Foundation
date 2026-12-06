# Issue #1947 — Policy B Owner consent: isolated engineering QA checkpoint

**Date:** 6 December 2026
**Repository baseline:** protected `develop@0f387e403d13fb46a31a036b86569d105da70a82`
**Target:** CST-DEV project `xssrfshdrtdfupgqwfdw`, design-only scope
**Current authority:** `NO_GO` for real Policy B consent, Stage 2 activation, implementation release, and PROD

## What is implemented locally

This is a **default-off, offline candidate**, not a live service. Existing application API, Stage 2 V2 signature verifier, GitHub rulesets, shared runtime, email settings, legacy Owner OTP purpose, Supabase tables, and worker jobs are **unchanged**.

The candidate contains an additive TypeScript core at `artifacts/api-server/src/services/engineeringStage2PolicyBOwnerConsentCore.ts`. It binds a separate Policy B purpose and the exact proposal SHA256 `bc1e2fc457fec084897359e7faa4cbe8bf287b08748731b7b8ae7305b22970c4` to the original design baseline. External server-implemented ports must independently verify the existing Owner session, exact-current GitHub review evidence, delivery of the purpose-specific email OTP, and a durable PostgreSQL receipt. The caller does **not** receive Owner authority from the PR body, an HTTP boolean, a local synthetic login, or an OpenClaw advisory verdict.

A bounded OTP challenge has an eight-digit code, purpose-separated HMAC, short database expiry, session- and email-bound digest, a one-time consume contract, receipt MAC, and fail-closed behavior if source review is revoked during consumption/readback. Even a successfully recorded **Policy B design consent** always returns `implementationAuthorized=false`, `mergePermitted=false`, `deployPermitted=false`, `dispatchPermitted=false`, and `prodAuthorized=false`.

`scripts/dev/issue1947_policy_b_http_isolated.mjs` is a **synthetic loopback-only HTTP test handler**, never registered by `app.ts`, Hostinger, Express, or a running VPS. It rejects missing/duplicate Origin/Authorization/Host and unknown bodies, with a strict CSRF header and no session-cookie fallback. Its test-mode bearer is synthetic; **do not deploy this HTTP fixture as the real Owner route**. A future server adapter must use the existing `resolveEngineeringOwnerSession` with correct verified internal/Google Super Admin mapping, trusted proxy/TLS constraints, and purpose-specific role/receipt checks.

`scripts/dev/issue1947_policy_b_disposable_pg17.sql`, its Node concurrency test, and the PowerShell launcher create a **fresh isolated PostgreSQL 17 cluster** on DELL at a random 127.0.0.1 port. The sandbox has private synthetic roles, tables with force-RLS and narrow grants, a SECURITY INVOKER consumption function, DB-time expiry, persisted failed attempts and a one-receipt unique key. The launcher verifies the endpoint, then stops and removes the disposable cluster. **This SQL is a QA harness, not a production migration or a live store adapter.** The QA function receives a synthetic receipt MAC from its privileged caller; a real adapter must independently construct, verify and persist authenticated receipt bytes under its own key custody.

A new **disposable-only psql adapter** at `scripts/dev/issue1947_policy_b_pg17_local_adapter.mjs` connects the same synthetic HTTP handler and TypeScript consent core to actual PostgreSQL 17 transactions in the isolated cluster. Its store calls are purpose-bound, validate input field shapes, compute an application-key receipt MAC, and read the durable receipt from a distinct database connection. Before every SQL process, it independently checks the disposable directory, postmaster PID file, loopback address, and exact port. It exposes *typed QA inspection methods only*, never a raw SQL API. The adapter uses locally trusted `psql.exe` child processes, **not a production `@workspace/db` pool**, and cannot be deployed as the CST-DEV runtime adapter.

The integrated `test_issue1947_policy_b_http_pg17_e2e.mjs` runs on a temporary loopback HTTP server: synthetic existing Owner session → source-review mock → OTP captured by fake SMTP → PostgreSQL challenge, attempts and consume-once → authenticated receipt MAC readback. A simultaneous confirmation race yields exactly one receipt and the losing request is rejected. Revocation and reauthentication checks return NO_GO. All tests remain **synthetic identity and email**, and the purpose-specific consent is not active on CST-DEV.

## Verified QA and limits

| Scope | Observed result | What it proves |
|---|---|---|
| Prior inert B design and legacy OTP source-audit | **69/69 Node PASS** | Fail-closed purpose separation in existing code |
| New TypeScript consent core | **41/41 Node PASS** | Synthetic issue/confirm/readback, request scope, retry, replay, receipt MAC and source-revocation refusals |
| Synthetic loopback HTTP handler | **17/17 Node PASS** | HTTP Host/Origin/CSRF/body/header rejection, synthetic OTP round trip and default-off |
| Combined DELL Node 25 suite | **127/127 PASS** | All source-only/synthetic test scenarios |
| Linux Node 22 isolated source-byte match | **58/58 PASS** new + **69/69 PASS** prior | The local core/HTTP tests reproduce across Linux; source SHA256 hashes checked |
| Disposable DELL PostgreSQL 17.12 | **17/17 PASS** | Two competing DB consumers yield one receipt; failed OTP attempts persist; replay, expiry, role/RLS/immutable-column checks |
| Disposable PostgreSQL lifecycle | **PASS** | The final instance stopped; temporary data removed; existing PostgreSQL service remained running |
| Same-instance isolated HTTP → PostgreSQL integration | **16/16 PASS** | Synthetic Owner + fake email; real PG17 DB issue, wrong OTP attempts, concurrent confirm, single receipt, replay, HMAC readback, reviewer revocation |
| Disposable psql adapter guards | **12/12 PASS** | Reject wrong postmaster path/port/host, wrong login or project environment, missing PG data directory and SQL injection in typed inspect methods |
| Combined DELL Node/PG regression | **172/172 PASS** | 127 prior Node + 17 PG + 16 integrated + 12 adapter-guard assertions, separate suites |
| Linux Node22 adapter compatibility | **PASS (syntax and fail-closed)** | Identical source bytes, JavaScript syntax checks and refusal of non-Windows/local misdirected database setup; the real PG E2E is Windows DELL-only |
| OpenClaw core/HTTP read-only reviewer | **PASS_ADVISORY_SOURCE_ONLY** | Technical source feedback, not signed proof or Owner authorization |
| OpenClaw PG/launcher read-only reviewer | **PASS_ADVISORY_SOURCE_ONLY** | Disposable test-scope feedback, not production integration proof |
| Live Owner Policy B OTP and durable receipt | **NOT PROVEN / NO_GO** | No authenticated Owner session or live purpose-specific approval exists |
| TypeScript full workspace typecheck | **NOT RUN** | Node built-in TS stripping checks syntax/runtime only; DELL worktree has no installed workspace dependencies |

Review evidence: DELL `cst-engineering-reviewer` run `7f07baac-19ba-4de0-a9ac-2a78808a0ed7` (core/HTTP) and `f1962996-dfec-4516-94cd-99665afbdef5` (PostgreSQL/launcher), each on exact SHA256-verified staging files with the read tool observed. The agent model was rerouted and its external MCP OAuth refresh was unavailable. Consequently **neither result is a cryptographically signed independent review**.

## Next isolated engineering boundary — not authorized by this checkpoint

- Prepare a purpose-specific default-off **production-code** Owner HTTP adapter that reuses existing trusted internal/Google session verification, with no new Super Admin account and no legacy OTP-purpose reuse.
- Prepare a separately reviewed least-privilege PostgreSQL adapter and migration design for Policy B only; the synthetic RLS/schema QA does not confer privileges on Supabase CST-DEV.
- Isolated HTTP↔real PostgreSQL17↔synthetic SMTP is verified; before operational use, implement and test the **production-code** server session/Google identity verifier, trusted GitHub review API, actual email transport failure semantics, purpose-specific PostgreSQL pool/role, rollback and receipt integrity **together**, plus a fully installed workspace TypeScript typecheck.
- Obtain an **authenticated existing CST-DEV Super Admin risk-consent receipt** for the specific amendment (not from ChatGPT's B selection or a GitHub approval). This requires an independently trusted, non-circular Owner confirmation mechanism. Do not use the currently blocked Stage 2 V2 signed-review route to authorize relaxing itself.
- After the above, any code promotion must use a fresh protected bot-authored GitHub PR, actual Owner GitHub approval, required checks, and an explicit separate decision on merge. DEV deploy and PROD remain separate later gates.

## Explicit constraints

**No push or PR merge in this checkpoint. No live OTP sent. No DEV/PROD schema mutation, signer key enrollment, Hostinger deploy, GPT02/B001 worker claim/ACK, or runtime route registration.**

**Current decision:** `LOCAL_ENGINEERING_QA_PASS` / `POLICY_B_AUTHENTICATED_OWNER_APPROVAL_ABSENT` / `STAGE2_V2_SIGNER_STILL_REVOKED` / `ISOLATED_HTTP_PG_INTEGRATION_16_16_PASS` / `LIVE_DEV_HTTP_PG_INTEGRATION_NOT_PROVEN` / `NO_GO_RELEASE`.
