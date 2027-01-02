# PR #2081: bounded pre-merge DEV admission evidence
Keep the application PR open at cd937563c3681a218c2362fd415841d5e6078fcc.
The existing current-develop release script, watcher, timer, and PROD
promotion gate are unchanged. The separate source-review change avoids
invalidating the application PR review/build. This is a candidate admission
verifier, not an executable release lane or a release authorization.

The verifier obtains PR, current base, ruleset, exact GitHub check-run
results and review provenance via the existing authenticated GitHub CLI
and compares the local candidate immutable image ID. It rejects the normal
source review as a release grant. The proposed grant format is generated
by canonical_grant(expires); only a distinct custodian review binding the
exact head, base, image, DEV reviewer-only scope and 30-minute maximum
expiry qualifies. The maintainer must independently approve the mechanism
and confirm the custodian role before installing it; the verifier does
not bootstrap trust or authorize deployment.

Before any actual activation, the separately reviewed operational gate
must consume admission evidence under a release lock, re-verify the live
DEV baseline, back up and test rollback, use only an isolated dedicated
reviewer runtime and scoped credential, disable normal workers and
dispatcher, check DEV project identity and enforce no PROD changes.
The existing live health header currently reports unknown; do not assume
a valid baseline from HTTP 200. No current deployment script accepts
admission evidence. Do not manually launch an image to circumvent that.

SOP_READ: CST Global Development SOP v1.2.0 from develop
055bd275a7e3a6b907576e2a505274a26874a888, SOP blob
8866eb666f74dfa4b5432c8b3abc75a3ac2c8711, AGENTS blob
3bbe392d3275f7ba63b2180c0f4dcc5a497e5e2d; communication SOP v1.1.
Scope: PR2081 reviewer-only DEV, checkpoint e60897b5; no merge, PROD,
OTP, business data or unrelated worker modifications.

## Candidate executor (separate reviewed source; not installed)

The executor source adds a bounded loopback-only review canary, not a
release of shared DEV. It has no default live action: normal invocation is
read-only, and --apply fails before any Docker mutation unless the exact
baseline revision is verified, the independently approved #2085 source is
installed by its custodian, the root-private configuration binds the exact
reviewed file hashes and commit, and a fresh explicit #2081 grant passes.
Independent installation must verify the actual dedicated DB role's
grants (not its name), GitHub token's read-only permissions, and network
egress policy. No credentials are minted, copied from the broad runtime,
or installed by this source change.

The candidate must have a dedicated empty labeled bridge and pre-approved
unused local port in 18189-18199, with no public proxy/DNS change, no
mounts or Docker socket. It binds the immutable candidate ID, restricts
environment keys, disables all DEV background initialization using
AI_DEV_BACKGROUND_RUNTIME_ENABLED=false and the continuity feature flag,
and enables only automated owner-review features. Container timeout and
host supervisor bound lifetime to the current grant. It tests exact SHA,
DB/schema readiness, anonymous access denial and protected container
identity; cleanup targets only the returned immutable container ID.
A live grant is not requested until the candidate is ready for this
bounded release. Candidate startup/health and cleanup must still be
tested by the separately approved executor in isolated DEV before E2E.

Current direct and public health for the shared DEV baseline both return
HTTP 200 / SHA unknown. The container has the historical 0f9f3508 image
label but the working-directory build marker is absent. A label or tag
is not a substitute for immutable application health evidence. The
executor therefore returns BASELINE_SHA_UNVERIFIED without starting
the candidate. Do not set or fabricate the marker in the live container.
The regular release watcher and installed executables remain untouched.
A separately verified baseline recovery is required.

