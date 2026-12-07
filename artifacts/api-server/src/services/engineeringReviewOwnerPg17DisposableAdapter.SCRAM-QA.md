# Issue #1947 — SCRAM-authenticated PostgreSQL 17 disposable adapter QA

**2026-12-04. DRAFT-ONLY, NO_GO, not an application implementation or Owner approval.**

## Purpose

Remove the previous QA dependency on a superuser running `SET ROLE qa_issue1947_caller`. Demonstrate an actual PostgreSQL login as the narrowly privileged fixture caller using SCRAM-SHA-256. This is not a production signer, session service or secret-delivery mechanism.

## GitHub code change

- In unmounted `engineeringReviewOwnerPg17DisposableAdapter.ts`, require **both** `current_user='qa_issue1947_caller'` AND `session_user='qa_issue1947_caller'`, as well as `current_database()='qa_issue1947'` and `inet_server_addr() IS NULL`. This prevents the QA adapter from accepting a `postgres` superuser session that merely executes `SET ROLE qa_issue1947_caller`.
- In `engineeringReviewOwnerPg17DisposableAdapter.test.ts`, add an explicit negative test where `current_user` is the accepted caller but `session_user` is `postgres`; deny issue and consume. All identity checks run on the **same checked-out client** as any function calls.
- This check only confirms SQL identity returned by the server; it is not a full proof against a malicious in-process dependency injector, an OS-level socket attacker, or a future unapproved production connection adapter.

## Actual disposable PostgreSQL 17 integration (18/18 PASS)

Host: authorized VPS `srv1792369`. Container: `cst-issue1947-pg17-scram-disposable` with image `mirror.gcr.io/library/postgres:17-alpine` from existing cache. No image pull, no network, no published ports, read-only root filesystem, tmpfs-only PostgreSQL data, and private Unix socket mount (directory permission `0700` belonging to the fixture PostgreSQL user). Container auto-removed after the run.

- Created temporary `qa_issue1947` database only, using the existing committed `issue1947-postgres17-disposable.sql` and `issue1947-postgres17-leastprivilege.sql` exact blobs.
- Temporarily altered **fixture-only** role `qa_issue1947_caller` from NOLOGIN to LOGIN with a randomly generated 32-byte secret and `SCRAM-SHA-256` password hash. A first-match `pg_hba.conf` local rule required SCRAM for this role/database on the socket. Role stayed NOSUPERUSER, NOCREATEROLE, NOBYPASSRLS and had **no direct table write grants**.
- A local Node 22 process using the existing `pg 8.22.0` package connected via the private Unix socket **as `qa_issue1947_caller` directly** with the ephemeral secret passed only through its process environment (never displayed or stored in Git). **No `SET ROLE`** was executed in the Node integration process.
- The adapter was the **exact pinned GitHub TS source** (Git blob `b242ef957100be8991bcf4a1746bbea308252466`) copied to the temporary QA directory; Git blob identity was verified prior to running.
- Positive issue/consume returned only `DRAFT_INTENT_ONLY` audit state, not `APPROVED`; replay denied. Concurrent `pg` client operations yielded a single captured intent. `postgres` and wrong-database actor paths were rejected by adapter. Wrong password returned PostgreSQL SQLSTATE `28P01`. Wrong Owner ID and mismatched session fingerprint were denied by the stored function and RLS. Caller direct `UPDATE` and audit read were denied.

**Result marker:** `PG17_SCRAM_REAL_ROLE_LOGIN_ADAPTER_PASS=18 FAIL=0 AUTH=SCRAM_SH256 SET_ROLE_NOT_USED=true CST_DEV_DB_TOUCHED=false PROD_DB_TOUCHED=false APPROVAL_RECORDED=false RELEASE=NO_GO`.

The disposable database contained two synthetic intent events and **zero approval events**. After the run, Docker container, ephemeral password in process environment, SQL files, Node script and socket directory were cleaned up. Independent inspection confirmed both `core-ai-dev` and `ai-task-development` remained healthy and VPS disk about 70% (60 GB available).

## Exact limits

1. This QA modifies the fixture's temporary caller LOGIN state, not any live CST-DEV/PROD role.
2. Other local fixture roles in the isolated container may use PostgreSQL trust for bootstrap. Only the `qa_issue1947_caller` connection was explicitly required to use SCRAM; no host-level attacker simulation was performed.
3. The Node integration harness was operator-side disposable QA; it is **not committed as an automated CI/E2E test**. The static Vitest negative tests for `session_user` are committed in the draft branch.
4. No actual `aicore_dev_runtime` permission was granted, no Supabase database contact, no production credential, no new cloud provider, and no authenticated Owner action.
5. The existing v4.1 full engineering design still needs an authenticated Owner-specific bootstrap approval channel, independent reviewer credential verification, role-specific operational signer architecture, verified durable audit schema and full target E2E. **Draft helper review is not implementation approval.**

**Status:** isolated PostgreSQL SCRAM login QA PASS; CI on changed SHA to be verified separately; `SUPERADMIN_APPROVAL=NOT_RECORDED`; `IMPLEMENTATION=NO_GO`. Keep PR #1948 draft, no merge, no route mount or deploy. Preserve GPT02-1782, B001-06, Batch B001-01..05 historical PASS and PROD.
