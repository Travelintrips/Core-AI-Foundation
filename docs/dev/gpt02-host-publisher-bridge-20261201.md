# GPT02 CST-DEV Host Publisher Bridge — DEV source candidate

> Historical first bridge implementation (PR #1891). PR #1894 replaces the source candidate with a disabled proof-only isolated Publisher, independent TLS identity, durable mailbox and runtime ACK. The historical live evidence below is not a claim that the newer candidate is deployed. See gpt02-custody-automatic-handoff-pilot-20261201.md for the current release boundary.

Status: source implementation and isolated tests only. The systemd unit is deliberately not enabled or installed by this change. No runtime proof was published.

## Boundary

- Existing Owner worker-attestation issuer remains the only worker-proof signing authority.
- The signed worker envelope now includes a cryptographically random 256-bit `nonce` in the signed receipt. The verifier requires it and includes it in the canonical digest.
- Host Publisher receives only the public signed envelope and the worker's current bearer token for broker authentication. It never reads signing keys or credential file contents.
- The host Publisher calls the existing `GET /api/gpt02-reader-custody/attestation-request` endpoint with the supplied bearer token. That endpoint authenticates the current worker service-token generation and returns its credential ID/binding. Publisher requires an exact match with the Owner-signed receipt.
- Publisher binds only to Docker bridge gateway `172.20.0.1:18892`, matching the inspected DEV consumer network gateway. It does not require a custody-directory mount or OpenClaw image rebuild.
- It writes only `/run/credentials/gpt02-reader-custody/worker-attestation.json`. The DBA receipt, reader credential, PostgreSQL roles, Nginx and dispatch are outside its write surface.

## Publication sequence

1. OpenClaw submits the exact Owner-signed envelope to `POST /v1/worker-attestation` over HTTPS with its current bearer token. To connect to the host bridge while retaining the certificate hostname and normal CA validation, the caller uses `curl --connect-to dev.cstlogistic.co.id:18892:172.20.0.1:18892 https://dev.cstlogistic.co.id:18892/v1/worker-attestation`.
2. Host Publisher checks exact envelope shape, Ed25519 public-key pin, signature, fixed audience/project/scope/principal/service/issuer, credential UUID, binding, signed nonce, not-before and expiry.
3. Host Publisher forwards the bearer token to the fixed DEV broker attestation-request endpoint. Redirects are rejected and the request has a five-second timeout.
4. Publisher compares broker-authenticated credential ID and binding with the signed receipt.
5. The root-owned mode-0700 systemd StateDirectory consumes the signed nonce with exclusive create and fsync. Duplicate nonce is rejected.
6. Publisher creates a mode-0600 temporary file with O_EXCL/O_NOFOLLOW, writes and fsyncs it, then atomically renames it over the worker proof and fsyncs the directory.
7. Publisher opens the installed file with O_NOFOLLOW, verifies root ownership/mode/inode stability and exact bytes, and returns only a non-secret digest and bounded status.
8. Existing runtime verifier and separate DBA Custodian remain responsible for subsequent verification and DBA receipt issuance.

## Service sandbox

The static systemd unit:
- runs as root only because the fixed root-owned custody directory requires it;
- has an empty capability bounding set and NoNewPrivileges;
- uses ProtectSystem=strict, ProtectHome, PrivateTmp/Devices, kernel protections and process restrictions;
- receives the TLS private key as a systemd credential and can read the public certificate chain;
- has write access only to the existing worker custody directory and its own StateDirectory;
- listens only on the Docker control bridge gateway address;
- has no installation target and remains disabled until separately approved.

## Transport and broker evidence (2026-12-01)

- Read-only Docker inspection confirmed the OpenClaw DEV consumer is a Python 3.13 container with only the existing read-only supervisor-script mount and consumer-state volume. No Node runtime is installed in the consumer.
- Container-to-host TCP reachability to `172.20.0.1:18892` was verified using a temporary, non-authenticating probe listener; the listener was stopped and temporary files removed.
- Container-to-host TLS with explicit CA trust and hostname verification for `dev.cstlogistic.co.id` was verified using a temporary self-signed test certificate; the listener was stopped and temporary files removed. This proves bridge routing and TLS client compatibility, not the production certificate deployment.
- The real existing worker token, read only from the consumer process environment and never displayed, successfully authenticated to the existing DEV broker: HTTP 200, `AWAITING_AUTHORIZED_WORKER_ATTESTOR`, project and credential ID/binding formats matched, while authorization, signing and dispatch all remained false.
- No real signed Owner envelope was submitted. No proof or DBA receipt was published.

## Owner UI nonce contract

The existing Owner-only Settings panel is the authorized signing entrypoint. Its response-shape validator now requires the 256-bit signed `nonce` field, rejects missing/malformed nonce, and displays/downloads only the updated public envelope. The panel tests cover both nonce rejection cases.

- Owner panel focused tests: 31/31 PASS.
- AI Platform TypeScript typecheck: PASS.
- AI Platform production build: PASS.
- The old envelope previously rendered in an open browser tab did not contain `nonce` and is not valid for the new verifier. Do not reuse it; refresh the DEV Settings page after the frontend is deployed and request a fresh Owner signature.

## Live DEV host service evidence (2026-12-01)

- Installed the DEV-only systemd unit and started it manually; it is static (no enable/install target) and is not configured to start at boot.
- Service is bound only to `172.20.0.1:18892` and serves HTTPS with the `dev.cstlogistic.co.id` certificate/key supplied through systemd credentials.
- Container OpenClaw → live Publisher TLS health request with the normal system CA and hostname verification: HTTP 200, `ready=true`.
- Container OpenClaw → live Publisher POST using the real worker token and an intentionally invalid `{}` envelope: HTTP 400 `PUBLISHER_ENVELOPE_INVALID`; request was rejected before broker handoff and the worker-attestation file SHA-256 remained unchanged. This proves TLS transport and endpoint fail-closed behavior, not a valid signed publication.
- The existing worker token separately authenticated to the DEV broker: HTTP 200 and the expected non-authorizing attestation-request packet. No token value was printed or copied into logs.
- In the service mount namespace, the DBA receipt, historical worker-attestation backups, DBA private-key file, owner reader credential, and host TLS private-key archive directory is inaccessible in the service mount namespace. The DBA receipt cannot be read or replaced by the service. The publisher's only application write target is the fixed worker-attestation filename; the parent directory is writable only because atomic rename requires directory access.
- Publisher remains manually started and is not enabled at boot. OpenClaw mounts, image and container remain unchanged.

## Tests

Run:

```sh
node --check deploy/ai-coding-standalone-dev/gpt02-worker-proof-publisher.mjs
node --test deploy/ai-coding-standalone-dev/test-gpt02-worker-proof-publisher.mjs
```

The isolated tests cover valid HTTPS publication/readback with normal certificate validation, refusal to create a plaintext server, TLS hostname mismatch, duplicate nonce, broker binding mismatch, invalid signature, expired evidence and malformed nonce. They use synthetic Ed25519 keys and temporary directories; no live keys, tokens, credentials, database or runtime service are used.

## Remaining gates

- Run the API TypeScript typecheck and existing GPT02 issuer/verifier/broker/DBA custody Vitest suites in CI.
- Validate that the DEV deployment's actual broker origin is `https://dev.cstlogistic.co.id` and that the worker token is valid for that route.
- Confirm the host Docker bridge gateway remains `172.20.0.1` at deployment time.
- Review the systemd unit and deployment installation/copy path.
- Run container-to-host transport tests with an ephemeral synthetic token/broker, without mounting custody.
- Review race handling, rollback and log redaction.
- Only after these gates pass may a separate exact-scope approval install/start the service in DEV. No automatic enable/start is part of this PR.

The DEV Publisher service is installed and manually running for transport validation. No valid Owner-signed envelope has been submitted; no worker proof or DBA receipt has been published, no reader credential/role changed, no compose/OpenClaw change or rebuild occurred, Nginx and PROD were not changed, and no dispatch occurred.
