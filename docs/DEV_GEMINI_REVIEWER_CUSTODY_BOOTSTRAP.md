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

## Managed PostgreSQL 17 migration ownership preflight

CST-DEV read-only catalog preflight found an audit-table/schema owner with
CREATEROLE and BYPASSRLS but not SUPERUSER. The exact original migration failed
on an equivalent isolated PG17 migrator at audit function ownership transfer;
the transaction rolled back. The correction creates the trigger and revokes
PUBLIC EXECUTE before transferring ownership, then temporarily grants the migrator explicit
SET membership in the dedicated NOLOGIN audit role and grants schema CREATE
to that new function owner. Both temporary privileges are revoked in the same transaction; pre-commit guards deny lingering
SET/INHERIT membership, the explicit self-granted membership, unexpected
function owner or PUBLIC EXECUTE. The inherent CREATE ROLE ADMIN-only grant
(and the migrator BYPASSRLS attribute) is administrative, not runtime
authority; the disposable test verifies no SET or inherited access through
those memberships and no privileged attributes on custody roles. Existing checks
continue to deny schema CREATE and cross-purpose privileges.

The disposable PG17 script now runs superuser baseline, equivalent non-superuser
regression, and injected failure after temporary grants with full rollback.
These are source/fixture checks only. No live migration, administrative
credential extraction, runtime provisioning, deployment or protected delivery
is authorized by this correction. The separate exact-candidate runtime mandate
and preflight remain mandatory.
## R64 — single bootstrap protected publication and broker-side handoff (source only)

Owner business decision R63: Issue #2077, comment 8305663779.
The existing grant already binds run, source, workflow, policy, approval digest,
isolation and peer identities, with attempt 1 and a maximum 300-second TTL.
Do not introduce another Owner approval store or general-purpose queue.

The source-only publisher uses independently authorized service-owned directory
FDs and identities, publishes artifacts from authoritative source readback,
and publishes signed context/grant only after the existing AuthorityLookup
verifies both signatures, fixed distinct trust pins, exact artifact digests
and time. Directories are exclusive per exact run reference, files are
exclusive/no-follow, writes are synced and completed files/directories are
read-only. Partial publication is a tombstone and must be reconciled, not
replayed. This implementation is not a context/grant signer or a proof that
an official issuer exists.

The new broker-side handoff consumes the existing AdmissionCoordinator
reservation (including independent two-read signed ledger evidence), then
rechecks the same waiting AF_UNIX peer and DB-clock expiry before retrieval
and again before handing a bounded mutable credential buffer to a
service-owned protected sink. It does not send credentials to the SSH
receiver or return a native receipt. Backend errors are redacted and the
owned mutable buffer is overwritten in finally; Python does not guarantee
erasure of copies held by external providers. A failed or uncertain handoff
does not replay the committed reservation.

The actual independently provisioned fetch/sink must additionally enforce the
same scope and deadline at the real provider/sink effect, return independently
verifiable acceptance, and be bound to the exact approved DEV principal and
resource. No provider credentials, signer keys, service accounts, actual
issuer, protected runtime socket, service mount, IAM grants, release or
activation exist by virtue of this candidate. The original deliver() and
canonical workflow remain explicit HOLD. Do not claim actual E2E or Final
ACK from fixture tests.

## R70 — purpose-bound enrollment adapter (source only)

The R68 live CST-DEV catalog readback established that the existing immutable
reservation table, forced RLS, distinct NOLOGIN roles and restricted audit
function are already present. There was no installed operational login
membership, active purpose-bound reviewer credential, reservation, or socket.
Do not repeat the migration or create a new approval/ledger store.

The new enrollment gate composes with the existing `AdmissionCoordinator`.
The separately approved service must use `AdmissionCoordinator.from_enrollment`
with immutable, service-owned dependencies; the new factory rejects a missing
or wrong gate without falling back to the prior source-only constructor.
The wire request still has only the previous exact run/source/workflow fields.
Before resolver or reservation, the gate obtains a canonical custodian-signed
attestation from an independently authenticated reader; a fourth, distinct
public trust pin must be provisioned outside the request. It binds the approved
technical custodian and independently established service principal, exact
source/workflow/artifact digests, policy/approval/isolation digests, fixed
DEV reviewer/profile/purpose, existing writer/reader roles, all three fixed
socket endpoints, separate receiver/broker/authority/ledger UID/GID pairs and
the distinct context/grant/ledger pins. The independent installation reader
must read actual authorized principal, role membership, pins, protected
identity/socket configuration and policy, not echo expected inputs. Missing,
revoked, mismatched or changed readback denies before reservation. Both
readbacks and both attestation reads must agree; the existing DB clock bounds
a fresh attestation to at most 300 seconds, and the verified operational grant
must not outlive it. The actual signed context is checked against enrollment
before the existing one-shot ledger reservation. The attestation is fresh
machine evidence about a one-time enrollment, not a renewed business approval,
a substitute grant, a native review receipt or a new persistent approval store.

This candidate is deliberately inert: no custodian trust root, actual issuer,
enrollment service, signer backend, protected installer/readback, credential
resource or service account is created here. The service-owned readers must
independently verify revocation and actual effects. In particular a protected
handoff still needs effect-time scope/deadline/acceptance checks; a fixture
signature, attestation or reservation is not an operational receipt. The
canonical delivery workflow and `deliver()` remain HOLD. The legacy
constructor remains solely for the previous source-only adapters/fixtures;
the official enrollment route must not call it without the gate. No new
endpoint, role grant, DB migration, socket, runtime activation, PR #2089 merge
or PROD change is authorized by this delta.

R70 tests: new isolated enrollment contract and affected existing runtime
fixtures; no live database, issued credentials, native Gemini E2E or Final ACK.


## R101 — enrollment attestation issuer (source only)

SOP_READ: CST Global Development SOP v1.2.1 and communication SOP v1.1
at canonical baseline f7be6a707cb3e1c57147657a32a08ea54617de1a;
repository AGENTS.md at parent d7b2ed0ace42ea4726653cbf9f6ea71839c3e53f.
Resource-first: extend this existing candidate, not the pinned PR #2081 or
#2085 source or their OCI artifacts.

`EnrollmentAttestationIssuer` implements the missing issuer-side attestation
contract, not a machine-enrollment installer. It accepts no wire inputs.
The protected technical mandate digest is distinct from the business approval;
the independently authenticated mandate reader must validate actual mandate
provenance, authorized scope, validity and revocation. The installation reader
must observe actual enrollment, identity, role membership, pins and policy.
Neither reader may echo expected scope or accept request-controlled data.
The isolated signer must independently enforce the same mandate, exact scope,
revocation and deadline at the signing effect; this module never loads a key.
The issuer bounds validity to the existing 300-second maximum and the mandate
expiry, verifies the returned signature and repeats both independent readbacks.
A changed or invalid readback or signing failure is fail-closed. The signer
must not itself publish an attestation; only successful returned bytes may be
published through the authorized protected reader. Serve the same immutable
signed bytes for the consumer's two reads; do not call issue() independently
on each EnrollmentGate attestation read.

No technical mandate, actual login membership, enrollment, signer backend,
socket, release grant, credential, native review receipt, operational E2E or
Final ACK is created by this patch. The existing canonical HOLD remains.
Real custodian installation and authenticated effect-time backend checks remain
mandatory. Tests use synthetic fixtures only, never operational evidence.

R101 QA: isolated exact-parent VPS archive plus the two new Python files,
Python cryptography 41.0.7, full reviewer suite 154/154 PASS, including private
socket fixtures. Official exact-head CI and independent review are still required.
