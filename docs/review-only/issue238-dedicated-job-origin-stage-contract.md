# Issue238 — cryptographically bound dedicated job origin (source-only)

The real CST-DEV database has no Issue238 task in `ai_platform.ai_coding_tasks`.
`ai_platform.ai_coding_bridge_commands.task_id` has an FK to that table; a
user-supplied or random task UUID is not a valid durable work identity.
Generic bridge submission/claims have already been quarantined for
`issue238QaPurpose` and MUST remain so.

`verifyIssue238OwnerOrigin` verifies a **new**, signed Owner OTP consent from
BizPortal DEV for a specific trusted command/task reservation. The trusted
reservation must be retrieved from independently authenticated, durable
server-side staging (not an HTTP body), with the exact state
`AWAITING_OWNER_APPROVAL`. It must contain canonical command and task UUIDs.
The function rejects changed IDs, wrong purpose/worker/project/test/source or
image hashes, tampered Ed25519 signatures, wrong pinned BizPortal Owner public
key, nonce/timestamp errors, and approvals older than the agreed 90-second
window. It returns immutable verified metadata **without** mutating SQL,
registering a command, sending a permit or launching a runner.

The trusted signer public PEM fingerprint is pinned to the one already enrolled
in the Issue238 VPS issuer. This is a PUBLIC key fingerprint, no private key
or Owner OTP/password is stored in the repository.

## Remaining before any QA execution

1. Create an isolated, durable **staging** implementation that atomically
   reserves task and command identities under a dedicated, authenticated
   Owner-controlled API without exposing commands to the generic worker claim.
2. Obtain the fresh BizPortal Owner-signed consent for those *exact* IDs.
3. Verify signature and persistent staging identity, then use the existing
   independent Issue238 issuer's one-time nonce ledger and scoped permit.
4. Provide the reviewed digest-pinned disposable PG17 image and trusted runner
   with claim-lease/receipt checks. Never use the live CST-DEV/PROD finance
   database to run QA scripts.
5. Verify actual PG17 tests, relock, rollback and Invoice #108 release gates
   separately before enabling the CST DEV writer and posting any invoice.

No task/command was inserted, no live Owner receipt was issued or consumed,
no runner installed, and no finance or PROD changes were made by this patch.


## Dedicated staging service candidate (Issue #1994)

`issue238DedicatedStageContract.ts` now supplies the **source-only service
boundary** for review only. The reservation entry is unconditionally denied
after upstream retirement of the former Owner session prototype. It does not
read identity inputs, contact storage, or return an authorized pair. The
review-only snapshot inspector checks an idempotency request ID, allowlisted
test and numeric Owner identifier for shape and consistency; these checks
do not authenticate an Owner or approve any action. No live transport,
trusted identity binding, or authority to enable staging is supplied.

The storage port must implement an actual transaction: lock/uniquely reserve
the owner/request identity; reject changed intent; atomically reserve the real
task/command pair and obtain a joined authoritative readback. The task and
command must both remain AWAITING_OWNER_APPROVAL and the exact dedicated
quarantine marker must exist. The review-only validator refuses absent/mismatched FK,
wrong owner/intent, runnable states or pre-existing execution metadata. The
transaction adapter mandates that check before a successful commit. Passing
shape checks never creates or returns a trusted pair or execution authority. The source-only verifier additionally refuses even a correctly signed
allowlisted test if it differs from that stored test. Staging metadata accepts
only the reviewed quarantine marker. An identical retry
must read the existing reservation, never create a second pair.

The adapter must prove database uniqueness, idempotency, locking, ownership,
isolation from **all** generic task/command claim paths, and rollback/concurrency
on the authorized test path. The proposed waiting state must be reviewed
against existing lifecycle and worker filters before any integration. Do not
map it to PENDING, RECEIVED or PROCESSING; do not deploy this service alone.

**Boundary:** no live adapter, migration, authentication route, issuer/permit,
worker claim, hosted mutation, or QA invocation is included. The unit tests
use mock transaction ports; they prove service validation and error propagation,
not database durability or real authentication. The existing generic quarantine
and previous operational restrictions remain intact. No runtime acceptance or
Invoice #108 release approval is implied. The authorized release/DBA custodian
must review and implement the actual adapter before any execution.


## Transaction adapter and isolated PostgreSQL storage acceptance

`issue238DedicatedStageTransactionalStore.ts` connects the existing staging
contract to a driver-managed transaction and a separately reviewed persistence
repository. It permits exactly one awaited reservation/readback inside the
transaction and mandatorily inspects the result before marking it successful.
A null or malformed readback, swallowed repository/validation error or
incomplete callback rejects the transaction. The handle is invalidated and
uncertain commit is never retried. Shape checks are not proof of provenance
or actual authority. No global pool or live repository is introduced.

