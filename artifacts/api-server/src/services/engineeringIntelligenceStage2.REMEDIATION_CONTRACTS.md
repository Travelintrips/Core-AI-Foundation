# Issue #1947 — Stage-2 mandatory remediation contracts for terminal writers and Knowledge Base

**2026-12-04 | Addendum to Stage-2 design review | CST-DEV only | STATUS: PROPOSED / NOT IMPLEMENTED / NO_GO**

The independent source review of `engineeringIntelligenceStage2.ARCHITECTURE_SECURITY_REVIEW.md` returned `REVISE` with a Knowledge indexing BLOCKER and multiworker-recovery MAJOR. This addendum specifies the required acceptance predicates and safe implementation scope. It does not fix existing routes, run SQL, approve a reviewer, create an Owner decision, or authorize any merge.

## 1. Existing source and database facts

- `routes/knowledge.ts` blob `e94fc095804895670ec5049c2bb00491fbbcbe9d`: the document insertion endpoint currently sets `status='pending'` then updates to `status='indexed'` with random `chunkCount`, with no evidence of durable chunks in that transaction.
- `localCodingRunRecoveryService.ts` blob `b44b08fc27b6cbc8bd2101916e5bd8981ecdedf4`:
  - `reconcileDetachedCompletedMultiWorkerTasks` can mark a disconnected MW child COMPLETED when the latest run is completed and no active binding/job is found.
  - `reconcileOrphanedParentTaskLifecycle` can infer `COMPLETED` if autonomous run completed, commit SHA present or PR URL present. A project-specific E2E proof is not checked by those clauses.
- `localCodingMultiWorkerRecoveryService.ts` blob `c2fe0e4d94ad72a9037bfef297d93bc44f4b10f1`: `reconcileReadyReviewMultiWorkerChildren` may mark child COMPLETED from a linked completed workstream or detached completed run, and `reconcileTerminalGraphStates` considers graph COMPLETED when all *present* workstreams are COMPLETED.
- CST-DEV catalog confirmed graph table has `plan_hash`, `version`, `plan_json`, `task_id` and status. Workstream table has `workstream_key`, `graph_id`, `child_task_id`, `child_run_id`, `lease_token`, `lease_expires_at`, `job_id`, `head_sha` and status. A count of existing workstreams alone cannot prove a missing planned dependency wasn't silently omitted.
- CST-DEV Knowledge tables have **no explicit tenant/company columns**, RLS on with **zero policies**; `aicore_dev_runtime` has no direct INSERT/UPDATE to those tables and cannot SELECT documents. The read-only document status aggregate returned no existing rows.
- These are **design gaps and known source behavior**, not a claim of observed live incorrect completion or leaked data.

## 2. Proposed complete-workstream dependency closure predicate

**This must be a distinct verified acceptance layer, not a blind rewrite of legacy task `COMPLETED`.**

Inputs (all trusted, source-pinned): original parent task ID, approved graph ID and immutable graph revision, `plan_hash`, extracted canonical required workstream keys from validated `plan_json`, complete persisted workstream set, child task mappings, lease/job state, PR/merge/deployment SHA and independent test receipt as required by task class.

Rules:

