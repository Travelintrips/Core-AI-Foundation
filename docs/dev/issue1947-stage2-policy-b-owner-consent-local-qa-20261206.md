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

Three **new purpose-specific adapter candidates** now exist in `artifacts/api-server/src/services/`: `engineeringStage2PolicyBOwnerIdentityPort.ts` binds the existing `resolveEngineeringOwnerSession` with either the internal cookie or Google Super Admin bearer and rechecks the internal Owner on each action; `engineeringStage2PolicyBGithubEvidenceVerifier.ts` reads the current bot-authored PR, policy diff, GitHub human Owner APPROVED review, active `develop` ruleset, required Actions checks and author-supplied OpenClaw advisory metadata from GitHub's API; `engineeringStage2PolicyBOtpMailPort.ts` wraps the existing standalone SMTP delivery interface but refuses non-Owner recipients, wrong purpose/digest/risk text, malformed OTP or a disabled startup. **Their untrusted external services are mocked in offline QA**. The GitHub advisory remains non-cryptographically authenticated, even after validation of its PR metadata. None of the adapters is imported by a live `app.ts` or registered runtime. A production binder must supply the actual existing resolver and real scoped database/SMTP ports; user-request JSON cannot supply those functions.

The same-cluster E2E test now calls the **actual existing Owner session resolver source** via the new bound identity port and the **actual GitHub response verifier** through a fake GitHub API transport, then the purpose-bound SMTP wrapper with a fake sender. It continues to exercise real disposable PostgreSQL 17. This proves composition of implementation logic, **not an authenticated live Super Admin session, real GitHub review of a Policy B PR, or real email delivery**.

A dedicated source-only Express router `artifacts/api-server/src/routes/engineering-stage2-policy-b-http.ts` now implements the **new** Policy B approval HTTP boundary. It accepts only the existing verified **Google Super Admin bearer** mapped to the single pinned internal Owner (no cookie fallback), checks HTTPS/trusted proxy, Host/Origin, anti-CSRF, exact request bodies, limits requests, and calls the Policy B core using server-injected trusted ports. **It is default-off and NOT registered by any active app/standalone CMD, reverse proxy or VPS service.** The router is not the old V2 signed-review route and cannot authorize merges, deployment, workers or PROD.

The new `artifacts/api-server/src/services/engineeringStage2PolicyBPgStore.ts` is a **real `@workspace/db/pg` pool-backed candidate** (not the CLI QA adapter). It checks exact restricted runtime role and RLS policy expressions on every transaction, uses PostgreSQL DB-time expiry, persists wrong OTP attempts, ensures one consumed OTP and HMAC-bound receipt, and verifies readback in an isolated read-only snapshot. `artifacts/api-server/scripts/security/engineering-stage2-policy-b-dev-candidate.sql` prepares two B-only tables and a dedicated restricted PostgreSQL role initially **NOLOGIN**, without any password. This is a migration **candidate**, NOT deployed or applied to CST-DEV. The test launcher enables synthetic LOGIN for this role *only within the disposable local cluster*, verifies the store and destroys all temporary artifacts. It does not create a second human Super Admin.

## Verified QA and limits

