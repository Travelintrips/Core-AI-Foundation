# GPT02-1782 — fixed root-only public source preflight (CST-DEV)

This is a source-only, read-only addition to the original GPT02-1782
reader-attempt controller. It reuses the existing authenticated restricted
PostgreSQL17 CST-DEV pooler SELECT from merged PR #1927 and the already
reviewed Ed25519 worker and issuer public-proof validator. It does not
perform a new Owner login or issue/refresh any credential.

The existing command has one additional non-mutating action:

    gpt02_1782_reader_attempt.py preflight --intent <UUID> --claim <UUID>

The two IDs are public one-use canonical publication identifiers, not
passwords. Neither can specify an arbitrary database, filesystem path,
URL, project, signer or role. The CLI rejects unknown arguments silently,
without logging attacker-supplied values.

## Admission checks

1. Exact protected root-owned CST-DEV Nginx 503 baseline, including SHA-256,
   byte size and exactly one closed gate. Real HTTP success is NOT claimed.
2. Strictly idle, no-active-generation registry; corrupt/fenced/partially
   retired generation refuses admission.
3. Root-owned 0600 fixed local public config, worker/issuer signatures,
   published worker copy and publisher mailbox. Publisher ACK verification
   must be explicitly enabled in the existing config; it cannot be skipped.
4. Existing Ed25519 signer pins and signed metadata including current
   worker+issuer time window and a headroom margin. Stale public proof
   refuses before opening any DB connection.
5. A single bounded, TLS-verified, transaction-READ-ONLY PostgreSQL17
   canonical row matching the exact provided intent+claim UUID, fixed
   project, worker credential ID/binding/nonce/digest and signed lifetime.
6. Clock/headroom checks and a second protected vhost/registry/config/proof
   readback to reject changes during the database roundtrip.

A successful public preflight returns a fixed, non-sensitive status
CURRENT_NATIVE_PUBLIC_SOURCE_ONLY. No raw credentials, keys, signatures,
password, environment contents, SQL error, or arbitrary CLI arguments
are emitted. The following fields remain explicitly FALSE:
ownerFreshSessionVerified, nativePrivateIssuerCustodyVerified,
readerRoleLeaseVerified, independentCloseoutVerified, executionPermitted,
reservePermitted, readerE2eVerified, jobCheckpointChanged.

## What is still missing

This action is not the operational reserve and cannot be used to infer
Owner or issuer-private authority. The existing reserve, run-once, close
and retire-closed actions remain PHASE_NOT_IMPLEMENTED; no live
registry is created, no timer is installed/armed, no database role or
Nginx state is changed, and no GPT02 bridge job is dispatched.

The old canonical UUID and claim are expired and must not be replayed.
An actual new Owner issuance still needs a current Owner login and
new signed worker/issuer/ACK evidence; that should not occur until
generation-bound independent closing and the operational one-shot
controller are ready. Full E2E still requires authentic positive Owner
HTTP200, dummy HTTP404, automatic close HTTP503, PostgreSQL NOLOGIN,
connection limit0, and zero sessions.

CI is pull-request-only, offline and uses synthetic Ed25519 fixtures and
a mocked native DB source. No secrets or network are passed to CI, and
the source is not deployed by this PR.
