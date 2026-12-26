# PR #2055 — ChatGPT + DeepSeek reviewer evidence aligned to Owner protocol

Status: LOCAL SOURCE CANDIDATE ADDED / NOT PUSHED / NOT MERGED / NOT DEPLOYED / NOT PROVISIONED / NO_GO. This document records the review evidence contract for this PR. It does not authorize an Owner decision, OTP delivery, route/table creation, signer enrollment, worker activity, merge, deployment or production change.

## 1. Roles and authority

- Executor: GPT02 prepares source, tests and sanitized review packets. It cannot approve its own work or attest for a reviewer.
- Primary technical reviewer: ChatGPT, in a separate review session, read-only.
- Second-opinion reviewer: DeepSeek Chat, in a separate review session, read-only.
- Owner: sole decision-maker under the existing CST-DEV Issue #1947 Owner Reviewer Attestation Protocol.

ChatGPT and DeepSeek produce advisory review reports only. Neither reviewer signs a cryptographic receipt, receives a signing key, gains repository write access, accesses secrets or database credentials, or authorizes release. Do not describe model responses as cryptographically independent or non-repudiable.

## 2. Exact source binding and review evidence

Each advisory report must record:

- repository `Travelintrips/Core-AI-Foundation`, PR number, base SHA and exact head SHA;
- complete changed-path list and exact native diff digest/byte count;
- sanitized diff digest/byte count and sanitization manifest digest;
- exact reviewed and unreviewed path lists;
- provider and observed model label, separate session/request reference, UTC completion time and unique review run ID;
- report byte digest, verdict (`PASS_SOURCE_ONLY`, `REVISE`, or `REJECTED`) and findings;
- explicit statement that the reviewer used read-only inputs and performed no source write, database operation, worker dispatch, merge or deployment.

Both reviewers must receive the same sanitized snapshot and independently cover all changed paths. The sanitization map is retained inside the authorized environment. Do not transmit credentials, private keys, database contents, customer data or unsanitized secrets to either model provider. A model response URL, session ID, model label or digest is not proof of provider identity or a cryptographic signature.

## 3. Owner decision follows the existing protocol

Use the existing `engineeringIntelligenceStage2.OWNER_REVIEWER_ATTESTATION_PROTOCOL.md` as the governing design. Do not create a parallel Ed25519 reviewer trust root, dual reviewer signer, public-key registry, HSM/KMS integration or new identity provider.

The protocol's responsibilities remain:

1. Executor supplies source and test evidence.
2. ChatGPT and DeepSeek supply advisory reports, not authority.
3. Owner inspects the full evidence in the existing authenticated internal session and makes a separate explicit decision.
4. The existing design requires a fresh email OTP step-up to the registered Owner email, bound to the exact review revision, source SHA, manifest/report digests, project, environment and decision.
5. A future authorized implementation may append one Owner-authenticated decision receipt in the dedicated approval ledger, with a canonical payload and SHA-256 integrity digest. This is not a digital signature or cryptographic non-repudiation.

The protocol is currently DESIGN ONLY / NOT IMPLEMENTED / NO_GO. Its Owner session verifier, preflight, intent and boundary modules are explicitly unmounted draft code. No existing route found in this review implements the described Owner email-OTP decision flow. The unrelated GPT02 E2E review route is audit-only and is not an Owner approval receipt.

## 4. Receipt and verifier boundary

The active `OpenClaw Advisory Review` workflow checks out immutable checker `b3e19bb55e881f663ff085578d6c344f3e26cb7a`. That checker expects its legacy `CST_OPENCLAW_REVIEW_V1` or declared ChatGPT self-review packet and intentionally reports `reviewerProvenanceVerified=false` and `reviewerSignatureVerified=false`. It validates packet shape and current GitHub review state; it does not authenticate the model provider, reviewer session or cryptographic signer.

