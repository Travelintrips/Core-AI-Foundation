# GPT02 CST-DEV automatic custody handoff pilot

Source-only; disabled by default. The existing manual Owner issuer remains response-only. No new live Owner signature, proof publication, credential or role change was performed.

## Flow

1. Owner explicitly requests the DEV pilot action using the existing session and credential binding.
2. Reserve one slot durably before signing; enqueue the exact envelope only after the existing audited issuance transaction commits. The original signed nonce and expiry remain unchanged. An uncertain issuance reservation survives restart without an automatic re-sign.
3. The matching authenticated DEV consumer polls the existing DEV broker. A dedicated root-owned state file preserves the exact signed envelope across API restart; recovery verifies its signature using the configured public trust.
4. A dedicated disabled-by-default supervisor loop transports only the envelope to the fixed HTTPS Publisher. The existing internal HTTP work base remains unchanged; the custody broker uses its fixed HTTPS origin. The Publisher uses a separately generated private key and a separate Let’s Encrypt certificate for the existing TLS identity dev.cstlogistic.co.id; the consumer mounts only the host standard public CA bundle read-only, because its minimal Python image has an incomplete root set. No redirects or caller-selected destination. The consumer durably records nonce/expiry in its existing private state volume before attempting POST, so an ambiguous response does not cause a duplicate POST after restart.
5. The Publisher accepts only the exact current pending Owner handoff from the authenticated broker. Bounded protected file reads, pinned directory descriptors, atomic replacement, durable nonce marker and monotonic watermark prevent replay or rollback. It rechecks the current handoff after staging and validates expiry immediately before rename.
6. The independent runtime verifier reads the pilot-only output from the readonly mount /var/lib/gpt02-worker-proof-public-dev and confirms the same signed nonce and digest. This path does not replace the canonical legacy worker proof used by DBA/reader authorization. HTTP 201 and local byte readback are not a runtime ACK. The Owner can check the last handoff even after page reload; stale/lost readback does not report PASS.

## Constraints and release blockers

- Single live DEV instance only. Explicitly provision root-owned 0700 mailbox, proof and replay directories before activation. The release candidate mounts the mailbox writable and pilot proof directory readonly only into the canonical DEV API; canaries explicitly get the disabled flag and no pilot mounts. The Publisher sandbox receives only its separate proof/replay dirs, code and dedicated Publisher TLS key/certificate. No legacy custody, reader secret, signing key or Docker socket is mounted into the publisher container. No mount/flag is changed here.
- The durable mailbox is a local file, not a replicated or transactional DB outbox. A crash between the audited database commit and filesystem commit preserves an uncertain reservation and blocks automatic reissuance. There is no automatic failover or recovery of a signature never committed to the mailbox.
- The consumer records an attempt before POST; on a lost response it only checks readback. A failed/unconfirmed publication may consume the nonce or advance the watermark without publishing. Do not replay or reissue automatically.
- The Publisher final broker check narrows the revocation race; it is not a cross-system transaction. An authentic expired legacy proof can be replaced; an active legacy proof or invalid prior proof is rejected.
- Before activation, provision/renew the dedicated Publisher certificate using the saved CSR and existing Let’s Encrypt HTTP-01 webroot. Its private key is separate from the website key; the cert is not automatically renewed because it was issued from a CSR. The fixed launcher validates metadata, immutable preinstalled image ID and bridge gateway and runs an isolated, readonly container without host PID namespace or capabilities. Its proof-only output is intentionally separate from the legacy worker proof. Any promotion into canonical DBA/reader custody remains a separately authorized operation and is not performed by this pilot. Verify actual mounted dirs, consumer identity, pinned image, TLS, service and exact running versions, boot/relock guard, and integrated DEV E2E before requesting a fresh Owner issuance. Source/synthetic tests are not live authorization.
- No shared table/RLS changes, credentials/roles, DBA receipt, reader, dispatch or PROD change. Both API and consumer require explicit DEV-only GPT02_DEV_CUSTODY_HANDOFF_ENABLED=true; the flag is not set here. No service is restarted or reconfigured by this PR.

## Additional synthetic verification

- Actual isolated preinstalled Node runtime container (no network, only synthetic TLS/key fixture and readonly source, temporary output): HTTPS publication PASS, CapEff=0, NoNewPrivs=1.
- Real Publisher HTTPS server + real broker route + independent runtime adapter using synthetic test identity and keys: publication and matching signed-digest ACK PASS, no DBA/reader calls.
- Public CA bundle and hostname verification on loopback: PASS, wrong hostname and unsafe CA bundle rejected.
- Runtime inspected read-only: normal DEV consumer work base is http://core-ai-dev:3000/api. The new code recognizes that exact DEV configuration without changing it.

## Public TLS issuance (2026-12-01)

- Verified the existing DEV DNS A record points to this VPS and the public HTTP-01 webroot route serves a synthetic challenge file.
- Issued a separate Let’s Encrypt certificate from server-dev-host.csr using the newly generated Publisher-only EC private key. SAN: dev.cstlogistic.co.id; expiry: 2027-03-01. The existing website certificate and private key were not modified or reused.
- Certbot CSR mode does not create automatic renewal configuration; renew by rerunning the recorded CSR/webroot command before expiry and validate key/certificate match.
- The consumer mounts only /etc/ssl/certs/ca-certificates.crt from the host as a readonly public trust bundle. Its minimal Python image has an incomplete CA set; the dedicated TLS client loads this bundle with hostname and chain verification enabled. No private CA or private key is mounted.

- The Python 3.13 slim consumer initially rejected the Let's Encrypt chain because its baked-in CA set was incomplete. With the host public CA bundle mounted read-only, the actual supervisor TLS helper verified TLS 1.3 and the dev.cstlogistic.co.id SAN against a synthetic loopback listener. No credentials or private keys were mounted.
- A real isolated Publisher canary used the pinned node:22-alpine image, the issued certificate and dedicated private key, readonly root filesystem, no Linux capabilities, and only five narrow mounts. Health returned ready=true; an invalid synthetic envelope was rejected with HTTP 400 and proof/replay state remained unchanged. No valid Owner envelope was submitted.
- Publisher certificate/key matching public-key SHA-256 was checked and matched; leaf certificate validated with the host public CA bundle and issued intermediate chain.
- The launcher was exercised under the same systemd filesystem/process sandbox; Docker image inspection and an ephemeral container run both passed.
