# CST-DEV #1947 — Isolated PostgreSQL 17 transactional nonce QA

**Date:** 2026-12-04  
**Environment:** local disposable PostgreSQL 17.12 container on VPS `srv1792369` with network disabled.  
**Status:** `25/25 PASS` for isolated Postgres transaction semantics only. **NOT Owner approval, NOT a CST-DEV database migration, NOT deployed application E2E.**

## Verified environmental isolation

- Image reused from *local cache*: `mirror.gcr.io/library/postgres:17-alpine` (no pull)
- Container name: `cst-issue1947-pg17-qa-disposable`; `--rm`, `--network none`, `--read-only`, tmpfs-only PostgreSQL data / socket / temporary dirs
- CPU/pid/memory limited; no port published, no host volume or application/database credential mounted
- `SELECT version()` returned **PostgreSQL 17.12**. `current_database() = qa_issue1947`, `inet_server_addr() IS NULL` confirmed Unix socket access
- All schema creation, test rows and SQL functions occurred **only** within temporary `qa_issue1947` database and `qa_issue1947` schema. No Supabase CST-DEV/PROD SQL endpoint called by this test
- After PASS, `docker stop` succeeded and Docker `--rm` auto-removed the container and its tmpfs data. Running `core-ai-dev` and `ai-task-development` remained healthy. VPS disk stayed ~70% (60 GB available)

## Exact isolation fixture contract

The disposable test created only:
- `qa_issue1947.nonces`: review_id unique, owner_id, unique 64-lowercase-hex nonce hash, 64-hex session and context hashes, state PENDING/CONSUMED/INVALIDATED and PostgreSQL expiry
- `qa_issue1947.intent_events`: unique review_id and nonce hash, audit action **DRAFT_INTENT_ONLY** (not APPROVED), timestamp, owner reference
- `qa_issue1947.issue_nonce(...)`: PostgreSQL function implementing atomic new/replacement challenge, rejecting missing scope, invalid hash, invalid/overlong expiry, and reissue on finalized challenge
- `qa_issue1947.consume_nonce(...)`: SELECT FOR UPDATE, re-check expiry by `clock_timestamp()`, compare owner/nonce/session/context, conditionally mark CONSUMED and append audit within the same PostgreSQL statement transaction. Injected audit exception rolls back the state change
- `qa_issue1947_noaccess` role: NOLOGIN, no schema/table/function grants. Both fixture tables have ENABLE/FORCE RLS; role denied read and operation
- The disposable test used postgres superuser **only inside an isolated, network-none fixture** to install/test this schema. This does NOT prove a least-privilege app signer exists in CST-DEV

## Final run evidence — 25/25 PASS, exit 0

The final test performed separate `docker exec ... psql` processes against the isolated server. A simultaneous race used two independent sessions and a 600 ms locked-transaction hold.

| # | Check | Result |
|---:|---|---|
| 1 | Issuance of scoped nonce | PASS |
| 2 | First nonce capture | PASS |
| 3 | Second capture denied (replay) | PASS |
| 4 | Exactly one audit event | PASS |
| 5–6 | Issue and replace a pending nonce | PASS |
| 7–8 | Old nonce mismatch invalidates pending successor | PASS |
| 9–11 | Short-lived nonce issued; expiry rejects capture; no audit | PASS |
| 12 | Competing nonce fixture issued | PASS |
| 13–14 | Two concurrent PostgreSQL connections produce one winner and exactly one audit | PASS |
| 15–18 | Audit INSERT failure injects exception, rolls back consumed state, later valid capture succeeds | PASS |
| 19 | Invalid non-hex nonce denied | PASS |
| 20–22 | Session mismatch rejected and challenge cannot then be reused | PASS |
| 23 | Both tables have ENABLE and FORCE RLS | PASS |
| 24 | Unprivileged role denied table access | PASS |
| 25 | Captured event type is DRAFT_INTENT_ONLY, never APPROVED | PASS |

**Final console marker:** `POSTGRES17_DISPOSABLE_V3 pass=25 fail=0 network_none=true no_host_ports=true cst_dev_db_untouched=true prod_db_untouched=true approvalRecorded=false releaseDecision=NO_GO`.