The exact current develop baseline artifact has now been built and verified:
historical commit 055bd275a7e3a6b907576e2a505274a26874a888, immutable image
sha256:f393f29ce111c57bcf7791f5e45125f5b672fbf6c6cbe52f6db73a2cc4ed2089. (Historical pin; superseded by R93 below.)
At that checkpoint, the executor pinned that SHA and image ID together, not the historical 0f9f3508
runtime. The build was artifact-only with official CI Verify and DEV Fast
Verify at the same SHA; the embedded marker was extracted without networking.
This does NOT certify the deployed baseline. Shared DEV remains held while
live SHA is unknown or active jobs prevent safe recovery. The normal watcher
must not be bypassed, and no direct recovery or activation is implemented
by this pin update. Revalidate the exact new source with independent
review and CI before installation.

Reviewer pagination conservatively denies a full last page when an
additional terminal page is not available. This is a safe false-negative
rather than acceptance of incomplete review evidence.

## Unknown-baseline recovery admission (source-only)

The separate recovery admission verifier evaluates evidence for the exact
current develop baseline and immutable image, without changing the normal
executor's exact-baseline check. A transient zero count alone is not a fence:
require an authenticated, exclusive fence blocking new work, fresh zero
counts including unreconciled jobs, and independently reviewed rollback.
Bind the immutable previous runtime identity/profile and fence/rollback
receipt hashes to a short-lived distinct custodian review using a context
digest, not public host details. Re-read that context under the release lock.
The verifier returns evidence only, never deploy authority. An operational
adapter providing authenticated fencing and rollback readback is still
required; do not use synthetic results or caller-supplied claims as live
proof. A later reviewed integration must consume the evidence under the
same fence and preserve original identity on failure. No direct Docker
activation, general unattended watcher activation, or PROD permission.
The normal admission grant for PR #2081 remains separate.

## Target ingress enforcement adapter (local-first follow-up)
`scripts/vps/dev_recovery_ingress_fence.py` installs an atomic nftables
inet input rule in the **exact existing DEV container network namespace**
under the normal exclusive release lock. The rule targets new TCP traffic to the selected API port at namespace
input, independently of HTTP route. Isolated tests prove loopback IPv4
and IPv6 denial on the selected port; direct Docker-IP/proxy and
v4-mapped IPv6 paths have not been independently exercised. It first
checks DEV identity, a private namespace, image/container ID, port binding
and background-disabled profile. The rule receipt is read back from the
kernel and bound to the namespace and immutable container/image identity;
a duplicate or changed table is denied, and the adapter never deletes an
unbound table or automatically removes a fence on an ambiguous failure.
No host-wide firewall rule or protected-container mutation is used.

This primitive is **not yet the complete operational recovery adapter**.
The exact namespace rule only fences the selected runtime. It is not
proof against a different runtime, direct DB writer, in-flight request
already inside the process, or a file/lease/command re-drive; it cannot
survive destruction of the namespace. The gate must continue to deny
recovery until alternate DEV admissions (including the OAuth/MCP gateway
and canary), the authoritative persistent-work census, and a replacement
start barrier under the same release lock are proven. Never convert this
transport receipt into `blocks_new_work=true` or a recovery context until
these are independently verified. Do not run acquire against a live
runtime with nonterminal work. Do not reopen failed cutover traffic using
a name-only rollback; preserve the exact target identity and existing
review/CI requirements. The baseline image pin and existing admission
and rollback verifiers are unchanged. No new network, service, PR or
release approval layer is introduced.

Local-first evidence (2026-12-31): the exact checkpoint worktree at
02fecd943b14f014392844538dec76b6c9fcef43 was used. The live target identity
and DEV profile were verified read-only. A disposable Linux network
namespace on the existing VPS confirmed the same kernel ruleset denies
new IPv4 and IPv6 TCP connections on 8080, leaves 8081 reachable, rejects
duplicate table creation, and restores the port only after exact table
removal. No rule was installed in the live target. Read-only DEV role
census found nonterminal engine and bridge work; no status was altered.
This is source/isolated-kernel evidence, not native receipt or live
recovery. Prior unaffected 80/80 regression and image build retained.
SOP_READ: ChatGPT, job PR2085/PR2081 recovery, CST Global Development SOP
v1.2.0 and communication SOP v1.1, canonical develop 055bd275; AGENTS
and PR runbook reviewed; DEV only, no merge/PROD/OTP/data/other workers.

