# CST-DEV Issue #1947 — Owner decision and independent reviewer attestation protocol

**Date:** 2026-12-05  
**Scope:** CST-DEV only — Supabase project `xssrfshdrtdfupgqwfdw`  
**Status:** PROPOSED / DESIGN ONLY / NOT IMPLEMENTED / NO_GO  
**Source baseline:** `6581745a9149ef5d6998b9f8ece11c697f5dba9c`  
**Current draft PR head when prepared:** `6a707cec9cff47f42e4edc4dcf5c4150b8579bf3`

This document specifies the next trust-boundary design. It does not create an approval route, OTP, signing key, signer account, DB table, database grant, reviewer attestation, Owner receipt, implementation permit, merge or deployment. It does not change any existing login behavior. No PROD resource is accessed.

## 1. Findings from the existing authentication source

The current application session is not sufficient by itself to prove the method of Owner authentication.

Inspected source at the pinned baseline:

- `artifacts/api-server/src/routes/internal-auth.ts`, blob `1b492bde3f064a5b2de144db72a842c67bc8739c`:
  - `POST /internal/auth/login` accepts email + password and issues the normal session.
  - `POST /internal/auth/request-magic-link` sends an email magic link.
  - `GET /internal/auth/magic-login` validates the `magic_login` token and issues the same normal session.
  - DEV-only `POST /internal/auth/device-login` accepts a trusted mTLS-proxy identity and issues the same normal session.
  - local-only `POST /internal/auth/dev-login` also issues the same normal session when its local flag is enabled.
- `artifacts/api-server/src/services/internalAuthService.ts`, blob `b2c50d618069bc4f34572a2bf9a8c345f123baee`:
  - `issueSessionToken(userId)` creates an HS256 `internal_session` with `sub`, `iat` and `exp` using the existing `SESSION_SECRET`.
  - the general verifier returns the numeric `sub`; the database remains the source of role/status.
  - the email magic-login token is purpose-tagged and expires after 10 minutes, but the inspected verifier does not use a durable single-use nonce ledger.
- `artifacts/api-server/src/middleware/internalAuth.ts`, blob `92d5c9c8767ad786f5d30feaeda5b782fa7e793a`: privileged access re-reads the internal user and checks current status, account type and role.

**Important consequence:** password login, email magic-link login, device login and local DEV login can produce the same `internal_session` claim shape. The current draft verifier's 20-minute `iat` age limit and fresh database role lookup do not identify which login method created the session. In particular, an mTLS device session cannot be distinguished from an interactive email login by that cookie alone.

The inspected `internal-auth.ts` flow uses email magic-link and password login; it does not establish a Google OIDC login route for this approval. The earlier target architecture's Google OIDC wording must therefore not be treated as verified implementation evidence. If a separate approved Google OIDC integration is later identified, its exact route, issuer, audience, subject mapping, nonce and `auth_time` validation must be inspected before relying on it.

## 2. Owner identity and step-up decision

### 2.1 Reuse the existing Owner account and login

- Use the existing internal Owner/Super Admin-mapped account. Do not create a new Owner account.
- Reuse the existing `internal_session` cookie to locate the authenticated internal user, then re-read the current user row on every approval request.
- Pin the expected Owner internal user ID and CST-DEV project server-side. Never accept Owner ID, role, email, environment, source SHA, manifest digest, reviewer verdict or project ID from the browser body.
- Verify the exact existing Owner/Super Admin role mapping against the live CST-DEV identity source before implementation. The current draft hardcodes `role === "owner"`; do not silently treat `admin`, `manager` or a GitHub account as the Super Admin.
- Require current account `status=active`, `accountType=internal`, correct Owner mapping, and any existing account lock/password-change restrictions. If any lookup is unavailable or ambiguous, fail closed.
- Keep the existing email login/magic-link mechanism. No password reset, new identity provider, TOTP or new Owner account is part of this design.

### 2.2 One-time email OTP for the decision itself

Because the normal session cookie does not identify its authentication method, an explicit email step-up is required for the Owner decision. This is an approval challenge, not a replacement login flow. Reuse the existing email transport; do not introduce a new provider.

Proposed flow:

