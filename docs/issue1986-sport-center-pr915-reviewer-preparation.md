# Issue #1986 — Sport Center PR #915 isolated reviewer preparation (CST-DEV)

Owner authorized **preparation only** on 2026-12-11. Source-only. No credential, token, provider call, OTP issuance, process restart, or PROD deployment is authorized here.

## Pinned target
- Repository: `Travelintrips/Sport-Center-Admin`; PR: `#915`.
- Exact SHA: `3c0c74f90c3e25fe18e5d0241a14326a2203c16f`.
- Base SHA: `d2f0d3cf7c7d1afc97c105f60c23d6207eed7381`.
- Git diff SHA-256: `a299f52fe4de79acb6892b54eef5d291510f7268c021c4e4d5f4139ab596de76` (eight files, computed from DELL Git objects).
- Prepared request SHA-256: `52668d7cf4bfc5be347aa0fa5a0e617ffedf829a9f5a9df5a2f3d8458ca136ae`.
- Reviewer agent: `cst-engineering-reviewer` with its own new dedicated service identity `openclaw-sportcenter915-reviewer-dev`. **Never reuse `openclaw-issue1968-reviewer-dev`**, a legacy worker token, or any API credential from another project.

## State and scope
`artifacts/api-server/src/routes/sportCenter915ReviewerScope.ts` defines a pure, fail-closed scope check, with no imports by runtime routes or provider dispatch. It does **not** issue credentials or confer permission to call OpenAI. The Owner-only token issuer, credential generation, atomic maximum-four-call budget, transactional audit, independent cryptographic reviewer receipt, and revocation still require separate reviewed implementation before any runtime activation.

Only an independently approved future DEV activation may use `APP_ENV=development`, dedicated service mode, `model:chat` only, exact repo/PR/SHA/diff digest, `cst-engineering-reviewer`, UUID service identity/generation, and a lease no longer than ten minutes. The production and routine model gates remain OFF. Client-controlled headers, model aliases and job labels do not grant access. Re-pin and re-review on any source SHA or patch change.

## Source-only Owner issuer candidate (not mounted)
`artifacts/api-server/src/routes/sportCenter915ReviewerIssuer.ts` defines an isolated router factory for **future independent review only**. `sportCenter915ReviewerIssuerGate.ts` validates default-OFF `SC915_REVIEWER_ISSUANCE_ENABLED`, DEV host/origin, authenticated Owner, empty body and exact SHA/patch pin. The candidate would generate one 10-minute `model:chat` token with SHA-256 hash-only persistence, one-time response and transactional audit, denying duplicate issuance by unique service name. It is intentionally **not imported or registered** by `agent-runtime.ts`; no HTTP endpoint is live and no credential can be issued from this PR. Candidate Owner-only, audited, generation-pinned revocation and atomic four-call consumption are now implemented as unmounted source; renewal and real DB-integrated proofs remain unimplemented and must be independently reviewed before any activation or merge-to-release decision. A local policy pass must not be called a release authorization.
### Real isolated PostgreSQL 17 / HTTP integration verification
A separate `sportCenter915ReviewerIssuer.pg17.test.ts` uses the **actual unmounted Express router factory and Drizzle transaction/budget functions**, but mocks the Owner login middleware and service authentication exclusively inside the test. It targets only an operator-prepared disposable local PostgreSQL 17 instance on `127.0.0.1:55491`, with fixture tables under `ai_platform`. `SC915_PG17_TEST_ENABLED=true` is **required**; in ordinary CI this test file skips without connecting to a database. Do not point it at Supabase DEV or PROD.

Local E2E result (2026-12-11): **5/5 PASS**; no Owner and disabled flag deny, wrong origin and client scopes deny, two concurrent Owner requests yield exactly one hashed token and one audit, wrong generation revoke denies, valid revocation is audited, audit failure rolls back issuance. The actual Drizzle budget UPDATE permits **exactly four of 24 parallel requests**, then denies replay, bad token hash, bad generation, and revoked identity. Login middleware is mocked, so this is not proof of a real Owner browser session, independent reviewer attestation, or authorized OpenAI egress. Tear down the isolated schema and stop PostgreSQL after tests. The route and budget are still not mounted in the active gateway. All activation remains NO_GO.
## Verification and remaining gates
The pure unit suite `sportCenter915ReviewerScope.test.ts` is run with `vitest`; test vectors cover wrong identity, mismatched scope, disabled mode, wrong repo, wrong PR, SHA or patch change, expired or excessive TTL, future issuance, wrong source, and missing authentication metadata. Expected: 10/10 PASS. This is **preparation PASS only**; a mocked authorized claim does not represent actual Owner OTP, a generated token, an independent OpenClaw receipt or physical X904 check-in.

Do not merge/activate in order to bypass Core-AI-Foundation Issue #1968 and its independently separate reviewer contract. After a legitimate reviewed issuance path and distinct Owner authorization, obtain a verifiable source-only OpenClaw review for the immutable Sport Center SHA. The separate Owner email OTP and supervised rollback gate are still mandatory before VMSC PROD deployment. Default decision: **NO_GO**.