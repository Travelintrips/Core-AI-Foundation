# CST-DEV Engineering Intelligence — Stage 2 Architecture and Security Review v1

**Issue:** #1947 | **Draft PR:** #1948 | **Date:** 2026-12-04  
**Scope:** DESIGN / REVIEW ONLY, CST-DEV exclusively  
**Baseline:** `develop` `6581745a9149ef5d6998b9f8ece11c697f5dba9c`  
**Stage-1 QA baseline:** branch head `2560c58a18ae09b4838208c3cd6b8502838a1292`; reproducible PostgreSQL 17/HTTP 23-case QA 3 fresh executions PASS; historic ad-hoc 18-case failure root cause UNKNOWN  
**Decision state:** `DESIGN_REVIEW_REQUESTED`, `SUPERADMIN_AUTHENTICATED_DECISION_NOT_RECORDED`, `IMPLEMENTATION_NO_GO`  
**No acceptance by this document.** This file is a design packet, NOT a DB migration, an application route, reviewer credential, Owner signature, workflow authorizer or approval record.

## 0. Non-negotiable working constraints

- CST-DEV only; existing source and routes are reused, not rebuilt.
- One human decision maker for this engineering upgrade: **existing authenticated CST-DEV Super Admin**, as explicitly designated in Issue #1947. This designation is NOT the same as an authenticated APPROVED decision. Never assume a GitHub assignee, email, browser session, OpenClaw agent, ChatGPT text or Issue comment alone represents the Super Admin principal.
- Distinct roles: ChatGPT = architect; AI Core GPT02 = engineering controller; authorized OpenClaw executor = implementation agent **only after** approval; independent technical reviewer must not be author/executor or reuse executor custody. A reviewer JSON message alone is not an independently signed attestation.
- Existing Owner email OTP/login suffices where already supported; no new TOTP, credential reset, cloud provider, Codex, orchestration framework or uncontrolled privilege elevation.
- Preserve GPT02-1782, Batch 001 B001-06 and B001-01 through B001-05 evidence, active lease/ACK boundaries, and PROD. No worker dispatch, merge, schema or role writes at design stage.
- Development deployment SHA may lag the GitHub `develop` SHA. A passing source CI is not proof the deployed target passed runtime E2E.

## 1. Evidence ledger — directly inspected source and read-only CST-DEV DB

The following is evidence for design decisions, not a claim that these defects are already fixed.

