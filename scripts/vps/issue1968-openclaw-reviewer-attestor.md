# Issue #1968 OpenClaw reviewer receipt attestor

## Purpose

A host-side attestor is separate from the OpenClaw reviewer agent. The agent has only read-only ls/read tools and never receives the private key. The attestor reads the OpenClaw audit ledger, checks the exact reviewer/session/run identity and read-only tool activity, validates a complete PASS_SOURCE_ONLY report against the pinned PR #360 snapshot, and signs a narrow advisory receipt with the separate Ed25519 reviewer key.

## Receipt contract

- Domain: CST_DEV_ISSUE1968_OPENCLAW_REVIEW_RECEIPT_V1 followed by a NUL byte.
- Signature: Ed25519 over canonical UTF-8 JSON claims.
- Receipt envelope: kind, claims, reviewerSpkiSha256, signatureBase64url.
- The claims match the existing AI-Task-Hub Issue #1968 evidence-reader schema.
- reviewRunId is the UUID session ID. The attestor verifies exactly one successful reviewer run in that dedicated session and includes the actual OpenClaw run ID in a separately signed audit-proof sidecar.
- The sidecar binds the source patch SHA-256, report SHA-256, audit evidence SHA-256, exact reviewed paths, tool names and run/session identifiers.
- Only ls/read tool actions are accepted. Any execution, write, failed tool, incomplete path coverage, stale SHA, extra run or unexpected audit event fails closed.

## Default-off controls

- The signer is disabled unless CST_DEV_ISSUE1968_REVIEWER_SIGNING_ENABLED=true and a short-lived root-owned activation permit exists.
- The private key is read only from a systemd encrypted credential.
- The reviewer key fingerprint must match the root-owned pin and must differ from the Owner decision signer fingerprint.
- The attestor writes a local receipt candidate and audit-proof sidecar only. It does not write to PostgreSQL, issue Owner OTP, enable workers, merge or deploy.
- A separate insert-only database writer is still required before the existing evidence reader can consume a persisted receipt.
- The service file is a candidate only. It is not installed, enabled or started. Its service account and audit-reader group are not provisioned.

## Trust limitation

OpenClaw execution-identity audit collection is enabled, while message-content auditing remains off. The signed receipt attests to the local Gateway audit evidence read by the host attestor; it is not hardware-backed remote attestation. The reviewer private key is encrypted with the systemd host key; TPM2 is unavailable on this VPS.