## Fixture corrections and why they matter

The first attempts reported failed checks. They were **fixture errors**, not to be silently counted as PASS:

- An initial synthetic nonce used letters outside `[0-9a-f]`, correctly rejected by PostgreSQL's validity checks
- A second attempt reused the same hash across different review IDs; PostgreSQL's global nonce uniqueness constraint correctly refused issuance
- The final v3 fixture generated **distinct SHA-shaped hexadecimal hashes per (review ID, nonce label)** using built-in PostgreSQL `md5` concatenations solely for synthetic test IDs. These hashes are **not a proposed production nonce algorithm**: production nonce creation remains 24 bytes from `crypto.randomBytes`, hashed with SHA-256 before storage
- Final run used new unique review IDs to avoid interpreting data left by earlier failed fixtures as current evidence

No source code or database security constraints were weakened to make tests pass.

## Claims this does NOT establish

- Not a production PostgreSQL migration or test of the actual `aicore_dev_runtime` role, RLS grants, or Owner identity/session in CST-DEV
- No test of PostgreSQL failover, multi-host network partition, crash between HTTP response and commit, or DBA rollback
- No proof that the TypeScript `OwnerAtomicDraftStorePort` is currently wired to the disposable SQL fixture or to an active DB pool. The fixture is a separate reference of intended transactional semantics
- Not a final cryptographic reviewer attestation or authorized Super Admin decision
- Not complete Engineering Intelligence task writer, reviewer tool-routing or real target E2E acceptance

## Next appropriate boundary

Independent reviewer should inspect the exact draft SQL semantic contract and this QA evidence; preserve `NO_GO` while assessing the missing least-privilege signer, purpose-specific Owner bootstrap, real Postgres adapter and DB migrations. Any implementation touching CST-DEV database needs separate Owner/DBA approval.

**Invariants:** `superAdminApproval=NOT_RECORDED`, `implementationAuthorized=false`, `mergePermitted=false`, `deploymentPermitted=false`, `releaseDecision=NO_GO`. Preserve GPT02-1782, B001-06, B001-01..05 historical PASS and PROD.

## Reproduction from the exact committed SQL fixture

After the original 25/25 disposable PostgreSQL run, the reference SQL definitions were committed to a separate QA-only file:

- `src/services/__tests__/fixtures/issue1947-postgres17-disposable.sql`
- Verified Git blob SHA-1 `a5836214132f0d356bd8d2d3b23c6f89d83dbfeb` using both GitHub file lookup and `git hash-object` against the copied file
- SQL includes explicit `current_database() = 'qa_issue1947'` and `inet_server_addr() IS NULL` guard; it rejects use outside its temporary QA database and Unix socket
- A fresh disposable PostgreSQL 17 container using the same `--network none`, no host ports, read-only image root and tmpfs storage executed **that exact Git blob** successfully
- An independent **11/11 PASS**, exit 0, tested successful issue/capture/replay, exactly one intent audit, two concurrent psql sessions with one winner, rollback on injected audit failure, and RLS enforcement

**Exact reproduction marker:** `SOURCE_FILE_GIT_BLOB=a5836214132f0d356bd8d2d3b23c6f89d83dbfeb TEST_SUMMARY_PASS=11 FAIL=0 REVIEW_ONLY_NO_GO=true`.

The exact-file reproduction is narrower (11 checks) than the original broader 25-case run, and must not be misreported as the 25-case sequence being rerun from a committed harness. The committed file is an **SQL fixture only**, not a migration or automatic CI job. It was never executed in Supabase CST-DEV or PROD.

The second disposable container auto-removed successfully and its host-side SQL copy was deleted. `core-ai-dev` and `ai-task-development` remained healthy and disk usage approximately 70% (60 GB free).

**Security limitation remains:** this is not proof of an Owner identity/session verification adapter, least-privilege PostgreSQL signer role, RLS privileges against the live app role, production-grade PostgreSQL failover, or authorized final design approval. It cannot be merged, mounted, or deployed under the current `NO_GO` decision.