### Identity-bound rollback integration (source only)

The repository DEV release wrapper now pins the candidate image ID before
embedded SHA verification, labels each attempt, captures the original
container/image identity, and renames/stops/deletes by immutable ID. An
unrelated canary is never deleted. Failure cleanup attempts temporary
staging removal independently and preserves the initiating failure.
This source wrapper is not the separately installed VPS host overlay:
the host overlay must be reconciled and reviewed before installation,
and the rollback helper's original-image argument is mandatory.
No live rollback/recovery has been executed and this change does not
authorize a deployment.

### Enumerated transport preflight and visible persistent-work census

The same lock and exact identity adapter now preflight the four known DEV
HTTP fronts: primary API, PR2080 canary, OAuth web and aligned MCP gateway.
No arbitrary container or port is accepted. Missing or unsafe identity,
profile or scope denies the group before any rule is installed. In
particular, a whole-port fence on the mixed-purpose OAuth/MCP fronts
is not permitted: a reviewed route-scoped or persistence-level mechanism
must preserve identity/OTP paths. Even a complete enumerated transport
receipt would not prove coverage of unenumerated/direct/host writers.

Actual VPS preflight: primary and canary identity/background profile
passed; OAuth web and MCP gateway failed the background profile. Group
denied before mutation. The isolated kernel/network namespace suite and
group tests passed 15/15. No live rule installed.

The new runtime-role census uses a fixed DEV runtime DSN/project identity,
actual role readback and a single repeatable-read, read-only transaction.
It reports only aggregate counts; passive bindings are reported separately,
never subtracted to create a zero. A real readback showed one nonterminal
engine job, one analyzer with terminal parent, one nonterminal coding run,
four nonterminal autonomous tasks, ten nonterminal bridge commands
(including nine explicit passive bindings), one live bridge presence,
zero visible nonterminal publication intents and zero visible nonterminal
workflow executions. RLS and host/file work are not certified by this
census. No row status was changed. Existing queue pause is not an
admission fence and is not applied. Do not reconcile the orphan by age
alone or force zero counts.

### Post-drain database write barrier (source/isolated only)

The census now requires an idle non-autocommit connection before its
first SQL, verifies transaction role/isolation/read-only at both ends,
and sets bounded statement and lock timeouts. Live repeatable-read
recheck returned the same visible nonterminal counts.

The transport plan explicitly lists whole-port candidates and deferred
mixed-purpose fronts. The four-front group **intentionally** refuses
to acquire even a subset while any required front is deferred; installing
a partial live fence cannot satisfy this recovery.

The new PostgreSQL barrier uses a single READ COMMITTED transaction and
fixed SHARE MODE NOWAIT locks on eight enumerated AI Core work stores,
never auth/OTP/business tables. It denies any visible pre-drain work
(including passive bindings/presence), re-reads counts after taking locks,
and verifies exact relations, backend PID and virtual transaction ID.
Failed acquisition rolls back its own transaction, preserving the
primary error. Loss of the transaction invalidates its receipt; it is
not a persistent full-admission fence. No production CLI is supplied.

Real disposable PostgreSQL 17.12 tests on the existing VPS (local Unix
socket, network none, no published port, existing image, temporary
data only) prove blocked job writes, unblocked fixture auth writes,
release/stale receipt rejection, pre-drain denial, NOWAIT contention
and current DEV grant-shape denial. All fixtures removed. Reproduce:
CST_TEST_ISOLATED_PG=1 PYTHONPATH=scripts/vps python3 -B scripts/vps/dev_recovery_db_barrier_disposable_test.py

