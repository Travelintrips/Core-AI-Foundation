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