1. The authenticated Owner opens a server-rendered review summary showing the exact source SHA, packet SHA-256, environment, project, reviewer recommendation and decision scope.
2. The Owner selects one explicit decision: `APPROVED_DESIGN_ONLY`, `REVISE` or `REJECTED`. This decision does not authorize implementation.
3. A server-side POST verifies the existing session, CSRF token, exact HTTPS Origin, current Owner mapping, DEV project, current pinned source/manifest digest, reviewer attestation and protected-work conflict state.
4. The server derives the Owner email from the freshly read internal-user row. The browser cannot supply or change the destination email.
5. The server sends an 8-digit one-time email code using the existing email transport. Proposed policy: 5-minute expiry, at most 5 verification attempts, per-Owner/IP rate limits, one active challenge per Owner + review revision, and invalidation when the source SHA, manifest digest, decision or account email changes.
6. The code is generated with a cryptographically secure random generator. Store only an HMAC-SHA-256 of the code and challenge context, using a server-held pepper; never store or log the plaintext code. Never include the OTP, bearer token, session cookie or signed receipt secret in application logs.

The existing `emailService.ts` source (blob `3a0b1074c6ceb77618612a0f265c4839062658c4`) exposes `sendEmail` as `Promise<{ok:boolean; error?:string}>`. Its audit metadata contains recipient, subject and message ID, not the HTML/text body. The OTP flow must check `ok`; if email send fails, invalidate the pending challenge and return fail-closed. Never put the OTP in the subject, action, resource ID, audit details or error text.

The existing `aiAuditService.ts` (blob `e8e063354973f200cf55f3b3a2d61749592f5fda`) treats audit writes as best-effort and catches database insert failures. Therefore `ai_audit_logs` is not the authoritative challenge or decision ledger. The dedicated challenge/decision transaction described in Section 5 must be the source of truth. A successful SMTP `sendMail` result proves acceptance by the configured transport, not delivery into the Owner's mailbox; actual delivery and audit behavior remain a separate evidence gate.

7. The Owner submits the code through the same authenticated browser session and confirms the exact displayed decision. Re-read the Owner row and reviewer evidence at consume time; require the challenge's bound decision and digest to match exactly.
8. A single database transaction locks the pending challenge, checks DB-time expiry and attempt state, consumes it exactly once, and appends the immutable decision receipt. Concurrent attempts must yield one success only. If the transaction result is uncertain, perform a readback by the unique challenge/receipt ID; never blindly retry.
9. A successful decision is recorded as `APPROVED_DESIGN_ONLY`, `REVISE` or `REJECTED`. The result is never `IMPLEMENTATION_AUTHORIZED`, `MERGE_GO` or `DEPLOY_GO`.

A valid `internal_session` without the matching email OTP must never create an Owner decision. This specifically prevents device-login or local DEV sessions from being sufficient on their own. The OTP is tied to the authenticated internal user and current email from the database, not to an email address supplied by the browser.

**Why the login-method claim is not required for this design:** the system deliberately does not trust any `internal_session` method as the approval factor. Password, magic-link, mTLS device and local DEV sessions are all treated only as a session locator. Every method must pass the same fresh, separately delivered email OTP before a decision can be recorded. The OTP is bound to the exact session-cookie fingerprint, Owner ID, current DB-derived email, review revision, manifest/source digests, project, environment and selected decision. A device/local session without mailbox access therefore cannot approve; a mailbox OTP without the matching authenticated Owner session also cannot approve. This is the selected control, not an assumption that the session method is distinguishable.

Do not add an `auth_method` JWT claim merely to label the session unless a separate policy explicitly requires that only an interactive email-login session may initiate the challenge. Such a requirement would need a compatible change to the existing session issuer and a migration plan; it is not necessary for the email-OTP step-up contract above and is not authorized here.


### 2.3 Correct terminology for the Owner receipt

The proposed email OTP proves fresh control of the Owner account's registered email channel, while the existing session and fresh internal-user lookup bind that action to the internal Owner identity. A separate approval-issuer key then signs the server's immutable decision receipt.

That is a **server-signed, Owner-authenticated decision receipt**. It is not a personal digital signature made by a private key held by the Owner. Do not label it “Owner private-key signature” or claim non-repudiation from an Owner-held key unless such a key is separately provisioned and verified. A user-held signing key/passkey is not introduced by this design.

## 3. Independent reviewer attestation

The OpenClaw agent name `cst-engineering-reviewer`, its workspace name, a JSON response, a run ID, or a claim that it used a read-only tool is not a cryptographic identity.

The current draft trust boundary only accepts:
- `reviewerAgent` and `executorAgent` string fields;
- a server-provided `verifyIndependentTechnicalReview` callback;
- an `evidenceDigest` SHA-256-shaped string.

No actual reviewer signature, key ID, pinned public key, key revocation check or signer custody implementation exists in the draft. The string comparison `reviewerAgent !== executorAgent` proves logical naming separation only.

### 3.1 Reviewer attestation payload

The independent reviewer must sign a deterministic, domain-separated payload containing at least:

