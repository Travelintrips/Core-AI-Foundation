# Issue #1947 — Stage 2: fail-closed Docker create-ACK and effective task-writer scope

**Date:** 2026-12-05 | **Environment:** CST-DEV only | **Review status:** PROPOSED / NOT IMPLEMENTED / NO_GO

This file is a *security design addendum* for Draft PR #1948. It does not alter Docker runners, application routes, database schema, RLS/grants, schedulers, approvals, GitHub workflows, worker leases or PROD. It is not a signed reviewer receipt or an authenticated Super Admin decision. Preserve GPT02-1782, B001-06 and B001-01..05 evidence.

## A. Do not try to prove an unknowable daemon state

Observed QA checkpoints on VPS `srv1792369`:

- Real Docker Engine: after `docker run --rm` CLI timeout, an exact, uniquely labelled test container was still running; scoped cleanup worked (2/2 initial disposable checks).
- Two-phase `docker create` + `docker start --attach` with identity fences, wrong-label/wrong-CID refusal, independent peers and cleanup (12/12 disposable checks).
- Client-side delayed `docker create` after an initial absent `inspect` was observed and cleaned (10/10 disposable checks). This is **not** a test of daemon-internal late completion.
- The committed fake-daemon/SQLite journal QA harness `issue1947-late-create-journal-qa.py` (Git blob `d3dd6f170670ef838f7554ea38cfaee496b4711e`) passed 20/20, **but** its `FakeDaemon.is_quiescent()` is a contract assumption, **not** an available authoritative Docker Engine API.
- Independent reviewer `cst-engineering-reviewer` run `6d9bc110-8620-4801-841c-1639e7df6f15` returned **REVISE** on the fake quiescence limitation. Reviewer JSON was not cryptographically signed.

**Correction to design:** Never translate `docker inspect <name> => NOT_FOUND` into proof that all daemon-side create requests have terminated. The operational answer when a submitted create response is lost is `CREATE_OUTCOME_UNKNOWN`, not `CLOSED_VERIFIED`. Do not attempt to make an unsupported quiescence oracle out of repeated polling.

## B. Proposed one-invocation acknowledgment contract (not runtime code)

A trusted host-side adapter must persist, **before contacting the daemon**, an immutable record:
`(operationId, uniqueContainerName, randomPerRunLabel, approvedImageDigest, approvedArgvHash, requesterScope, createdAt, state=PREPARED)`.

A single daemon create request may be submitted; retries must not silently issue a second create with a new name. Bound the exact request to the recorded identity. Never accept client-supplied CLI flags, Docker socket path, container name or label.

| Event/proof | Proposed state | May produce successful cleanup receipt? |
|---|---|---|
| Before any create bytes have been sent, durably verified | `PREPARED` | **No** |
| Daemon create request submitted; response not proven | `CREATE_OUTCOME_UNKNOWN` | **No**, even after absent `inspect` |
| Authenticated Docker API create response carries an exact container ID and trusted identity is rechecked | `CREATE_ACKED` | Not yet |
| Only the exact `CREATE_ACKED` container was stopped/removed, removal was acknowledged, and subsequent Docker readback is absent | `CLOSED_VERIFIED` | **Yes**, scoped to this single acknowledged request |
| An unknown-response operation later reveals an exact matching container | `CLEANUP_UNCERTAIN` until its exact removal is verified; *create outcome remains unknown* | **No** until the original request's terminality is independently established |
| Missing/stale/tampered record, ID-label conflict, Docker unavailable, uncertain remove, unexpected parallel retry | `CLEANUP_UNCERTAIN` | **No** |

These names are **design-only concepts**, not active DB states. A loss of the daemon response can be reconciled to *remove a known container*, but cannot be reclassified as an unambiguous `CLOSED_VERIFIED` simply because the local process exited or a finite poll found nothing. If daemon-request terminality cannot be verified, retain `NO_GO` and a bounded operator-visible unresolved intent. No unbounded retry loop and no global Docker prune.

Host root/Docker-socket administrators are outside the protection boundary of a label: a container label prevents accidental collateral cleanup, not attacks by another principal with unrestricted daemon access. Docker API access, journal modification and cleanup must be confined to independently reviewed host custody.

## C. Required negative proofs before authorizing any active adapter

1. Request exits before sending bytes vs exits after sending unknown bytes: fail closed unless a separately verifiable terminal receipt exists.
2. Client dies immediately after create, after the exact daemon ACK, and after removal before durable close; reboot recovery must retain the correct outcome.
3. Daemon returns a create ID then becomes unavailable; no successful cleanup claim until readback.
4. Missing CID, wrong CID, wrong label, duplicate name, wrong project, malicious argv and stale record: no cleanup of an unrelated container.
5. Two concurrent requests, same operation replay, delayed daemon execution after timeout and retry with changed operation ID: no collision, no false terminal success.
6. Daemon socket disconnected, identity changes during removal, journaling fails, or cleanup request times out: `CLEANUP_UNCERTAIN`, never fabricated PASS.
7. No active GPT02/B001 worker or PROD container touched. Use disposable isolated daemon/environment for truly adverse daemon tests; do not interrupt the shared VPS Docker daemon.
8. Each bounded CI result identifies its exact Git SHA and distinguishes mocks, disposable Engine runs and deployed target E2E.