`issue1994-stage-storage-fixture.test.mjs` is **local fixture only**. It creates
its own embedded PGlite instance, its own fixture schema, and synthetic records;
it never connects to the canonical queue or finance database. The results
explicitly carry `LOCAL_FIXTURE_ONLY` / `isolated-test`, not authoritative
reservation provenance. The PostgreSQL fixture uses real FK and UNIQUE
constraints and the embedded driver's own transactions, rather than a mocked
commit count. Positive fixture storage tests are separate from the dedicated
adapter because fixture provenance is always rejected there. A negative
adapter test checks actual rollback even if the caller swallows denial. The
fixture also checks atomic insert, rollback at each insertion step, callback validation rollback,
conflicting retry, concurrent calls on one embedded driver, owner-scoped
deduplication and durability across close/reopen. This is NOT the restricted
Issue238 exact-source PG17/relock QA or a multi-session hosted concurrency test.

Local harness: copy the transaction adapter and fixture to a disposable
checkout of this source; in a separate private dependency directory install
exact dev-only `@electric-sql/pglite@0.6.3` and `vitest@4.1.10` (no production
dependency or network database). Run Vitest on the fixture in that directory
with its relative source path preserved. Normal repository CI runs the
transaction adapter unit tests, not this optional embedded storage fixture.

**Production integration gap found:** the existing `CODING_TASK_STATUSES` does
not include `AWAITING_OWNER_APPROVAL`. Do not insert rows into the canonical
task or command tables or introduce a fallback to PENDING/RECEIVED/PROCESSING.
A release-custodian-reviewed lifecycle and dedicated least-privilege
repository must prove exclusion from every generic claim/transition path,
then prove actual canonical FK/unique, concurrent sessions, RLS, rollback and
authorized identity in the approved DEV environment. The tested transaction
adapter is not a grant, permit, real task reservation, AR activation or
Invoice #108 acceptance.


## Canonical lifecycle audit — narrow denial fence

Source review confirmed that the existing dedicated command claim quarantine is
separate from the ordinary coding-workspace task lifecycle. The reserved
waiting state is not an ordinary task status. The ordinary run and status
update routes now deny that exact state under their existing transactional row
lock, before creating a run, changing status, or dispatching work. No new
status is admitted to the normal enum. Existing command quarantine is unchanged.
The shared predicate is a denial-only check, not authority to start other tasks.

Added pure state-policy unit tests and two mocked HTTP route regression tests.
The latter must pass normal full repository CI. This narrow fence is not
proof of isolation from every other worker, recovery, orchestrator, or
approval path. Keep the canonical repository and authenticated route absent
until that wider lifecycle boundary, least-privilege persistence, and
custodian acceptance are established. No dedicated task or command is created
by this change; no live schema, task, worker, AR or finance mutation is allowed.


## Ordinary bridge mutation quarantine

Extend the existing Issue238 key-presence denial to ordinary bridge response
lookup and claimed-command progress, lease renewal, and terminal transition.
The three claimed mutation predicates are enforced by their existing database
statements. Ordinary response persistence now checks the quarantine under a
command-row lock in the same transaction as response lookup and insertion.
The existing lifecycle deduplication remains inside that transaction and
publication remains after commit. This is not proof of immutable reservation
metadata or complete lifecycle isolation.
No positive authority, alternate claim path, new state, staging repository,
runtime binding, or QA execution is introduced. The source assertions test
placement of the existing denial predicate. Do not infer hosted end-to-end
isolation from these checks.


## Compatibility correction after upstream retirement — 16 December 2026

Develop intentionally retired the unreleased Issue1947 standalone DEV
prototypes (commit ee6e9d9e4cb5e34c162a1c82aee5ace0a3d44cac).
CI on eedc581 failed with TS2307 for engineeringOwnerOtpCore and
engineeringOwnerSession. Do not restore, duplicate or substitute those retired
identity components. The reservation entry now unconditionally denies before
reading input dependencies or touching storage. Review-only shape validation
preserves existing intent, numeric identity, joined snapshot, waiting state,
FK and quarantine checks but returns only REVIEW_ONLY / executionAuthorized
false. It cannot return a TrustedReservedPair. The independent transaction
adapter and synthetic fixture remain test-only; no canonical persistence or
authentication is newly authorized.

The former positive synthetic Owner-resolver assertions are historical tests
on the prior head, not evidence of a current live binding. Their replacements
verify fail-closed behavior even when enablement or identity is asserted.
Fixture checks still exercise rollback on invalid snapshots. No production
authority is widened. A separately accepted current Owner binding and
canonical persistence design remain mandatory before any real staging.