- protocol and schema version;
- issuer = exact reviewer identity and key ID;
- audience = CST-DEV Engineering Intelligence verifier;
- project ref and environment = `xssrfshdrtdfupgqwfdw` / `development`;
- issue/review ID and purpose;
- exact source commit SHA and packet/manifest SHA-256;
- exact design document digests and evidence bundle digest;
- recommendation = `APPROVED`, `REVISE` or `REJECTED`;
- reviewer agent ID, executor agent ID and explicit distinct-principal assertion;
- reviewer run ID, review timestamp, expiry and one-time attestation nonce.

Canonicalize the payload with a specified deterministic JSON scheme (RFC 8785 JCS or a reviewed equivalent), reject duplicate/unknown fields, and prefix the signature input with a protocol-specific domain string. Hash and sign the exact canonical bytes; never sign a display label or an unhashed mutable branch name alone.

### 3.2 Reviewer key custody and verification

- The reviewer signing key must be distinct from the Owner approval-issuer key, executor credentials, database credentials, B001-06 keys and every application runtime secret.
- Candidate algorithm: ECDSA P-256 with SHA-256 and a canonical 64-byte IEEE-P1363 low-S signature, subject to independent crypto review and cross-platform test vectors. A different algorithm may be selected only through a versioned protocol change.
- The private key must be non-exportable where the OS/hardware supports it and usable only through a separately isolated reviewer signer process/principal. The executor must not be able to read the private key or invoke an unrestricted signing oracle.
- The public key is pinned by `kid` and SPKI SHA-256 fingerprint in a trusted registry. The Owner must verify the fingerprint through a separate trusted channel before the key is accepted. A public key delivered by the same unsigned reviewer response is not trusted.
- Key status, activation time, expiry and revocation must be checked at verification time. Rotation requires an explicit overlap window and signed revocation record. Old keys cannot approve new decisions after revocation.
- Do not reuse any B001-06 key, collector key, custody key or signer identity. A matching algorithm does not mean a matching key.
- Existing OpenClaw configuration contains distinct logical agents, including `gpt02-dev`, `cst-engineering-reviewer` and `dell-verifier`; this alone does not establish signing-key independence or OS-level custody.
- No independent reviewer key or signer process has been verified in this work. If no already-authorized isolated reviewer principal/key exists, stop at `REVIEWER_PROVENANCE_BLOCKED`. Do not create a new Owner account or provision a new service identity without a separate explicit approval.

## 4. Owner decision receipt and signing boundary

The Owner decision receipt is a separate signed artifact from the reviewer attestation. It must bind to the exact reviewer attestation digest and exact packet revision.

Required canonical payload fields:

- protocol version, issuer, audience, `kid`, signature algorithm;
- Owner internal user ID and immutable subject;
- `auth_method=email_otp_step_up`, OTP verification time and current session fingerprint hash (never the raw session cookie);
- decision and decision purpose (`DESIGN_ONLY`);
- issue/review ID, request ID, project ref, environment and exact source SHA;
- manifest SHA-256 and reviewed document digest set;
- reviewer attestation SHA-256 and reviewer key ID;
- one-time nonce, issued-at, expiry and receipt ID.

The approval-issuer signing key must be separate from the reviewer key and inaccessible to task API, worker, reader, OpenClaw executor, browser bundle and database role. Use an isolated signer process/broker with a narrow operation contract; it may sign only a validated, exact pending Owner decision. If the required key custody or process isolation is unavailable, do not substitute an application `SESSION_SECRET`, service-role key, JWT, database marker or GitHub comment.

The verifier must check the Owner step-up evidence, reviewer signature, both key IDs and revocation states, all bound digests, project/environment, scope, expiry and nonce before accepting the receipt. A cryptographic signature over an untrusted or mismatched payload is still rejected.

## 5. Persistence and transaction contract

Proposed records (logical names only; no tables are created by this document):

- `engineering_review_challenges`: challenge ID, review ID, Owner ID, OTP HMAC, nonce hash, session fingerprint hash, email fingerprint hash, exact context digest, DB expiry, attempt counter, status and timestamps.
- `engineering_review_decisions`: immutable decision payload bytes, payload SHA-256, signature, signer key ID, reviewer attestation digest, verifier version, decision, Owner ID, source SHA, manifest digest, nonce hash and recorded timestamp.
- `engineering_review_signer_keys`: public key, key ID, SPKI fingerprint, principal, purpose, activation/expiry/revocation metadata and trust status.

