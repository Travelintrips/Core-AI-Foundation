# GPT02 CST-DEV maintenance executor candidate

## Purpose and scope

Use one dedicated database identity, `dev_gpt02_relock_executor`, to close
expired writer and scoped-reader windows through the existing four relock
functions. The runtime reuses the canonical supervisor in `ops/dev/gpt02/`.
The older writer-only supervisor in `deploy/` is not the source for this change.

This package is source and isolated-test evidence. It does not install a
credential, enable LOGIN, start a service, unmask a timer, authorize a GPT02
transaction, or enable signing/dispatch. The existing one-shot, owner-ledger,
Task183 and transaction gates retain their existing behavior.

Source baseline: `develop@ede9483f523e4011ec33c48b450bde07bdbc415e`.
Target: CST-DEV `xssrfshdrtdfupgqwfdw`, PostgreSQL 17.6, VPS `srv1792369`.

## Components

| File under `ops/dev/gpt02/` | Responsibility |
| --- | --- |
| `gpt02_relock_executor_stage.CANDIDATE.sql` | Atomic, guarded caller/ACL transition; keeps the executor inactive |
| `gpt02_relock_executor_owner_stage.MANUAL.sql` | Human-admin staging using one existing membership option inside one transaction, restored before commit |
| `gpt02_relock_executor_privileges_readonly.sql` | Effective privilege inventory without application data or password verifiers |
| `gpt02_relock_executor_attest_readonly.sql` | Independent database after-state checks; never a service or authorization permit |
| `gpt02_relock_executor_abort.CANDIDATE.sql` | Commit NOLOGIN first, then separately terminate remaining executor sessions |
| `gpt02_relock_maintenance_executor.mjs` | Fixed DEV identity, systemd credential input, four existing cleanup calls |
| `gpt02_relock_maintenance_executor.test.mjs` | Isolated runtime, denial, partial failure and log-redaction tests |
| `test_gpt02_relock_executor_pg17.py` | Disposable PostgreSQL 17.6 regression tests |
| `test_gpt02_relock_executor_owner_stage_pg17.py` | Disposable PostgreSQL 17.6 tests for the exact existing ADMIN and membership profile |
| `fixtures/relock_before_executor.sql` | Exact five pre-transition function bodies from the 2026-12-03 catalog |
| `maintenance-candidate/30-maintenance-executor.service.conf` | Uninstalled override for the existing service |
| `maintenance-candidate/30-maintenance-executor.timer.conf` | Uninstalled override for the existing timer's credential condition |
| `maintenance-candidate/handoff-manifest.json` | Fixed DEV target, source hashes and intended installation destinations |

The candidate files are outside automatic migration and service deployment
directories. Existing deployment scripts cannot activate these overrides merely
because the source is merged.

Merging this PR is nevertheless an operational action: the currently active
DEV release watcher classifies these paths as a normal application release.
After its develop-branch CI quorum, it can rebuild and replace `core-ai-dev`.
The dedicated maintenance CI job is not an exemption from that release path.
Do not describe merge as an inactive source-only operation or widen the
release exemption to avoid this consequence. The reviewed source package can
be kept in an isolated staging directory while the PR remains unmerged.

## Database transition

The SQL candidate pins the source hashes, owners, function languages, fixed
search paths and ACLs of four zero-argument phase functions and one internal
reader helper. It changes one native `session_user` check in each function.
Expiry checks, protected-role allowlists, catalog locking, session termination,
reader grant revocation and cleanup records retain their existing logic.

The fifth helper, `gpt02_private.revoke_expired_scoped_reader_grants(name)`,
is required by Reader Phase B. Its owner remains `gpt02_store_owner`; its
restricted ACL remains unchanged. The executor receives no direct helper or
private-schema grant.

