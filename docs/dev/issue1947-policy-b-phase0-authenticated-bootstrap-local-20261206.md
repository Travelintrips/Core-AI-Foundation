# Policy B — break the consent/bootstrap dependency without touching live DEV

**Target:** CST-DEV Supabase `xssrfshdrtdfupgqwfdw`, PostgreSQL 17. **Never PROD.**
**Parent approved source:** PR #1964 `1e1a7f74afcb9702b4add51ecc8a48703d48d19a`, GitHub human review and required CI already PASS.
**Work location:** DELL isolated worktree; new local-only branch `local/issue1947-policy-b-phase0-owner-bootstrap-20261206`. Existing PR untouched.

## Problem: current source approval and current Policy B consent are different

Current reviewed candidate SQL `artifacts/api-server/scripts/security/engineering-stage2-policy-b-dev-candidate.sql` intentionally refuses live use without separate authenticated Owner authorization. But the **Policy B eight-digit email OTP cannot issue yet**, since its dedicated role and PostgreSQL challenge/receipt tables do not exist.

The existing `ai_platform.engineering_owner_otp_challenges` table is explicitly constrained to review ID `issue1947-stage2-owner-review`; its decision is `APPROVED_DESIGN_ONLY`, `REVISE`, or `REJECTED`. Reusing it as a Policy B/bootstrap approval or changing the old check constraints is forbidden.

## Minimal separate Phase-0 mechanism (source-only, not active)

The new local pure modules are:

- `scripts/dev/issue1947_policy_b_phase0_bootstrap_intent.mjs`: one-time, two-minute explicit bootstrap-only challenge for the **existing** signed CST Hub Google Super Admin session and same pinned active internal Owner. Verifies Owner twice, current GitHub source review on exact approved SHA, non-reusable nonce, session HMAC, CSRF, purpose and migration digest.
- `scripts/dev/issue1947_policy_b_phase0_private_file_audit.mjs`: standalone restricted private **filesystem** audit store, independent of the unprovisioned Policy B tables. Validates a directory pre-created by an administrator; uses exclusive file creation, HMAC with a distinct key, `fsync`, verification on readback and an exclusive claim marker. Intent receipt is valid for 15 minutes; a consumed claim cannot be repeated after a process restart. No SQL, login role, sending email, dispatch or production feature exists in these modules.

**Separate purposes:** Phase 0 is `CST_DEV_POLICY_B_BOOTSTRAP_SCHEMA_NOLOGIN_ONLY_V1` and only requests creation of protected *NOLOGIN* DEV schema. Phase 1 is `ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY`, requiring **fresh actual email OTP** after that schema exists. Neither authorizes Stage 2 release, signed V2 bypass, worker/PROD, or even automatic execution of the Phase-0 SQL migration.

**Security limitations to close before use:**

1. No real HTTP route or executable was enabled/deployed. Existing Hub session and Owner link functions are **not wired** to the new trusted `verifyHubOwner` port; the test-only synthetic callbacks are not evidence of real login.
2. No new source review, approved standalone bootstrap issue/PR, independent implementation authorization, live Owner session, or persisted live intent exists yet. All successful tests used synthetic identity and a disposable local directory.
3. Real Linux service identity and OS permissions (private 0700 directory, no symbolic path, owner/group check) must be independently checked before using the filesystem store. Tests on DELL Windows validate the HMAC, exclusive file and restart mechanics **but do not attest Linux ACLs**. These signed-by-one-service HMAC files are **not WORM records or independent cryptographic approval**.
4. No existing Policy B SQL has been applied to CST-DEV. The current approved SQL creates an isolated `NOLOGIN` role first; a separate later credential/LOGIN authorization is still required.
5. A privileged migration runner must independently verify the authentic Phase-0 receipt, require fresh Owner identity, exclusively claim the receipt, and **then** run the source-pinned migration, not mistake the mere presence of a signed receipt as permission for arbitrary SQL. This migration runner is **not implemented or authorized** in this local work.

## Required real sequence after independent review

Fresh CST Hub Google Super Admin login and explicit **bootstrap-only** browser confirmation (through independently reviewed dedicated route) → verify durable intent and its exact source/migration digest → independent authorized DBA consumes receipt once and applies **only** the approved NOLOGIN schema on CST-DEV → verify least privilege/forced RLS and no worker/PROD → independently provision scoped LOGIN/standalone (distinct DEV release gate) → issue and confirm the **real Policy B-specific eight-digit email OTP** → read durable PostgreSQL receipt → separate Stage 2 authorization.

At every interim step, `canApplySchema=false` and `releaseAuthorized=false` in these source-only modules. There is no work claimed as live.

## LOCAL FIRST verification

