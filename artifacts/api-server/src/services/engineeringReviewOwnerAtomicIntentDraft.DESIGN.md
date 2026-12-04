# CST-DEV Issue #1947 — Proposed atomic intent persistence contract (NOT A MIGRATION)

Status: review-only design, not an approval service. All examples are informational. No SQL in this file has been executed on CST-DEV or PROD. Do not copy commands into a live database without separate authenticated Owner, DBA and security review.

## Existing facts

- ai_platform.cst_onejob_owner_approvals is scoped by CHECK constraints to a specific OneJob model, company and request. It is NOT a general engineering approval ledger.
- ai_platform.dev_gpt02_operator_review_intents is scoped to GPT02 resume/grant review by action and worker ID constraints; do not reuse it.
- ai_platform.ai_coding_critical_approvals is a separate critical-action approval table; the runtime role aicore_dev_runtime has SELECT but no INSERT/UPDATE/DELETE. Do not widen its permissions for Issue #1947.
- Existing app runtime aicore_dev_runtime has NO INSERT/UPDATE/DELETE rights on the listed approval tables; keep this limitation.
- The existing unmounted in-memory draft challenge in PR #1948 cannot offer cross-replica uniqueness or restart durability. These features need a transactionally shared datastore, protected service authority, and an auditable Owner decision channel.

## Proposed minimum DEV-only storage model (for separate DBA/security approval)

Propose a new narrowly scoped module and tables in ai_platform, e.g.:

- engineering_review_draft_nonces_dev: UUID primary key, review_id, Owner internal user ID, nonce_sha256, session_sha256, binding_sha256, state PENDING/CONSUMED/INVALIDATED, issued_at and expires_at. Never store plaintext nonce, cookie, CSRF value or OAuth token.
- engineering_review_draft_intents_dev: immutable id, review_id, nonce_sha256, Owner user ID, captured_at, event kind DRAFT_INTENT_ONLY, source_commit_sha, design_sha256, technical_review_digest and a correlation hash. Must NOT contain APPROVED, execution authority, deployment permit or privileged access token.

The table names are illustrative and DO NOT exist yet. Do not use metadata JSON as an authorization shortcut. Review actual DB schema and tenant/Owner binding before choosing table or column types.

Constraints needed if a migration is separately authorized:

- SHA-256 fields: exactly 64 lowercase hexadecimal characters. Source SHA: exactly 40.
- A unique nonce SHA and one active PENDING nonce per (review_id, owner_id, revision); replace prior pending challenge with INVALIDATED in the same transaction.
- Unique captured intent for a review revision and consumed nonce, with a foreign key to its parent challenge.
- Expiration check uses the database server clock and locks one nonce row; do not trust client-provided expiry or a caller's mock nowMs in the live adapter.
- Enforce positive TTL bound (90 seconds for current draft), project CST-DEV and unambiguous Owner identity.
- Enable and force RLS. No broad USING(true), anonymous INSERT, service_role escalation or generic runtime write grants.
- A separately authorized, least-privilege signer needs only the specific transaction to issue/consume draft intent; do not use the postgres owner role in ordinary app request flow. Design how the signer verifies authenticated Owner evidence without accepting fake Owner IDs from client bodies.

## Transactional issue contract

Start a database transaction; serialize on (review_id, owner_id, revision). Validate fixed source/design digest, reviewer evidence and protected-work conflict on a trusted backend. Invalidate any previous PENDING challenge in this exact review scope. Insert a fresh 24-byte random nonce hash, session hash and context digest with DB expiry and status PENDING. Commit before returning plaintext nonce *once* over the authenticated browser channel. On uncertain commit, read back by the nonce digest; do not mint or retry blindly.

No Owner approval is inserted.

## Transactional consumption contract

A single transaction must:

1. Lock exactly one PENDING nonce by fixed review_id, Owner ID and nonce SHA. Reconfirm unexpired DB time, same signed session fingerprint and immutable context digest.
2. Conditionally mark it CONSUMED. For a mismatched located nonce, invalidate it and deny; for replay or expired nonce, deny without any audit success.
3. Append exactly one immutable DRAFT_INTENT_ONLY audit record keyed by the consumed nonce/revision. If the append fails, rollback the consume in the same transaction.
4. Commit and return only TEST_ONLY / DRAFT_INTENT_CAPTURED. Never return APPROVED, GO, permission to merge, dispatch, release, or change a coding task.

For a crash after COMMIT but before HTTP response, re-read the audit by the fixed digest and report its existing result; do not replay the mutation. Two replicas/containers must contend on the same database constraint; in-memory maps cannot meet this.

## Bootstrap constraint (STILL BLOCKED)

No valid Owner engineering approval endpoint is deployed. The present Draft PR is unmounted and intentionally non-authorizing. Recording a draft intent, even with a valid Owner session, would not constitute authenticated approval of the full Engineering Intelligence upgrade. The existing OneJob, GPT02 and general review-workspace paths remain purpose-limited. GitHub comments and a ChatGPT instruction are not signed approval. Never infer such authorization.

Before any real engineering decision route or DB DDL:
- Separately verify the actual CST-DEV Owner identity mapping, session/CSRF adapter, durable reviewer provenance and project-specific scope.
- Obtain an explicit authorized bootstrap policy and separate DBA/security review.
- Validate PostgreSQL row locks, uniqueness/replay under multiple independent app processes, rollback and readback on a disposable, isolated PostgreSQL instance.
- Verify no impact on GPT02-1782, B001-06, Batch B001-01..05 PASS evidence and PROD.

## Available bounded QA (NOT real Postgres acceptance)

- Existing in-memory challenge: 19 Vitest tests and 13 DELL native synthetic tests passed on prior source commit.
- New TypeScript atomic-store interface + fake transactional store test (16 test cases): GitHub CI still required on exact new head.
- DELL disposable SQLite temporary-file QA: 7 cases passed, including new OS process consume after an issue, later-process replay, competing connections, rollback on audit insert failure, superseded nonce, strict expiry and wrong session. SQLite proof is **not a PostgreSQL isolation / privilege / RLS guarantee** and does not connect to any Supabase database.

Status: OWNER_APPROVAL_NOT_RECORDED; DESIGN_TECH_REVIEW_REVISE; IMPLEMENTATION_NO_GO; NO_PROD.
