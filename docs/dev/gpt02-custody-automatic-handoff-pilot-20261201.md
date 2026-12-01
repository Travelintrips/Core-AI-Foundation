# GPT02 CST-DEV automatic custody handoff pilot

Source-only; disabled by default. The existing manual Owner issuer remains response-only. No new live Owner signature, proof publication, credential or role change was performed.

## Flow

1. Owner explicitly requests the DEV pilot action using the existing session and credential binding.
2. Reserve one slot durably before signing; enqueue the exact envelope only after the existing audited issuance transaction commits. The original signed nonce and expiry remain unchanged. An uncertain issuance reservation survives restart without an automatic re-sign.
3. The matching authenticated DEV consumer polls the existing DEV broker. A dedicated root-owned state file preserves the exact signed envelope across API restart; recovery verifies its signature using the configured public trust.
4. A dedicated disabled-by-default supervisor loop transports only the envelope to the fixed HTTPS Publisher. CA and hostname verification remain enabled, no redirects or caller-selected destination. The consumer durably records nonce/expiry in its existing private state volume before attempting POST, so an ambiguous response does not cause a duplicate POST after restart.
5. The Publisher accepts only the exact current pending Owner handoff from the authenticated broker. Bounded protected file reads, pinned directory descriptors, atomic replacement, durable nonce marker and monotonic watermark prevent replay or rollback. It rechecks the current handoff after staging and validates expiry immediately before rename.
6. The independent runtime verifier must confirm the same signed nonce and digest. HTTP 201 and local byte readback are not a runtime ACK. The Owner can check the last handoff even after page reload; stale/lost readback does not report PASS.

## Constraints and release blockers

- Single live DEV instance only. Explicitly provision the private root-owned 0700 directory /var/lib/gpt02-custody-handoff-dev before activation. The release candidate mounts it writable only into the canonical DEV API; canaries explicitly get the disabled flag and no mount. No mount/flag is changed here.
- The durable mailbox is a local file, not a replicated or transactional DB outbox. A crash between the audited database commit and filesystem commit preserves an uncertain reservation and blocks automatic reissuance. There is no automatic failover or recovery of a signature never committed to the mailbox.
- The consumer records an attempt before POST; on a lost response it only checks readback. A failed/unconfirmed publication may consume the nonce or advance the watermark without publishing. Do not replay or reissue automatically.
- The Publisher final broker check narrows the revocation race; it is not a cross-system transaction. An authentic expired legacy proof can be replaced; an active legacy proof or invalid prior proof is rejected.
- Before activation, verify the actual mounted state directory, consumer identity/state volume, updated Publisher service filesystem isolation, dedicated TLS credential scope, exact running versions, existing boot/relock guards, and integrated DEV E2E with synthetic proofs. Source and synthetic tests alone are not live authorization.
- No shared table/RLS changes, credentials/roles, DBA receipt, reader, dispatch or PROD change. Both API and consumer require explicit DEV-only GPT02_DEV_CUSTODY_HANDOFF_ENABLED=true; the flag is not set here. No service is restarted or reconfigured by this PR.