Actual read-only DEV catalog shows all eight relations are owned by
postgres, and aicore_dev_runtime is the only aicore_dev-prefixed role;
it is neither superuser nor bypass-RLS. Its current grants include
SELECT-only on workflow executions and SELECT/INSERT on several other
tables. Copying those grants in the fixture caused SHARE lock acquisition
to fail closed. No grant was expanded, no role changed, and no live lock
taken. This barrier is therefore not operational on the current DEV role.
A reviewed, existing authorized migration/custody path for a narrowly
scoped persistent pre-drain admission mechanism remains necessary.
Neither the visible counts nor the isolated barrier is a release grant.

### Persistent DEV admission migration (source/isolated only)

The previous advisory-lock suggestion would release on connection loss.
Instead the new DEV-only migration creates a single private, initially
inactive durable state row. The existing postgres custodian (not the
runtime) controls exact generation + attempt activation/release. Guarded
writers take a shared lock on that state row through transaction commit;
activation NOWAIT rejects any in-flight pre-fence writer. A dropped
coordinator connection does not reopen admission. Runtime receives no
new grants; unexpected default ACLs abort the complete migration.

Seven enumerated AI Core workload tables receive row and truncate
triggers, including coding tasks in addition to runs, jobs, autonomous,
bridge commands, publication intents, workflow executions. Identity/OTP,
presence, responses and business tables are not changed. Active gate
denies new admission and re-drive, same-status claim replacement,
autonomous cycle reservation, deletion and truncate. Explicit passive
EVENT_BINDING records without assignment/claim keys, bounded renewal of
an existing unexpired same-token bridge claim, and narrow existing
terminal transitions (with immutable admission fields) can continue.
This is conservative: some intermediate nonterminal updates will be
refused and must be reconciled through existing authorized paths, not
forced to terminal. It cannot prove file/socket/direct side-effect or
unenumerated table coverage; no complete-admission receipt is emitted.

Custodian readback checks the exact 14 enabled-always triggers on the
seven fixed relations plus active attempt/generation. Scope remains
CST_DEV_ENUMERATED_PERSISTENT_ADMISSION_ONLY. It is not a global fence,
release grant, or native receipt. Recheck before each cutover step;
privileged owner mutations are outside the runtime guard.

Disposable PostgreSQL 17.12 (no network, no live credentials, existing
image, temporary socket/data) proved six scenario groups: atomic refusal
of unexpected default ACL; owner-only activation and NOWAIT contention;
exact layout/readback and disabled trigger denial; persistent rejection
of all seven inserts, re-drive, delete, truncate, replica bypass, missing
singleton and stale repeatable-read snapshot; passive/presence/auth and
same-token renewal/terminal completion paths; exact generation/attempt
release. Reproduce:
CST_TEST_ISOLATED_PG=1 PYTHONPATH=scripts/vps python3 -B scripts/vps/dev_recovery_admission_fence_disposable_test.py
Eleven focused offline tests passed as well. Live read-only catalog
shows seven target relations owned by postgres with RLS and runtime
without TRIGGER/TRUNCATE privilege or owner membership; no postgres
default ACL for the relevant schema/global table/function types and
no live fence state object. Nine visible explicit passive bindings
had source chatgpt-mcp-events and no claim keys. This does not prove
owner migration authorization or old/runtime-independent non-DB
admission coverage. No migration, trigger, grant, row or live runtime
change was made. Existing independent exact-source review and official
custodian migration mechanism remain mandatory before installation.

### Custodian visibility comparison (read-only, no live fence)

The existing CST-DEV custodian query now has a reproducible source form:
`PYTHONPATH=scripts/vps python3 -B -c 'from dev_recovery_work_census import custodian_query; print(custodian_query())'`.
Run it only against the verified DEV project using the existing authorized
custodian mechanism, not a new runtime grant. The single SELECT includes
eight exact relation identities, owner and RLS applicability checks,
and the same aggregate queries as the runtime census. The strict readback
validator rejects incomplete layout, active RLS, wrong project/role,
unknown fields, invalid counts, and inconsistent subsets. Separate
runtime and custodian reads are not a common snapshot. The comparison
is diagnostic; it never emits a fence receipt or asserts project attribution.

