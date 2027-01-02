# DEV Gemini reviewer custody bootstrap (source only)

Scope: exact PR #2089 candidate 2ea4c62e766892fe49da1a570130b47420bc5cdd,
canonical develop 5ce99133c403f8bc6fd86fee0a97bbcbde86c638, SOP 1.2.1.
The candidate imports its existing verifier, delivery and sender contracts,
then splits existing context/grant verification so it precedes reservation.
No new external ledger. The authoritative AI Core PostgreSQL database is the
intended destination; **do not apply this migration to a live database** until
the independent sensitive-change review, DEV migration authorization,
preflight and rollback plan are verified.

- Dedicated purpose table, unique run and nonce for the lifetime of the row;
  an expired immutable row is a tombstone, not reusable authority.
- DB clock checks signed expiry (expiry cannot be extended by caller); writer
  cannot supply reservation ID or commit stamp. Stamp denotes insert time,
  not proof of commit; receipt can only be produced after commit/readback.
- Dedicated writer, reader and restricted audit NOLOGIN roles; no membership or
  login provisioning. FORCE RLS and canonical audit insert in one transaction.
  Preflight checks inherited privileges; separately verify actual role
  memberships, PUBLIC grants and unrelated existing policies on the authorized
  target before applying. No role may mutate previous rows.
- Repository is an internal service primitive; separate database sessions
  validate role and time and deny conflicts, rollback and readback mismatch.
  Signed readback is a separate internal primitive with pinned signer and
  peer identity, no signer loading, socket listener, request route or grants.
  Only an independently provisioned official ledger service may instantiate it.
- No credential input, provider invocation, live receipt, worker activation,
  new IAM grant, or protection changes. Canonical trusted workflow candidate
  deliberately fails closed; its presence is not protected delivery readiness.

Tests: `python3 -B -m unittest discover -s scripts/dev -p 'test_cst_gemini_reviewer_*.py'`
and `scripts/vps/test_gemini_reviewer_custody_pg17.sh`. The latter uses an
existing PG17 image where available, network none, private temporary Unix
socket, disposable data and no live DB. Signed readback test uses ephemeral
fixture keys and mocked peer, not an official or native review receipt.
DeepSeek R16 advisory is non-authorizing.

Remaining hard gates: distinct exact-HEAD human review, required CI, official
merge authorization; then authorized service deployment and authenticated
context/grant/ledger provisioning with independent trust pins, real peer
identity and same-session broker barrier. Only after official E2E credentials
custody verification may Gemini native review, advisory, OAuth and callback
acceptance proceed. No PROD or PR #2089 merge.

## Follow-on runtime adapter (still fail-closed)

The independently authorized service must construct the admission coordinator
with immutable operator-provisioned context, grant and ledger public pins,
distinct non-root broker/receiver/authority/ledger IDs, separate writer and
reader connections, and the fixed private Unix endpoints. No caller may
supply a trust pin, authority envelope, DSN or peer identity.

The new source client for the authority resolver expects the official service
to look up exact run/source/workflow evidence and independently read back Git
and artifact identity; it is not an issuer or a fallback to request data.
The separate signed ledger RPC accepts a reservation lookup only, authenticates
kernel peer before processing, reads the committed row with its dedicated
reader, and returns the signed canonical reservation envelope. The broker
fetches twice on separate sockets and verifies the established same-byte and
signature contract. The original receiver socket must remain waiting without
early bytes or disconnect; database time is rechecked immediately before
returning reservation evidence. No response authorizes credential retrieval.
A committed immutable row is retained after any post-commit failure.

These are source adapters, not deployed services. There is no listener
installation, actual key/role provisioning, authority issuer, credential
retrieval, authorization frame or workflow activation. The official service
must provide independently authenticated context/grant and real source
readback, peer namespace/ACL verification, signer isolation, installation and
protected broker-side or same-live-session delivery under separate runtime
authorization. The delivery barrier must recheck peer, live session, expiry
and one-shot state at the actual credential handoff (this source does not
cross that barrier). No fixture signature is a native review receipt.

PG17 disposable QA now requires the final PostgreSQL PID 1 and private Unix
socket plus successful query; timeout is explicit. Previous temporary init
postmaster detection could race with shutdown on CI. No active DB is involved.