| Scope | Observed result | What it proves |
|---|---|---|
| Prior inert B design and legacy OTP source-audit | **69/69 Node PASS** | Fail-closed purpose separation in existing code |
| New TypeScript consent core | **41/41 Node PASS** | Synthetic issue/confirm/readback, request scope, retry, replay, receipt MAC and source-revocation refusals |
| Synthetic loopback HTTP handler | **17/17 Node PASS** | HTTP Host/Origin/CSRF/body/header rejection, synthetic OTP round trip and default-off |
| Combined DELL Node 25 suite | **223/223 PASS** | 139 existing Policy B tests + 21 new Owner resolver + 43 GitHub checker + 20 SMTP scope tests |
| Linux Node 22 isolated source-byte match | **84/84 PASS** new trusted-port tests, **58/58 PASS** core/HTTP, **69/69 PASS** earlier | LF SHA256 matching confirmed; no live external calls |
| Disposable DELL PostgreSQL 17.12 | **17/17 PASS** | Two competing DB consumers yield one receipt; failed OTP attempts persist; replay, expiry, role/RLS/immutable-column checks |
| Disposable PostgreSQL lifecycle | **PASS** | The final instance stopped; temporary data removed; existing PostgreSQL service remained running |
| Same-instance isolated HTTP → PostgreSQL integration | **16/16 PASS** | Synthetic Owner + fake email; real PG17 DB issue, wrong OTP attempts, concurrent confirm, single receipt, replay, HMAC readback, reviewer revocation |
| Disposable psql adapter guards | **12/12 PASS** | Reject wrong postmaster path/port/host, wrong login or project environment, missing PG data directory and SQL injection in typed inspect methods |
| Combined DELL Node/PG regression | **280/280 PASS** | 223 prior Node + 14 new Express router + 17 disposable DB SQL + 16 CLI-backed HTTP/PG + 10 real Pool-backed PostgreSQL checks; separate suites |
| Source-only Express Policy B HTTP | **14/14 PASS** | Real Express route with synthetic Google Hub identity, token/Host/Origin/CSRF/header refusal, rate limiting, fake SMTP and in-memory OTP/receipt; default-off |
| Runtime Pool-backed PostgreSQL candidate | **10/10 PASS** | Separate SQL migration and restricted login on disposable PG17; actual `@workspace/db/pg` role-pinned store, same-name RLS policy drift, forged receipt privilege grant, one-use OTP, expiry, concurrency, replacement and readback |
| Linux Node22 adapter compatibility | **PASS (syntax and fail-closed)** | Identical source bytes, JavaScript syntax checks and refusal of non-Windows/local misdirected database setup; the real PG E2E is Windows DELL-only |
| OpenClaw core/HTTP read-only reviewer | **PASS_ADVISORY_SOURCE_ONLY** | Technical source feedback, not signed proof or Owner authorization |
| OpenClaw PG/launcher read-only reviewer | **PASS_ADVISORY_SOURCE_ONLY** | Disposable test-scope feedback, not production integration proof |
| Live Owner Policy B OTP and durable receipt | **NOT PROVEN / NO_GO** | No authenticated Owner session or live purpose-specific approval exists |
| TypeScript library references | **PASS** | Offline pnpm install reused 759 cached packages, unchanged lockfile, `pnpm run typecheck:libs` exit 0 |
| API TypeScript full typecheck | **PASS** | `pnpm --filter @workspace/api-server run typecheck` exit 0, including all new adapters |
| Legacy Vitest Owner suite | **BLOCKED AT STARTUP (environment)** | Optional Windows native `@rollup/rollup-win32-x64-msvc` not in offline cache; no functional test conclusion |

Latest source-only OpenClaw review of seven new router/PG/migration/QA files: DELL `cst-engineering-reviewer` session `3f562ad9-2dfc-48e1-9c8a-2bcabef43556`, run `3cebf5c9-76b0-4257-a965-ee71e074dba1`, **PASS_ADVISORY_SOURCE_ONLY**, read tool observed on SHA256-pinned staging. This report is NOT cryptographically signed; no actual Owner session/OTP or deployment authorization was obtained. The complete migrations are still source-only and require real role bootstrap and isolated runtime configuration.

Review evidence: DELL `cst-engineering-reviewer` earlier runs `7f07baac-19ba-4de0-a9ac-2a78808a0ed7` (core/HTTP), `f1962996-dfec-4516-94cd-99665afbdef5` (PostgreSQL/launcher), and `6f867e96-3df6-45e0-8471-220e5f34486a` (disposable PG HTTP adapter). New purpose-bound Owner/GitHub/SMTP review run `e34c7e76-17b4-4d80-8730-4f33d099cfb1`: **PASS_ADVISORY_SOURCE_ONLY** with 8 SHA256-verified staged files and `read` tool observed. The OpenClaw model was rerouted to GPT-4o, remote MCP OAuth remained unavailable and agent database integrity check deferred. **None of these is a cryptographically signed independent reviewer attestation or an actual Owner decision.**

## Next isolated engineering boundary — not authorized by this checkpoint

