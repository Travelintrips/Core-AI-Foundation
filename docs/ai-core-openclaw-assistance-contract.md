# AI Core / OpenClaw assistance contract

Purpose: ChatGPT is the source-code author for work initiated in ChatGPT. AI Task/AI Core coordinates authorized non-coding operations. OpenClaw is the technical reviewer and execution worker.

## Role contract

- **ChatGPT:** investigate, design the smallest code fix, author source changes, prepare GitHub branch/PR, interpret test failures, and revise the patch.
- **OpenClaw:** review the exact candidate SHA; run authorized terminal/SSH/browser commands, build/test/DEV checks; inspect runtime/logs; return evidence. OpenClaw must not independently author or redesign application source code.
- **AI Task / AI Core:** persist jobs, wake/dispatch OpenClaw, correlate command/job/session IDs, and return authenticated status/results/callbacks. It is not a second coding model.
- **AI Core Chat:** read-only and authorized non-coding operations only. Source-changing coding requests must be denied and returned to ChatGPT/GitHub.
- **Owner:** email OTP and explicit critical-action approval only where the existing policy requires it.

## Command contract

Each request carries `commandId`, `sessionId` when known, `origin`, `targetDevice`, `operation`, `args`, `requestedScopes`, `expiresAt`, and `idempotencyKey`. Reject missing or expired identifiers. Allow only known operations and explicit target devices. Do not treat free-form text as shell commands.

Operational commands may include status/health/log inspection, exact-SHA review, build/test execution, DEV verification, and approved browser/SSH actions. A request to modify application source code is not an OpenClaw coding task; ChatGPT authors that patch.

## Access and safety

- Use existing authorized OpenClaw device identity and scoped GitHub App credentials; never forward secrets to chat or logs.
- Permit read-only inspection by default. Mutating operational actions, merges, deploys, privilege changes, destructive actions, and credential changes must pass existing policy gates and authorization.
- Do not bypass platform safety blocks, security approval gates, or user permissions.
- Apply per-command timeouts, allowlists, least privilege, audit logging, and replay protection.
- Do not introduce a new signer, credential store, model provider, worker, or bridge unless an evidenced blocker and Owner approval justify it. Windows signer is prohibited.

## Required callback evidence

Return `commandId`, `sessionId`, `workerId`, `startedAt`, `finishedAt`, `status`, `exitCode`, `stdoutDigest`, `auditId`, and `ackId`. A model-only answer or queued command is not evidence of execution. Persist terminal callback and delivery ACK. Correlate with the originating session. Do not claim ChatGPT was woken unless the actual destination and correlated receipt are verified.

## E2E acceptance

1. Dispatch a harmless read-only or bounded test request to an authorized OpenClaw worker.
2. Confirm the selected device actually executed it and returned real output.
3. Verify command/correlation IDs and durable callback receipt.
4. Confirm unauthorized source-code authoring, replay, out-of-scope operations, and PROD mutation are denied.
5. Do not report VERIFIED SUCCESS until every applicable assertion passes.

This contract is a configuration specification. Implementation, merge, deployment, and production E2E acceptance must be verified separately.