- New isolated Phase-0 Owner intent + filesystem audit QA cases cover missing/auth-forged session, stale verified Google proof, wrong Owner role, source review revocation, CSRF mismatch, replay, concurrency exactly one receipt, expiry, wrong project/role/source digest, tampering, HMAC mismatch, fsync/exclusive write semantics, restart persistence, one-time claim and no worker/PROD authority.
- PostgreSQL QA and source CI remain separate from this design. Do not push these new files or change already approved PR #1964 until independent source review and all relevant local regressions pass.

## Verified local checkpoint (6 December 2026)

- **40/40** new Phase-0 source-only challenge/audit/restart/replay tests PASS on DELL, all using synthetic Hub identity and a disposable temporary filesystem directory. With the previously approved source tests, final regression: **367/367 PASS** (300 Node, 14 Express, 5 standalone, 17 SQL PG17, 16 real HTTP↔PG17, 15 restricted Pool/Owner/Express). API TypeScript noEmit PASS. PostgreSQL 17 disposable cluster stopped and deleted.
- OpenClaw reviewer `cst-engineering-reviewer` read all five new files (six `read` calls including manifest, zero tool failures). **Review verdict: `REVIEW_INCOMPLETE`**, because true Hub Owner auth binding and Linux filesystem permissions have not been independently verified. This is **not** a source review PASS or authorization to deploy.
- No usable local Linux runtime was found on DELL: Docker, Podman and WSL Linux distributions unavailable. **Never claim Windows file-mode tests prove Linux 0700 ownership or ACL enforcement**. Do not install WSL/Docker or run QA on shared VPS/PROD to obtain a cosmetic PASS.
- The private file receipt is an HMAC-protected exclusive-create/synced audit entry, **not** a cryptographically independent reviewer signature or OS-level WORM record. A real audited authority requires independent deployment/review and a valid Owner session. Reusing the old OTP tables remains prohibited.

## Follow-up: exact existing Owner verifier and isolated HTTP boundary

This subsequent DELL-only local work adds, without changing any approved PR:

- `artifacts/api-server/src/services/engineeringStage2PolicyBPhase0TrustedOwner.ts`: production-intended **source-only** adapter using the existing `resolveEngineeringOwnerSession`, `verifyCstHubGpt02OwnerSession`, `verifyCstHubGpt02OwnerLink`, and **restricted** existing `loadScopedOtpOwner`. This reads only the existing Owner metadata through the old purpose-specific PostgreSQL read role; it **never reads or reuses any legacy OTP challenge/receipt**. The verifier checks Google proof/identity link and pinned internal Owner on every request, and retains the signed Hub verification timestamp rather than trusting HTTP fields.
- `artifacts/api-server/src/routes/engineeringStage2PolicyBPhase0Http.ts`: new standalone **unmounted**, default-OFF POST-only router. Requires loopback + trusted HTTPS reverse-proxy context, exact DEV Host and Origin, one JWT-shaped bearer, no cookies/forwarded-host overrides, bounded JSON, explicit bootstrap-only action, anti-CSRF and rate limiting. A successful confirmation returns a **non-authorizing Phase-0 intent receipt**, not an SQL/LOGIN/release grant.
- `scripts/dev/test_issue1947_policy_b_phase0_trusted_owner.mjs`: 13 local negative/positive tests exercising the actual existing Owner resolver with synthetic server-owned Hub/link/Owner readers.
- `scripts/dev/test_issue1947_policy_b_phase0_http_local.mjs`: 12 real loopback Express HTTP tests including one integrated chain through the actual existing Owner resolver → new Phase-0 core → private HMAC audit → one receipt and replay refusal. Both test suites avoid real Hub, PostgreSQL, SMTP, GitHub and PROD networking.

**Final local QA after these files:** **392/392 unique isolated tests PASS** (325 Node tests, 14 existing Express tests, 5 existing standalone tests, 17 disposable PG17 SQL tests, 16 real HTTP–PG17 tests, 15 restricted PostgreSQL Pool/Owner tests). API TypeScript noEmit PASS; disposable PG17 cluster removed. The new integrated test uses synthetic Google proof and Owner role but actual resolver/HTTP and disk audit source.

**Still important before any deployment:** there is NO deployed standalone Phase-0 runtime composition or real Google token and no validated Linux 0700 ownership/ACL on the intended service host. The trusted current-GitHub-review callback is injected by test code and must eventually be wired **fail closed** to the real protected GitHub API, including a fresh approved SHA and **all Phase-0 new source paths**; prior PR #1964 approval covers only earlier source and must **not** authorize these new files. The pinned older source SHA is a parent design/migration baseline, NOT review proof of the new Phase-0 implementation. This is source engineering progress, **not** external Owner consent or permission to apply SQL.