Do not fabricate the legacy OpenClaw agent identity, reuse a stale receipt, place a self-asserted model verdict in the PR body to bypass review, or modify the active workflow/checker from this proposal. A ChatGPT/DeepSeek advisory report cannot satisfy a native OpenClaw receipt contract. Until an independently authorized governance decision changes the verifier contract, the legacy advisory job must remain fail-closed.

The Owner protocol's eventual receipt is a separate Owner decision record. It is not a substitute for an OpenClaw receipt unless the governance owner explicitly changes the required check contract. No such change is authorized by this source-only PR.

## 5. Required offline tests before any future implementation

Use synthetic fixtures and disposable PostgreSQL only. Tests must prove:

- both reports bind to the same exact head/base/diff and cover all changed paths;
- duplicate, stale, replayed, mismatched or incomplete reports are rejected;
- model output alone never creates Owner approval or release authority;
- missing/wrong/expired/replayed OTP, non-Owner, changed email, changed source/report digest and session mismatch are denied;
- parallel challenge consumption produces at most one Owner decision receipt;
- transport failure and uncertain database commit fail closed and reconcile by receipt ID;
- receipt payload digest detects byte alteration;
- Owner decision purpose `DESIGN_ONLY` cannot grant implementation, merge, deployment, worker dispatch or database mutation;
- no fixture key, model credential, synthetic receipt or test trust root is accepted by a live trust policy.

## 6. Explicit non-actions and current gate

This proposal does not send an OTP, read or expose the Owner's email/OTP, provision credentials, write keys, enable a custodian service, create a database route/table, change grants/RLS, update the active workflow/checker, publish a receipt, authorize a release, merge, deploy, dispatch a worker or modify PROD.

Current decision remains `NO_GO` for receipt/release until the existing Owner protocol is separately implemented and authorized, its evidence gates are satisfied, and the active governance check contract is legitimately updated by its authorized owner. This PR alone cannot make that decision or activate the protocol.

## 7. Existing disposable Owner-draft QA — exact scope

The repository contains `engineeringReviewOwnerHttpPg17Integrated.QA.md`, which records a corrected focused **10/10 PASS** Node HTTP → PostgreSQL 17 disposable integration run for the unmounted Owner draft modules. It verifies loopback-only HTTP, synthetic Owner cookie/CSRF, mock review evidence, PostgreSQL nonce issue/consume, replay denial and one `DRAFT_INTENT_ONLY` audit event. It explicitly reports `ownerApprovalRecorded=false`, `releaseDecision=NO_GO`, `AUTHENTICATED_SUPERADMIN_APPROVAL_NOT_RECORDED` and `IMPLEMENTATION_NO_GO`.

This is useful existing evidence that the draft-intent transport and disposable store adapter can be exercised. It is **not** evidence that the actual Owner email-OTP step-up protocol has been implemented or tested, that an email was sent/delivered, that a real Owner identity was verified, or that a durable Owner decision receipt exists. The report also records an earlier broad ad hoc harness with 5 PASS / 18 FAIL and says the exact failure cause was not conclusively established; do not silently discard or reinterpret that historical result. The corrected 10/10 run is narrower and is not a committed reproducible CI test.

No additional Owner OTP or receipt test was run as part of this PR update. A future authorized implementation must separately test the full OTP/challenge/append-only decision-receipt contract against a disposable database and real mail transport test double, while never sending an actual OTP or touching active databases in this source-only phase.


## 8. Post-approval source-only Owner OTP candidate

A local-only source candidate now exists in docs/runbooks/pr2055-owner-otp-source-only-implementation.md. It ports the default-off standalone Owner email-OTP route and PostgreSQL receipt store, bound to core-ai-pr-2055-owner-review. It is not mounted in the shared app, has not been pushed, and has not been provisioned or deployed. Unit tests currently pass 58/58 and offline role-guard tests 14/14. The disposable PostgreSQL 17.12 SQL, restricted-role/RLS, core-store and HTTP end-to-end gates now PASS on a local isolated cluster; the cluster was stopped and removed. The TypeScript project typecheck is running separately and remains pending. This Owner receipt remains separate from the OpenClaw receipt contract. Release remains NO_GO.