| Domain | Direct inspected evidence | Security/engineering implication |
|---|---|---|
| Human authority | Issue #1947 body designates existing Super Admin reviewer and states identity/review pending | Require a fresh, purpose-bound, authenticated decision separate from reviewer technical verdict |
| Legacy approvals | Supabase CST-DEV project `xssrfshdrtdfupgqwfdw`: `ai_platform.cst_onejob_owner_approvals`, `dev_gpt02_operator_review_intents`, `ai_coding_critical_approvals` are separate purpose-limited tables | Do not widen a generic runtime role or repurpose an unrelated approval row for this upgrade |
| Runtime role | Read-only `pg_roles`: `aicore_dev_runtime` LOGIN true, `BYPASSRLS` false, superuser false. Read-only table ACLs: no INSERT/UPDATE/DELETE on the three approval tables | New engineering-specific signer requires separate DBA/security authorization |
| New approval schema | No engineering-review nonce/intent tables were returned by the targeted read-only catalog search | Draft fixture names are *not* live CST-DEV tables |
| Owner JWT | `internalAuthService.ts` (base blob `b2c50d618069bc4f34572a2bf9a8c345f123baee`) issues session/magic-login/password-reset tokens using same `SESSION_SECRET`; its generic `verifySessionToken` checks signed JWT plus numeric subject only | New engineering Owner entry must verify strict purpose-neutral session shape, fresh role/status and binding; a generic signed JWT is not itself review permission |
| Read-only draft guard | `engineeringReviewOwnerDraftPreflight.ts` blob `fda33c509da41dae46f705d0947c8ce782ec0415` and `engineeringReviewOwnerSessionVerifierDraft.ts` blob `5302b79dcea38a23cdb28dde1f04bb0151b5849c` | These helpers are *unmounted* and never create approval, signing or dispatch authority |
| Source merge completion | `localCodingPullRequestGateService.ts` blob `593c61b2c1c079d3e45a1d6bef4e41730ceae57f`: `executeMerge` sets `ai_coding_tasks.status = COMPLETED` on verified PR merge | Existing task COMPLETED does not in itself prove target-specific E2E validation |
| Recovery completion | `localCodingRunRecoveryService.ts` blob `b44b08fc27b6cbc8bd2101916e5bd8981ecdedf4`: detached and stale recovery can set task `COMPLETED` using latest completed run or presence of commit SHA/PR URL | Stale recovery must not bypass a new target-E2E acceptance predicate |
| Multiworker completion | `localCodingMultiWorkerRecoveryService.ts` blob `c2fe0e4d94ad72a9037bfef297d93bc44f4b10f1`: completed child/workstream or detached completed run may update task `COMPLETED` | Parent/child completion and project acceptance must remain distinguishable |
| Knowledge route | `routes/knowledge.ts` blob `e94fc095804895670ec5049c2bb00491fbbcbe9d`: document insert sets `pending`, then marks `indexed` with `Math.random()` chunk count | This is *simulated indexing*; no verified chunk content/embedding provenance exists from this operation |
| Knowledge schema | CST-DEV catalog: `ai_knowledge_bases` columns include id/name/embedding_model/metadata; `ai_knowledge_documents` include content/source_url/status/chunk_count/metadata, but neither has explicit tenant_id or company_id in inspected columns | Tenant/company authorization and provenance must be designed explicitly, not inferred from generic metadata |
| Knowledge RLS/ACLs | CST-DEV catalog: both Knowledge tables have RLS enabled, FORCE RLS false, and **zero RLS policies**. `aicore_dev_runtime` lacks direct INSERT/UPDATE on both tables, and lacks SELECT on documents | Current routes are not proof the production actor can safely persist/retrieve knowledge; a purpose-specific role and policy design is needed |
| Knowledge rows | CST-DEV aggregate `GROUP BY status` on `ai_knowledge_documents` returned zero groups | No live document rows were observed; do **not** claim current corrupted documents |
| Stage-1 QA | `issue1947-http-pg17-23cases.mjs` blob `89a8440c27e20c620e130c7a816b31310e8b257a` and .sh final blob `1d90f8cc4b53b0828ad25f630e18e64f738eac97` | Three manual 23/23 PASS runs on disposable PostgreSQL; NOT a deployed system test or sign-off |

### 1.1 Direct evidence vs inference

`executeMerge` and recovery **can** set `COMPLETED` without the proposed project-level E2E receipt. This is a **design gap**, not proof that a real customer task was wrongly accepted. The Knowledge route's random `indexed` value is source-confirmed simulated indexing; no affected live document row has been observed. No attack on live production accounts was performed.

## 2. Proposed trust and decision boundaries

Five distinct identities/objects must remain separate:

1. **Human Super Admin principal**: existing CST-DEV login session. The trusted server must read back immutable principal ID, role, status and accountType from the authoritative account store *for each decision*. Browser-provided role/ownerId is data, not identity.
2. **Independent technical verifier**: pinned code review over exact source SHA + design packet SHA256 + test/negative-test evidence. Require independently controlled reviewer signing key or an equivalent *already trusted native verifier*, its key ID, issuer, scope, timestamp, expiry and revocation. An unsiged OpenClaw JSON review is useful but NOT an authorization credential.
3. **Approval decision**: a *purpose-specific* statement `CST_DEV_ENGINEERING_INTELLIGENCE_DESIGN_ISSUE1947` and a separately scoped `IMPLEMENTATION_AUTHORIZATION`, never a generic `APPROVED` string or unrelated OneJob/GPT02 receipt. Bind exact source, design digest, reviewer evidence digest, issue ID, project, decision timestamp, Owner session principal, and nonce.
4. **Signer/custodian**: a separate, least-privileged database identity. Do not give `aicore_dev_runtime` broad table grants, `BYPASSRLS`, unrestricted `SECURITY DEFINER` methods or access to custody secrets. A PostgreSQL function that receives only ownerId/session_sha from a caller CANNOT verify human authentication without a trusted, provenance-checked backend boundary.
5. **Executor/controller**: GPT02 routes approved work to OpenClaw; neither can attest its own technical review, impersonate Super Admin or write design/implementation approval. Owner intent is neither a worker claim nor a command ACK.

### 2.1 First-decision bootstrap (mandatory resolution before code activation)

