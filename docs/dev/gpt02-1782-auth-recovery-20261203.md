# GPT02 #1782 — canonical publication recovery candidate

Scope: CST-DEV only, repository `Travelintrips/Core-AI-Foundation`, project
`xssrfshdrtdfupgqwfdw`, logical job `GPT02-1782`. Base source:
`ede9483f523e4011ec33c48b450bde07bdbc415e`.

This is source and verification evidence, not a PARTIAL checkpoint, an issued
OpenClaw command, a deployment receipt, or Owner Ledger E2E acceptance. Revision
3 and command `135c45d9-6329-4748-a86a-f9acc4d154b2` remain the last accepted
continuation reference. `DELIVERY_CONFIRMED` describes delivery only. Do not
replay that command, synthesize revision 4, or close the logical job from this PR.

## Established live baseline

Migration `20261203054038`, `gpt02_1782_restore_reader_callable_acl`, restored
the exact Hub/Core reader callable-function boundary on 3 December 2026. It
removed PUBLIC EXECUTE from only three autonomous-batch functions, preserving
their source hashes, explicit business-role permissions, role attributes,
memberships, passwords and table access. Each reader again has exactly the one
accepted callable function. No membership repair was needed.

The installed `gpt02-issue159-reader.service` recovered through its existing
retry mechanism at 05:41 UTC. Its actual Unix-socket `/health` response was HTTP
200 with `readerReady:true`, `twoSessionsVerified:true`, the correct independent
Hub/Core identities, and `signingPermitted:false`, `dispatchPermitted:false`.
The same real native probe passed at 05:55:45 UTC after the database restarted
at 05:55:20 UTC, and again at 06:42:23 UTC after source preparation. This is Hub/Core reader PASS, not Owner Ledger E2E PASS.

Historical v6/v9 canonical publication and the earlier positive Owner Ledger
E2E remain historical PASS. Their expiring evidence and consumed one-use
authorizations cannot be replayed for the newer nonce-bearing protocol.

## Defects addressed by this candidate

1. The pilot handoff can issue, transport and acknowledge a signed worker proof,
   but it cannot authorize publication into the canonical custody path. The
   missing boundary is now an explicit one-use Owner intent plus a separate,
   confined canonical writer. The pilot is not promoted implicitly.
2. The read-only readiness helper previously exposed false booleans for checks
   it never attempted. An additive `check_states` map distinguishes `PASSED`,
   `FAILED` and `NOT_EVALUATED`, preserving every existing gate and boolean.
3. Task183's top-level auditor error handler accepted any `RELOCK_` prefix and
   could reflect arbitrary error detail. An exact diagnostic allowlist now
   preserves known categories and redacts unknown exceptions. Exit 3 and all
   role, TLS, function-hash and relock checks remain intact.

The recorded auditor failure on 24 November preceded the currently installed
auditor source. Its journal is no longer available, so its exact historic
exception remains unknown. Current Task183 catalog pins match; the live auditor
role is still NOLOGIN, connection limit 0, expired and has no sessions. A source
diagnostic fix cannot make that login usable or prove a relock test.

## Authorization and publication contract

All new API paths are disabled unless
`GPT02_DEV_CANONICAL_PUBLICATION_ENABLED=true`, with exact DEV environment and
database isolation. Existing internal Owner session verification, current active
Owner state, session purpose, password-change state, and exact host/origin are
reused. No extra OTP, Owner-ID substitution, admin-key substitute, new signing
key, or signing purpose is introduced.

The explicit Owner flow is:

| Operation | Meaning |
| --- | --- |
| `GET /api/ai/agent-runtime/credentials/:id/canonical-publication/ready?expectedCredentialBinding=...` | Independently verifies the current signed pilot proof, protected persisted ACK, current Owner/credential and matching immutable issuance audit. Creates no intent and does not expire or rewrite the mailbox. |
| `POST /api/ai/agent-runtime/credentials/:id/canonical-publication/intent` | Accepts only the public binding, nonce, digest and action `PUBLISH_CANONICAL_WORKER_ATTESTATION`. Stores an exact, at-most-60-second intent and immutable audit in one transaction. |

Existing authentication middleware retains its normal audit/usage telemetry.
These GET operations do not create or update publication intents or rewrite the
mailbox; they are not a claim of zero database writes by all middleware.

