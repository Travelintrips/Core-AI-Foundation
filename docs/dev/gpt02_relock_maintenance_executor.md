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
| `gpt02_relock_executor_privileges_readonly.sql` | Effective privilege inventory without application data or password verifiers |
| `gpt02_relock_maintenance_executor.mjs` | Fixed DEV identity, systemd credential input, four existing cleanup calls |
| `gpt02_relock_maintenance_executor.test.mjs` | Isolated runtime, denial, partial failure and log-redaction tests |
| `test_gpt02_relock_executor_pg17.py` | Disposable PostgreSQL 17.6 regression tests |
| `fixtures/relock_before_executor.sql` | Exact five pre-transition function bodies from the 2026-12-03 catalog |
| `maintenance-candidate/30-maintenance-executor.service.conf` | Uninstalled override for the existing service |
| `maintenance-candidate/30-maintenance-executor.timer.conf` | Uninstalled override for the existing timer's credential condition |

The candidate files are outside automatic migration and service deployment
directories. Existing deployment scripts cannot activate these overrides merely
because the source is merged.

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
| Pinned PostgreSQL 17.6 on VPS, isolated Docker container | 18/18 passed, exit 0 | Synthetic database; no live connection |
| Assembled service with original 10, installed 20 and candidate 30 overrides, VPS systemd 255 | `systemd-analyze verify` exit 0; no diagnostics | Source parsing; no service activation |

The PostgreSQL run verifies missing-owner and privilege-drift rollback, a role
change during staging, exact five-function source/ACL transition, native caller
denial, real backend termination, A/B commit separation, writer and reader retry,
RLS failure handling, all seven private table/column grant revocations, and the
single native connection limit. The initial sequence-check failure was corrected
with a CASE guard so PostgreSQL cannot evaluate a sequence-only privilege
function against a table before applying the relation-kind filter.

## Activation blockers observed on 2026-12-03

1. Creating the live encrypted credential was rejected by automatic platform
   safety checks. The only supplied reason was the generic safety rejection.
   No replacement attempt through another tool or encoding is authorized by
   this package. A supported, approved provisioning route must first exist.
2. The current native `postgres` connection has
   `pg_has_role('postgres','gpt02_store_owner','SET') = false`. It cannot replace
   the reader helper. Applying this candidate through that connection must fail
   before any lasting change; no owner membership should be added as a workaround.

At the observed checkpoint, the executor remained NOLOGIN with no password,
the encrypted credential path was absent, and the timer was masked/inactive.
The service's previous failure is not evidence that this candidate ran.

After those specific blockers are resolved through authorized administration,
deployment must verify the exact source/ACL transition, provision custody and
LOGIN coherently, install the reviewed entrypoint with its canonical dependency,
and perform a bounded DEV service run before enabling the existing timer.
Independently read back zero expired pending windows, zero protected sessions,
locked protected roles, preserved auditor verifier, exact executor privileges,
and a successful current service result. A green source test alone does not
satisfy existing live-readiness or transaction gates.

If that validation fails, keep the timer masked and the executor NOLOGIN,
stop the candidate service, and retain the redacted failure evidence. Do not
restore the historical auditor's LOGIN or reuse its verifier for the new role.
