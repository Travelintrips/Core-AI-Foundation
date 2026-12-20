# JOB-08 — isolated DEV one-job acceptance candidate

Scope: CST-DEV, tracked by Master Checklist #483 / coordinator task #194 (read-only reference, not a job to dispatch). The actual proof must use a distinct new synthetic identity, not #194, #195 or any Batch 001 job. This is a bounded operational-readiness exercise, not execution of original Batch 001 or a replacement for JOB-05. B001-06 remains HOLD; B001-07–12 and PROD remain untouched. Global dispatcher/worker flags remain OFF. Do not dispatch task #195 again; its historical verified ACK is evidence only.

## Admission and operation

1. Confirm exact reviewed candidate SHA and required CI checks. Local fixtures must use synthetic input and isolated state: no network/model provider, no live credentials, no hosted state mutation. Their success demonstrates the tested contract only, not live DEV completion.
2. Release only through the existing reviewed DEV release gate; verify environment, current SHA, readiness and PROD identity against the pre-release baseline. Keep all existing tenant, authentication, authorization, lease, replay, receipt and independent verification controls. No generic claim, global scheduler/worker activation or policy bypass is allowed.
3. Require the authenticated Owner's explicit, job-bound approval for exactly one isolated DEV job. A Coordinator role or GitHub review is not execution authority. Approval must be attributable to the precise task, plan, expected input, permitted actions, bounded validity and scope. Reject absent, stale, mismatched or consumed approval. Do not create any additional operational job or automatically enroll other jobs/agents.
4. Run the approved fixed, deterministic DEV work only; no language-model/provider requests. Observe a durable initial checkpoint and the isolated recovery of unfinished work, with the same canonical job ID and preserved completed steps. Never infer failure or retry an uncertain mutation: reconcile the persisted state first. Reject duplicate/replayed identities and preserve history.
5. Independently verify the exact source, job identity, checkpoint, result, event/receipt lineage, and expected output before the final ACK. The result creator is not a substitute for the independent verifier/receiver. Acceptance requires a genuine persisted result and one valid ACK, not a synthetic status or UI badge. Read back completed state, exact receipt(s) and count, and confirm all authority has expired/closed; leave workers OFF.

## Evidence and checklist accounting

| JOB-08 subtarget | Required evidence for the isolated scope |
|---|---|
| Autonomous execution | One authorized job admitted once and actually completed by the isolated deterministic route. No inference or generic claim. |
| Autonomous self-recovery | Actual durable checkpoint followed by bounded recovery of only unfinished work; prior work retained. |
| Cross-session continuity | Different authorized session context where applicable, stable canonical Job ID, matching checkpoint and result. Historical #195 may corroborate only its own scope. |
| Independent code review and verification | Review/CI tied to exact released SHA, independent evidence verification tied to job identity and result. |
| FINAL ACK end-to-end | Authenticated receiver accepts exactly one verified result and persists one matching final ACK; post-operation readback. |
| Documentation and final evidence | Approved scope, source SHA/CI, timestamped receipt chain, outcome and limitations; pre/post environment and flag checks. |
| Owner final approval | Explicit acceptance of the verified result by Owner; prior release/plan approval alone does not satisfy final acceptance. |
| Readiness for subsequent work | Documented safe state, authority closed, worker/dispatcher OFF; reproducible controlled admission, evidence and refusal on invalid/replay paths; no authorization of a subsequent job implied. |

A fixture or successful source review alone must not be reported as operational PASS. Record every outcome separately (PASS/PARTIAL/FAIL/PENDING) with links, scope and explicit remaining gaps in #483; checklist entries must never be changed automatically. No assertion of full autonomous team operation, actual provider failover, original Batch 001 12/12 acceptance, B001-06 recovery, or unrestricted production readiness follows from this isolated exercise.

The source-only CI fixture runs on an ordinary hosted runner using a temporary database and deterministic subprocesses. Python isolated mode is not a network namespace; the fixture intentionally contains no network/provider calls, not a guarantee of host-level network isolation. Actual DEV admission, deployment, authenticated Hub/Core persistence and independently provisioned receiver authority are not implemented by this fixture.

## Follow-on integration boundary (not in this source-only PR)

The canonical Core `agent-runtime.ts` generic `work/claim` route rejects claims when the global safe-worker or dispatcher flags are OFF; preserve that rejection. The existing `cst-team-onejob-owner-consent.ts` captures consent for an unrelated legacy model scope with dispatch explicitly disabled and is not an executable lane. Do not use a general Hub producer key as a workaround.

A separately reviewed integration must use a Core-owned exact-purpose deterministic handler with atomic single-use authenticated Owner admission, canonical task/command/response persistence, lease fencing and restart reconciliation. Hub must passively correlate the new task with the authenticated Core source verifier (`artifacts/api-server/src/lib/ai-core-source-verifier.ts` in AI Task Hub), independently verify the persisted result and receipt and reject a replay or mismatched scope. The existing #195 result is immutable. The fixture in this PR does not implement that handler, its approval mechanism, or its Hub counterpart. No runtime enablement or deployment is authorized by this fixture PR alone.

Core's existing `localCodingControlBridgeService.ts` submit/claim/progress/renew/complete methods are **not** alternative authorization boundaries; never call them directly to bypass the guarded HTTP claim. Core PR #1844's purpose-key quarantine illustrates how to exclude a dedicated job from generic submission/claim. Hub's passive recovery PRs #253/#254 and source verifier illustrate source-owned receipt verification but their existing narrow model-free DELL-ping purpose cannot be repurposed. A future handler must pass both repositories' exact-HEAD distinct human review, CI and DEV release checks. Until then, operational JOB-08 remains pending.
