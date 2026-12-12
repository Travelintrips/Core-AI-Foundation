# B001-06 — temporary OpenClaw reviewer credential (DEV source-only)

**NO_GO until the current candidate passes independent review and all release gates.**
This runbook describes the intended guarded workflow; it does not authorize
issuance, provider activation, deployment, OTP, Event13 replay, or worker work.

## Authorization contract

- OpenAI Default OFF remains OFF unless the exact B001-06 reviewer identity is
  separately authorized in DEV. Client headers, model aliases, job labels and
  session names are never authorization.
- The approved principal is one pre-existing database service UUID. The
  server-owned `AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS` setting must
  contain exactly one canonical UUID before Owner issuance can run. A missing,
  malformed, whitespace-padded, duplicate, or multi-UUID value fails closed.
  The issuer never creates a new UUID or silently chooses between identities.
- The approved row must use the reserved name
  `openclaw-pc-worker-413`, exactly the `model:chat` scope, and valid
  source-only-review metadata. Archived reviewer names and the approved UUID
  remain restricted identities; they must never fall through to routine
  Gemini, Mistral or Anthropic providers.
- The reviewer exception is DEV-only: both issuance and provider admission
  require `APP_ENV=development`. Provider admission additionally requires
  `AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE=dedicated-service`, the exact
  single-UUID allowlist, authenticated database identity, exact reserved name,
  one scope, and a valid lease of at most **10 minutes**. Routine services
  retain only their permitted non-OpenAI providers. The dedicated reviewer
  cannot fall back from OpenAI.
- A separate Owner-only, password-change-complete, exact-DEV-origin
  `POST /ai/agent-runtime/credentials/b00106-reviewer` requires the
  server-owned `B00106_REVIEWER_ISSUANCE_ENABLED=true` flag (default OFF).
  It rotates the token hash and generation metadata on the already-approved
  service UUID; it does not create a new identity. An active unexpired
  generation cannot be issued again. The new token expires after 10 minutes
  and the database budget allows at most **four model POST requests**.
- The issuance response returns the plaintext token once with
  `Cache-Control: no-store`; only its SHA-256 hash is stored in the database.
  The UI displays the secret only after a separate status read confirms the
  exact UUID, generation ID and expiry. Reveal/copy re-check status, and the
  UI clears the secret on expiry, status mismatch, revocation, or failed
  status confirmation. Never paste the token into chat, tickets or logs.
- Finalization uses
  `POST /ai/agent-runtime/credentials/b00106-reviewer/:id/revoke` with the
  exact current `generationId` (or `null` for the explicitly supported legacy
  generation). It is idempotent for an already-finalized exact generation and
  can finalize an exhausted generation after the fourth debit has already set
  `is_active=false`. The response must confirm the exact UUID and generation.
  Revocation/finalization and its immutable `ai_audit_logs` event commit in one
  transaction; an unconfirmed audit insert rolls back the state change. A stale
  page cannot revoke a replacement generation. The Owner UI rechecks status and
  confirms the exact inactive generation before reporting success.
- The generic credential list and generic worker-revoke endpoint exclude the
  canonical reviewer UUID and canonical/expired/superseded reviewer names.
  Generic issuance cannot create the reserved or archived reviewer names.
- Auth middleware resolves the SHA-256 token hash from the database. The
  atomic model-request debit carries that exact authenticated hash into its
  own transaction, locks the matching row first, then evaluates the wall-clock
  lease and increments the budget. An old request delayed behind rotation
  cannot debit the replacement generation's budget. A missing request counter
  is accepted only for the explicit legacy issuer row; modern generations
  require an explicit valid counter and UUIDv4 generation ID.
- PostgreSQL compare-and-increment prevents concurrent callers from exceeding
  the four-request limit. The fourth permitted request makes
  `is_active=false`; later requests fail closed. Database failure, token-hash
  mismatch, lease expiry, malformed metadata or exhausted budget must not
  reach a paid provider. Errors consume credit rather than refund it.
- The B001-06 reviewer is a bounded request-budget exception, not proof of what
  source was actually submitted and not a cryptographic review receipt. The
  `candidateSha` and `sourceBundleSha256` metadata pin the intended source
  bundle; they do not independently prove model ingestion or trusted host
  invocation. Owner release authorization, receipt verification and OTP remain
  separate gates.

