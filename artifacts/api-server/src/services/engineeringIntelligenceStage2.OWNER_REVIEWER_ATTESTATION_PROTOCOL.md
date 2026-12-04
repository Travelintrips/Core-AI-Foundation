# CST-DEV Issue #1947 — Simple Owner approval and reviewer-evidence protocol

**Date:** 2026-12-05  
**Scope:** CST-DEV only — Supabase project `xssrfshdrtdfupgqwfdw`  
**Status:** SIMPLIFIED DESIGN / DESIGN ONLY / NOT IMPLEMENTED / NO_GO  
**Source baseline:** `6581745a9149ef5d6998b9f8ece11c697f5dba9c`

## 1. Decision model

Keep the existing DELL and existing Owner account. Do not add a computer, VPS, Windows service account, reviewer signer, approval signer, public-key registry, HSM/KMS integration or new identity provider.

Use three simple responsibilities:

1. **GPT02 / executor:** prepares changes, runs tests and supplies evidence. It cannot approve its own work.
2. **OpenClaw reviewer:** performs a separate read-only review and supplies a review report with exact source/document hashes and run evidence. Its report is evidence, not authority.
3. **Owner:** the only decision-maker. The Owner reviews the evidence and confirms the exact decision using the existing internal session plus a fresh email OTP sent to the registered email address.

The reviewer does **not** create a cryptographic signature. There is no separate reviewer key or signer process. Logical separation between reviewer and executor is retained as a workflow control, but it is not represented as OS-level or cryptographic isolation.

## 2. Existing authentication facts

Read-only source inspection found:

- `internal-auth.ts` supports password login, email magic-link login, DEV mTLS device login and local DEV login. These paths can issue the same `internal_session` shape.
- `internalAuthService.ts` issues an HS256 session containing `sub`, `iat` and `exp`; the session alone does not prove which login method was used.
- `internalAuth.ts` middleware re-reads the internal user and checks current status, account type and role.
- The inspected internal-auth route does not establish a Google OIDC verifier for this approval flow.

Therefore every session method is treated only as a locator for the existing internal user. None can approve without the separate email OTP step-up below.

## 3. Owner approval flow

1. The Owner opens the review page in the existing authenticated session. The server re-reads the current internal user and verifies the exact existing Owner/Super Admin mapping, active status and internal account type.
2. The page displays the complete decision summary: CST-DEV project/environment, exact source SHA, manifest SHA-256, reviewer report, review-run reference, test results, known caveats and the requested decision scope.
3. The Owner selects `APPROVED_DESIGN_ONLY`, `REVISE` or `REJECTED`. This flow never grants implementation, merge or deployment authority.
4. The server verifies CSRF, exact HTTPS Origin, current Owner mapping, the exact pending review revision and protected-work conflict state. Owner ID, email, role, project, environment, source SHA and manifest digest are derived server-side; they are never trusted from browser-supplied fields.
5. The server sends an 8-digit OTP using the existing email transport, only to the email address re-read from the current internal-user row. No new provider, new Owner account, password reset or TOTP is introduced.
6. OTP policy: 5-minute expiry, maximum 5 verification attempts, per-Owner/IP rate limiting, one active challenge per Owner + review revision, and invalidation when the Owner email, source SHA, manifest digest, review evidence or selected decision changes.
7. Generate the OTP with a cryptographically secure random generator. Store only an HMAC-SHA-256 of the code and challenge context, using a dedicated DEV OTP pepper; never store or log the plaintext OTP. The server binds the challenge to Owner ID, DB-derived email fingerprint, a server-computed fingerprint of the current session cookie, review ID, decision, exact source/manifest hashes, project, environment and a random one-time nonce. Never persist the raw session cookie.
8. The Owner submits the OTP through the same session and confirms the exact displayed decision. Re-read the Owner row and review evidence at consume time. A device/local session without access to the registered mailbox cannot approve; an OTP without the matching authenticated Owner session cannot approve.
9. A single database transaction locks the pending challenge, checks DB-time expiry and attempt state, consumes the nonce once and appends one decision receipt. Concurrent attempts must produce exactly one successful receipt. If the transaction result is uncertain, read back by unique challenge/receipt ID before any retry.
10. If email send returns `ok=false`, invalidate the challenge and fail closed. A successful transport response means accepted by the configured mail transport, not proven delivery into the mailbox.

## 4. Reviewer evidence — no reviewer signature

The reviewer report is advisory evidence and must contain:

- reviewer agent ID and run/session reference;
- exact source commit SHA and exact reviewed file SHA-256 values;
- CST-DEV project/environment and review purpose;
- read-only tool/method used and an explicit statement that no write, worker dispatch or deployment occurred;
- verdict (`APPROVED`, `REVISE` or `REJECTED`) and concise findings;
- timestamp and a SHA-256 digest of the exact report bytes.

