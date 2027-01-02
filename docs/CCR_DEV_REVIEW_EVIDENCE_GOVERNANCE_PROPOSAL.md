# CCR DEV review evidence — governance clarification proposal

Status: **DRAFT / NO_GO for enforcement changes**. This document is a proposal for review, not an activated policy, a receipt, a change to any required check, or authorization to merge or deploy.

## Context and audit

References: [CST Global Development SOP](../CST-GLOBAL-DEVELOPMENT-SOP.md), [risk-based review PR #1991](https://github.com/Travelintrips/Core-AI-Foundation/pull/1991), [technical advisory PR #2002](https://github.com/Travelintrips/Core-AI-Foundation/pull/2002), [CCR checklist #557](https://github.com/Travelintrips/AI-Task-Hub/issues/557), and [CCR PR #2047](https://github.com/Travelintrips/Core-AI-Foundation/pull/2047).

The existing SOP distinguishes technical evidence from authorization, requires evidence to stay within its verified scope, and preserves enforced gates. Neither a favorable advisory verdict nor a GitHub approval alone proves that an authorized independent attestor issued a receipt.

For PR #2047, the observed candidate is `40307e76eaf79ba5345d2c0e9778aff35816deef`. The [source-review checkpoint](https://github.com/Travelintrips/Core-AI-Foundation/pull/2047#issuecomment-7964949862) reports 8/8 changed source paths matched, 245/245 local synthetic tests passing, CI Verify passing, and PASS_ADVISORY_SOURCE_ONLY. The checkpoint expressly does not claim authenticated receipt provenance. [GitHub human approval](https://github.com/Travelintrips/Core-AI-Foundation/pull/2047#pullrequestreview-6468282319) is separately recorded. Existing formal review runs remain unsuccessful. Record technical progress accurately, keep the formal gate blocked, and do not present unsigned advisory evidence as an issued receipt.

## Proposed simplification: one evidence checklist, distinct decisions

Maintain one source-only evidence summary per immutable candidate and review scope:

| Evidence | Recognition | Boundary |
| --- | --- | --- |
| Relevant tests and CI | Record verified PASS for the tested candidate and scope | Not runtime acceptance, provenance, authorization, or release permission |
| Independent review | Record the observed verdict, reviewed scope, and provenance status separately | A source-review advisory is not an authenticated attestation |
| Owner human approval | Recognize the actual GitHub approval applicable under existing policy | Not a substitute for an independent issuer's identity, other mandatory reviews, or authenticated receipt |
| Formal receipt / required checks | Record the existing trusted check's actual decision | Missing, invalid, stale, or unverified evidence remains fail-closed |

Reuse evidence only when its candidate and scope remain valid; do not repeatedly request a completed test or human review merely because a separate evidence channel is blocked. Reassess only when the candidate, relevant scope, or evidence validity changes, or when mandatory policy requires it. Avoid duplicating evidence in new comments and never manufacture or relabel an attestation.

Assign a documented operational owner for each outstanding check; that owner should identify the authorized existing issuer and approved issuance procedure, or explicitly report that a usable issuance path is not established. A human decision on this proposal does not itself designate, provision, impersonate, or authorize an attestor.

## Non-regression and review conditions

- No edit to workflow, checker, required-check configuration, branch protection, authentication, authorization, attestation verification, runtime, or deployment code is proposed here.
- No alternative receipt format, trust shortcut, override, simulated identity, or manual PASS declaration is introduced.
- Do not claim formal independent PASS until the current mandatory checks accept genuine evidence. Preserve exact-candidate checks, separation of duties, human approvals, existing release boundaries and fail-closed behavior.
- If a future policy revision is necessary, review its security and provenance implications through a separate, explicitly authorized change. This proposal cannot activate policy, weaken required controls, or grant release authorization.

## Scope of this draft

Documentation only. No merge, deployment, database writes, worker/receiver change, PROD access or change, or new review evidence. Validation for this draft is limited to checking that the document is the only changed path and that it does not change enforcement or confer authorization. Existing PR #2047 evidence is referenced, not re-executed.

Expected benefit: one concise, evidence-qualified status report; no redundant re-review; a clearly assigned next step for genuine provenance, while retaining the existing formal gate.
