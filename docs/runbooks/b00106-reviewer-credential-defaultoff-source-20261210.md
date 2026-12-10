# B001-06 — temporary OpenClaw reviewer credential (DEV source-only)

**NO_GO.** This is a local DELL source candidate only. No issued live token,
provider activation, OpenClaw review, deployment, OTP, event13 replay, or worker.

## Authorization contract

- Existing OpenAI Default OFF remains OFF until separately approved DEV review.
- Only DB-authenticated name `openclaw-pc-worker-413`, with exact scope
  `["model:chat"]`, a valid creation timestamp and 15-minute maximum lifetime
  can be allowlisted. Shared workers remain denied.
- A separate Owner-only, password-change-complete, same-origin, DEV-only
  `POST /ai/agent-runtime/credentials/b00106-reviewer` requires the server-owned
  flag `B00106_REVIEWER_ISSUANCE_ENABLED=true` (default OFF) and creates one
  credential with 10-minute expiry. It returns plaintext token once
  (`Cache-Control: no-store`); only the SHA-256 hash is stored in DB.
- Generic credential issuance rejects the reserved reviewer name. Unique-name
  conflict also rejects any reuse. Existing revoke endpoint remains available.
- Auth middleware independently rejects inactive and expired service tokens.
- Provider admission additionally requires exact server-owned UUID allowlist
  and `AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE=dedicated-service`.
- Model aliases, claimed job labels, and client headers cannot grant admission.
- **Critical remaining gate:** one-time credential *issuance* does not make
  `POST /chat/completions` a single-use operation. During the credential's
  validity window, the bearer token can make repeated model requests; the
  `candidateSha` metadata is **not** an enforced source-SHA or job binding.
  Therefore this candidate MUST NOT be treated as a live review-only lease
  without independent per-job/nonce/source checks and verified credential
  custody at the trusted OpenClaw invocation boundary.
- This policy **does not** validate review receipts, Owner consent, or OTP.

## Evidence

Local DELL worktree; four synthetic HTTP/policy test files: **35/35 PASS**,
no provider network request or real database mutation. The separate B001-06
OTP source candidate remains `700ee8ecb121c56dc830cf0d8552277b1a3f4aa5`
and still requires a real OpenClaw review.

## Release and rollback — not yet authorized or performed

1. Independently review both exact candidate SHAs and obtain formal GitHub
   approval and exact-head CI before any DEV activation.
2. Deploy DEV only with rollback evidence and Default OFF.
3. Authorized Owner issues the temporary token; independently verify exact
   service, one scope, expiry, and secure token custody without logging it.
4. Allowlist this one UUID temporarily and perform one pinned OpenClaw review.
5. Immediately revoke, restore Default OFF, and independently verify logs and
   DB. Any failure or missing receipt is NO_GO.
6. Owner OTP step-up is separate; historical event13 cannot extend the expired
   300-second issue-after-event13 window.

Do not deploy to PROD, launch workers, create event13/event14, or send Owner OTP
from this source-only change.