Required constraints:
- unique challenge nonce hash and unique decision receipt ID;
- one pending challenge per Owner/review revision;
- one consumed nonce can produce at most one immutable decision row;
- decision rows are append-only; no UPDATE/DELETE to rewrite a prior decision;
- DB time controls expiry; application/browser time is not trusted for nonce validity;
- OTP attempt increments and lockout are atomic;
- no generic runtime, worker or executor role may write decision or signer-key rows;
- a narrow approval writer may perform only the exact issue/consume/append transaction;
- RLS and table grants must be tested on disposable PostgreSQL 17 fixtures before any live CST-DEV DDL or grant;
- uncertain commit requires readback by receipt ID and payload digest; never repeat the decision mutation blindly.

## 6. Mandatory adversarial tests before any future implementation approval

### Owner identity and OTP
1. Normal session with no OTP → denied; zero decision rows.
2. Device-login session with no OTP → denied; zero decision rows.
3. Local DEV-login session → denied; zero decision rows.
4. Password-login session without OTP → denied; zero decision rows.
5. Correct Owner session + correct email OTP + exact decision/digest → exactly one `APPROVED_DESIGN_ONLY` receipt.
6. Wrong user, non-Owner role, inactive account, non-internal account, changed email, stale session or account lock → denied.
7. OTP wrong, expired, replayed, already consumed or over attempt limit → denied.
8. OTP bound to a different source SHA, manifest digest, environment, project, decision or review ID → denied.
9. Parallel consume from two processes/replicas → exactly one success and one immutable receipt.
10. Email delivery failure, DB unavailable, signer unavailable or uncertain commit → no optimistic approval; fail closed and read back before retry.

### Reviewer signature and key custody
11. Valid signature from pinned reviewer key over exact canonical payload → accepted.
12. Tampered payload, changed manifest/source/evidence digest, wrong domain, wrong environment or wrong audience → rejected.
13. Unknown, expired or revoked `kid`; wrong public-key fingerprint; non-canonical signature; malformed signature → rejected.
14. Reviewer ID equals executor ID, wrong reviewer identity, missing run ID, missing evidence digest or expired attestation → rejected.
15. Reviewer key equals Owner issuer key or is accessible to executor/runtime → deployment/implementation gate remains blocked.
16. Replaying a valid reviewer attestation against another review ID, source SHA, environment or decision → rejected.

### Receipt integrity and separation
17. Owner decision receipt must verify against the pinned approval-issuer public key and exact reviewer attestation digest.
18. Modifying one payload byte or the stored signature must fail verification.
19. `APPROVED_DESIGN_ONLY` must not produce implementation, merge, deploy, worker dispatch, database mutation or protected-job authority.
20. A separate future implementation approval must use a distinct purpose, new nonce, new manifest/source digest and separate decision record.

All positive and negative tests first run against synthetic fixtures and disposable PostgreSQL 17. No real Owner OTP, private key, database approval row, worker, B001/GPT02 record or PROD resource is used during fixture QA.

## 7. Current blockers and decision

**Design corrections in this addendum:**
- Existing `internal_session` alone is insufficient to distinguish interactive email login from device/local login.
- Existing email magic-link token is not proven single-use by a durable nonce ledger.
- The current draft's reviewer string/callback is not a cryptographic reviewer signature.
- The current atomic intent draft captures only `ACKNOWLEDGE_DRAFT_REVIEW_ONLY`; it is not a final `APPROVED / REVISE / REJECTED` decision and does not issue a signed receipt.
- The current draft's `expiresAtMs` originates from application time; a production store must calculate and check expiry using database time.
- The existing target architecture's Google OIDC wording is not established by the inspected `internal-auth.ts` login implementation. Do not claim it is deployed until its exact verifier and route are proven.

**Evidence/provenance gates still open:**
- Verify the actual CST-DEV Super Admin/Owner internal-user mapping and registered email using an authorized read-only identity lookup.
- Verify the existing email transport's delivery and audit behavior without printing OTP or bearer material.
- Establish an independent reviewer signing principal/key and verify its public-key fingerprint out of band.
- Establish a separate approval-issuer signing principal/key; prove it cannot be used by the worker, task API, executor or reviewer.
- Independently review the cryptographic canonicalization, signer process and PostgreSQL transaction design.

**No implementation authorization:** This protocol is proposed design only. No route, email OTP, key, signer process, database table, grant, RLS policy, application source wiring, container, worker, merge or deployment is created or changed. The current chat assent remains `DESIGN_ONLY`; it is not a cryptographic Owner receipt.

**Gate:** `OWNER_EMAIL_STEPUP_DESIGN_DEFINED` / `REVIEWER_SIGNATURE_NOT_VERIFIED` / `OWNER_DECISION_RECEIPT_NOT_ISSUED` / `SIGNER_KEY_CUSTODY_NOT_VERIFIED` / `IMPLEMENTATION_NO_GO` / `MERGE_NO_GO` / `DEPLOY_NO_GO` / `PROD_UNCHANGED`.