Actual CST-DEV custodian readback: postgres, all eight relations verified
owner/unfiltered; 2 engine nonterminal (1 analyzer attached to terminal
parent and 1 pending generate_project_zip), 1 coding run, 4 autonomous
tasks, 11 bridge commands including 9 explicit passive bindings and 2
external-agent work, 1 live presence, zero nonterminal publication and
workflow. Earlier runtime-visible census saw 1 engine and 10 bridge.
Exact-name diagnostic did not establish target attribution for the
nonterminal coding run/autonomous or external commands; one external
command had no linked task. Names are not authenticated project identity
and differing snapshot counts do not independently prove RLS omission.
Do not force terminal states or cancel unrelated workers. All four HTTP
fronts use the same runtime role, so that role alone is not an adequate
per-project scope discriminator. The source-only seven-table migration
must not be activated as a shared global gate while unrelated worker
coverage is unresolved. No live schema, lock, grant or data mutation.
Twelve focused census tests passed, including actual custodian query
readback validation using the existing DEV connection. No build repeated.

### Target CI scope evidence and rebuilt candidate artifact (source-only)

The existing CI binding/workstream projection must match the exact repository,
PR number, and immutable head, with exactly one binding and an equal workstream
head. `validate_target_ci_binding` consumes an already authorized projection;
it does not query the database or confer additional access. It produces a
scope digest only. A stale, missing, duplicate, or mismatching projection is
refused. Graph-wide dispatch and shared-runtime recovery are not authorized by
that projection. The shared baseline evidence validator explicitly refuses a
target-only or enumerated/partial fence even when all supplied counts are zero.

The candidate image pin reflects a rebuilt artifact for the unchanged PR2081
head, verified via its embedded build marker in an offline container. This
source change alone does not approve or activate the new pin. A fresh distinct
exact-head source review and existing context-bound grant remain required.
The shared baseline SHA/image verification is unchanged; no replacement of a
shared runtime, live migration, admission mutation, or release is authorized.

The affected existing unit/regression suite and disposable PG17 fixture passed.
The fixture uses only synthetic CI binding/workstream records:

```sh
CST_TEST_ISOLATED_PG=1 PYTHONPATH=scripts/vps python3 -B scripts/vps/dev_recovery_target_scope_disposable_test.py
```

Full operational cross-adapter target admission and authoritative isolation
remain unproven. Keep live recovery, native review dispatch, and Final ACK on
HOLD until the required operational evidence exists.


### R93 exact artifact-binding refresh (source-only)

SOP_READ: ChatGPT, 2027-01-02, job PR2081/PR2085 recovery,
CST Global Development SOP v1.2.1, canonical develop
f7be6a707cb3e1c57147657a32a08ea54617de1a, SOP blob
99b3e5118fe572bfef2ea513f13d00f44da676ec, AGENTS blob
3bbe392d3275f7ba63b2180c0f4dcc5a497e5e2d, communication SOP v1.1
blob bd45ffb9e9d0bf0815e7019ad9d83f9deb4181df. Scope CST-DEV only,
source pin refresh, no merge/PROD or activation. Prior SOP records above
are historical, not current authority.

R92 verified OCI artifact binds PR2081 head
cd937563c3681a218c2362fd415841d5e6078fcc, canonical base
f7be6a707cb3e1c57147657a32a08ea54617de1a, image
sha256:ba074af5a84c32d88504762d24db23f7c762eab52a40097238c2f56aade41796
(tag core-ai-dev:pr2081-candidate-r92-cd937563c368);
canonical baseline image
sha256:77871d876251b1b35d841596261f606feecc674e84d02b7f1b354310e30f2274.
Both actual OCI artifacts have exact embedded markers and HEALTHCHECK.
Old pins must fail closed. This refresh intentionally preserves every
existing reviewer identity, 30-minute grant, context-bound recovery,
complete authenticated fence/rollback, CI/ruleset and activation condition.
It does not install an executor, attest an active baseline or provide
a native receipt. Operational custody and independent exact-head review
remain mandatory. Historical artifacts retained.


