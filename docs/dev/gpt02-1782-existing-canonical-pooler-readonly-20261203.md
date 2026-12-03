# GPT02-1782 CST-DEV — authenticated existing canonical DB row, read-only

**Scope:** strict CST-DEV public-intent evidence source for future explicitly
reviewed Owner Ledger reader recovery. Not permission for a reader window.
No new credential, database role, key, password, OAuth session, GCP secret,
signer, private publisher or deployment mechanism is created.

## Existing control plane reused

The already provisioned /opt/core-ai-dev/.env.dev contains the DEV pooler
connection. The source uses gpt02_1782_attempt_context.read_root_file
to read it via root-owned, no-follow, stable-inode, mode-0600 descriptors.
No URL, user, password, or other secret is accepted from CLI arguments or
displayed. The connection identity is SHA256-pinned by username and fixed
to the exact CST-DEV Supabase pooler/port 6543 and postgres database.
Unrecognized URL parameters or changed database/hostname are rejected.

It reuses the existing Supabase root CA (root-owned 0644, pinned public
fingerprint) for sslmode=verify-full; it does not use insecure SSL fallback.
The driver already exists on the authorized VPS. No package was installed
or host configuration changed.

Once connected the code starts an explicit BEGIN READ ONLY, applies
SET LOCAL statement_timeout='5000ms' and lock_timeout='2000ms', and
verifies this transaction remains read-only. The pooler ignored the
connection-level timeout hint, so the explicit transaction-bound SET LOCAL
is essential. The effective role is checked: NOT superuser, NOT BYPASSRLS,
NOT CREATEROLE/CREATEDB/REPLICATION, and must have SELECT on the fixed
private canonical table. The server major version is pinned to PostgreSQL17.
It then issues exactly one parameterized 21-column SELECT for the supplied
canonical intent ID and exact DEV project and state VERIFIED, without any
DML/DDL. Every connection is rolled back and closed.

The existing gpt02_1782_native_canonical_binding.py composes the native
readback with independent Ed25519 worker/issuer proof, mailbox ACK, exact
nonce/claim/credential binding and immutable generation context. Its result
still explicitly denies Owner-session authority, private issuer custody,
reader lease, timer arming, Nginx opening, reservation and checkpoint change.

## Verification

- Local synthetic adversarial tests: 15/15 PASS for the native source
  and public signed composition, including bool-as-version, future
  verification times, wrong role/privilege, wrong database/host/CA,
  expired intent, forged proof, duplicate env variables, wrong claim,
  backdated clock and redacted failure.
- A separate live, genuinely READ ONLY, root-controlled CST-DEV test on
  December 3, 2026 connected through the already provisioned identity and
  verified TLS/role limitations. It queried the previously consumed
  canonical intent 35698828-28d1-46d9-8223-5cd82aa50364: the module
  returned CANONICAL_INTENT_NOT_FRESH without exposing credentials or
  granting any authority, exactly as intended.
- CI tests are entirely mocked in a disposable GitHub runner without
  /opt/core-ai-dev/.env.dev, real database connections, or secrets.

## Still required before any real Owner Ledger GET

An actual current Owner internal session must publish a fresh, one-use
canonical intent through the already existing Core DEV credential page.
Fresh signed worker/issuer public receipts and publisher handoff must pass.
The operational reserve, run-once, close, and retire-closed still
reject; the new DB transport is not a substitute for the explicit root
operator, native DBA lease, independent generation-bound timers, real
positive HTTP200 and dummy negative HTTP404, close/relock and zero sessions.

**Do not auto-merge/deploy as a real reader controller.** The legacy consumed
backup and old receipts are preserved, and PROD is never queried or touched.
