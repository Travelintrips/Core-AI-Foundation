# Issue #1947 — Stage 2 P1 Policy B (single-Owner advisory) — DESIGN CANDIDATE ONLY

**Date:** 6 December 2026 (WIB)
**Environment:** CST-DEV project `xssrfshdrtdfupgqwfdw` only
**Proposed policy:** `CST_DEV_STAGE2_P1_SINGLE_OWNER_ADVISORY_B_DRAFT_V1`
**Proposed purpose:** `ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY`
**Immutable design baseline:** `develop@0f387e403d13fb46a31a036b86569d105da70a82`
**Owner design preference:** **B**, explicitly selected in chat and recorded in Issue #1947. **This is not a verified CST-DEV Super Admin login, an email OTP receipt, or release authority.**

## 1. Precisely what changes in Policy B

Policy B proposes replacing the **purpose-specific independent Ed25519 reviewer attestation requirement for the *Stage 2 P1 design decision*** with a different, explicitly lower-assurance authority chain:

1. A coding engineering/bot contributor prepares a pinned-source PR, with LOCAL FIRST tests and no unrelated scopes.
2. Existing DELL `cst-engineering-reviewer` OpenClaw performs **advisory code/security review**. A comment or packet supplied in a PR body can be forged and **cannot authenticate the reviewer cryptographically**. The complete report, exact reviewed SHA, paths, and run ID are evidence to examine, not a signed approval.
3. GitHub's protected `develop` ruleset requires `Finalize CI Verify` and `OpenClaw Advisory Evidence`. The code PR is authored by `github-actions[bot]`, so the existing human GitHub owner `Travelintrips` may review the current exact head independently. **This is source approval only, not a CST-DEV Owner login.**
4. A separate, explicitly scoped **policy-amendment** decision must be recorded by the **one existing authenticated CST-DEV Super Admin** through a genuine purpose-specific email OTP, with replay-resistant PostgreSQL receipt, a versioned design/risk digest, exact current source, and bounded expiry.
5. A distinct later implementation/release approval is still mandatory. **No policy amendment, design-OTP receipt or code PR merge alone may activate worker execution, change PROD, or deploy Stage 2.**

**Accepted design tradeoff:** this reduces the assurance of independent reviewer provenance. OpenClaw metadata and GitHub review may be controlled or spoofed by principals with corresponding repository/workstation access. The authenticated Owner consciously accepts this risk only in the separately recorded policy-amendment decision; routine PR approval is not such a record.

## 2. Current V2 must remain unchanged and fail closed

At the pinned baseline, `engineeringStage2ReviewAttestation.ts` has:

- `STAGE2_P1_TRUSTED_REVIEWER_SPKI_SHA256=""`
- `STAGE2_P1_TRUSTED_REVIEWER_PRINCIPAL=""`
- `STAGE2_P1_REVIEWER_SIGNER_REVOKED=true`

These **must not** be set to invented values, disabled, overridden by environment variables or silently made optional. The existing Stage 2 V2 HTTP route still needs a valid purpose-specific signed attestation, so **it cannot itself approve the amendment that removes that requirement** (circular authority).

A B implementation must use an **isolated, default-off policy profile and route**, subject to separate authenticated Owner risk consent, never a common fallback in the V2 attestation verifier.

## 3. Trusted data boundaries and checks

| Boundary | Evidence to verify | Explicitly insufficient |
|---|---|---|
| Source author | New bot-authored PR; current head, diff and base from live GitHub API | Author-supplied JSON, an old PR |
| Independent technical advice | OpenClaw reviewer opened exact source; full findings and run ID | `PASS_ADVISORY_SOURCE_ONLY` relabeled as signed `APPROVED` |
| GitHub source approval | `Travelintrips` User, `OWNER` association, `APPROVED` on current commit; required Actions checks SUCCESS | Bot `COMMENTED`, self-review, skipped check |
| Owner policy decision | Existing CST-DEV Super Admin session verified on server; exact purpose/risk digest and one-time email OTP | GitHub session, fake boolean in a packet, login label |
| Durable policy receipt | One atomic insert/consume with readback and nonce replay protection, scoped to CST-DEV | Emailed OTP alone, database row not read back |
| Activation | Separate deploy/worker release authorization with fresh gates | Policy choice B, source merge, existing Stage 2 signer's revoked flag |

B is not allowed to grant GitHub merge, implementation, release, deployment, or worker dispatch permission. Keep `dev_source_only_release_gate.py` and GPT02/B001 protected deny rules intact.

## 4. Safe state machine

`B_SELECTED_IN_CHAT_UNAUTHENTICATED` → `B_DESIGN_CANDIDATE_REVIEWABLE` → `B_OWNER_POLICY_APPROVAL_AUTHENTICATED_AND_OTP_RECORDED` → `B_POLICY_CODE_REVIEWED` → `B_DESIGN_DECISION_OTP_RECORDED` → `SEPARATE_RELEASE_AUTHORIZATION_REQUIRED`.

The first two states **never** grant authority. A failed or missing intermediate result returns `NO_GO`. Owner identity, policy amendment consent, Stage 2 design acceptance, and worker/deploy decisions must have **different purpose identifiers and receipts**.

## 5. LOCAL FIRST verification approach

Current candidate module `scripts/dev/issue1947_stage2_policy_b_candidate.mjs` is deliberately **not imported into an API route** and cannot send email, read tokens, sign anything, update a DB, create a GitHub review, merge, deploy or dispatch workers. It validates only the *format* of a synthetic future policy review packet. Even with perfect input it returns `REVIEWABLE_FORMAT_ONLY` and **all authority flags false**. It is not a substitute for trusted live GitHub API reads.

Test `scripts/dev/test_issue1947_stage2_policy_b_candidate.mjs` covers missing selection, false risk disclosure, invalid source/digest/project, old head, draft PR, wrong bot, missing branch protection, bypass actor, path traversal/duplicate, forged signature claim, stale OpenClaw report, failed/skipped/missing check, bot-only comment, wrong human reviewer, stale approval, self-review, changes requested, unexpected OTP data, and fake authority in the packet. Tests **must not** be weakened to turn NO_GO green.

**After a separate authenticated Owner policy-amendment approval:** the engineering implementation phase should create the isolated server route and durable PostgreSQL 17 transaction, include HTTP/CSRF/session/replay/concurrency/SMTP failure tests, and fully verify before any code PR or activation. Keep original V2 and its negative tests unchanged; NEVER reuse the old expired/non-approved Stage 2 design-OTP receipt.

## 6. Explicit non-authorizations and next real gate

This document and its test-only module are **not** an approved implementation, new runtime module, authority delegation, migration, deployment, signer registration, production change, Owner email-OTP issuance, or worker claim.

**Next external prerequisite:** a genuinely authenticated **existing CST-DEV Super Admin** must authorize the **specific policy-amendment risk statement and exact digest** using a separately verified Owner authentication/OTP mechanism. GitHub account `Travelintrips` is not assumed to be the same authenticated Owner identity without an explicit verified mapping. Only after that separate approval can the implementation of B be reviewed for authorization.

Until then: **`STAGE2_P1_V2_REVOKED / B_DESIGN_ONLY / OWNER_POLICY_AMENDMENT_RECEIPT_ABSENT / NO_GO_RELEASE / PROD_UNCHANGED`.**