The current Owner and credential generation are read under shared transaction
locks. The server captures the ACK timestamp; no client `approved` flag or
caller-supplied identity/ACK is accepted. Permanent `(credential_id, nonce)`
uniqueness prevents a new intent for a consumed or expired nonce.

The separate installed-worker flow is:

| Operation | Meaning |
| --- | --- |
| `POST /api/gpt02-reader-custody/canonical-publication/claim` | Current installed worker identity and exact public intent/nonce/digest consume `AUTHORIZED → CLAIMED` once. The claim audit commits before the signed public envelope is returned. |
| `GET /api/gpt02-reader-custody/canonical-publication/claims/:intentId/:claimId` | Revalidates current Owner, credential generation, issuance provenance and acknowledged proof immediately before publication. It cannot reopen a claim. |
| `POST /api/gpt02-reader-custody/canonical-publication/readback` | API independently reads and verifies the canonical file and current authorization, then records `CLAIMED → VERIFIED` plus immutable audit. Caller success flags are not evidence. |

Normal polling may advance the ACK for the exact same signed proof. That does
not invalidate the stored intent or extend its original expiry. ACK regression,
changed proof, lost readback, revoked Owner/credential, expired evidence or a
different issuance audit still deny publication. Post-commit expiry is checked
before successful API responses.

An unknown claim/commit/publication outcome stays consumed. There is no reset,
unclaim, automatic retry, automatic reissuance or automatic new command. An
idempotent readback can recheck an already verified claim while all original
authority remains valid; it does not republish the file.

## Confined writer

`gpt02-canonical-worker-publisher.mjs` is called by a new separate HTTPS bridge,
not by widening the pilot Publisher. Its production factory derives both
distinct Ed25519 public-key pins, fixes the canonical path, state directory,
ownership and broker URL, and accepts only the installed worker Authorization
channel. Caller-selected keys, authority objects, paths and ownership are
rejected. Fixture injection is explicitly restricted to `NODE_ENV=test`.

The writer preserves the original issuer signature. It checks protected path
metadata and pinned directory descriptors, refuses symlinks/hard links, records
a durable exclusive operation marker and consumed nonce, retains the exact
prior public proof as a content-addressed backup, and persists a monotonic
watermark. After fresh API reauthorization it performs atomic rename and fsync,
checks its own bytes, and requires independent API readback/audit before it
clears the local uncertainty marker. An authentic expired nonce-less historical
proof may migrate under a fresh intent; active or corrupt predecessors are
never overwritten.

The proposed launcher uses only an already installed immutable Node image with
`--pull=never`, a read-only root filesystem, dropped capabilities, a separate
state directory, the existing genuine TLS certificate/key mounted read-only,
and fixed bridge listener `172.20.0.1:18893`. The issuer receipt is a separately
read-only nested mount. Its presence is a safe-file prerequisite, not proof that
it is fresh or cryptographically valid. No bearer-token file, reader credential,
attestor/DBA private key, Docker socket or host PID namespace enters the child.
The existing pilot listener at 18892 and its mounts are unchanged.

The unit is static, has no install target or automatic restart, and its example
launch flag is false. These files are not installed or started by this PR.
Actual image/TLS/bridge/mount confinement must be verified during an authorized
DEV deployment; source tests do not prove that live boundary.

## Installed worker transport

An explicit Owner canonical-publication intent is made available through the
fixed DEV `GET /api/gpt02-reader-custody/canonical-publication/pending` route.
The route authenticates the already installed worker and scopes its read to the
current credential generation. It returns only the public `intentId`, `nonce`
and `digest` after checking the original intent window, current Owner, both
pins, issuance provenance, signed proof and fresh ACK. No candidate yields 204;
multiple current candidates are rejected. Reading a pending intent does not
claim it, create a command, issue proof or create a checkpoint.

A separate default-off transport in the existing dedicated DEV consumer pulls
that intent and sends its three public identifiers to the fixed canonical
HTTPS listener at `172.20.0.1:18893`, validating the genuine certificate for
`dev.cstlogistic.co.id`. It reuses only its existing in-process Authorization
identity. Before any POST, it reserves a durable attempt in its existing state
volume. An uncertain response stays reserved after restart; neither automatic
retry nor automatic Owner re-issuance is introduced. A bounded state ledger
fails closed when full. Logs expose only fixed status codes.