The system stores the report bytes or a durable reference plus its digest. The Owner must be able to inspect the underlying report and supporting GitHub/CI evidence before approving. The executor cannot convert a reviewer verdict into approval.

Agent names, run IDs and report hashes do not prove cryptographic reviewer identity. Because the reviewer and executor may run under the same DELL Windows principal, the report is not tamper-proof against a sufficiently privileged local executor. This limitation is accepted in the simplified model because the reviewer has no authority: the Owner independently reviews the evidence and supplies the email OTP. Do not describe the reviewer as cryptographically independent or claim non-repudiation.

If a workflow later requires a cryptographically independent reviewer, treat that as a new security requirement and obtain separate approval before adding keys or infrastructure. It is not part of this design.

## 5. Owner decision receipt — integrity digest, not digital signature

Create one append-only decision receipt in the dedicated approval ledger. It contains:

- protocol/schema version and unique receipt/challenge ID;
- Owner internal user ID and DB-derived email fingerprint;
- `auth_method=email_otp_step_up`, OTP verification timestamp and session fingerprint hash;
- decision and purpose (`DESIGN_ONLY`);
- review ID, project ref, environment and exact source SHA;
- manifest SHA-256 and reviewed-document digest set;
- reviewer report digest, reviewer run reference and reviewer verdict;
- one-time nonce hash, DB-issued timestamp and expiry;
- verifier/application version and receipt payload SHA-256.

Canonicalize the receipt payload using a specified stable serialization (RFC 8785 JCS or an equivalently tested deterministic format), then calculate SHA-256 over the exact stored bytes. Store both the exact payload and digest. This is an **integrity-checkable Owner-authenticated decision receipt**, not a digital signature and not a personal private-key signature by the Owner. Do not claim cryptographic non-repudiation.

No separate approval-issuer private key is required. Do not reuse `SESSION_SECRET` as a signing key. The database ledger must be append-only for the approval writer: no UPDATE/DELETE permission, unique receipt ID and nonce constraints, and a narrowly scoped transaction for challenge consumption plus receipt insertion. Generic `ai_audit_logs` is best-effort and is not the authoritative ledger.

The integrity digest detects accidental or partial payload alteration when verified against the stored bytes. It does not protect against a database superuser rewriting both payload and digest; that limitation must remain explicit.

## 6. Required negative and positive tests before implementation

Run first against synthetic fixtures and disposable PostgreSQL 17 only:

1. Any session method without the matching OTP → denied; zero decision receipts.
2. OTP without the matching authenticated session → denied.
3. Non-Owner, inactive, non-internal, demoted or changed-email account → denied.
4. Wrong, expired, replayed, already-consumed or over-attempt OTP → denied.
5. OTP bound to a different source SHA, manifest, report digest, project, environment, decision or review ID → denied.
6. Parallel OTP consume from two processes → exactly one success and one receipt.
7. Email transport failure (`ok=false`) → challenge invalidated; no receipt.
8. Database unavailable, transaction failure or uncertain commit → no optimistic approval; read back by receipt ID before retry.
9. Altering one byte of the stored receipt payload → digest verification fails.
10. A reviewer report saying APPROVED without Owner OTP → no authority and no receipt.
11. `APPROVED_DESIGN_ONLY` → never grants implementation, merge, deployment, worker dispatch or database mutation.
12. A later implementation request must have a separate purpose, new nonce, new source/manifest digest and separate explicit Owner approval.

## 7. Current status and gates

**Design accepted by the user in chat:** simplified model — existing DELL, existing Owner, OpenClaw reviewer evidence, GPT02 executor, Owner email OTP and one append-only hash-verifiable decision receipt.

**Not implemented:** no OTP sent, no new secret provisioned, no route or table created, no key created, no service account created, no source wiring, no database grant/RLS change, no worker dispatch, no merge and no deployment.

**Evidence gates before implementation:** verify the actual CST-DEV Owner mapping and registered email; verify email delivery/audit behavior without exposing OTP; review the dedicated OTP pepper storage; test the append-only transaction and receipt digest on disposable PostgreSQL; confirm the review evidence is shown in full to the Owner.

**Gate:** `SIMPLE_OWNER_EMAIL_OTP_DESIGN_ACCEPTED` / `REVIEWER_EVIDENCE_ADVISORY_ONLY` / `NO_REVIEWER_SIGNER_REQUIRED` / `NO_APPROVAL_SIGNER_REQUIRED` / `OWNER_AUTHENTICATED_RECEIPT_NOT_IMPLEMENTED` / `IMPLEMENTATION_NO_GO` / `MERGE_NO_GO` / `DEPLOY_NO_GO` / `PROD_UNCHANGED`.
