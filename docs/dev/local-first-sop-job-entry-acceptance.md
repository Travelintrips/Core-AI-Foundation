# CST-DEV SOP_READ job-entry acceptance candidate

This is a distinct **source-only** child of #2041 at `62558324fdc43b9be96e5321834f2fc6219860ae`. Do not change the previously verified parent, rerun its consumed native event, or infer authority from a PASS. The one-shot isolated native Final ACK is recorded in #2041 comment 7951467936. SOP v1.2.2 is pinned at `ba367396384838cf99d226d2b68236f690011170`; administrative adoption is independently verified in AI Task #198.

The new adapter composes the already reviewed native producer and receiver for each **start, resume, or handoff**, with an authoritative context recheck after independent ACK. It never launches a job, grants authority, or registers an active service route. Do not enable it on active services while recovery custody may overlap. Ten new synthetic tests passed locally; no previous PASS suite or actual native one-shot event replayed.

## Actual entrypoint audit

Core at exact parent SHA:
- `artifacts/api-server/src/services/jobDispatcherService.ts`: `claimJob` then `executeJob`, lines 601/607. Gate the execution boundary, including direct `executeJob` calls, not merely the dispatcher loop.
- `artifacts/api-server/src/services/jobWorkerService.ts`: `executeJob` (line 600), before the type-specific handler. Existing DEV sandbox checks must remain.
- `deploy/ai-workers/continuity-runtime.mjs`: `claimResume` then `dispatcher.dispatch` (lines 16–19). Revalidate on resume/handoff without consuming a second execution claim.

AI Task Hub exact observed develop `0d3e5b4529d560e5f779463bca66bd19141dc025`:
- `artifacts/api-server/src/routes/job-bridge.ts`: generic dispatch claim/confirm and claim/result/ACK paths; passive observation is not dispatch. Recovery-specific routes, including B001-06, must not be touched or repurposed for this work.
- `artifacts/api-server/src/routes/gpt02-preparation.ts`: preparation is not runtime dispatch authority.
- `artifacts/api-server/src/routes/dispatcher.ts`: manual/automatic assignment paths. Distinguish administrative records from execution; do not wake a worker merely to record SOP adoption.

The inventory is not complete coverage of every runtime route. Before integrating, enumerate all authorized execution entrypoints (including GPT02 and OpenClaw native sessions) against the then-current source and deployment. Reuse the existing authoritative job/lease/receipt ports; the execution transaction must atomically recheck current policy, lease/fence, scope, independent ACK and its existing action authorization. Do not grant execution from the adapter result, trust a worker-declared receipt, or use a second writable registry. Missing, stale or uncertain receipt must block the new job before coding/dispatch; uncertainty is reconcile-only, never automatic POST replay. No runtime, schema, B001-06, worker/dispatcher, OTP, credential or PROD modifications in this PR.

## Remaining acceptance

1. Prove non-overlap with active B001-06 recovery and obtain official release/custody clearance; preserve #2039/#2040/#2041 exact reviews and evidence.
2. Wire the reviewed job-entry boundary to the existing authoritative ports under isolated DEV with new test jobs; no global activation or reused one-shot lease.
3. Verify normal start, resume, handoff, changed policy, missing ACK, stale lease, and direct-handler bypass across every actual authorized execution path. Demonstrate no job executes before an independently recorded SOP_READ; preserve existing business/recovery scopes.
4. Only after official exact-SHA CI/review and nonconflicting deployment may runtime enforcement be marked PASS. An isolated Final ACK or this source-only PR is not global enforcement.