The separate Compose overlay defaults the canonical flag to false and mounts
only the standard public CA bundle read-only. No token file, publisher private
key, database credential or new signing key is added to the worker. The pilot
transport and the existing work execution path remain separate; this change
does not rebuild the OpenClaw gateway or DELL. Even verified canonical
readback leaves Owner Ledger E2E, DBA receipt and generic signing/dispatch
permissions false.

## Independent canonical readback mount

The existing API release path now has a separate strict, default-off public
custody mount gate. Only a new launch named exactly `core-ai-dev` can receive
the canonical flag; candidate/rollback names receive explicit false. The gate
requires DEV, the exact project, both distinct public pins and existing handoff
opt-in before any previously configured loader is called. It mounts only the
protected canonical public directory read-only; sealed reader activation and
its credential loader remain independent. Identical reader mounts are deduplicated
without replacing or broadening other mounts.

This directory mount permits atomic publisher renames to become visible at
independent API readback. Metadata checks may accept old or absent public proofs;
cryptographic validity and freshness remain mandatory runtime checks. The new
fixture verifies pathname reads after atomic replacement through a directory
descriptor; it is not evidence that a live Docker mount was inspected.

## Database changes and verification

The source-only migration creates a purpose-specific intent table with forced
RLS, immutable bindings, finite one-way transitions and permanent nonce
uniqueness. The API receives SELECT/INSERT and UPDATE on only the four transition
columns. Neither API roles nor readers receive trigger-function EXECUTE. The
existing immutable audit INSERT policy is preserved; a narrow SELECT policy
admits only matching DEV worker-attestation issuance provenance. No role,
password, service credential, shared default ACL or live feature flag changes.

Read-only hosted-catalog preflight confirmed PostgreSQL 17.6, the expected
integer/UUID foreign-key types, audit RLS/ownership, existing runtime
SELECT/INSERT permissions, absence of audit UPDATE/DELETE/TRUNCATE, and the
expected audit INSERT policy. The new intent table was absent. The migration
has not been applied to the hosted project.

Local isolated verification before PR:

| Suite | Result |
| --- | --- |
| Canonical service, repository, runtime, migration contract and HTTP authorization | 92 tests PASS |
| Owner custody panel, including new canonical actions | 69 tests PASS |
| Canonical writer and HTTP boundary | 25 tests PASS |
| Canonical fixed launcher | 6 tests PASS |
| Read-only readiness diagnostics | 22 tests PASS |
| Task183 diagnostics and explicit scoped execution mode | 17 tests PASS |
| Installed canonical intent transport, mocked network/TLS | 27 tests PASS |
| Existing consumer event transport | 2 tests PASS |
| Independent canonical public-directory deployment gate | 14 tests PASS |
| Existing reader mount/release integration | 28 tests PASS |
| Full API and frontend TypeScript checks | PASS after building existing workspace declarations |

The selected suites above total 302 source/unit/mock checks. An additional 14
legacy consumer regression cases passed locally; its existing test that
creates a synthetic TLS certificate was not run, and is not counted as PASS.
The new transport tests use mocked TLS failure/success and create no certificate.

The initial real PostgreSQL CI fixture exposed an operator-precedence defect
in the new JSON constraint. The receipt extraction is now explicitly grouped
before key subtraction, with a regression test. CI is pinned to PostgreSQL 17
tools to match the hosted major version; no package is installed on the VPS.

