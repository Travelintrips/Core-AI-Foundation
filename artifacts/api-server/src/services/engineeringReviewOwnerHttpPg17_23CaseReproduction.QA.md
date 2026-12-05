# Issue #1947 — Reproducible 23-case HTTP-to-PostgreSQL 17 QA

**2026-12-04 — CST-DEV only — DRAFT, unmounted, NO_GO.**

## Verified reproducible results

The following two new GitHub files constitute a manually gated, reproducible suite:
- `src/services/__tests__/fixtures/issue1947-http-pg17-23cases.mjs` — Git blob `89a8440c27e20c620e130c7a816b31310e8b257a`, exactly 23 named diagnostics with status codes.
- `src/services/__tests__/fixtures/issue1947-http-pg17-23cases.sh` — final Git blob `1d90f8cc4b53b0828ad25f630e18e64f738eac97`. Checks exact original source SHA1, explicit manual opt-in, local-only Docker PG17, disposable Node test runner, cleanup trap.

**Three independent fresh isolated PostgreSQL 17 instances all yielded 23/23 PASS, zero FAIL, process exit 0.**

| VPS process PID | Script revision | Result |
|---|---|---|
| 2101178 | first GitHub runner commit e3c423b654e5dbcca429593c1175858921b33ca5 | 23/23 PASS |
| 2103882 | same first runner, fresh DB | 23/23 PASS |
| 2111806 | final hardened runner commit b49711a57084267e63a90401e5667617b1adc67e | 23/23 PASS |

One separate default-off test (VPS PID 2111216) left the ALLOW flag unset: it exited **2**, emitted the expected blocked diagnostic, and created no PG17 container.

Console marker on all three actual 23-case runs:

`CST_DEV_1947_REPRO_23_SUMMARY PASS=23 FAIL=0 PG=17_SOCKET_ONLY DB=qa_issue1947 HTTP=127.0.0.1 ONLY_TEST_INTENT=true OWNER_APPROVAL=false PROD_DB=false LIVE_DEV_DB=false RELEASE=NO_GO`

## Source and isolation

Original Git source bytes verified by `git hash-object` before each run:
- HTTP draft adapter: `8b81da1981738460c327ca032c3b10348faaaf5a`
- Trusted Owner boundary: `1ef86d6dc674f58d163ff7dffc37b9b6e8b452fe`
- Owner JWT verifier: `5302b79dcea38a23cdb28dde1f04bb0151b5849c`
- Atomic intent contract: `6d1471bb3258f9e90d69efe4094d1535ffe1b112`
- Owner preflight: `fda33c509da41dae46f705d0947c8ce782ec0415`
- PostgreSQL disposable adapter: `b242ef957100be8991bcf4a1746bbea308252466`
- PostgreSQL SQL fixture: `a5836214132f0d356bd8d2d3b23c6f89d83dbfeb`
- PostgreSQL least-privilege role SQL: `14844dc357cf222e5b65a69ecefc580b0ccb12a3`

Only private scratch copies of TypeScript imports were rewritten for the Node22 type stripper. Git source unchanged. PostgreSQL 17 ran in disposable Docker `--network none --read-only --rm`, tmpfs-backed data and a private Unix socket with **no published ports**, database **qa_issue1947** only. Node HTTP listened on **127.0.0.1** only; synthetic JWT Owner ID 1001, technical reviewer recommendation and session-bound CSRF were mock data, NOT a real user. The PostgreSQL test role used ephemeral random SCRAM SHA256 authentication and had no direct table writes. The test runner stopped and auto-removed each container and deleted scratch files/sockets. No connected Supabase DB or application worker was contacted.

## All 23 cases

1. Loopback-only listener
2. PostgreSQL SCRAM direct caller identity
3. Caller has no direct table UPDATE
4. Missing cookie → 401
5. Incorrect Origin → 403
6. Incorrect CSRF → 403
7. magic_login-purpose JWT → 403
8. password_reset-purpose JWT → 403
9. Wrong Owner JWT subject → 403
10. Demoted Owner → 403
11. Reviewer decision REVISE → 403
12. Changed technical review digest → 403
13. Machine Authorization header → 400
14. Browser-injected Owner approval fields → 400
15. No PostgreSQL intent before valid synthetic issue
16. Nonce issue over HTTP into actual PostgreSQL → 202
17. Request for real APPROVE action → 400
18. Reviewer revoked before consume → 403
19. Owner role demoted before consume → 403
20. Two concurrent PostgreSQL consume requests → exactly one 202 and one 403
21. Replay of consumed nonce → 403
22. Exactly one DRAFT_INTENT_ONLY audit row
23. Zero genuine approval/audit action rows

All verified successful and rejected responses had NO-GO / zero approval authority.

## Important remaining limitation

The older **uncommitted** broad ad hoc harness reported **5 PASS / 18 FAIL**. It was cleaned up before its exact per-case response diagnostics were captured. Therefore its **historical root cause remains UNKNOWN**, and this report does NOT claim to have diagnosed it or that its 18 results were valid. Instead, the new reproducible, SHA-pinned 23-case harness has covered those same security outcomes **three times from scratch**, replacing the unreliable QA checkpoint with consistent, logged outcomes.

This manual operator-side runner is not automatically executed by GitHub CI. CI may verify repository/build/test status, but must NOT be falsely presented as proof GitHub ran Docker/PostgreSQL tests. Actual TLS/proxy configuration, human Owner authentication, cryptographic review attestation, operational signer/DB migration, complete task-writer gating and DEV E2E remain unimplemented and unverified.

**Verdict:** `REPRODUCIBLE_HTTP_PG17_23_CASES_PASS_THREE_RUNS`, `HISTORICAL_FAILURE_ROOT_CAUSE_UNKNOWN`, `OWNER_APPROVAL_NOT_RECORDED`, `IMPLEMENTATION_NO_GO`. Do not merge Draft PR #1948, mount routes, deploy, dispatch, or change GPT02-1782/B001-06/B001-01..05 evidence or PROD.