### R104 authenticated recovery readback adapter (stacked candidate)

SOP_READ: CST Global Development SOP v1.2.1, canonical develop
f7be6a707cb3e1c57147657a32a08ea54617de1a, SOP blob
99b3e5118fe572bfef2ea513f13d00f44da676ec, AGENTS blob
3bbe392d3275f7ba63b2180c0f4dcc5a497e5e2d, communication SOP v1.1
blob bd45ffb9e9d0bf0815e7019ad9d83f9deb4181df; job #2077 R103.
Stacked on exact #2085 70344f36e76b52f583b05834a1f4bf95fad20dc0,
preserving both reviewed PR #2081 and #2085 artifact/source pins.

`dev_recovery_operational_readback.py` connects the existing recovery
admission verifier to two independently authenticated live readback services.
The fixed root-protected AF_UNIX paths are
`/run/cst-dev-recovery/{inventory,state}.sock`. They are read-only
challenge/response endpoints (not fence or grant issuance). Each has a
distinct protected service UID/GID and pinned Ed25519 public key, provisioned
by the authorized custodian outside the wire request. Each response is a
strict bounded JSON envelope signed over the canonical statement and domain;
it echoes the actual challenge, attempt, source, target, immutable runtime,
scope and timing. The inventory service must independently establish a
closed-world topology, including OAuth/MCP route isolation (preserve OTP),
actual host/file/lease writers, command redrive, DB, publication and startup
barrier. The state authority must independently observe each actual held
barrier and a fresh authoritative unfiltered census (no active/passive row
subtraction), actual rollback evidence and same inventory digest. A generic
approval, target-only scope, duplicate or missing proof, stale/changing
context, unsigned or replayed evidence cannot substitute. Unlisted writers
deny. At least nine distinct independently observed effect-bound surface
proofs are required; names/digests are not proof of their semantics by
themselves. The two providers must implement real effect-time enforcement
and independently authenticate coverage; their signed claims must not
merely echo expected values or fixture results.

The adapter uses the existing exclusive release lock, rechecks exact runtime
and signed context twice around the existing GitHub/CI/ruleset and immutable
baseline image/health readbacks, then calls the unchanged context-bound
recovery verifier, including bizportal's distinct fresh exact review. Its
output remains RECOVERY_EVIDENCE_PASS_ONLY / activation_authorized=false.
It does not deploy, remove a fence or issue a grant. If the fence blocks
the existing read-only health path, the adapter denies rather than bypassing
it. A subsequent reviewed cutover integration must hold the same lock,
reverify real barriers and rollback immediately before each effect, and
preserve barriers on ambiguous failures. The providers must preserve the
fence after the read-only adapter exits; no automatic reopening.

R104 is an operational **readback/admission integration**, not the complete
fence installer or proof that the witness providers exist. The actual
cross-adapter enforcement/backend, independently provisioned witness service
identities/trust config, actual exact-target attribution, release-lock
cutover executor and live rollback remain required. Do not create a new
credential store, sign synthetic operational evidence, treat test fixtures
as receipts, or overload generic workers. R63 and R103 authorize scope and
coordination, not fabricated live evidence. No live socket, roles, signer,
DB migration, Docker mutation, release grant, PROD, merge, E2E or ACK.

QA: exact parent isolated VPS archive, cryptography 41.0.7, 42/42 tests
(19 new including a real private Unix peer fixture, 23 existing admission
regressions) PASS. Fixture signatures are QA only. CI includes the new tests
in the existing cryptography environment; non-root CI skips the root-only
peer test already exercised in the isolated VPS. Independent exact source
review and CI required.
