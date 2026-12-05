# Issue #1947 — Stage 2 terminal-status writer static inventory (PINNED BASELINE)

**2026-12-04 | CST-DEV DESIGN QA / READ-ONLY | NOT A CODE PATCH, NOT AN EXECUTION GATE**

## Evidence and methodology

- Read-only scoped source tree: exact GitHub develop commit `6581745a9149ef5d6998b9f8ece11c697f5dba9c`, checked out in an isolated **sparse shallow** temporary clone on VPS (separate from deployed source). The actual deployed source is older `387c802f8b2d6e92d6653b88ccb72496fec16510` and was not changed.
- Scanned `artifacts/api-server/src` TypeScript files, excluded test files, and selected source files that mention the actual `aiCodingTasksTable` or SQL `ai_coding_tasks`. Looked for direct `.update(aiCodingTasksTable)` / `UPDATE ai_platform.ai_coding_tasks` and nearby `COMPLETED` status references.
- Result: **20 candidate source files, 90 heuristic anchor matches**. These are NOT 90 independently verified terminal writers. Duplicates, task status references, nonterminal updates, run statuses and dynamic expressions are included as possible review targets. No exhaustive whole-repository DDL/search, generated JS or external call analysis yet.
- Read-only Supabase CST-DEV PostgreSQL catalog query against `ai_coding_tasks`, `ai_coding_runs`, `ai_coding_workstreams`, `ai_coding_task_graphs` and `ai_knowledge_documents` found **zero non-internal DB triggers** on those five inspected tables. This does not establish that all other triggers/functions/jobs are absent.
- No source code was run, changed, merged, deployed or used to dispatch a worker. No Supabase writes, GRANT, schema updates, login or Owner approvals.

## Triage A — directly observed task completion transitions (source code inspected)

| Risk/Task class | Exact source SHA1 blob and location | Current path | Required future acceptance fence |
|---|---|---|---|
| Explicit route mutation, UNKNOWN CLASS | `routes/coding-workspace.ts` blob `1f1b1225ec6b35aae4bf45a833dd476b50dda4d7`, PATCH `/ai/coding/tasks/:id`, ~1413–1465 | `updateData.status = parsed.data.status` then `.update(aiCodingTasksTable)`; terminal report follows if COMPLETED/FAILED | Verify caller/role and approved task class; separate legacy status update from project E2E acceptance |
| Analyzer/analysis-only | `services/codingOrchestratorService.ts` blob `5c0d538646251e41de8c8ab481a0308bcf62436a`, ~332–347 | Orchestrator updates coding run and task to COMPLETED | ANALYSIS_ONLY may end from accepted report; CODE_CHANGE_DEV must not rely solely on this |
| Verified repository analyzer | `services/repositoryAnalyzerService.ts` blob `4198f7c24ba9af68365a55c1fa95541f06a6b4ae`, ~1313–1340 | `verificationOnly` predicate may mark task COMPLETED; otherwise READY_REVIEW | Validate explicit read-only class and receipt, not instruction-string inference for production E2E |
| PR merge | `services/localCodingPullRequestGateService.ts` blob `593c61b2c1c079d3e45a1d6bef4e41730ceae57f`, `executeMerge` ~522 | Remote merged PR leads to task status COMPLETED | Preserve MERGED_VERIFIED receipt, do not equate to deployed DEV E2E |
| Autonomous completion | `services/localCodingAutonomousRepairService.ts` blob `27b36bcb015d8bf4ffa9ba025a16c28efd850d51`, `runAutonomousCodingCycle` ~1100–1125 | `hasVerifiedCompletionEvidence` + nextAction DONE sets task COMPLETED | Review exact current proof and whether it covers task-specific deployment/E2E |
| Incident recovery | `services/incidentAutoRepairService.ts` blob `6bf5a41bbe036794a92f6d6371e8115be3fc4adf`, ~426–451 | Incident-linked `INC-%` task becomes COMPLETED after incident resolution logic | Separate incident live-verification evidence from generic code project acceptance |
| Multiworker child finalizer | `services/localCodingMultiWorkerOrchestratorService.ts` blob `e0001a9a7f3a9b4e74061e65f3798fd71343e70b`, ~763–785 | Completed linked workstream sets child task COMPLETED, graph may also become COMPLETED | Check complete approved plan, child proofs and parent-specific E2E |
| Detached/stale recovery | `services/localCodingRunRecoveryService.ts` blob `b44b08fc27b6cbc8bd2101916e5bd8981ecdedf4`, ~125 and ~279 | Recovery can set task COMPLETED from latest run or commit/PR evidence | Never let stale lifecycle reconciliation issue project acceptance without target E2E |
| Multiworker recovery | `services/localCodingMultiWorkerRecoveryService.ts` blob `c2fe0e4d94ad72a9037bfef297d93bc44f4b10f1`, ~245, ~319 and graph ~363 | Child becomes COMPLETED by linked workstream or detached completed run; graph BOOL_AND on present rows | Compare full approved graph `plan_hash` + required key/dependency set before parent acceptance |

