# CST-DEV Issue #1947 — OpenClaw technical reviewer evidence

**Date:** 5 December 2026 (Asia/Jakarta)
**Purpose:** Owner email OTP, DESIGN ONLY.
**Project:** `xssrfshdrtdfupgqwfdw` (CST-DEV, not PROD).
**Reviewed source commit:** `d9a1079e30bc657eca8c3431b71ae6b5b5dc3084` (initially an unpushed DELL commit).
**Exact reviewed source manifest:** `cst-dev-owner-otp-reviewed-source-manifest-20261205.json`, SHA-256 `5b8b1e96abdce5750406c632cf3ab584a8f1cfe55036f07903cad8cf195db1ba`, **22 file entries**.
**Reviewer:** OpenClaw agent `cst-engineering-reviewer`, advisory read-only technical review.
**Reviewer technical verdict:** `APPROVED` for **Owner consideration of the design only**.
**Actual final follow-up executionTrace runId:** `ef1530d0-3538-46ff-8b40-c06bb748f093`.
**Reviewer session:** `agent:cst-engineering-reviewer:issue1947-full-source-060deb0ea1a444b89d0ab104bd7952a8`.

## Review sequence and immutable input records

The same reviewer session received the source as three full-file packets and then a precise two-file remediation packet. All file hashes were verified against the local Git source manifest. Each packet was sent via the restricted reviewer agent without requested file edits, execution or deployment.

| Packet | Technical area | Packet SHA-256 | Run ID / result |
| --- | --- | --- | --- |
| 1/3 | Standalone entrypoint, main-app isolation, HTTP, session/Owner, scoped reader, SMTP | `e8fc307d1f4bcfcb2329a8def7b97273fd00bb7550c99e6a9969c8dfec602dbc` | `ab39df89-021f-4d9b-b0a5-63f0d9a635e9` — scoped findings |
| 2/3 | OTP core, PG store, initial/V2/V3 SQL and structural preflight | `279a7c2e77574589c3f9bf207abf8565e77d33081616b1dde12afc25997f3813` | `91935dbd-de14-4dd4-b9dc-d1e7c2e5cdd0` — scoped findings |
| 3/3 | Tests, release fence and workflows, cross-packet reconciliation | `fe4dff3003a3ad53ed15013132182a235b1f720c48a00cab950ddc1a2e0b61ae` | `6150af00-5256-43ff-8504-a798d5d99973` — **REVISE** |
| Follow-up | Fixed receipt-readback transaction, new rollback tests, refreshed 22-file manifest | `cd782500f677252081c4208a08d61c4f3320f751cf0d399bd409646b3ba290d7` | `ef1530d0-3538-46ff-8b40-c06bb748f093` — **APPROVED** |

The preliminary reviewer `REVISE` was substantive: the original PostgreSQL implementation evaluated role/RLS guard outside the transaction, and receipt-readback did not share an explicit transaction with its guard. After revision, `transact()` executes guard inside `BEGIN`; `receiptReadback()` uses a read-only `REPEATABLE READ` snapshot, and failure paths roll back before pool release. A failed rollback discards the connection. Tests assert ordering for success, guard failure and SELECT failure. No test expectations were weakened.

## Source and test evidence

The reviewed manifest includes code, regressions, the GitHub source-only release gate and both isolated QA workflow definitions. At the exact reviewed source state:

- **78/78** focused OTP security and regression tests PASS; API-server TypeScript typecheck PASS.
- **Full disposable native PostgreSQL 17.12 and HTTP QA PASS**: initial schema and DEV-only V2/V3 synthetic migrations, RLS/role negatives, Owner scope, OTP issue/consume, expiry, replay, HMAC receipt, immutable readback. Synthetic cluster stopped and removed.
- Standalone build import graph: **316 inputs, 0 prohibited shared-app/worker/global-DB imports**; **4/4** negative startup gates PASS (default OFF, public bind, missing Owner ID, missing SMTP).
- DEV source release gate **35/35 PASS** and watcher **10/10 PASS**; release remains `BLOCK_UNVERIFIED` until separately authorized.
- Custodian manual dedicated-role password/TLS/read-only canary previously PASS, using the existing root-only credential without exposing the secret. This is not Owner OTP approval.
- The live CST-DEV database still has **no Owner OTP challenge/receipt** and no applied live V2/V3 migration at the time of this review.

## Exact final OpenClaw advisory outcome

The final model-visible reply supplied the following review conclusion. This block is a preserved excerpt, not an Owner decision or a signed report:

> **Reviewer Outcome and Recommendation: REVIEWER_VERDICT=APPROVED**
>
> The revised source code correctly resolves all outstanding transactional inconsistencies as outlined in the prior verdict. The new regression test suite provides suitable coverage and verification of the transaction handling around receipt readback functions. The code state, with improvements, is fit for the Owner's consideration in a DESIGN-ONLY context, pending further Owner authorization steps.
>
> The APPROVED status is for design-only; it does not authorize deployments, GitHub merges, or production use without further authenticated approvals.

**Provenance discrepancy retained:** In the OpenClaw model-authored final reply, the field “Current Run” incorrectly repeated `6150af00-5256-43ff-8504-a798d5d99973` (the preceding 3/3 REVISE review). The execution host's trace for the actual **follow-up APPROVED** invocation is `ef1530d0-3538-46ff-8b40-c06bb748f093`. Both identifiers are retained above; the discrepancy must not be misrepresented as an independently signed provenance chain.

**Reviewer provenance limitation:** OpenClaw's local agent-session clean-close receipt reported `verification-missing`. The agent and executor run on the same DELL principal and no cryptographically independent reviewer signer or formal GitHub APPROVED review was established. This technical report is **advisory evidence**, as specified by the simplified Owner email-OTP design, not a cryptographically authenticated approval or non-repudiation claim.

## Release and authorization boundary

**REVIEWER_TECHNICAL_DESIGN=APPROVED_ADVISORY. OWNER_DESIGN_OTP_RECEIPT=PENDING. IMPLEMENTATION_AUTH=PENDING. LIVE_V2V3=PENDING. DEV_ACTIVATION=NO_GO. PROD/GPT02/B001=UNCHANGED.**

The only valid next decision-maker is the existing authenticated Owner. Any future `APPROVED_DESIGN_ONLY` result must come from the actual existing Owner session, a fresh registered-email OTP and one immutable HMAC-verifiable receipt. This result **never authorizes** implementation, merge, deployment, migrations, worker dispatch or PROD actions. A separate, explicit Owner implementation/release decision and all DEV-only preflight gates remain mandatory.

This file is a transparent transcript-derived engineering evidence record prepared from OpenClaw run output; it is not an independent digital signature.
