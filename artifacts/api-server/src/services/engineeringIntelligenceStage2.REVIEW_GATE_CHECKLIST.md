# Issue #1947 — Stage-2 Security/Architecture Review Gate Checklist

**Version:** 2026-12-04 v1 | **Environment:** CST-DEV ONLY | **State:** IN_REVIEW / NO_GO  
**Source:** `develop` `6581745a9149ef5d6998b9f8ece11c697f5dba9c`.  
**Companion packet:** `engineeringIntelligenceStage2.ARCHITECTURE_SECURITY_REVIEW.md`, SHA-256 to be supplied from the immutable Git blob before Super Admin reviews.  
**This checklist is NOT an Owner approval, not a route, not a migration, not code and not a runner.**

## A. Role and trust matrix

| Actor | May inspect | May recommend | May author code after approval | May issue human approval | May self-attest |
|---|---|---|---|---|---|
| ChatGPT architect | Source/design/sanitized evidence | DESIGN proposal | Only when separately authorized | **NO** | **NO** |
| Existing CST-DEV authenticated Super Admin | Complete packet and live Owner identity | Design review | No execution by role alone | **YES, only via trusted scoped Owner decision** | Cannot replace independent technical verification |
| Independent OpenClaw technical reviewer | Read-only source and evidence | `APPROVED/REVISE/REJECTED` technical recommendation | NO | **NO** | Must have independent, verified signing identity; own JSON is not signature |
| AI Core GPT02 controller | Approved task scope and proof | Route/monitor | Control authorized executor | NO | NO |
| OpenClaw executor | Approved task inputs/allowed files | Progress/blocker | **YES, after signed implementation gate** | NO | NO |
| DB signer / publisher custodian | Minimum scoped write/readback | NO | Only approved purpose mutation | Records verified decision, cannot choose human decision | NO |
| Generic app runtime `aicore_dev_runtime` | Existing permitted reads/writes | NO | NO authorization writes | NO | NO |

## B. Stage 2 acceptance requirements and evidence as of 2026-12-04

| ID | Requirement | Observed evidence | Gate |
|---|---|---|---|
| S2-01 | Source baseline, branch, Issue, design version pinned | GitHub and source blob SHAs read | **PREPARED** |
| S2-02 | Existing human review authority selected | Issue #1947 designates existing CST-DEV Super Admin | **ROLE_DESIGNATED**, NOT authentically signed |
| S2-03 | Independently verified technical reviewer signing channel | Raw OpenClaw read-only source-review runs exist | **NOT_VERIFIED** (no independently verified signing key) |
| S2-04 | Trusted first engineering-specific Owner approval path | No deployed purpose-specific engineering decision handler verified | **BLOCKED** |
| S2-05 | Strict signed Owner cookie freshness/role/CSRF and purpose | Unmounted draft helpers/tests only | **QA_ONLY**, not runtime |
| S2-06 | Dedicated DBA reviewed restricted signer/nonce decision tables | No new engineering tables/grants in CST-DEV catalog | **BLOCKED** |
| S2-07 | Stage-1 HTTP↔PG17 regression | 23 named tests PASS 3 fresh disposable runs, default-off control PASS | **BOUNDED_QA_PASS** |
| S2-08 | Full task writer inventory (ORM/SQL/triggers/background) | Known PR merge, stale recovery, multiworker writers pinned | **PARTIAL**, do not assert complete |
| S2-09 | Project terminal E2E invariant per task class | Proposed separated worker/merge/target E2E proof | **DESIGN_PROPOSED**, no runtime guard |
| S2-10 | Task class taxonomy with analysis-only exception | Proposed matrix in companion architecture | **DESIGN_PROPOSED** |
| S2-11 | Knowledge persistent indexing/tenant ACL/provenance | Baseline simulated random count; no docs in inspected DB; zero KB RLS policies | **BLOCKED** for implementation |
| S2-12 | Negative tests and rollback for protected GPT02/B001 | Proposed negative test matrix; protected jobs unchanged | **DESIGN_PROPOSED** |
| S2-13 | Full design review by independent verified reviewer | Needs review of the entire packet, not just one helper | **PENDING** |
| S2-14 | Authenticated Super Admin explicit scoped design decision | No such record | **NOT_RECORDED** |

**No combination of S2-01, S2-02 or S2-07 may be treated as S2-14.** An agent returning `APPROVED` is not an authenticated human decision.