**Source-level risk is not evidence of a wrong live customer task.** Some paths intentionally mark *a local run/child/analysis* complete; the design must preserve these legitimate meanings while blocking false project-level E2E. Never globally replace all COMPLETED writes with the same condition.

## Triage B — additional task status update callers needing function-by-function classification

The following sources had relevant update anchors but no particular project-level `COMPLETED` write has been conclusively certified by this heuristic. They must be inspected before implementation to avoid bypassing the gate.

| Source at pinned baseline | Git blob | Anchor count |
|---|---|---:|
| `routes/ai-core-chat.ts` | `3e45738016b5bd9aa29760738fbd189f50efcbfb` | 4 |
| `services/localCodingAiExecutionGateService.ts` | `885df3146e5d616101695e159da6553f657c173d` | 3 |
| `services/localCodingAiHandoffService.ts` | `df0232bb5cdc0e02bc3bf13519979ff82b472764` | 7 |
| `services/localCodingAiPatchApprovalService.ts` | `6738475f643a210efd47ebf04347835590122c41` | 2 |
| `services/localCodingWorkstreamAiExecutionService.ts` | `4f6b5b7b14a2e4723b5a8d3febf925d800aa0e48` | 7 |
| `services/localCodingCiSelfRepairService.ts` | `113a06b904e5aef582b4aa9a36ddda59c1ea3458` | 1 |
| `services/localCodingCommitApprovalService.ts` | `ab21cacda3fe6b41658f6c793ca55b2b31c9736b` | 3 |
| `services/localCodingDeterministicRecoveryService.ts` | `98098a76fee6e890e8a21ccd4c3fa62ac645d371` | 4 |
| `services/localCodingMultiWorkerIntegrationFinalizerService.ts` | `3b7bd678a0f5bb721c4552ede6e19a78f6a5909b` | 1 |
| `services/localCodingPatchApprovalService.ts` | `f656386e2eb8c57bdd00a069bd969591039452ab` | 2 |
| `services/localCodingSandboxGateService.ts` | `1e374c78408845bb1648083b8caea893b5239057` | 3 |

These counts are candidate anchors, not vulnerability findings.

## Coverage and safe design consequences

1. **Do not assert terminal-writer inventory COMPLETE.** This was a scoped TypeScript scan; SQL migrations, cron/pg_cron, view/function DML, alternate table names, raw SQL in other source trees and nonmatching dynamic expressions still need independent review. The 20-file list is the **initial pinned inventory**.
2. Inspect each writer for: task class, initiating identity, input trust, protected job scope, active lease, status transition, transaction isolation, downstream reporter, and whether project acceptance is even applicable. Annotate `LEGACY_STATUS_ONLY` vs `PROJECT_ACCEPTANCE_WRITER`.
3. Before Step-3 implementation, require the approved plan hash and closure of all workstream dependencies for MULTIWORKER_PARENT, target-specific E2E for deployed CODE_CHANGE_DEV, verified incident outcome for INCIDENT, and an accepted read-only deliverable for ANALYSIS_ONLY. An unknown class fails closed.
4. Design additive `PROJECT_ACCEPTED` receipt/predicate separate from legacy `ai_coding_tasks.status`. First use shadow/read-only comparison, not automatically rewriting existing statuses. Protect GPT02-1782 and B001 lease/ACK.
5. Future implementation must audit **the full repo at exact changed HEAD**, not reuse this static list from baseline without revalidation. Require negative tests for every path before enabling an acceptance-writing guard.

**Status:** `PINNED_20_FILES_90_ANCHORS_INVENTORIED`, `CONFIRMED_TERMINAL_RISKS_CLASSIFIED`, `WRITER_COVERAGE_NOT_YET_CERTIFIED_EXHAUSTIVE`, `SUPERADMIN_APPROVAL_NOT_RECORDED`, `IMPLEMENTATION_NO_GO`.