The old auditor loses EXECUTE on the four phase functions. The executor gains
USAGE on `gpt02_relock_audit` and EXECUTE on those four functions. The SQL rejects
unexpected effective relation, sequence, schema-creation or security-definer
function privileges, including rights inherited from PUBLIC and PostgreSQL 17
[MAINTAIN privileges](https://www.postgresql.org/docs/17/ddl-priv.html).

The transition requires the already-created executor to be NOLOGIN, limit 1,
without a password, privileged role flags or outgoing memberships. Its one
existing incoming membership is the creator's ADMIN-only grant to `postgres`,
with SET and INHERIT both false. Protected roles must be locked, with zero
sessions and no pending cleanup windows. The old auditor's verifier is preserved.
Role and membership fingerprints detect drift during the transaction.

The applying session must already have the legitimate ability to act as
`gpt02_store_owner`. The candidate never grants that administrative access.
A mismatch or missing capability aborts the entire transaction.

The SQL cannot independently authenticate a Supabase project from a database
name. Its application channel must pin the actual DEV project and verified TLS
endpoint before submitting it.

### Human-admin staging profile

A later read-only check on 2026-12-03 established that native `postgres`
already holds ADMIN authority on `gpt02_store_owner`. The exact existing
memberships for that owner role are:

| Member | Grantor | ADMIN | INHERIT | SET |
| --- | --- | --- | --- | --- |
| `postgres` | `supabase_admin` | true | false | false |
| `postgres` | `postgres` | false | false | false |

PostgreSQL permits an existing role administrator to modify membership options;
omitted options keep their current values. The authority comes from the existing
ADMIN grant, not from CREATEROLE alone. See the PostgreSQL 17
[GRANT on roles documentation](https://www.postgresql.org/docs/17/sql-grant.html).

`gpt02_relock_executor_owner_stage.MANUAL.sql` is the separate human-admin
profile for precisely this observed state. It requires native and effective
`postgres`, the exact two existing rows, and effective SET=false. In one outer
transaction it temporarily changes SET on only the already-existing
`GRANTED BY postgres` row, embeds the unchanged candidate body, restores SET=false,
and verifies that both original membership rows, including their OIDs and all
catalog fields, are exactly restored. It never creates a missing membership or
changes the `supabase_admin` grant. The embedded original candidate's SHA256 is
`1337183386cd467a13a643d8f82906d828bfed40e08fedeb0edbdb907abb6034`;
only its outer BEGIN and COMMIT lines are removed during embedding. All of its
function, ACL, role, verifier, privilege and cleanup-window guards remain intact.
The complete manual wrapper's separately reviewed SHA256 is
`acec73aeb56c735cc0f2a5781d44b8d50c287130066ffc198c692c6510664756`.

The human operator must select CST-DEV project `xssrfshdrtdfupgqwfdw` in the
Supabase SQL Editor and execute the complete file in one submission as database
role `postgres`. Do not execute individual membership statements or apply both
staging files. A missing or changed prerequisite aborts the transaction. The
nonsecret verification receipt is inside the transaction so an aborted script
cannot print it even if the client continues after an error. Require successful
COMMIT and independent catalog readback before treating staging as complete;
the receipt explicitly sets `commitConfirmedByThisRow=false`. Some editors may
show only the final command's success instead of the receipt.

This profile stages the five existing functions and four phase ACLs while the
executor stays NOLOGIN with password NULL. It does not resolve the separately
blocked credential provisioning, start maintenance, or enable transaction
authority. The human-admin SQL and its focused test are separately reviewed
repository sources, with exact stage embedding checked by CI; they are not new
installation artifacts in the ten-file operational handoff manifest. Its artifact
set remains the same; the runbook hash is refreshed when this guidance changes.

## Runtime and custody

The entrypoint accepts no command-line arguments or target override. It uses
native TCP with TLS certificate and hostname verification for
`db.xssrfshdrtdfupgqwfdw.supabase.co:5432`, database `postgres`, and the dedicated
executor identity. The existing `pg` installation is loaded from
`/opt/gpt02-reader-runtime/node_modules/pg`.

PID1 must project credential `relock-executor-dsn` into the existing service's
exact `/run/credentials/gpt02-issue159-relock-catalog-auditor.service` directory.
The proposed encrypted source is
`/etc/credstore.encrypted/gpt02-dev-relock-executor-dsn`.
The JSON has exactly seven fields: `database`, `host`, `password`, `port`,
`projectRef`, `sslMode`, and `user`; `sslMode` is `verify-full`.
The runtime reads bounded regular files with checked ownership, permissions and
path ancestry, accepts legitimate DynamicUser credential ownership, and rejects
symlinks. It does not create, decrypt by shell, export or log a credential.

A native session/role preflight checks the exact identity, low privilege flags,
connection limit 1, no outgoing memberships, and all four function grants.
The existing cleanup runner invokes writer A/B and reader A/B as separate
autocommitted statements. A/B must not be wrapped in a shared transaction.
A failed writer lane can still attempt reader cleanup; any failure prevents
a success receipt.

An interrupted cycle is retried through the existing expired-window predicates.
Completed Phase B records make later completed-window retries return zero.
Phase A counts can repeat while a window is still pending; they are not unique
execution receipts or a replacement for transaction authorization.

The override explicitly disables the installed Task183 reuse flag and preserves
the existing DynamicUser, jitless Node and systemd sandbox. Its 60-second start
deadline covers 50.5 seconds of bounded database operations, 2 seconds for
disconnect, and 7.5 seconds of process overhead. Fixed diagnostic codes handle
both query rejections and asynchronous PostgreSQL client errors.

A successful process emits `JOB_COMPLETED`, maintenance counts and `NO_GO`
with signing/dispatch/authorization false. It is not live acceptance evidence;
an independent catalog and service readback is still required.

## Isolated validation

Run from the repository root:

```bash
node --test ops/dev/gpt02/gpt02_relock_maintenance_executor.test.mjs ops/dev/gpt02/gpt02_issue159_relock_catalog_supervisor.test.mjs
python3 -B ops/dev/gpt02/test_gpt02_relock_executor_pg17.py
python3 -B ops/dev/gpt02/test_gpt02_relock_executor_owner_stage_pg17.py
```

The PostgreSQL harness uses the pinned
`postgres:17.6-alpine@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94`
image, a disposable container with `--network none`, no live database
configuration, and no host credential mounts. Trust authentication and synthetic
role state exist only inside that container. Cleanup removes the test container.

The existing `gpt02-relock-executor-readiness.yml` workflow retains its historical
read-only gate tests and adds the runtime and isolated PostgreSQL tests. It
requires no environment secrets or deployment permission.

### Verified source evidence on 2026-12-03

| Validation | Actual result | Boundary |
| --- | --- | --- |
| Runtime plus canonical supervisor tests, local Node 24.22.3 | 23/23 passed | Injected database and credential inputs |
| Pinned PostgreSQL 17.6 on VPS, isolated Docker container | 27/27 passed, exit 0 | Synthetic database; no live connection |
| Human-admin staging profile on pinned PostgreSQL 17.6, separate isolated container | 9/9 passed, exit 0 | Actual non-superuser ADMIN semantics; synthetic two-row membership state |
| Assembled service and timer with original 10, installed 20 and candidate 30 overrides, VPS systemd 255 | `systemd-analyze verify` exit 0; no diagnostics | Source parsing; no service/timer activation |

The PostgreSQL run verifies missing-owner and privilege-drift rollback, a role
change during staging, exact five-function source/ACL transition, native caller
denial, real backend termination, A/B commit separation, writer and reader retry,
RLS failure handling, all seven private table/column grant revocations, and the
single native connection limit. The initial sequence-check failure was corrected
with a CASE guard so PostgreSQL cannot evaluate a sequence-only privilege
function against a table before applying the relation-kind filter.

The nine added handoff cases verify pre/post-stage catalog readback, source and
ACL drift, missing functions, residual expired-reader column grants, wrong abort
identity, abort without helper-owner access, committed NOLOGIN surviving a real
termination-permission failure, suppressed false success for a continue-on-error
client, and safe abort retry. The runtime entrypoint and its canonical dependency
remain the already tested versions.

The nine focused human-admin cases verify exact original-stage bytes and a
single transaction, wrong native identity, a missing self-granted row, changed
membership options, rollback after enabling SET, rollback after changing all
five functions, no false success or partial commit for a client that continues
after errors, exact restoration of both membership rows on success, and safe
rejection of a repeated stage. The final SQL and harness hashes were checked
on the test host before execution. These are isolated source tests, not evidence
that the human-admin file has been executed on CST-DEV.

## Activation blockers observed on 2026-12-03

1. Creating the live encrypted credential was rejected by automatic platform
   safety checks. The only supplied reason was the generic safety rejection.
   No replacement attempt through another tool or encoding is authorized by
   this package. A supported, approved provisioning route must first exist.
2. The current native `postgres` connection has
   `pg_has_role('postgres','gpt02_store_owner','SET') = false`. It cannot replace
   the reader helper through the ordinary candidate. The read-only ADMIN check
   above establishes a separate, explicit human-admin staging path using only
   the existing self-granted membership option within one transaction. The
   manual profile remains subject to its exact guards; no new owner membership
   may be added when those guards reject the observed state.

The SQL requires native `session_user = current_user = postgres` plus that
existing owner capability. A separate store-owner login does not satisfy the
candidate's identity contract. The human-admin wrapper retains that identity
contract and restores the existing membership options before commit; it does
not change function ownership or leave a lasting owner-capability grant.

At the observed checkpoint, the executor remained NOLOGIN with no password,
the encrypted credential path was absent, and the timer was masked/inactive.
The service's previous failure is not evidence that this candidate ran.

## Ordered DEV handoff

This sequence is a handoff for the already scoped DEV operation. It is not a
credential provisioner or an automatic installer. The reviewed human-admin
profile can complete the inactive SQL stage before credential provisioning is
available. Do not proceed beyond that inactive stage until the separate approved
custody route exists. Keep the timer masked throughout steps 1–5 and retain the
exact reviewed commit and source hashes in the handoff record.

1. **Confirm the target and stage SQL while the account is inactive.** Verify
   the pinned DEV host, project and TLS endpoint from the manifest. Require the
   executor to be NOLOGIN, limit 1, password NULL, with no sessions. Apply
   the ordinary `gpt02_relock_executor_stage.CANDIDATE.sql` only when its required
   owner SET capability already exists, or have the authorized human operator
   execute the complete `gpt02_relock_executor_owner_stage.MANUAL.sql` for the exact
   ADMIN/two-membership profile above. Both require native `postgres`; apply only
   one profile. Then run `gpt02_relock_executor_attest_readonly.sql`;
   require `stagedCatalogMatches=true`. Preserve the successful transaction
   evidence, including its internal auditor-verifier equality check.
2. **Provision only through a separately available, approved custody route.**
   Keep NOLOGIN while matching database authentication to the systemd encrypted
   credential. The stage SQL must precede this step: it deliberately rejects a
   non-NULL executor password. This package contains no credential-generation
   command, secret value, plaintext placeholder or alternate route around the
   platform rejection. Merely finding a file at the credential path is not
   evidence that its identity and database authentication match.
3. **Install the reviewed source payload.** Verify each source SHA256 in
   `maintenance-candidate/handoff-manifest.json`, retain hashes and recovery
   copies of existing destination files, and install the two runtime files and
   service/timer `30` overrides at their exact listed destinations, owned by
   root with mode 0644. Preserve the existing base service and `10`/`20` drop-ins;
   the reviewed `30` override disables Task183 and selects the new credential.
   Verify the installed `pg` driver and pinned CA path. Run systemd source
   verification on the assembled configuration and reload unit definitions.
   Source copying and daemon reload do not establish successful execution.
4. **Run one bounded service cycle.** Through the authorized database channel,
   permit native executor LOGIN only after steps 1–3 succeed; retain limit 1 and
   the reviewed low privilege attributes. Start the existing service once via
   systemd so PID1 supplies the credential. Require a fresh successful service
   result, exit status 0, and the current maintenance `JOB_COMPLETED` receipt
   with authorization/signing/dispatch false. Use the reviewed 60-second start
   bound. If any step fails or its outcome is unknown, perform the abort sequence
   below rather than rerunning activation blindly.
5. **Independently accept the database and service result.** Run the read-only
   attestation through the trusted native database channel after the service
   exits. Require `postRunCatalogMatches=true`, the five exact source/owner/ACL
   pins, no expired pending windows or protected/executor sessions, locked
   protected roles and the exact allowed privilege surface. Correlate this with
   the actual installed source hashes and the service run from step 4. The SQL
   cannot verify systemd, TLS, credential contents, or prior verifier equality;
   verifier presence alone is not preservation evidence. A database match is
   neither live service readiness nor transaction authorization.
6. **Restore the reviewed timer definition and enable its cadence.** The current
   timer is masked, so unmasking alone may expose no base timer file. At this
   final step, while the timer is stopped, remove only its reviewed `/dev/null`
   mask and install the manifest's pinned repository timer definition as a
   regular file; do not copy through the mask symlink. Retain its five-second
   `OnUnitInactiveSec` cadence and reviewed new credential condition override.
   Reload unit definitions after restoring the base timer and verify the
   assembled timer. Enable and start the cadence only after step 5 acceptance,
   then observe a subsequent successful service cycle and repeat the independent
   database readback. Keep the existing one-shot and transaction readiness
   gates distinct from this maintenance acceptance.

## Abort or suspend the maintenance executor

If installation, startup or acceptance fails, keep the timer masked or stop and
mask it, then stop the candidate service. Execute
`gpt02_relock_executor_abort.CANDIDATE.sql` through the authorized native DEV
database channel. Its first transaction commits executor NOLOGIN. Its separate
second transaction terminates remaining executor sessions with a bounded wait
and checks a refreshed zero-session count. A second-phase failure cannot undo
the committed login lock. Do not wrap both phases in an outer transaction.

The abort retains the executor's existing verifier and connection limit, and
does not change the auditor, helper, phase functions, memberships, completed
cleanup records or revoked reader grants. It requires no helper-owner SET path.
After a successful abort, require `executorDisabledAndIdle=true` from the
read-only attestation and verify the stopped service and masked timer separately.
This containment field is independent of the source/ACL match flags, which can
remain false when source drift was the reason for stopping maintenance. Keep
failure evidence redacted. Restoring old helper bodies is not required to stop
maintenance, and reopening protected roles or restoring their data grants is
not a rollback of this installation.