- Wire the now-tested default-OFF Express Policy B router into a **separately reviewed isolated standalone runtime**, with actual trusted Hub Google verifier and a purpose-scoped **internal Owner row reader** under the new least-privilege PostgreSQL role; no new Super Admin, no existing V2 or legacy-OTP-purpose reuse.
- Independently review and approve the prepared B-specific PostgreSQL migration and restricted role for CST-DEV; it is only verified locally, has not been applied to Supabase, and starts role NOLOGIN until a separate authorized credential/provisioning step.
- The purpose-scoped Owner/GitHub/SMTP adapter source has passed Node, Linux and full API TypeScript typecheck, but uses mocks for external identity, GitHub API and SMTP. Before activation, bind these modules through a distinct reviewed, default-off server route and live least-privilege PostgreSQL role/pool with migration and readback; then test real SMTP/Hub/GitHub failure/revocation in an isolated environment. Do not use the disposable CLI PostgreSQL adapter as a production connector.
- Obtain an **authenticated existing CST-DEV Super Admin risk-consent receipt** for the specific amendment (not from ChatGPT's B selection or a GitHub approval). This requires an independently trusted, non-circular Owner confirmation mechanism. Do not use the currently blocked Stage 2 V2 signed-review route to authorize relaxing itself.
- After the above, any code promotion must use a fresh protected bot-authored GitHub PR, actual Owner GitHub approval, required checks, and an explicit separate decision on merge. DEV deploy and PROD remain separate later gates.

## Explicit constraints

**No push or PR merge in this checkpoint. No live OTP sent. No DEV/PROD schema mutation, signer key enrollment, Hostinger deploy, GPT02/B001 worker claim/ACK, or runtime route registration.**

**Current decision:** `LOCAL_SOURCE_QA_280_OF_280_PASS` / `LIBS_AND_API_TYPECHECK_PASS` / `OPENCLAW_SOURCE_ADVISORY_PASS` / `OWNER_POLICY_B_APPROVAL_RECEIPT_ABSENT` / `STAGE2_V2_SIGNER_STILL_REVOKED` / `LIVE_DEV_ROUTE_DB_SMTP_NOT_PROVEN` / `NO_GO_RELEASE`.

## 2026-12-06 follow-up: same-role Owner reader and standalone composition (LOCAL ONLY)

Added the strictly source-only `engineeringStage2PolicyBOwnerRead.ts`, which
looks up the **one pinned existing internal Owner** through the **same**
purpose-specific PostgreSQL role as the Policy B OTP store. It refuses broad
table SELECT, non-metadata columns, all writes, unreviewed applicable RLS
policies including PUBLIC, mismatched credentials and a widened same-name
policy. No password reset, second Super Admin, global writer pool or new SMTP
provider is involved.

The **candidate** `engineering-stage2-policy-b-dev-candidate.sql` now
adds one six-column Owner SELECT grant and a role-specific RLS SELECT policy.
It requires the already existing `ai_platform.internal_users` table with
RLS enabled; it will fail on a missing table/RLS or a PUBLIC SELECT policy.
The role stays **NOLOGIN** and no real CST-DEV or PROD schema is changed.
The synthetic table with two extra forbidden fields exists ONLY in
`scripts/dev/issue1947_policy_b_owner_reader_qa.sql`; the disposable
launcher creates it only in a fresh private PostgreSQL17 cluster.

`engineering-stage2-policy-b-standalone-runtime.ts` now composes the
existing CST Hub verified Google Super Admin resolver/link, current GitHub
bot-PR versus human `Travelintrips` review verifier, purpose-specific
SMTP wrapper, database OTP store and same-role Owner reader. It does not
listen on a port or import shared app/index, workers or deployment; the
external process environment and trusted injected configuration must BOTH
pass default-OFF gates. It creates no connection/mail at composition time.
Its actual SMTP delivery, GitHub review, scoped PG login and Owner
verification have **not** been operated on a live environment.

**Reproducible local checks at this checkpoint (distinct test sets):**
- 223/223 previously existing Node Policy B regression PASS (rerun).
- 14/14 existing source-only Express HTTP isolation PASS (rerun).
- 17/17 disposable PostgreSQL17 transaction/RLS checks PASS (rerun).
- 16/16 same-instance HTTP to disposable PG17 E2E PASS (rerun).
- 15/15 dedicated real PG Pool store + restricted Owner reader PASS
  (10 existing + 4 new including forbidden-column and broadened RLS refusal,
  plus 1 real Express -> Owner RLS reader -> Pool-backed OTP receipt E2E).
  The final Express test uses a synthetic Hub session and fake SMTP, not a
  real authenticated Owner or delivered OTP.
- 5/5 new standalone/default-off/port/identity/route negative tests PASS.
- **290/290 isolated checks PASS; API TypeScript typecheck PASS**.
- All PG clusters and transient TS QA artifacts are cleaned by their runners;
  existing PostgreSQL17 Windows service is not restarted.

DELL OpenClaw `cst-engineering-reviewer` embedded/local advisory used
nine `read` calls on the manifest and eight SHA256-pinned source copies;
its reported verdict was **PASS_ADVISORY_SOURCE_ONLY**. The first gateway
attempt was REVIEW_INCOMPLETE and is NOT counted. The agent database
clean-close verification remained missing, and the final added synthetic
Express-to-real-PG test was created after the eight-source review snapshot.
All staged reviewer copies were hash-verified and removed. This advisory
is NOT a GitHub human approval, a signed reviewer provenance or an
authenticated Owner consent. The connected GitHub actor is
`Travelintrips`, so any PR published under that same actor would be
self-authored and cannot satisfy the separate human `Travelintrips`
approval gate. No unsafe bypass or self-approval is permitted.

**No push, merge, live email OTP, purpose-specific authenticated Owner
receipt, role LOGIN provision, Supabase migration, deployed standalone route,
GPT02/B001 worker claim/ACK, or PROD change. Stage 2 remains NO_GO.**

## Protected GitHub OpenClaw advisory contract interoperability fix

Review of Draft PR #1964 discovered that the existing immutable required
`OpenClaw Advisory Evidence` checker (checkout
`75250c944d4f0cefd14e4092f2c6248a3ac6c724`) accepts an exact
**six-field** `CST_OPENCLAW_REVIEW_V1` JSON comment. The original Policy B
read-only GitHub verifier demanded a seventh PR-supplied
`reviewerReportSha256` field, making simultaneous CI success impossible.
There was **no reason to relax the existing protected CI checker**.

The Policy B GitHub verifier now matches the **same canonical six-field,
multi-line marker** used by protected CI, including an exact reviewer run UUID,
full current PR changed-path equality, no extra JSON fields, no duplicated
JSON keys, existing bot PR identity, current-head distinct GitHub human review,
strict required Actions checks and no-bypass ruleset. The separate expected
review report SHA256 remains in server-trusted Policy B evidence configuration,
not in the untrusted PR-body packet, and cannot by itself authenticate agent
provenance.

The real pinned Python checker file was compared byte-for-byte via Git: it
is unchanged between the pinned CI checkout and this source baseline.
Cross-checker local QA ran the same canonical synthetic packet through both
Node and Python, with positive and negative seven-field contract tests.
**49/49 targeted GitHub verifier tests PASS**, including denial of missing
paths, malformed UUID, duplicate JSON keys, extra packet fields, false human
review, stale checks and mutable PR context. No synthetic packet was posted
as a real OpenClaw review, no Owner consent was recorded and no protected
CI requirement was changed.

The original OpenClaw source-only advisory for commit `e08be5d7` read 32
immutable files with 33 read calls but its provenance and clean-close receipt
remained unverified; it **must not** be claimed as a review of a later changed
PR SHA. Any new source commit needs a fresh SHA-bound review packet and
independent actual GitHub human approval before the protected gate may pass.

### Full post-fix LOCAL-FIRST regression

After the strict UUID check, the old disposable HTTP-to-PG fixture was
correctly rejected (`CONTEXT_INVALID`) because it still supplied a
non-UUID synthetic `reviewerRunId` and the former seven-key advisory
marker. Those **test fixtures** were corrected to use a proper synthetic
UUID and the exact six-key protected CI packet. No authorization check was
removed, bypassed, mocked away or weakened to make the tests green.

The final rerun on the updated source is **296/296 distinct local checks
PASS**: 229/229 Node security/regressions (including 49 GitHub verifier
checks and two actual pinned-Python CI parser integration cases),
14/14 Express HTTP, 5/5 standalone negative tests, 17/17 disposable
PostgreSQL17 SQL, 16/16 legacy HTTP to real disposable PG, and 15/15
actual same-role Pool/Owner reader including Express-to-PostgreSQL.
The API TypeScript typecheck also PASS. The disposable PG cluster was
shut down and deleted; no live Google session or SMTP was used.

Only the source-level Policy B GitHub verifier, its two offline test
harnesses and this QA document changed. This correction does not change
the legacy OpenClaw CI checker, protected `develop`, branch rules,
Owner OTP signer, RLS on CST-DEV or PROD, or any worker release gate.
Stage2 remains NO_GO until the exact new PR head passes verified source
advisory, distinct current-head GitHub human review, CI and a separate
authenticated CST-DEV Owner policy decision.

### GitHub CI Verify — dedicated Node test discovery isolation

After source-only PR #1964 was opened as `github-actions[bot]` and moved
to ready-for-review, GitHub CI Verify on source `632449b6` found exactly
three Policy B suite-loading failures: Vitest's broad `*.test.ts`
discovery picked up dedicated `node:test` HTTP, standalone and
disposable PostgreSQL17 files. Two showed `No test suite found`
(Vitest does not collect Node's built-in `test`), and the PostgreSQL
suite correctly denied normal CI before any DB access because its
disposable-local environment flag was absent.

**Remediation:** change only those three dedicated Node test source
file names from `.test.ts` to `.node-test.ts` (same assertions/content);
update their explicit TypeScript-to-JavaScript local QA runner paths.
No test was removed, skipped or made less strict. Vitest retains all of
its existing test discovery settings and test expectations, while the
explicit offline Node QA runner still executes all 14 + 5 + 15 Policy B
tests. No real database access or service startup is introduced.

The prior CI run showed 527 Vitest files PASS and these three
collection failures. This correction must be validated on the updated
GitHub PR head before claiming CI PASS. Retain the separate OpenClaw
Advisory Evidence and GitHub Owner review gates: a GitHub check failure
is not an authorization to waive review or activate Stage 2.
