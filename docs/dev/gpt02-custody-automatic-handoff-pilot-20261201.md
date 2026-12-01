# GPT02 CST-DEV automatic custody handoff pilot

Source-only; disabled by default. The existing manual Owner issuer remains response-only. No new live Owner signature, proof publication, credential or role change was performed.

## Flow

1. Owner explicitly requests the DEV pilot action using the existing session and credential binding.
2. Reserve one slot durably before signing; enqueue the exact envelope only after the existing audited issuance transaction commits. The original signed nonce and expiry remain unchanged. An uncertain issuance reservation survives restart without an automatic re-sign.
3. The matching authenticated DEV consumer polls the existing DEV broker. A dedicated root-owned state file preserves the exact signed envelope across API restart; recovery verifies its signature using the configured public trust.
4. A dedicated disabled-by-default supervisor loop transports only the envelope to the fixed HTTPS Publisher. The existing internal HTTP work base remains unchanged; the custody broker uses its fixed HTTPS origin. The Publisher requires an independent, separately provisioned public CA and exact TLS identity gpt02-publisher.dev.cstlogistic.co.id. No redirects or caller-selected destination. The consumer durably records nonce/expiry in its existing private state volume before attempting POST, so an ambiguous response does not cause a duplicate POST after restart.
5. The Publisher accepts only the exact current pending Owner handoff from the authenticated broker. Bounded protected file reads, pinned directory descriptors, atomic replacement, durable nonce marker and monotonic watermark prevent replay or rollback. It rechecks the current handoff after staging and validates expiry immediately before rename.
6. The independent runtime verifier reads the pilot-only output from the readonly mount /var/lib/gpt02-worker-proof-public-dev and confirms the same signed nonce and digest. This path does not replace the canonical legacy worker proof used by DBA/reader authorization. HTTP 201 and local byte readback are not a runtime ACK. The Owner can check the last handoff even after page reload; stale/lost readback does not report PASS.

## Constraints and release blockers

- Single live DEV instance only. Explicitly provision root-owned 0700 mailbox, proof and replay directories before activation. The release candidate mounts the mailbox writable and pilot proof directory readonly only into the canonical DEV API; canaries explicitly get the disabled flag and no pilot mounts. The Publisher sandbox receives only its separate proof/replay dirs, code and dedicated TLS credentials. No legacy custody, reader secret, signing key or Docker socket is mounted into the publisher container. No mount/flag is changed here.
- The durable mailbox is a local file, not a replicated or transactional DB outbox. A crash between the audited database commit and filesystem commit preserves an uncertain reservation and blocks automatic reissuance. There is no automatic failover or recovery of a signature never committed to the mailbox.
- The consumer records an attempt before POST; on a lost response it only checks readback. A failed/unconfirmed publication may consume the nonce or advance the watermark without publishing. Do not replay or reissue automatically.
- The Publisher final broker check narrows the revocation race; it is not a cross-system transaction. An authentic expired legacy proof can be replaced; an active legacy proof or invalid prior proof is rejected.
- Before activation, provision the dedicated TLS server key/cert and public CA using approved secret management, and verify the private key is not reused from the website. The fixed launcher validates metadata, immutable preinstalled image ID and bridge gateway and runs an isolated, readonly container without host PID namespace or capabilities. Its proof-only output is intentionally separate from the legacy worker proof. Any promotion into canonical DBA/reader custody remains a separately authorized operation and is not performed by this pilot. Verify actual mounted dirs, consumer identity, pinned image, TLS, service and exact running versions, boot/relock guard, and integrated DEV E2E before requesting a fresh Owner issuance. Source/synthetic tests are not live authorization.
- No shared table/RLS changes, credentials/roles, DBA receipt, reader, dispatch or PROD change. Both API and consumer require explicit DEV-only GPT02_DEV_CUSTODY_HANDOFF_ENABLED=true; the flag is not set here. No service is restarted or reconfigured by this PR.

## Additional synthetic verification

- Actual isolated preinstalled Node runtime container (no network, only synthetic TLS/key fixture and readonly source, temporary output): HTTPS publication PASS, CapEff=0, NoNewPrivs=1.
- Real Publisher HTTPS server + real broker route + independent runtime adapter using synthetic test identity and keys: publication and matching signed-digest ACK PASS, no DBA/reader calls.
- Dedicated TLS CA and hostname verification on loopback: PASS, wrong hostname and unsafe CA file rejected.
- Runtime inspected read-only: normal DEV consumer work base is http://core-ai-dev:3000/api. The new code recognizes that exact DEV configuration without changing it.
