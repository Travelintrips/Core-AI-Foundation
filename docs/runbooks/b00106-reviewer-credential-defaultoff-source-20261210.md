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
- A *database-atomic* request budget is enforced before any paid upstream
  dispatch. It grants a maximum of **four** POST model calls for this exact
  unexpired service ID, scope, purpose and pinned candidate SHA metadata.
  PostgreSQL performs compare-and-increment inside one UPDATE; concurrent
  callers cannot all pass. The fourth permitted request makes `is_active=false`
  and blocks subsequent access. DB failure or budget exhaustion fails closed
  without upstream retry/fallback. Errors consume credit rather than refund it.
- This is a bounded **request budget**, NOT a one-use review session or
  proof of what source was actually submitted. OpenClaw tool use typically
  needs multiple model turns. The `candidateSha` DB metadata is trusted only
  as an issuance fact, not as independent proof of prompt/source contents.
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
`700ee8ecb121c56dc830cf0d8552277b1a3f4aa5` and still requires a
real OpenClaw review.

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
