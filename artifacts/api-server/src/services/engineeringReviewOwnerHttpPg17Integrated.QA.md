# Issue #1947 — Isolated Node HTTP → Owner mock → PostgreSQL 17 real transaction QA

**Status:** \`BOUNDED_QA_PASS\` (10/10 in corrected focused run); overall Engineering Intelligence \`NO_GO\`.

**Date:** December 4, 2026. **Scope:** CST-DEV engineering review draft #1948; no application mount, merger, deployment, DB migration or real Owner approval.

## Code under test (exact GitHub SHA-1 blobs)

Six already reviewed, **unmounted** draft source modules were copied byte-for-byte from the isolated branch and verified by \`git hash-object\` before test-only runtime import-suffix rewriting in a temporary directory:

| Source module | Git blob |
|---|---|
| \`engineeringReviewOwnerHttpAdapterDraft.ts\` | \`8b81da1981738460c327ca032c3b10348faaaf5a\` |
| \`engineeringReviewTrustedOwnerBoundaryDraft.ts\` | \`1ef86d6dc674f58d163ff7dffc37b9b6e8b452fe\` |
| \`engineeringReviewOwnerSessionVerifierDraft.ts\` | \`5302b79dcea38a23cdb28dde1f04bb0151b5849c\` |
| \`engineeringReviewOwnerAtomicIntentDraft.ts\` | \`6d1471bb3258f9e90d69efe4094d1535ffe1b112\` |
| \`engineeringReviewOwnerDraftPreflight.ts\` | \`fda33c509da41dae46f705d0947c8ce782ec0415\` |
| \`engineeringReviewOwnerPg17DisposableAdapter.ts\` | \`b242ef957100be8991bcf4a1746bbea308252466\` |
| \`issue1947-postgres17-disposable.sql\` | \`a5836214132f0d356bd8d2d3b23c6f89d83dbfeb\` |
| \`issue1947-postgres17-leastprivilege.sql\` | \`14844dc357cf222e5b65a69ecefc580b0ccb12a3\` |

No modified runtime copies were committed to application source; rewriting the relative TS suffixes was exclusively for Node 22's \`--experimental-strip-types\` when running outside the monorepo. Real application production imports, router and deployment remain unmodified.

## Disposable environment

- Existing local PostgreSQL **17-alpine** Docker image; \`--network none\`, no published ports, \`--read-only\`, tmpfs-backed database data, dedicated private Unix-socket mount with 0700 permissions and auto-remove.
- Temporary PostgreSQL DB **\`qa_issue1947\`** and existing committed QA-only base/RLS SQL fixtures. Fake Owner ID 1001 is test-only, not a mapping to a real user.
- Node 22 and installed \`pg@8.22.0\`; the PostgreSQL connection used \`qa_issue1947_caller\` with ephemeral randomly generated SCRAM SHA-256 test password, **NO \`SET ROLE\`**, and no Supabase URL/secret.
- Local Node \`http.createServer\` bound **only** to \`127.0.0.1:0\`, forwarding actual \`rawHeaders\`, HTTP method/path, and measured raw body bytes to the exact HTTP adapter source.
- Synthetic HS256 owner cookie with numeric sub and fake signing secret; session-bound mock CSRF verifier; fake fresh Owner role, fake independent reviewer recommendation \`APPROVED\` (test-only). Review could be changed to \`REVISE\` to confirm fail closed. Real cryptographic reviewer signature not tested.
- The mock credential and DB were temporary and cleaned after test. The HTTP listener was never externally routable, and this does not test a real TLS reverse proxy.

## Two test passes: important distinction

The **initial broad ad hoc operator harness** reported \`5 PASS / 18 FAIL\`. A separate narrow HTTP adapter probe using actual raw HTTP demonstrated that the header/parser path could correctly return 202 in a synthetic case. The original harness was removed by its cleanup trap before all status codes were captured; **its exact failure cause was not conclusively established**. Do not claim the broad 23-case test passed or classify its failures as confirmed product bugs.

The **corrected, focused operator harness** used the same exact draft source blobs and a more direct request-response diagnostic. On a **fresh** disposable PostgreSQL 17 instance, it completed **10/10 PASS, exit 0**:

1. Node HTTP binds to 127.0.0.1 only
2. Real PostgreSQL SCRAM role session is the intended \`qa_issue1947_caller\`
3. Missing Owner cookie returns HTTP 401
4. Wrong Origin returns HTTP 403
5. Wrong mock session-bound CSRF returns HTTP 403
6. Valid synthetic Owner and approved mock review issue nonce through **real PostgreSQL**, HTTP 202
7. Reviewer changed to \`REVISE\` before consume returns HTTP 403
8. Revalidated mock reviewer and same synthetic session consume exactly once through **real PostgreSQL**, HTTP 202
9. Replaying the same nonce returns HTTP 403
10. PostgreSQL audit contains **exactly one** \`DRAFT_INTENT_ONLY\` event (not an Owner approval)

The console finished with:
\`\`\`text
CST_DEV_PG17_HTTP_LOOPBACK_V2_PASS=10 FAIL=0 DB=qa_issue1947 NETWORK_NONE=true OWNER_APPROVAL=false RELEASE=NO_GO
HTTP_TO_PG17_V2_EXIT_OK
\`\`\`

All HTTP response bodies returned \`ownerApprovalRecorded=false\`, \`implementationAuthorized=false\`, \`mergePermitted=false\`, \`dispatchPermitted=false\`, and \`releaseDecision=NO_GO\`. The fixture SQL action constraint also rejects non-\`DRAFT_INTENT_ONLY\` events.

The second operator test harness was *temporary* and is not itself a committed CI test. The explicit checks above are operator-observed disposable QA, not an automatically reproducible GitHub Action. The prior CI \`47362588399\` on source SHA \`4ba9085dea920fa3491c4907fe38560e4fb16a46\` passed the separately committed loopback-with-mock-store tests; it is **not evidence that CI ran this PostgreSQL-integrated operator harness**.

## Cleanup and open blockers

Both disposable database containers were stopped and automatically removed, and scratch JS/SQL/credential/socket directories were deleted. Verified on VPS: no issue1947 QA container remains; \`core-ai-dev\` and \`ai-task-development\` healthy; disk ~71% (58 GB available).

**NOT proven:** a deployed Owner-authenticated engineering decision, a trustworthy signed technical reviewer attestation, a live CST-DEV signer with approved DB grants/migrations, secure network transport and real proxy admission, multi-host failover, complete task-writer completion gates, or runtime E2E. No real Owner/PROD database changes occurred.

**Final decision:** \`ISOLATED_HTTP_PG17_INTEGRATION_10_PASS\` with a narrower test scope; \`AUTHENTICATED_SUPERADMIN_APPROVAL_NOT_RECORDED\`; \`OVERALL_DESIGN_REVISE\`; **\`IMPLEMENTATION_NO_GO\`**. Keep Draft PR #1948 unmerged and unmounted; protect GPT02-1782, B001-06 and B001-01..05 PASS evidence.