1. **Canonical plan set:** parse/validate approved immutable graph plan and its canonical hash using the existing approved format. Derive the required *multiset* of workstream keys and explicit dependency edges. Missing plan, unrecognized contract version, hash mismatch, duplicate keys or cycles ⇒ `INCOMPLETE_OR_INVALID_PLAN`, never acceptance.
2. **Exact graph coverage:** compare the persisted set to the full plan, not just `BOOL_AND(w.status = 'COMPLETED')` on existing rows. Require unique key/index identity, every planned workstream present exactly once, no unexpected active workstream and at least one planned workstream for nonempty code-change graphs. Use `COUNT(match)=COUNT(required)` plus explicit key/edge equality; equality alone without identity check is insufficient.
3. **Per-workstream proof:** for each required workstream, status COMPLETED, worker receipt/finished time, valid child task/run link when required by the approved plan, independently checked source/branch/head SHA, and absence of an active job/lease, unresolved conflict reservation or pending critical approval. A child `COMPLETED` is **only child-work evidence**.
4. **Dependency closure:** every predecessor is present, independently verified for its own evidence and completed before dependent acceptance; failed/cancelled/unknown sibling invalidates parent acceptance.
5. **Project acceptance scope:** a parent CODE_CHANGE_DEV task also requires verified remote merge SHA and correct deployed DEV SHA plus target-specific E2E evidence. ANALYSIS_ONLY with accepted report may be exempt from PR/deploy only when the class and acceptance policy are independently pinned and approved.
6. **Atomic finalization:** a future *separately authorized* terminal acceptance writer re-reads all dependencies inside a bounded transaction or equivalent snapshot/compare-and-swap, locks the parent and required graph/version, checks `plan_hash` and workstream set consistency, and persists a **separate acceptance receipt**. It does not overwrite historical task `COMPLETED` or fabricate E2E.
7. **Recovery behavior:** stale repair may mark a run technical FAILED, or move to `BLOCKED`/`RECOVERY_REQUIRED` where supported. It may not create the project acceptance receipt when predicate is missing. On unknown state, preserve raw evidence and return partial/blocker, never an optimistic acceptance.
8. **Protected scope:** GPT02-1782, Batch B001-06 and historical B001-01..05 must be excluded by immutable protected job IDs/scopes and not only by task_number prefix or magic names; no worker claim/dispatch/ACK test against protected live rows.

### Required negative tests for dependency closure (all future tests, not currently PASS)

| ID | Adversarial case | Expected |
|---|---|---|
| MW-01 | Graph lists keys A, B but only A exists and is COMPLETED | Parent not project accepted |
| MW-02 | Graph lists A, B; persisted A and duplicate A, missing B | Fail exact key set |
| MW-03 | All persisted workstreams completed, but `plan_hash` changed | Fail; must re-plan/re-review |
| MW-04 | One required workstream FAILED or CANCELLED | Parent not accepted |
| MW-05 | Workstream COMPLETED but child task/run or verified branch evidence missing | Child proof insufficient |
| MW-06 | All children completed but active lease, job, approval or file reservation remains | No project acceptance |
| MW-07 | Old completed run with PR URL but no verified merged/deployed SHA or target E2E | No project acceptance |
| MW-08 | Two recovery workers racing on same graph/parent | At most one acceptance receipt |
| MW-09 | Reviewer revokes plan or Owner authorization expires before commit | Abort/recheck, NO_GO |
| MW-10 | ANALYSIS_ONLY approved report with no PR | Accept analysis by explicit class without false deployment |
| MW-11 | Protected B001/GPT02 receives unrelated recovery attempt | No write/effect |
| MW-12 | Partial graph or unknown contract version | `BLOCKED/INCOMPLETE`, never COMPLETED accepted |

## 3. Proposed truthful Knowledge indexing and retrieval protocol

**The source endpoint's existing random `indexed` update must be removed or disabled *only after separately authorized implementation/rollback review*.**

### 3.1 Conceptual new data records (not actual DDL)

- `knowledge_document_revisions_dev`: tenant/company scope, knowledgeBase ID, document ID, immutable source identifier and source SHA256, revision, parser/ingester version, content type, allowlisted acquisition method, owner/ACL and status/created time.
- `knowledge_chunks_dev`: revision FK, unique (revision, chunk_index), actual nonempty text or approved secure content reference, byte/character start-end offset, chunk SHA256, deterministic versioned chunking algorithm, tenant scope and created time.
- `knowledge_index_receipts_dev`: revision FK, number of **actually persisted chunks**, exact set digest, local model ID/version if an embedding was actually built, index generation/version, verifier identity, retrieval sample/proof, timestamp and scope. Never accept a random count, metadata JSON saying `verified`, or an unsigned user claim.
- Tenant, company and Owner scope must be resolved from the authoritative authenticated service context, not from document metadata or request body. Propose RLS FORCE and explicit per-role SELECT/INSERT/UPDATE with minimum-purpose signer; reject missing tenant context. The current tables have no explicit columns/policies, so a DBA reviewed additive migration and compatibility plan is required.
- Document status `indexed` becomes a derived result of a committed index receipt plus successful retrieval verification, not an optimistic write. Before rollout, legacy writes remain untouched and may be shown as `LEGACY_UNVERIFIED` rather than retroactively assumed authentic.