## C. Negative test matrix to approve before coding

These tests must be authored as part of the independently reviewed implementation plan; a proposed negative test is NOT presently a PASS.

| Test ID | Adversarial scenario | Required outcome |
|---|---|---|
| N-01 | Magic-login/reset-purpose JWT, expired session, mismatched Owner principal | Reject before signer |
| N-02 | Request body forges role, reviewer APPROVED, company or source digest | Reject; do not use browser values as server authority |
| N-03 | Same nonce replayed on another process; audit INSERT fails | One winner, rollback, no second decision |
| N-04 | Reviewer signature invalid, expired, revoked or produced by executor | NO_GO; independent proof absent |
| N-05 | Valid technical review but Super Admin has not signed/approved | DESIGN_REVIEW_PENDING, not implementation authorization |
| N-06 | Merge PASS but no correct deployed DEV source SHA | No `TARGET_E2E_VERIFIED` or project acceptance |
| N-07 | Target E2E fails after PR merge | BLOCKED/PARTIAL, never false COMPLETED |
| N-08 | Run/child `COMPLETED` but parent/other workstream pending | Parent cannot be project accepted |
| N-09 | Recovery sees commit SHA or PR URL without test evidence | No project acceptance, preserve legacy trace |
| N-10 | Unknown task class or source/test digest mismatch | Fail closed |
| N-11 | Knowledge doc given random chunkCount with no real stored chunks | Cannot be INDEX_VERIFIED |
| N-12 | Cross-tenant Knowledge query, index/delete or provenance mismatch | 403 or equivalent denial, no leakage |
| N-13 | Embedding worker unavailable or cloud provider disabled | BLOCKED; no fabricated indexed or retrieved result |
| N-14 | Protected GPT02-1782/B001-06 lease/ACK or earlier B001-01..05 PASS mutated by unrelated task | Deny and preserve baseline |
| N-15 | DB signer lost/revoked, credential rotated or receipt commit uncertain | No speculative approval or blind retry |
| N-16 | User comments "lanjut" or GitHub comment "APPROVED" with no authenticated scoped Owner session | NOT_RECORDED / NO_GO |

## D. Reviewer response requirements (not prefilled)

A real technical review packet needs the fields below. These placeholders are intentionally not signed or authenticated:

- `reviewerPrincipal`: NOT_VERIFIED
- `signingKeyId` and verified issuer chain: NOT_VERIFIED
- `reviewedGitCommit`: requested pinned SHA
- `architecturePacketSha256`: compute and pin exact bytes
- `reviewScope`: CST-DEV Issue #1947 / full Stage-2 design
- `technicalVerdict`: NOT_RECORDED for this complete Stage-2 packet
- `findings`: source-line or function grounded BLOCKER/MAJOR/MINOR, reproduction and negative test
- `reviewedAt` and `expiresAt`: NOT_RECORDED
- `humanSuperAdminSessionPrincipal`: NOT_VERIFIED
- `humanDesignDecision`: NOT_RECORDED
- `decisionReceiptId` and DB committed readback: NOT_RECORDED
- `implementationAuthorized`: FALSE
- `mergePermitted`: FALSE
- `deploymentPermitted`: FALSE
- `releaseDecision`: NO_GO

A future human Super Admin approves *the specific reviewed design digest*, not a mutable page title or unknown patch. If the design changes after review, new digest and re-review are required.

## E. Rollback and no-effect rules

1. Stay on Draft PR #1948 in isolated branch, no automatic merge. Existing DEV/PROD routes and auth remain untouched.
2. No DDL or GRANT on CST-DEV/PROD until independent DBA/security + authenticated Owner bootstrap.
3. No new provider, cloud model, Codex, TOTP, reset password, or worker mount.
4. No rewriting existing task `COMPLETED` values, no modifying legacy Knowledge documents; preserve historical facts and separate verification result later.
5. Post-runtime approval plan must include a feature-OFF rollback and exact deployed SHA readback.
6. Preserve all GPT02-1782/B001 job evidence and active leases unchanged.

**Decision checkpoint:** Stage-2 documentation can become `TECHNICALLY_REVIEWED` only after an independent reader reviews both files and signs in a verified channel. Stage-2 **overall may become APPROVED only after authenticated Super Admin decision is recorded and read back**. Until then: `REVISE/NO_GO`.
