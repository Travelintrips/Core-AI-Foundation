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
- Generic credential issuance rejects the reserved reviewer name. The
  dedicated Owner-only, password-changed, same-origin, DEV-only
  `POST /ai/agent-runtime/credentials/b00106-reviewer/:id/revoke` endpoint
  revokes only the exact reviewer principal. Revocation and its immutable
  `ai_audit_logs` event commit in one database transaction; an unconfirmed
  audit insert rolls back the revocation. The generic worker revoke endpoint
  cannot revoke the reserved reviewer principal.
- One issued token is reused across the review's bounded four model POST calls;
  it is not reissued per assistant turn. The one-shot issuer rejects a duplicate
  issuance for the same reserved principal.
- Auth middleware independently rejects inactive and expired service tokens.
- Provider admission additionally requires exact server-owned UUID allowlist
  and `AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE=dedicated-service`.
- Model aliases, claimed job labels, and client headers cannot grant admission.
- A *database-atomic* request budget is enforced before any paid upstream
  dispatch. It grants a maximum of **four** POST model calls for this exact
  unexpired service ID, scope, purpose, pinned Git commit SHA-1 and frozen
  review-diff SHA-256 recorded in the server-owned issuance metadata.
  PostgreSQL performs compare-and-increment inside one UPDATE; concurrent
  callers cannot all pass. The fourth permitted request makes `is_active=false`
  and blocks subsequent access. DB failure or budget exhaustion fails closed
  without upstream retry/fallback. Errors consume credit rather than refund it.
- This is a bounded **request budget**, NOT a one-use review session or
  proof of what source was actually submitted. OpenClaw tool use typically
  needs multiple model turns. The `candidateSha` and
  `sourceBundleSha256` DB metadata are issuance constraints, **not** proof
  that the model actually read those bytes or that the request originated
  in one trusted OpenClaw host session.
- **Critical remaining gate:** Bind one trusted OpenClaw host invocation to a
  pinned SHA, nonce and review receipt, hold the credential exclusively in
  that process, and verify authenticated one-review provenance before any
  live exception. Do not treat request-budget PASS as formal approval.
- This policy **does not** validate review receipts, Owner consent, or OTP.

## Evidence

Local DELL worktree: **47/47 PASS** across six suites, including five
integration tests against a temporary isolated PostgreSQL **17.12** instance
on `127.0.0.1:55491`. Twelve simultaneous simulated requests produced
**exactly four approvals**, followed by inactive-token replay denial.
Bad SHA metadata, extra scopes, expired credentials and invalid counters
were also rejected. HTTP/provider tests used synthetic requests and mocked
cloud responses; **no paid AI API calls and no CST-DEV database mutation**.
The separate B001-06 OTP source candidate remains
`700ee8ecb121c56dc830cf0d8552277b1a3f4aa5`. Its exact 3-file
Git diff is frozen locally as **9,183 bytes** with SHA-256
`3788683299d5a9d037b69170d225e0a87a283c3e7b0f7a7a8dd27594c674a963`.
Local independent preflight and tamper tests passed, and the existing
AI Task Hub Gateway source-only verification module passed **39/39** tests.
The actual frozen diff also passed synthetic HMAC/nonce/replay verification
with **zero real model calls and no database writes**.
A genuine OpenClaw review with trusted nonce custody is **still required**.
The AI Core reviewer-guard implementation itself requires separate
independent technical review before it can be used as the exception path.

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

## DEV external worker claim gate

- In `APP_ENV=development`, `POST /ai/agent-runtime/work/claim` returns no
  claim unless both `AI_DEV_SAFE_WORKERS_ENABLED` and `AI_DISPATCHER_ENABLED`
  are explicitly the string `true`. Missing values and any other value fail
  closed. Existing in-flight claims may still report progress/results.
- The release may leave separate external consumer containers running, but
  they cannot claim new DEV work while either API flag is OFF. This is an API
  claim gate, not a stop/reconfiguration of unrelated worker containers.