No deployed, appropriately scoped *engineering-specific* Owner decision endpoint has been verified. Existing OneJob and GPT02 owner channels are explicitly purpose-restricted; **do not use them to bootstrap this approval**. The initial authorization path must be identified and reviewed independently before implementation.

Required sequence for a future *separately authorized* design approval:

- Super Admin authenticates using the existing supported CST-DEV session/OTP mechanism and opens a purpose-specific review packet page. No password reset or TOTP addition.
- Server verifies strict JWT algorithm and payload purpose (rejects `magic_login`/`password_reset`), bounded freshness, cookie transport, Origin/Host/CSRF, and fresh actual Super Admin account attributes. Reject stale/demoted or disabled principals.
- Independent review receipt is verified against a **separate trusted reviewer public key**, exact Git SHA, design digest, reviewer/executor distinct principals, signed purpose, expiry and revocation. Never trust a GitHub comment or user-submitted JSON by itself.
- Server displays exact review packet digest, changed-file scope, affected systems, risk/rollback. Human explicitly selects `APPROVED` / `REVISE` / `REJECTED`; a generic chat "lanjut" is *not* that action.
- A dedicated nonce bound to (Owner session fingerprint, review revision, source commit, design digest, reviewer receipt, project, issue, decision purpose) is atomically consumed by a **purpose-restricted** signer. Signed decision receipt is written append-only, then independently read back.
- Any missing identity/CSRF/signature/role/TTL/revocation/DB commit proof => `NO_GO`. On uncertain commit, perform read-only lookup by immutable receipt ID; never retry blindly. Reusing the same nonce must not result in a second decision.
- A design APPROVED only authorizes its *stated review scope*. It is **not** automatic code-merge, DEV deploy or PROD permission.

The draft `DRAFT_INTENT_ONLY` helper and HTTP 202 are **not approval**, even when the synthetic tests pass.

### 2.2 Role and RLS plan (conceptual only, no live DDL)

Propose purpose-specific DEV-only tables for nonce/decision receipt/evidence, separate narrow signer role and audit-reader role. No table DDL is attached to this design. DBA review must verify:

- Relevant tenant/company/Owner scope and underlying role mapping before choosing new keys or RLS expressions. Do not use hardcoded Owner ID 1001 from the disposable fixtures.
- Both nonce and decision tables `ENABLE` and `FORCE ROW LEVEL SECURITY`. Revoke PUBLIC schema/function EXECUTE and broad access; no `USING(true)`, wildcard owner, or direct anonymous writes.
- Signing function has pinned `search_path = pg_catalog, dedicated_schema`, no dynamic SQL, minimal privileges, one DB transaction with row-level lock/unique purpose nonce/immutable audit. An *independent* role cannot replay/alter/delete a decision; emergency revoke path needs its own custodian and logged reason.
- Reviewer-signing key, Owner credential, DB role password and executor runtime never share custody. Test secret rotation and revocation separately.
- Audit row binds source SHA, reviewer evidence SHA, design SHA, Owner principal ID and decision scope/nonce, plus verifiable timestamp, signer/key ID and decision result. Do not store raw JWT/OTP/cookie/CSRF or password.

## 3. Engineering workflow and completion truth

### 3.1 Pre-code gate (additive to existing orchestrator)

Before a code-changing job may be claimed:

- Pin repository identity, base branch/head SHA, issue and task class, explicit user goal, expected acceptance tests, allowed files and dependency map.
- Produce an RCA/architecture proposal: affected callers, downstream DB/API/renderer, migration and rollback impact, file conflict reservations, protected GPT02/B001 dependency checks, and measurable failure/success behavior.
- Technical verifier independent of executor checks exact digest. A valid human Super Admin decision is required for changes falling under designated security/critical action class. Other classes follow the established authorization matrix, not blanket approvals.
- If a required proof is missing, the task remains `BLOCKED` or waiting for scoped approval. Never mark it `COMPLETED` to make metrics look clean.

### 3.2 Completion is layered, not one overloaded status

Retain existing legacy task/run/workstream statuses for compatibility until an authorized migration. Propose a **separate** project acceptance record/derived predicate, not rewriting all existing statuses:

| Evidence layer | Meaning | Must NOT imply |
|---|---|---|
| `WORKER_COMPLETED` | Worker executed the allowed workstream | Project acceptance |
| `PR_CREATED` / `PR_VERIFIED` | Reviewable source & pinned CI evidence | Merge or deployment |
| `MERGED_VERIFIED` | Remote merge commit/branch SHA independently read back | Target E2E pass |
| `TARGET_E2E_VERIFIED` | Actual intended DEV target at verified deployed commit passed task-specific tests; signed or independently verifiable test receipt | PROD authorization |
| `PROJECT_ACCEPTED` | For deployable code tasks, all preceding applicable proofs bound to same source/revision, terminal writer accepted atomically | Global "all tasks" completion |

**Task class matters:** ANALYSIS_ONLY may finish with pinned analysis and accepted review, without a fake deployment; CODE_CHANGE_DEV needs merge and target-E2E if the goal is a running feature; MULTIWORKER_CHILD completion alone does not complete the parent; RECOVERY/INCIDENT needs live-state comparison and safety proof; SECURITY/DB migration requires explicit approved scope and rollback; PROTECTED_JOB remains off-limits until separate authorized gate. Unknown class => fail closed.

### 3.3 Known risky terminal writers requiring inventory & guards

These exact baseline call sites need explicit scope-by-scope review and negative tests **before implementation**:
- `localCodingPullRequestGateService.ts`: `executeMerge` sets `ai_coding_tasks.status=COMPLETED` after PR merge. Must preserve merge provenance while not claiming target-E2E acceptance.
- `localCodingRunRecoveryService.ts`: `reconcileDetachedCompletedMultiWorkerTasks` sets COMPLETED from completed run evidence; `reconcileOrphanedParentTaskLifecycle` may infer COMPLETED when commit SHA/PR URL is present. Require project acceptance check for parent deployable tasks; never overwrite or waive protected-job evidence.
- `localCodingMultiWorkerRecoveryService.ts`: `reconcileReadyReviewMultiWorkerChildren` turns workstream result/old completed run into child COMPLETED. Keep child-completed and target E2E distinct.
- Inventory all additional terminal ORM, SQL, trigger, background timer and web/API paths before selecting precise guard placement. **No claim that these are the only terminal writers**.

Proposed compatibility approach: maintain existing status fields, add a read-only acceptance view/predicate initially and only later a dedicated approval-reviewed materialized receipt; keep dashboards showing "worker complete", "merged", "E2E verified" distinctly. Shadow-check old vs new semantics, with no auto-rewriting of historical tasks. Recovery should fall back to BLOCKED when acceptance evidence missing. Protected B001/GPT02 rows must be excluded by specific immutable job scope, not name substring alone.

### 3.4 Required negative tests

- Worker completed but PR not merged => no project acceptance.
- PR merged but DEV running older commit => no target E2E.
- PR merged and CI PASS but target scenario fails => BLOCKED, no project acceptance.
- SHA, base/revision, task ID, tenant, feature flag or test evidence mismatch => NO_GO.
- Multiworker child completed while sibling pending/failed => parent not accepted.
- Stale recovery has completed run or PR URL but no target test receipt => no project acceptance.
- Deployment reverted after E2E => previous acceptance not valid for new deployed revision.
- Ambiguous receipt, stale lease, expired signer, approval revoked, or uncertain DB commit => no re-dispatch and no false PASS.
- ANALYSIS_ONLY with independently accepted report but no PR should not be falsely marked failed for missing deployment.

## 4. Knowledge Base: persistent truth and provenance, not simulated indexing

### 4.1 Current state

The baseline `routes/knowledge.ts` POST document route creates `pending` then immediately uses a simulated/random `chunkCount` and sets `indexed`. It has no demonstrated content hashing, durable chunk rows, actual embedding/retrieval, signed source provenance or reindex version in this path.

The current CST-DEV tables are present; the targeted read-only query found no existing document rows. Neither table has explicit tenant/company identifier in its current column set; both RLS enabled with **zero policies**, and the application runtime's direct insert/update privileges are absent. These constraints need a separate schema/ACL impact plan, not unreviewed write grants.

### 4.2 Proposed source-to-answer chain (future authorized implementation)

`INGEST_PENDING → SOURCE_VALIDATED → CHUNKED_DURABLE → EMBEDDING_READY (only when local provider configured) → INDEX_VERIFIED → RETRIEVAL_VERIFIED`, or `FAILED/BLOCKED`. Status labels are **proposed concepts, not live DB enum values**.