The first successful dedicated run was [47053068534](https://github.com/Travelintrips/Core-AI-Foundation/actions/runs/47053068534)
at SHA `261246ab0fce7ac1b703b14d5631f77c9eb3ecb2`, including all 11 actual
PostgreSQL 17.12 fixture checks. That is predecessor evidence; the later
transport/deployment integration changes still require their own exact-head CI.

The dedicated CI also applies the exact SQL to a fresh private Unix-socket
PostgreSQL cluster and tests RLS, ACLs, immutable fields, replay, transitions and
audits. The fixture refuses hosted DSNs, existing sockets and root execution;
missing PostgreSQL binaries fail the job. No repository secret is used. Record
the actual CI run/result separately; this document does not assert that CI or
live E2E passed merely because the harness exists.

## Task183 native grant mismatch and scoped mode

The read-only catalog census on 3 December 2026 found no open/eligible legacy
writer window and no reader window. These counts were observed as the existing
management identity with bypass-RLS, rather than an empty RLS-filtered result.
The native `dev_gpt02_relock_catalog_auditor` has no EXECUTE on the four legacy
cleanup functions and no membership in `dev_gpt02_relock_executor`. It does have
the previously reviewed EXECUTE permission on
`gpt02_guard.relock_task183_preparer()`, whose approved definition hash remains
`29b12f360e075433fb7590282b1a7605388f41b9b424c50ab2f7e7e85364b045`.

Therefore, merely restoring this auditor's login and starting the existing
combined supervisor would leave a legacy-lane permission failure. This is a
prospective activation defect established from current source/catalog; the
historical November exit-3 cause remains unverified without its journal.

The source now supports explicit `GPT02_RELOCK_EXECUTION_MODE=task183_only`
with the existing `GPT02_TASK183_RELOCK_REUSE_ENABLED=true` and DEV environment.
Invalid or missing opt-in is rejected before credential access or connection.
This mode invokes only the existing pinned Task183 preflight/function; it never
calls legacy cleanup or expands grants. Default `combined` behavior is preserved.
The new output stays `NO_GO`, with authorization/signing/dispatch false,
`legacyRelockAttempted:false`, no invented legacy counts and
`connectedSessionTerminationProven:false`.

The approved Task183 function targets only `gpt02_core_prep_login` for its one
`ALTER ROLE`: NOLOGIN, connection limit 0, PASSWORD NULL and expiry 2000-01-01.
Its backend termination is also filtered to that exact login. Catalog-derived
inspection at 07:13:45 UTC found no ALTER of `gpt02_core_prep_owner`, no dynamic
EXECUTE format or grant/revoke, and no reference to either Owner reader role.
It is not an Owner reader #1782 closeout mechanism and cannot be run under the
user's current no-password/no-relock restriction. Neither restoring login nor source tests
prove a genuine connected-session termination. The installed auditor and its
masked timer have not been changed.

Latest separate live observations are preserved in
[gpt02-1782-readonly-observations-20261203.json](gpt02-1782-readonly-observations-20261203.json).
The structured checkpoint scans used their recorded individual timestamps;
none of those observations is a new checkpoint or issuer receipt. Installed
Hub/Core health returned HTTP 200 with `twoSessionsVerified:true` at
07:08:12 UTC. This is separate from the still-unverified authenticated Owner
Ledger GET.

## Remaining live acceptance and permission boundary

Source review/CI and authorized DEV installation must precede activation. Then
the genuine existing Owner issuance/pilot ACK and the explicit bound intent are
required; no chat message or script may fabricate those records. The installed
worker transports its identity internally without exporting a token.

Canonical publication alone does not renew the dedicated
`gpt02_owner_ledger_reader_1782_dev` login, generate the independent DBA receipt,
prove the sealed credential's native login, or pass the real Owner Ledger GET.
The base `gpt02_owner_ledger_reader_dev` is shared with Task190 and must not be
substituted. The dedicated reader's recorded expiry is 26 November 2026.

The user's explicit ban on `ALTER ROLE` and relock remains a live boundary.
Completing the native bounded reader window and Task183 test requires specific
authorization for the exact dedicated DEV lease operation and genuine guarded
relock/closeout. A short password expiry alone does not close existing sessions.
No password reset, guessed signature, forged certificate, secret copying,
generic signer/dispatch activation, PROD change or Payroll reopening belongs
to this recovery.

Keep the Nginx guard and its existing rollback backup, auditor timer state and
DBA preparation state unchanged until their independent prerequisites and
authorized procedure are verified. Preserve Hub/Core, Gateway, OpenClaw and
DELL PASS evidence. Only actual independent DBA receipt, sealed credential,
authenticated Owner Ledger GET and authorized safe closeout can establish the
remaining live E2E acceptance.

References: [historical v6](https://github.com/Travelintrips/Core-AI-Foundation/issues/1782#issuecomment-7184322202),
[historical v9](https://github.com/Travelintrips/Core-AI-Foundation/issues/1782#issuecomment-7196943660),
[reviewed canonical boundary](https://github.com/Travelintrips/Core-AI-Foundation/pull/1908#issuecomment-7322958970),
[Node 22 file operations](https://nodejs.org/download/release/v22.23.3/docs/api/fs.html),
[Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/).
