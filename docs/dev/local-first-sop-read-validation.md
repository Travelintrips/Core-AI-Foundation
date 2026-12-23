# LOCAL FIRST SOP_READ — CST-DEV pilot contract

Canonical policy: [CST Global Development SOP](../../CST-GLOBAL-DEVELOPMENT-SOP.md),
v1.2.0, initially merged at 19eba0f8fcfa042a14c1106becb1fcc557b1151a.
Consumers must resolve the approved active policy and its exact commit; the
initial commit is not a permanent authorization or automatic version lock.

## Scope and verification

This candidate is a pure, source-only receipt-reference checker and fixture.
Run from repository root: `node --test scripts/dev/validate-sop-read.test.mjs`.
It performs no network calls, storage, queue writes, dispatch or changes
to the existing runtime. A matched receipt is not proof that an agent read
the document, an authenticated human approval, or permission to execute.

For a future authenticated pre-dispatch/handoff adapter, independently resolve:
- active canonical policy version/commit, project AGENTS.md path/blob at the
  reviewed base SHA, and job ID/repository/branch/target;
- approved actions and durable checkpoint reference from the authoritative job;
- current exclusive executor, lease ID, fencing token, expiry and server clock.
Compare the authenticated agent's SOP_READ receipt to that context. Never
take expected values from the submitted receipt. Resolve the actual document
and require the agent acknowledgement and project runbook references; check
job and policy freshness before resumed work. Reject mismatches before
any dispatch. The actual store must atomically verify lease and fence at
dispatch time; this pure comparison cannot guarantee atomicity or prevent
a race. Do not treat an unverified evidence reference as a PASS.

Local fixture acceptance: matching references, missing/stale policy,
wrong project/base/job/action/target, duplicate executors, expired/fenced lease,
invalid contexts and timestamps. Further acceptance: authenticated read-only
GPT02/AI Task → OpenClaw handoff with persisted reference/readback, negative
policy and authorization cases, deduplication, false PASS rejection and
unchanged worker/dispatcher/PROD. Existing Job-05/B001-06 evidence and
permissions are not modified; no historic PASS needs replay.

## Adoption order

1. Core AI/GPT02/OpenClaw pilot: source validation, separately reviewed
   runtime adapter and actual read-only E2E.
2. AI Task project guidance update and verified pre-dispatch integration.
3. Sport Center, BizPortal, Customer Portal, Fleet, WA Gateway, Tenant POS:
   controlled adoption by project after validating the pilot and confirming
   each actual DEV repository and branch. Preserve project-specific runbooks.

Status: local fixture only. No runtime activation, deployment, schema change,
global worker/dispatcher activation or new operational grant. Do not merge
or release competing changes during an active scoped recovery; coordinate
with its current executor and follow the existing official review/CI gates.

## Stage 2: read-only reference and ACK pilot

`scripts/dev/local-first-sop-pilot.mjs` separates a read adapter from the
independent verifier and durable-store port. It admits only the action "read"
on CST-DEV, binds command/correlation/event, verified executor and lease, verifies
Git blob hashes for each pinned document, independently rereads the canonical
policy and project guidance/runbooks, and requires a matching persisted ACK.
Uncertain store outcomes must be reconciled; the adapter does not retry writes.
Unknown fields are excluded from persisted evidence. There is deliberately no
runtime store, endpoint, claim, dispatcher, browser wake or new credential.

Local verification (Node 24.24.0): 43/43 test cases across the reference and
pilot suites. Actual source reads additionally confirmed four exact blobs:
canonical SOP at Core develop 19eba0f8fcfa042a14c1106becb1fcc557b1151a
(8866eb666f74dfa4b5432c8b3abc75a3ac2c8711); Core AGENTS.md at that commit
(3bbe392d3275f7ba63b2180c0f4dcc5a497e5e2d); OpenClaw PC worker guide at that
commit (e7f8f81f9a5387e93298f59c1131b2c529d8d27d); AI Task AGENTS.md at
develop 25fa9dec273106352420869ae8e9eb3401d15902
(1d0ea5cd10566adc0b0ca2167edae01543b80ef2). Both Core and AI Task project
reference receipts matched using those actual source bytes and synthetic
scope/lease/identity. This is source/read verification, NOT native OpenClaw
execution or live persistence.

Existing integration surfaces:
- Core: existing `devSopCheckpointIssuer.ts` signs paused-checkpoint receipts,
  not this SOP_READ envelope. Keep that contract unchanged.
- Hub: existing `ai-core-execution-bridge.ts` authenticated bridge and timeline.
  Its generic metadata cannot be used as authoritative scope or lease facts.
- OpenClaw: `scripts/windows/openclaw-pc-dev-consumer.mjs` already has
  SOP_DEV_READ_V1, which checks a pinned canonical digest but does not bind the
  complete project/lease receipt. Do not start its generic claim loop for this
  pilot or disturb the existing GPT02/B001-06 role. Backup repository is not
  the live OpenClaw application source.

