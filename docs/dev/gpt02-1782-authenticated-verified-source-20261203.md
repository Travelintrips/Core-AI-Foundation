# GPT02-1782 — authenticated canonical source readback (CST-DEV)

**Source-only draft.** No reader activation, role/password change, new Owner
OTP, credential export, token rotation, Nginx mutation, dispatch, PROD probe,
migration, or live registry write is performed by this patch.

## Problem resolved in source

The published canonical intent lives in
`ai_platform.gpt02_canonical_publication_intents`, but the existing installed
worker's canonical `readback` endpoint returned only
`CANONICAL_READBACK_VERIFIED` plus `intentId/claimId/verifiedAt`. That is not
a trustworthy complete record for the VPS reader-generation reservation
preflight, which validates 21 exact native columns.

The new GET path
`/api/gpt02-reader-custody/canonical-publication/verified-source/:intentId/:claimId`
reuses the **existing** worker `requireAgentServiceScope("agent:presence",
gpt02CustodyCredentialBinding)`, fixed DEV host/origin and no-store response.
It accepts no JSON body, extra query, caller-selected credential or owner ID.

The server's existing `canonicalPublicationTransaction` reads the exact
21 columns `FOR SHARE`; only `VERIFIED` rows for the original claimant are
eligible. Before and after independent file readback, the service rechecks the
current DB Owner role, credential active state/binding, issuance audit, ACK
signature/age, unchanged envelope, and expiry of the original <=60s
canonical authorization. Missing, stale, mismatched, or ambiguous evidence
fails closed. This GET **does not** claim, verify, insert audit, alter state,
or extend the original expiry.

A successful response contains `state:
CANONICAL_VERIFIED_SOURCE_READBACK`, an exact native `intent` projection,
and literal `readerE2eVerified=false`, `signingPermitted=false`,
`dispatchPermitted=false`. The output is **not a signed credential, not an
Owner Ledger E2E receipt, and not independent authorization to open Nginx**.

## Boundary and next steps

Only Core's installed worker should request this GET over its existing
authenticated TLS transport. A caller-provided copy of the response is
untrusted. A future runner must preserve genuine transport provenance,
independently validate the exact published Ed25519 worker/DBA envelopes
against root-owned pinned public keys, ensure strict native role lease and
primary+secondary closure, verify a fresh actual Owner Google session, and
burn the intent in the generation registry with a durable one-use fence.

The existing operational `reserve`, `run-once`, `close`, and
`retire-closed` CLI mutation phases remain **disabled**. The consumed
revision 3 command and previous failed GET are not replayed. E2E remains
BLOCKED until a real positive HTTP200, negative HTTP404 and successful
automatic/fallback closeout + zero database sessions have been independently
recorded.

Focused API service/route tests run offline; the PR must pass CI Verify and
GPT02 canonical-publication gates before any DEV release consideration.


## Existing OpenClaw worker transport, read-only

The existing `deploy/ai-workers/external-agent-supervisor.py` has a new
`canonical_verified_source_http(intent_id, claim_id)` helper. It uses the
already installed `TOKEN` and fixed `dev.cstlogistic.co.id` HTTPS CA,
refuses caller-controlled host/URL/path/query, rejects redirects without
reading their bodies, bounds signed public metadata to 8192 bytes, and checks
exact 21-column shape plus claim identity/expiry. It does **not** persist the
result, print the token, call the publisher, start a background job, or touch
the live generation registry. Its structural check is not signature proof;
the separate pinned Ed25519 native verifier remains mandatory.

The existing automatic publication loop and once-only tombstone are left
unchanged. The helper must only be called by a separately reviewed and
bounded native controller after worker-authenticated canonical publication.


## Public proof binding (source-only)

The additional gpt02_1782_verified_source_binding.py verifies that an
exact 21-column CANONICAL_VERIFIED_SOURCE_READBACK response matches the
nonce/digest, claim, immutable generation context, actual signed worker
attestation, native signed issuer receipt and publisher mailbox ACK. It
reuses the independently pinned Ed25519 verifier and rejects stale or
altered proof, including false readerE2eVerified, signingPermitted or
dispatchPermitted flags.

The return type explicitly has authenticated_transport_proven=false,
live_owner_authorization_verified=false, issuer_private_custody_verified=false,
reserve_permitted=false, reader_e2e_verified=false and
job_checkpoint_changed=false. This is deliberate: JSON inputs can be forged
unless obtained inside a separately verified worker-to-Core transport, and
public signatures do not establish the private custody/lease or fresh
Owner presence. The root-only operational reserve caller remains disabled.

The offline worker-in-container execution proposal was not activated or
installed: direct container command execution was not permitted by the
terminal's access control. No token was accessed, no running container mount
was changed, and the unapproved temporary probe file was discarded.