**Stage-2 design disposition:** `FAIL_CLOSED_ON_UNKNOWN_DAEMON_ACK` is a proposed invariant. Reviewer-signing provenance, authenticated Super Admin design approval, operational adapter verification and target E2E are NOT complete. `IMPLEMENTATION_NO_GO` / `MERGE_NO_GO` / `DEPLOY_NO_GO`.

## D. Source-to-runtime authorization evidence — read-only, not an endpoint exploitation claim

- Four actual standalone VPS source files `coding_runner.py`, `durable_worker.py`, `gcp_dev_controller.py` and `approval_api.py` had Git blob identities **exactly matching** their `deploy/ai-coding-standalone-dev/` files at `develop` `6581745a9149ef5d6998b9f8ece11c697f5dba9c`.
- The deployed `core-ai-dev` container's configured DEV database URLs use the project-scoped `aicore_dev_runtime` role; credential values were not logged.
- Direct PostgreSQL catalog inspection found the role has `SELECT/INSERT/UPDATE` table privileges but **no DELETE** on `ai_platform.ai_coding_tasks`. `anon` and `authenticated` lack direct table privileges.
- RLS is enabled but not FORCE on that table. The existing role-specific UPDATE policy found in the catalog is scoped to one legacy test task, not unrestricted updates; other roles and privileged paths need separate verification.
- The pinned API `PATCH /ai/coding/tasks/:id` source accepts parsed status `COMPLETED` under global authentication, but no project-level E2E acceptance predicate in that handler. Do NOT infer that the active endpoint can update all tasks: actual RLS, current DB role, auth middleware and any alternate connection paths matter.
- Existing migration `artifacts/api-server/src/migrations/20261029_dev_coding_task_run_insert_rls.sql` (blob `b26e66697a5b4dfa9ca58feca36b919a35a47a58`) restricts DEV runtime INSERT of new CWS tasks to status `PENDING`; it is not a general terminal-update policy.

**Next source gate:** inventory other effective runtime DB credentials, inherited grants, alternate connection pools, `SECURITY DEFINER` paths and deployed route revision; then test scoped task transitions only in an isolated disposable DB. Never touch protected live task IDs. Keep legacy task `COMPLETED` distinct from new `PROJECT_ACCEPTED`.

## E. Exact-source audit limitation

A tree-only scan of the exact baseline found 163 SQL and 432 Python/shell/ES-module script file paths; a content-wide lazy-blob grep on a temporary shallow clone stalled and was **cancelled** without results. The clone and audit process were removed. Those counts are **path inventory only**; neither SQL nor external-writer coverage is certified exhaustive. No statement of '0 other writers' is supported.

**Final:** documentation ready for independent review **of this addendum only**; human authorization `NOT_RECORDED`; overall Stage-2 `REVISE/NO_GO`.

## F. Real Docker Engine Unix API lost-ACK tests, 2026-12-05 (bounded operator QA)

Docker Engine API v1.56 was addressed **only** through VPS local Unix socket `/var/run/docker.sock`. Every test container used an unpredictable `i1947-*` name and exact `issue1947.qa` label, cached `python:3.13-slim`, network `none`, no exposed ports, read-only root filesystem, non-root user, dropped capabilities and resource caps. **No test container was started.** Exact matching names/labels were required for cleanup; final `docker inspect` confirmed no observed test-container residue. No application worker, cloud VM, production database or protected batch job was used.

### Case A — normal authenticated API response and deliberate response loss (10/10 checks PASS)

- Local HTTP `POST /v1.56/containers/create` produced HTTP `201` and an exact 64-character container ID, matching a daemon `inspect` response for the expected name/label. Scoped cleanup removed it; subsequent inspect was absent.
- A separate synthetic **client disconnect after submitting create request, before reading any response** returned `CREATE_OUTCOME_UNKNOWN` by policy. No matching container was observed during bounded polling. This absence **does not** prove daemon-side terminality; the client must keep an unresolved outcome and must never claim `CLOSED_VERIFIED` from the absent observation.

### Case B — HTTP 201 status observed, container ID deliberately discarded (9/9 checks PASS)

- A distinct local Unix socket HTTP create request reached the Docker daemon and yielded a `201 Created` response header. The test application **deliberately discarded the body**, without parsing or persisting the container ID.
- Docker `inspect` then located an exact matching, non-running container by its scoped name and label. Cleanup removed precisely that container and readback confirmed its absence.
- The test's application-level state remained `CREATE_OUTCOME_UNKNOWN`, **not** `CLOSED_VERIFIED`, even after the observable container was removed. This demonstrates a real successful create with missing caller-side ID—not a test of internal daemon latency.

**Result boundary:** `REAL_ENGINE_UNIX_API_19_OF_19_BOUNDED_CHECKS_PASS` = normal ACK, deliberate client response loss, and missing-ID cleanup within observed states. These were operator-run, not CI. They **do not** prove that an in-flight server-side request will never complete later, or that arbitrary daemon disconnects/reboots have an authoritative terminal receipt. Maintain `CLEANUP_UNCERTAIN / NO_GO` for unacknowledged creation until separately verified terminal operation evidence exists. A single absent `inspect` is never such evidence.

### Additional independent review requirement

OpenClaw must verify the exact new document blob after this addition, not automatically inherit prior review from earlier bytes. The existing unsigned technical reviewer `REVISE` status, Super Admin approval `NOT_RECORDED`, and `IMPLEMENTATION_NO_GO` remain unchanged. This is **not** a patch to the active Docker runner.
