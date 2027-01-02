# DEV release hold — design proposal for source-only integration

**DRAFT / NO_GO for activation.** This document does not create, enable, or alter a release hold, deployment workflow, approval rule, credential, or runtime configuration. It does not authorize merging or deployment. All existing release checks remain in force.

## Problem and evidence

PR #2048 is a documentation-only proposal with passing CI and GitHub human approval. It is intended for `develop`, and the owner requests integration without deployment. The current develop push workflow may invoke deployment classification; lack of executable code changes alone does not establish a verified no-deploy decision.

In the historical documentation-only integration [PR #2038](https://github.com/Travelintrips/Core-AI-Foundation/pull/2038), the [DEV deployment workflow](https://github.com/Travelintrips/Core-AI-Foundation/actions/runs/51018448923) was invoked, classification failed, and deployment was skipped. An incidental failure is not an approved no-deploy mechanism and must not be relied upon.

Relevant governance: [CST Global Development SOP](../CST-GLOBAL-DEVELOPMENT-SOP.md), [Owner policy issue #1998](https://github.com/Travelintrips/Core-AI-Foundation/issues/1998), and [review evidence proposal #2048](https://github.com/Travelintrips/Core-AI-Foundation/pull/2048). Prior special-purpose release holds are not authorization for this candidate.

## Proposed requirement: an authoritative pre-integration decision

The existing release-control owner should define and independently review a fail-closed DEV-only hold procedure through the approved control plane. A hold can only deny deployment, not grant any permission. Treat its actual enforcement status separately from a request or an Owner approval.

The procedure should provide a verifiable no-deploy decision before integration of the intended candidate, recording the candidate identity, target DEV scope, accountable authority, validity and audit correlation. It must preserve all mandatory source, review, provenance, CI, branch protection, authorization and release checks. It must not suppress security monitoring, issue an approval or receipt, change production behavior, or create another path to deployment. Any mismatch, missing evidence, indeterminate state or failed verification must remain blocked.

An integration request must not be described as safe merely because it is documentation-only, the merge is conflict-free, or a previous workflow skipped deployment. An authoritative hold must be demonstrably enforced by the appropriate existing controls rather than inferred from a comment, mutable tag, manually entered success label, or workflow failure.

## Independent review acceptance

Before any implementation or activation is proposed, the independent reviewer should assess:

- Deny-only semantics; no expansion of permissions, bypass of mandatory checks, or implicit authorization.
- DEV isolation; PROD and unrelated applications, workers, receivers, and databases unchanged.
- Candidate and scope consistency; unauthorized, stale, mismatched and absent evidence fail closed.
- Coverage of all relevant deployment channels without disabling audit or monitoring.
- A documented authorized operational owner, observable decision, safe lifecycle and separation of integration from release.
- Positive and negative checks in an isolated source/synthetic QA context, with no deployment or live mutation.
- Explicit treatment of the bootstrap problem: merging or activating the hold design itself must not trigger an unintended deployment. Obtain a verified existing control-plane decision before any integration that may invoke deployment. If no safe bootstrap path exists, keep all affected merges on HOLD.

The test/evidence plan is a requirement for a later independently reviewed implementation, not evidence that these conditions have passed. Do not put a new hold in effect by modifying a production setting or disabling a workflow, and do not attempt to force a result through the existing classifier.

## Candidate status and boundary

PR #2048 remains ready for review, not merged, pending a verified no-deploy decision. PR #2047 retains its source-review and CI evidence; its formal independent receipt remains a separate blocked requirement. This proposal does not issue a receipt or resolve that requirement.

This draft changes documentation only. No workflow, executable files, database, worker, receiver, credentials, deployment, or PROD change is included. No merge is authorized by this document.
