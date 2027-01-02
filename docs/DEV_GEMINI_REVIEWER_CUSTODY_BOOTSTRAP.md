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