### 3.2 Future ingestion and verification algorithm

1. Authenticated and authorized tenant user requests ingestion. Validate file/source and parser safety; no arbitrary URL fetching, internal-network SSRF or cross-tenant KB selection.
2. Persist `PENDING` revision and immutable source SHA256. A document with no readable source/content remains `BLOCKED`, not INDEXED.
3. Deterministically segment content; in a transaction insert real nonempty chunks with monotonic offsets and unique chunk indices. Verify chunkCount equals an actual committed count and hash of the complete chunk set.
4. If embedding/retrieval backend is required, use an **already approved local provider only**; if absent, do not simulate vectors or report INDEXED. Distinguish lexical-only retrieval from vector search by an explicit approved retrieval profile.
5. Commit an index receipt only after storage readback + authorized retrieval test (one positive source chunk and one denied cross-tenant test). Index generation must bind content SHA and model/parser version.
6. Reindex creates a new immutable revision. Old successful revision remains queryable only when authorized; future queries pin selected revision. Deletion/revocation immediately excludes chunks from retrieval and does not permit stale cached responses.
7. Every answer must report source URL/upload revision, document and chunk IDs plus actual retrieved evidence digest. No fabricated citation or claim of factual support absent retrieved chunks.

### 3.3 Required Knowledge negative tests (future, not PASS)

| ID | Case | Expected |
|---|---|---|
| KB-01 | `chunkCount=6` without six persisted chunks | INDEX_NOT_VERIFIED |
| KB-02 | Empty content or inaccessible source | BLOCKED with reason |
| KB-03 | Local embedding worker or approved provider unavailable | BLOCKED; no fabricated index |
| KB-04 | Another tenant/company reads chunk or deletes KB document | 403 / RLS denial |
| KB-05 | Source changes during chunk creation | Revision/digest mismatch, rollback |
| KB-06 | Duplicate/replayed indexing job | Idempotent unique revision and receipt |
| KB-07 | Retrieval returns chunk from deleted or superseded revision | Reject stale/unverified response |
| KB-08 | Index count and hash match but no authorized retrieval succeeds | INDEX_NOT_VERIFIED |
| KB-09 | Vector model changed without new generation/version | Cannot accept old embeddings as new |
| KB-10 | Source URL points to private intranet or prohibited scheme | Deny acquisition |
| KB-11 | Unauthorized user passes tenantId in request metadata | Deny, ignore spoofed scope |
| KB-12 | A legacy simulated `indexed` record lacks a verified receipt | Show LEGACY_UNVERIFIED, do not retroactively certify |

## 4. Minimum implementation scope / dependency guard (future only)

Before coding, authenticated Super Admin and independent reviewer must approve:

- Contract and schema alterations, dedicated DB roles/ACLs, RLS policies, key/custody separation, and rollback/no-effect evidence.
- Inventory of all terminal task writers, ORM/SQL/trigger/timer callers and Knowledge route consumers, not only the three known source files.
- Feature flag default OFF and shadow audit before any change to legacy completion presentation.
- Target-specific E2E tests in DEV with exact deployed SHA. Do not port legacy PROD records into the test.
- Knowledge ingestion/search must not be used for real users until rows, RLS, parser, chunk storage and retrieval evidence PASS.

### Explicit review disposition

The initial independent review found Knowledge fake indexing (`BLOCKER`) and early task completion in recovery (`MAJOR`). **Both are accepted source findings, not live implementation successes.** This document specifies future remediation; it cannot close those implementation defects. The technical reviewer may accept this **design** conditionally but operational implementation must remain `NO_GO` until the human Super Admin signs the exact design, implementation is authorized, and new code passes its future negative tests.

**Status:** `STAGE2_REMEDIATION_DESIGN_DRAFT`; `HUMAN_SUPERADMIN_APPROVAL_NOT_RECORDED`; `TERMINAL_WRITER_INVENTORY_PARTIAL`; `IMPLEMENTATION_NO_GO`; `NO_PROD`.
