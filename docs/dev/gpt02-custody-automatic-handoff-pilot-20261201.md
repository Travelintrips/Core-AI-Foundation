# GPT02 CST-DEV automatic custody handoff pilot

Source-only; disabled by default. The existing manual Owner issuer remains available and unchanged when the feature is disabled. No new Owner signature or runtime publication was performed in this change.

## Flow

1. Owner explicitly selects the new DEV pilot action (same session, exact DEV origin, existing Owner authorization, existing credential binding).
2. The issuer reserves one bounded slot, signs via the existing audited issuance transaction, and enqueues only after commit. The signed nonce, expiry and scope are unchanged.
3. The exact authenticated OpenClaw VPS DEV consumer polls the existing DEV broker. The receiver is limited to the matching current credential and binding.
4. A dedicated disabled-by-default supervisor loop transports only that envelope to the fixed HTTPS Publisher on the existing control bridge. CA and hostname verification remain enabled; no redirects or user-selected destination. The scoped token is not logged. No LLM tool execution.
5. The consumer polls for canonical runtime readback of the same signed nonce and digest. A Publisher HTTP 201 alone is not an ACK. DBA, signing, Reader E2E and dispatch remain separate and closed.

## Constraints and release blockers

- A single-instance in-memory mailbox is deliberate for this isolated pilot. API restart or failover loses an unacknowledged handoff. It must not be represented as a durable queue; no automatic re-signing on restart. Production-grade persistence, correlation and restart recovery remain to be designed and tested.
- The supervisor allows one POST attempt per nonce per process, then checks readback. An ambiguous response is not retried automatically within that process. Existing Publisher replay protection remains necessary; process restart recovery requires further testing.
- Do not enable the feature until the Publisher's filesystem isolation, atomic replacement, expiry/binding recheck at commit, anti-rollback, replay handling, and fresh signed Owner intent have been independently validated. Do not reuse expired envelopes.
- No shared table/RLS changes, credentials/roles, DBA receipt, reader, dispatch, PROD or live service changes are included in this PR. Both API and consumer require explicit DEV-only flag GPT02_DEV_CUSTODY_HANDOFF_ENABLED=true; the flag is not set here.