Before wiring: resolve approved current source from authoritative Core/Hub
state, authenticate the caller, atomically compare scope/policy/lease and
deduplicate event through the existing durable store, and independently
read back receipt. Use an isolated, separately scoped actual read-only
runtime E2E, without changing active release identity or global switches;
defer if the active recovery has exclusive custody. Existing gates remain
mandatory. No project-adoption claim until pilot live acceptance is verified.

## Stage 3 — isolated source hardening and exact repository scope

Owner 22 Dec 2026: remove the blanket SOP HOLD; preserve HOLD for resources or deployments actually overlapping B001-06, or where isolation is unproven. Source-only pilot changes do not alter active release identity, recovery custody, active database, grants, OTP or worker/dispatcher flags. A separately reviewed, demonstrably isolated DEV runtime path may proceed without waiting for the unrelated recovery to finish.

Snapshot receipt and authoritative context before asynchronous reads, so the store receives the verified data rather than a subsequently mutated caller object. The durable store must still compare current policy, scope and lease/fence atomically and independently read back ACK. The exact staged project repository pins for BizPortal and Tenant POS permit source verification only when equal to the authoritative job target; they are not a grant and do not activate adoption. No broader owner wildcard or cross-project external runbook pin. Preserve prior source/fixture/transition evidence; repeat only affected suites or mandatory CI against the new candidate. Do not claim runtime PASS until the actual authenticated integration and independent durable readback are verified.


## Stage 4 — actual isolated transport and PostgreSQL receipt experiment (22 Dec 2026)

An additional resource-capped, disposable private-network experiment ran on the
existing DEV host, process 1666936, exit 0 (22.48 seconds). The actual HTTP
adapter is `scripts/dev/local-first-sop-http.mjs`; its injected ports are mandatory.
It is not registered in the live Core, AI Task, GPT02 or OpenClaw services, and
does not authorize dispatch. Source policy v1.2.1 was taken from the *candidate*
#2040 HEAD 5356e4f8d6c3b160dbf4dbc6ea11e9d0ffc40335 (blob
da63b28796f2e3b4ce12166ae4ee0d68f5dd3316), not declared active. Core AGENTS
and OpenClaw runbook were read and verified from exact active source commit
19eba0f8fcfa042a14c1106becb1fcc557b1151a, blobs
3bbe392d3275f7ba63b2180c0f4dcc5a497e5e2d and
e7f8f81f9a5387e93298f59c1131b2c529d8d27d. Adapter/validator were exact #2039
source at 5cf72fa89868e62b769076a8cdc105125aa1df0b.

**New result: actual isolated HTTP/PG ACK PASS — NOT live Final ACK.**
Core DEV image a9d814935b3ed98cd760755b071cc5a51f76a6382f1cef557ba548f2cbe92894
ran the client harness; existing Hub image
1c966964715620b0cd97248033513dc43e36ba435e8351fb42a8a211d7e1904f ran the
HTTP adapter. A dedicated disposable PostgreSQL 17.12 instance held a fixture
authority row and two unique receipts. Bearer credentials, principals,
checkpoints and DB roles were generated solely for this experiment; no active
credential, DB, grant, worker or service was changed.

29 new assertions passed: missing/invalid auth, wrong executor, receiver
submission denied, missing receipt, wrong scope/version, stale fence,
producer ACK read denied, independent receiver HTTP/DB readback, reader
write denial, exact-match persisted fingerprints, one row after idempotent
replay, conflicting replay rejected, old executor denied after handoff,
resumed checkpoint/fence, second unique persisted receipt and only read
actions. First receipt fingerprint:
215e94301ef3eda4c064bb595dc9bedf51020e78546ffe6d72f5514cc1545575.
Resumed receipt fingerprint:
4a1a1a543148aeb3ecfd84aedffe124b6b221c6e111d4ba2ee7f03a1ac035415.
Both DEV containers' image, start time and health independently matched before
and after; all pilot containers, private network and temporary files removed.
No active recovery resource used. Prior valid tests were retained, not replayed.

Limitations: separate authenticated HTTP roles and read-only PostgreSQL
reader were real, but the client fixture held the ephemeral tokens and
simulated both OpenClaw and GPT02 identities. This is NOT live GPT02/OpenClaw
authentication, independent human review, a native service ACK or rollout.
The fixture SQL contains a SECURITY DEFINER function for a **disposable**
database only, not an active database migration. For reproducibility, exact
experiment client/SQL are archived as text under
`docs/dev/fixtures/sop-read-http/`; do not execute against an active service.
No production authorization or recommendation to expose the HTTP listener.

Remaining gate: integrate reviewed default-OFF purpose-scoped adapters into
actual Core/Hub/GPT02/OpenClaw service auth and checkpoint/lease authority,
with B001-06 and generic workers excluded, then prove a scoped actual native
read-only E2E and independent Final ACK. Canonical v1.2.1 activation and six
project adoptions require official exact-HEAD CI, human review, approved
policy refs and actual acceptance. Do not treat this stage as release
authorization or reuse recovery/OTP/grant credentials.