## Required activation order

1. Build a source snapshot bound to the exact candidate SHA and obtain
   exact-head CI. A previous approval or receipt for another SHA is not
   reusable. Prepare an independent read-only reviewer session; no credential
   is issued and no provider is activated at this stage.
2. Deploy only to isolated DEV with rollback evidence. Keep PROD, OTP,
   Event13, worker dispatch, dispatcher and scheduler OFF. Configure the
   pre-existing Owner-approved UUID as the single allowlist entry, but keep
   `AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE` OFF until the Owner separately
   authorizes the bounded source-only review.
3. Verify the Owner status page on the exact
   `https://dev.cstlogistic.co.id` host and origin. The status read must
   identify the same pre-existing UUID and a valid inactive/expired generation.
4. After explicit Owner authorization, enable the issuance flag for the
   limited DEV window and rotate the same UUID once. Copy the one-time token
   directly into the dedicated OpenClaw reviewer service configuration.
   Do not send the token through chat.
5. After explicit Owner authorization for one bounded, source-only DEV
   review, temporarily set the dedicated-service approval mode for DEV and
   invoke OpenClaw against the exact pinned SHA using the read-only tool
   contract. Verify the exact generation, expiry and four-request budget
   before the call. No other service identity may be admitted. The OpenClaw
   verdict is advisory evidence only; it is not release authorization.
6. Immediately finalize/revoke the exact generation regardless of verdict,
   restore OpenAI Default OFF and the issuance flag OFF, and independently
   verify the exact inactive status and audit event. If finalization cannot be
   confirmed, keep both flags OFF and declare NO_GO; do not reissue. Any missing
   evidence, mismatch, timeout or replay is NO_GO. PROD remains OFF.

## Test safety and evidence

- The opt-in PostgreSQL 17 suite is restricted to the local loopback test
  endpoint `127.0.0.1:55491` under the dedicated test role. It refuses to
  proceed if `ai_platform.ai_agent_service_tokens` already exists. It creates
  and drops only the table/schema that the current test run itself created;
  it must never truncate or drop a pre-existing application table.
- Integration coverage must include: an old token hash rejected after
  rotation without changing the new counter; concurrent debits capped at four;
  expiry rechecked after waiting for a row lock; malformed counters and
  metadata denied; and no provider call after any denied debit.
- Source tests must cover ambiguous multi-UUID allowlists, non-DEV provider
  admission, active archived reviewer identities, exact DEV Host/Origin,
  generic list/revoke isolation, duplicate-retirement rollback, and
  generation-bound UI reveal/copy/revoke behavior.
- Historical evidence from the pre-fix candidate
  `7a2f49e15772f6cee8ff5f585b3a73cc9f43536c` (49 API tests passed and
  AI Platform typecheck passed) is not reusable as review approval; the
  independent review found P1/P2 issues on that SHA.
- Local validation for the current repaired source revision: **76/76**
  targeted API regression tests passed across six suites; **10/10** PostgreSQL
  17 integration tests passed, including the old-token-after-rotation,
  integral-JSONB-counter consistency, concurrent budget, and confirmed
  lease-expiry-after-row-lock cases. API TypeScript check and build passed;
  AI Platform typecheck passed. These are local checks only, not an independent
  source review, deployment, or live DEV/PROD verification.
- Obtain a new independent OpenClaw review for the exact final commit SHA.
  The repaired candidate remains NO_GO until that review is complete and
  Owner release authorization is separately granted.

## DEV external worker claim gate

- In `APP_ENV=development`, `POST /ai/agent-runtime/work/claim` returns no
  claim unless both `AI_DEV_SAFE_WORKERS_ENABLED` and
  `AI_DISPATCHER_ENABLED` are explicitly the string `true`. Missing values
  and any other value fail closed. Existing in-flight claims may still report
  progress/results.
- Separate external consumer containers may remain running, but they cannot
  claim new DEV work while either API flag is OFF. This is an API claim gate,
  not a stop/reconfiguration of unrelated worker containers.