- Normalize approved input types; allowlist trusted source domains and local user-scoped uploads. Reject unreachable/untrusted URLs, private-network SSRF targets and malformed file encodings.
- Bind document to tenant/company, knowledge base ACL, source URI or immutable uploaded-file hash, source revision/ETag, content SHA256, ingestion timestamp, pipeline version and chunking parameters.
- Deterministically create and persist *real* chunk text/offsets/digests; report exact number of stored, nonempty chunks. Never use random count or "indexed" without an auditable index artifact.
- Only generate embeddings using **already configured, approved local provider**; if no provider/worker available, mark `BLOCKED` instead of inventing vectors or enabling cloud inference.
- On version/reindex, create separate document revision; do not silently replace successful old index or leak one tenant's chunk into another tenant search.
- Retrieval checks the same authenticated tenant/company scope on each query, returns source/document/revision/chunk identifiers, result digest and confidence/provenance; deny missing/revoked/stale evidence. Answers must distinguish supported retrieved evidence from inference.
- Design separate least-privileged RLS policies, staging/search roles and migration/rollback before any database writes.

### 4.3 Knowledge acceptance tests

- Empty/missing content => not INDEX_VERIFIED.
- Simulated/random chunkCount without stored real chunk rows => fail.
- Cross-tenant access, cross-KB document deletion and unauthorized search => denied.
- Reindex source changes => new version, old query pinned accordingly.
- Local embedding worker absent => BLOCKED with truthful reason, not INDEXED.
- Retrieval evidence mismatches current source revision => stale/unverified; no fabricated citation.
- Indexing replay/retry => idempotent, no duplicate visible fragments.

## 5. Rollout gates and rollback

| Phase | Required proof before the next phase | Status now |
|---|---|---|
| **Stage 1** disposable HTTP/PG17 23-case reproduction | Three fresh 23/23 PASS, hash pins, OpenClaw source review | **PASS for bounded QA only** |
| **Stage 2A** full architecture, dependency, terminal-writer and KB threat model | This review packet + complete writer inventory + independent source review | **IN REVIEW** |
| **Stage 2B** authenticated Super Admin design decision and secure signer/bootstrap design | Independent reviewer attestation channel, actual trusted Owner session and scope-specific signed decision | **BLOCKED / NOT_RECORDED** |
| Stage 3 authorized additive implementation in CST-DEV | Formal implementation authorization, migration/ACL checks, rollback plan, QA negative tests | NO_GO |
| Stage 4 real task-class E2E at deployed DEV revision | Worker/PR/merge/target-specific E2E evidence all independently verified | NOT_TESTED |
| Stage 5 DEV release approval / operational verification | Authorized DEV merge/deploy, SHA readback, canary and rollback gates | NOT_AUTHORIZED |

Rollback defaults: feature OFF; no automatic source merge; no broad DB permissions; keep old source and task rows immutable; if provenance/verification fails, display BLOCKED or PARTIAL with reason rather than returning COMPLETED. Separate owner authorization required before any schema or deployed route change; PROD requires a different future release decision.

## 6. Review request and decision envelope (no decision included)

Independent technical reviewer must supply a source-grounded verdict `APPROVED/REVISE/REJECTED` on **this entire Stage-2 design**, including the terminal writer, KB, privilege and Owner bootstrap sections, not merely a review of one helper or isolated QA. It must identify:

- Reviewer principal and independent verified signer (or clearly identify signature as NOT_VERIFIED), reviewer/executor separation and custody.
- Exact review packet SHA256, baseline commit SHA, affected file list, Issue #1947 scope, project CST-DEV, test/review evidence digests and timestamp.
- Concrete MAJOR/BLOCKER findings with exact source function, counterexample and expected negative test.
- Approved design boundaries and mandatory changes before Stage 3, including explicit resolution of first-approval bootstrap and target E2E taxonomy.
- Super Admin must **separately** review the resulting technical packet in an authenticated CST-DEV session; a reviewer-recommendation APPROVED is NOT a human decision.

**Acceptance rule:** absent authenticated Super Admin design decision and independent reviewer provenance ⇒ `STAGE2_OVERALL=REVISE/NO_GO`, even if the architecture draft passes source review.

**No migration, code implementation, new provider, live auth edit, database GRANT, merge, deploy, worker dispatch or PROD changes authorized by this document.**
