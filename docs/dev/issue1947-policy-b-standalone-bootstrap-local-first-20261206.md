# CST-DEV Policy B — isolated executable bootstrap (LOCAL FIRST)

**Environment:** CST-DEV `xssrfshdrtdfupgqwfdw`, never PROD.
**Parent:** bot-authored and human-approved PR #1964, source `b69dca048d56d4dcfb4404dc9f65804e9fb86ddc`.
**New work:** `local/issue1947-policy-b-standalone-bootstrap-20261206`, NOT on PR #1964.

## Actual scope

An independent, disabled-by-default standalone entrypoint is now prepared in:

- `artifacts/api-server/src/engineering-stage2-policy-b-bootstrap-config.ts`: verify environment, loopback, existing Owner pin, purpose-specific build/review/source metadata, GitHub read-only token, canonical 32-byte OTP HMAC secret, exact CST-DEV Supavisor username/host/port/database, and exact TLS CA SHA256.
- `artifacts/api-server/src/engineering-stage2-policy-b-server.ts`: use one dedicated `pg.Pool`, verify current/session PostgreSQL role, privilege restrictions, forced RLS on the two Policy B tables, and the same pinned eligible Owner metadata under column-level privileges **before** independently reading the current reviewed GitHub PR. Only then can the existing standalone SMTP provider be constructed and the pre-existing Policy B Express app listen on `127.0.0.1`.
- `artifacts/api-server/src/engineering-stage2-policy-b-standalone.ts`: fail closed **before dynamic imports** when disabled or missing any server-side proof.
- `scripts/dev/test_issue1947_policy_b_standalone_bootstrap.mjs`: offline negative tests only; no real login, database, SMTP, PR mutation or worker.

This **reuses** the existing CST Hub Google Super Admin verifier and standalone Hostinger SMTP module but does **not reuse** any old Owner OTP purpose, challenge, receipt, signer, developer runtime pool, shared `app.ts`, worker or Docker command. No migration, role elevation, email delivery or listener startup occurred.

## Explicitly still blocked

1. This new bootstrap is **not part of approved PR #1964**, and must receive its own current-head code review, CI and independent GitHub human approval. Merely pointing its environment configuration at the old approved commit is forbidden: the runtime requires the local build SHA to equal the reviewed GitHub PR head, and checks the real GitHub reviews and branch rules before opening a socket.
2. The CST-DEV policy-specific `engineering_stage2_policy_b_dev_login` role and challenge/receipt tables are **absent**. The candidate migration intentionally creates the role `NOLOGIN` and forbids actual execution without purpose-bound, authenticated Owner policy authorization. The new startup requires an independently provisioned constrained `LOGIN` role, and can never grant itself that privilege.
3. No live Policy B Google Super Admin Owner consent or purpose-specific email OTP/receipt exists. Approval of GitHub PR #1964 does not substitute for that consent. An authentication/permission step for provisioning must be recorded separately; **never assume `lanjut` is a signed Owner session**.
4. This entrypoint is not mounted by the current DEV app, Nginx, Docker or Hostinger. The live `/api/engineering-stage2-policy-b/summary` still returns an ordinary SPA HTML fallback, not a Policy B API response.
5. Windows DELL has the JS package `esbuild@0.27.3` but not the optional native `@esbuild/win32-x64` executable. Full native esbuild packaging is **not verified on DELL**. Offline TypeScript transpilation of all three bootstrap files and execution of the resulting ESM entry both passed safe **default-OFF** and missing-scope negative smoke scenarios. Do not label the native bundle PASS.

## LOCAL FIRST results

- **28/28** new bootstrap security checks PASS (including wrong PROD/DEV project, wrong role URL, missing GitHub source/review pin, invalid OTP key, CA fingerprint, unexpected ports, default-OFF, no shared app/worker access).
- The technical OpenClaw reviewer completed **11/11 read calls** and issued **REVISE**, identifying that env-supplied SHA alone does not prove the new bootstrap was actually included in GitHub's approved source scope. This finding has been addressed by adding the `requiredSourceFiles` parameter to the existing read-only GitHub source verifier, and requiring the three new bootstrap source files to be listed in the **real current PR diff** before the server checks SMTP or listens. A previously approved PR that omits these files is now rejected.
- Three new GitHub reviewer tests cover the missing-file refusal, valid complete diff acceptance, and invalid/duplicate required paths. The verifier now has **52/52** tests, previous baseline Node security becomes **232/232**, with **14/14** isolated Express, **5/5** standalone application, **17/17** disposable PG17 SQL, **16/16** real HTTP-PG17, and **15/15** restricted PG17 Owner/receipt/Express. **327/327 distinct local checks PASS** on the final post-fix rerun; API TypeScript noEmit PASS. The 48 PostgreSQL/HTTP checks used an isolated and deleted localhost PostgreSQL17 cluster; no CST-DEV/PROD database was written.
- Three new bootstrap source modules were compiled via the local TypeScript transpiler without network, and the resulting ESM entry process was executed twice: disabled and missing-auth-context both fail closed, return a fixed generic refusal, and never try to open a database, SMTP or HTTP listener.
- Disposable PostgreSQL17 cluster stopped and deleted; regular PostgreSQL17 Windows service remains untouched.

No code was pushed, PR updated, database migrated, email sent, DEV enabled, worker claimed or PROD touched by this local preparation. All security gates remain independent.
