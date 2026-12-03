# GPT02-1782 CST-DEV — Unified Recovery Plan

**Status: PLAN ONLY — no source/runtime/database mutation is authorized by this document.**

Scope:
- Core-AI-Foundation issue #1782, GPT02 CST-DEV
- Supabase project `xssrfshdrtdfupgqwfdw`
- Authorized VPS `srv1792369`
- Canonical worker candidate `openclaw-vps-main`

Out of scope:
- PROD, Task190 activation, Phase B, dispatch activation, signer activation, private-key access/export, role/password changes, relock execution, RLS/grant changes, Nginx gate opening.
- Replaying the consumed v9 Owner one-use authorization.
- Reusing command/revision 3 or inventing revision 4.

## 1. Executive decision

Do not perform piecemeal fixes. Build and validate one coordinated recovery release with a single dependency graph and cross-component acceptance suite. Keep the Owner Ledger Nginx gate at HTTP 503 throughout preparation and testing. A live E2E window is a separate, explicitly authorized operation and must not be inferred from a code-review approval or a ChatGPT message.

## 2. Evidence snapshot

The following is the latest directly observed state from the audit; values can change and must be re-read immediately before any authorized action.

### Runtime and gate
- OpenClaw worker container: running / healthy.
- GPT02 boot precheck: `GPT02_BOOT_GATE=PASS_GATE_CLOSED`.
- `nginx -t`: PASS.
- Public Owner Ledger foreign-UUID GET: HTTP 503 with `GPT02_LEDGER_READER_NOT_PROVISIONED`.
- Exactly one GPT02 Owner Ledger location and one fail-closed return-503 gate were observed.
- Current vhost SHA256 at the latest audit: `c374469b7acfc95ed63179a184d10bd0503bd48e8da4e43dae0d08d3f2d51d06`.
- Current installed boot-guard SHA256: `abd1335997045fa6e73377889da35fda1562b9e7b33c8e6b6b2a80b9f7299727`.
- Nginx remains active. No reload/restart was performed during this audit.

### Public custody proofs
- Two distinct Ed25519 public-key pins validate.
- Latest issuance audit event: ID `697667`, worker attestation digest `dacc64c4de9dfe23dbceeff9641e0a2863c49f1dfa61f95749f00fb97befb4c6`.
- The latest issuance and all 19 inspected issuance events were recorded as `delivery=response_only` and `activeProofPublished=false`.
- Runtime worker-attestation file hash remains `dcb19c35d986eeb082ccef0b0156a573b55f7bd138db3f8d62781843fdb06e35`.
- Runtime issuer-receipt file hash remains `1e8a44cc27adb4cc5f325142203f43c5980d6b99a6a5bf8b81c723ce13d8fa70`.
- Readiness reports valid signatures and pins, but worker and issuer freshness fail, public custody is not current, and worker–issuer binding is false.
- Do not assume the response-only attestation can be safely copied into runtime. Publication must be implemented/used through the approved custody publisher contract, with independent verification.

### Owner authorization
- Three GPT02 Owner Approval challenges were found.
- Zero fresh, approved, unconsumed challenges.
- All three are expired or consumed.
- Zero approved decisions.
- The previous v9 one-use approval is consumed and must not be replayed.

### Reader Custodian / database
- Reader role `gpt02_owner_ledger_reader_1782_dev`: LOGIN true, expired, connection limit 1, non-superuser, non-BYPASSRLS, no CREATEDB/CREATEROLE/replication.
- Owner Approval tables retain RLS and FORCE RLS. Reader has schema USAGE, no CREATE, no table-wide SELECT or write privileges; column projections are limited to the required columns (14/17 challenge, 10/11 decision).
- Direct PostgreSQL transport from VPS most recently completed credential-free TLS/hostname verification successfully. This proves transport only, not authenticated reader login.
- Reader Custodian last observed failure: `CUSTODY_DBA_PROBE_FAILED`.
- A historical custody evidence event exists (receipt ID `8bc14a43-f657-43da-91ef-9721562dcce6`) but records `readerE2eVerified=false`, `credentialGenerationChecked=false`, `authorizationGranted=false`, `dispatchPermitted=false`. Do not count it as a current authenticated-reader DBA receipt.
- The exact cause of the generic probe failure remains unproven. Diagnose from a fresh, authorized, redacted stage-by-stage probe; do not weaken its TLS, native identity, read-only, privilege, or expiry checks.

### Task183 auditor
- Auditor role `dev_gpt02_relock_catalog_auditor`: `rolcanlogin=false`, expired, no superuser/BYPASSRLS/CREATEROLE.
- Auditor systemd service last reported exit 3.
- Auditor timer is masked (`/dev/null`).
- The `gpt02_guard.relock_task183_preparer()` function exists, owned by postgres, SECURITY DEFINER, fixed `search_path=pg_catalog`, and its source hash matched an allowed hash in the installed auditor source at audit time.
- Existing writer/reader cleanup functions exist with restricted ACLs. No relock function was executed during this audit.
- Auditor source maps connection/custody failures to exit 3. The expired NOLOGIN role is a concrete blocker, but do not assume it is the only blocker; inspect all role, credential-generation, TLS, source-hash, ACL, and runtime gates together before planning a single authorized recovery.

### Bridge/checkpoint
- No new structured PARTIAL checkpoint was found with all of `jobId`, `revision`, `summary`, `nextStep`.
- Historical command `135c45d9-6329-4748-a86a-f9acc4d154b2` is completed and has `DELIVERY_CONFIRMED`; it is a wake/delivery command associated with `openclaw-dell-chatgpt-wake-dev`, not proof of GPT02 E2E completion.
- Do not resend that command or create a fictitious revision 4.
- Distinguish bridge delivery status from verified E2E job completion.

## 3. Integrated implementation workstreams

These workstreams must be designed and tested together before a coordinated release candidate is declared ready.

### WS-A — Canonical worker identity and bounded assignment
1. Verify the actual canonical VPS principal from the trusted runtime registry.
2. Reconcile VPS, DELL and any PC worker identities; do not conflate them.
3. Verify exact assignment for `GPT02_RELOCK_CST_DEV`, Owner/delegator, tenant, project, DEV environment, allowed operations, expiry, nonce/replay prevention and revocation.
4. Keep coordination/read-only scopes separate from any security-changing operation.
5. Do not grant general admin, arbitrary host commands, secret access, production deployment, Git push/merge, signer or dispatch permissions to the worker token.
6. Require a distinct cryptographically verified Owner authorization bound to each security-changing action and target.

Acceptance: a read-only source-of-truth query proves the canonical principal and active assignment; mismatch, expiry, revocation, replay, wrong tenant/environment and missing Owner authorization fail closed.

### WS-B — Attestation publisher and independent readback
1. Trace the existing issuance API and custody publication interfaces; do not create a second gateway.
2. Define one atomic publication contract: exact worker principal, credential ID/binding, attestation digest, issuer identity, not-before/expiry, target project/path and audit correlation.
3. Validate both pinned public keys and the worker signature before publication.
4. Publish only through the authorized publisher identity; signer private keys remain in their protected signer service.
5. Use atomic replacement, root-owned file/mode checks, fsync and race-resistant path validation as already required by custody code.
6. Independently read back the active runtime proof and verify byte digest, signature, target, freshness and credential binding.
7. Re-read the worker proof before issuing a DBA receipt to prevent time-of-check/time-of-use changes.

Acceptance: active runtime digest exactly matches the authorized attestation digest; independent readback verifies signature, principal, project, credential ID/binding, expiry and nonce; audit says active publication true. No response-only event is counted as publication.

### WS-C — Reader credential lifecycle and DBA Custodian
1. Diagnose direct PostgreSQL transport and authentication separately. The latest credential-free TLS pass is not authenticated reader proof.
2. Identify the exact reason the native reader probe failed using redacted, stage-specific diagnostics: connect, TLS/hostname, native `session_user/current_user`, database, default read-only, transaction read-only, backend SSL, role flags, schema/table/column privileges, RLS/FORCE RLS and lease freshness.
3. Keep the exact native role, database, direct TLS verify-full and pinned CA unless a separately reviewed transport decision proves an alternative meets every existing hard requirement. Do not deploy PR #1847's Supavisor alternative while backend `pg_stat_ssl.ssl=true` is not proven.
4. Renew/provision a bounded reader lease only through the authorized DBA/custodian workflow after fresh Owner authorization and current worker attestation.
5. Keep connlimit=1, non-superuser, non-BYPASSRLS, no write privileges, minimum lease and default read-only.
6. Issue the independent DBA receipt only after a genuine authenticated probe passes. Receipt must bind the exact worker attestation digest, credential ID/binding, reader role, project, path and validity window.
7. Verify the sealed credential exists with correct owner/mode without reading or exporting its contents.

Acceptance: actual authenticated native PostgreSQL session verifies all gates; DBA receipt signature verifies and references the exact active worker digest; sealed credential remains protected; no secret is exposed.

### WS-D — Task183 auditor recovery
1. Keep the auditor timer masked while auditing and testing.
2. Verify the installed auditor source hash against the reviewed repository artifact.
3. Diagnose why the auditor role is NOLOGIN/expired and identify the approved lease lifecycle. Do not use ad-hoc ALTER ROLE/password changes.
4. Verify exact source hash, owner, SECURITY DEFINER, fixed search_path, ACL and execution privilege of the Task183 preparer function.
5. Test auditor logic against disposable PostgreSQL 17 fixtures, including role expiry, wrong owner/hash/ACL, wrong project, unavailable database, session cap, stale lease, and rollback.
6. Preserve the no-signing/no-dispatch contract. Do not invoke relock or preparer during a read-only audit.
7. Only after a distinct exact-scope authorization may an approved DBA lifecycle issue a bounded auditor credential/lease and run its read-only preflight. Timer activation is a separate decision, never an automatic consequence of service PASS.

Acceptance: audited source and function contract match; authorized login/preflight passes; all negative tests fail closed; recovery receipt is independently verified; no unauthorized relock/dispatch occurred.

### WS-E — Owner authorization and E2E orchestration
1. Prepare a fresh one-use Owner challenge only after worker, publisher, reader and auditor prerequisites are ready.
2. Bind it to the exact DEV project, worker principal, manifest hash, action, target UUID/test case, nonce and short expiry.
3. Obtain Owner approval in the official UI/signing path. A ChatGPT message or verbal "lanjut" is not a cryptographic signature.
4. Arm independently verified rollback before any bounded Nginx test window.
5. Run the signed foreign-UUID negative test only after all preflight gates pass.
6. Verify HTTP 404, expected JSON, no-store, authenticated actor and matching audit evidence.
7. Restore HTTP 503 immediately and verify the exact closed configuration and boot guard.
8. Revoke/expire the reader lease and confirm zero remaining sessions.

Acceptance: one complete authenticated E2E trace with matching Owner challenge, worker, issuer, DBA receipt, request, browser result, rollback and restored 503.

## 4. Integrated CI and release gates

Before a coordinated DEV deployment, the single release candidate must pass:

- Typecheck, lint, build and complete relevant CI.
- Positive and negative tests for worker identity, assignment, signature, freshness, binding, publisher, replay and revocation.
- Atomic publication race/symlink/ownership/mode/digest tests.
- Reader transport and native-role identity tests.
- TLS hostname/CA/backend SSL tests; no client-TLS-only substitution.
- Default read-only, transaction read-only, exact role flags and column-level least-privilege tests.
- Reader lease expiry, connection limit, credential-generation and receipt-binding tests.
- Task183 auditor source hash, function hash, ACL, NOLOGIN/expiry and failure-path tests.
- Owner challenge expiry/consumption/replay/wrong-scope tests.
- End-to-end negative foreign UUID, rollback and 503 restoration tests.
- Explicit proof that no PROD, signer, dispatch, RLS/grant mutation or general privilege expansion is introduced.

No deployment occurs if any gate is skipped, inconclusive or merely delivery-confirmed.

## 5. Coordinated execution sequence

1. Freeze the evidence snapshot and record exact source/runtime hashes.
2. Produce one integrated source design and dependency graph covering WS-A through WS-E.
3. Implement all source changes in one coordinated candidate branch; do not create piecemeal live fixes.
4. Run the complete isolated regression suite and resolve all failures before declaring the candidate ready.
5. Obtain code/security review and all required exact-scope Owner/DBA/operator approvals.
6. Deploy only the reviewed candidate to CST-DEV with Nginx remaining HTTP 503.
7. Perform a read-only post-deploy proof of source hashes, service health and all preflight gates.
8. Only after explicit fresh authorization, run the bounded authenticated E2E and automatic rollback.
9. Verify restored HTTP503, zero sessions, expired/revoked temporary leases and complete evidence.
10. Report PASS only when every acceptance criterion is supported by actual evidence.

## 6. Stop conditions

Stop and preserve HTTP 503 if any of the following occurs:
- Unknown worker principal, expired/revoked assignment, wrong environment/project or replay.
- Missing or invalid Owner authorization.
- Invalid signature, stale attestation, mismatched credential binding or missing independent readback.
- Reader authentication, native role, TLS/backend SSL, read-only, privilege or lease checks fail.
- DBA receipt missing, stale, invalid or not bound to the current worker digest.
- Auditor role/function source/ACL/lease mismatch.
- Rollback cannot be independently armed and verified.
- Any unexpected Nginx vhost/boot-guard hash or unrelated config drift.
- Any proposed shortcut requires secret disclosure, private-key access, broad privilege, RLS weakening, signer/dispatch activation or PROD changes.

## 7. Explicit non-goals

- No rebuilding OpenClaw, DELL, WA gateway or existing healthy workers.
- No replay of command `135c45d9-6329-4748-a86a-f9acc4d154b2`.
- No invented revision 4.
- No private-key read/export or AI-generated signature.
- No ad-hoc role/password changes, relock, timer unmask/activation or Nginx gate opening.
- No merge/deploy of PR #1847 under the observed backend TLS incompatibility.
- No PROD, Task190, Phase B, signer or dispatch activation.

## 8. Final definition of done

GPT02-1782 is complete only when:
- Canonical OpenClaw VPS identity and bounded assignment are independently verified.
- Current signed worker attestation is atomically published and independently read back.
- Worker–issuer binding and freshness are true.
- Native reader login, TLS, least privilege, read-only and bounded lease are verified.
- Independent DBA receipt binds the current worker digest.
- Task183 auditor passes its authorized preflight and recovery tests.
- Fresh one-use Owner authorization is consumed exactly once for the exact E2E action.
- Foreign UUID negative E2E returns the expected HTTP 404 with JSON/no-store evidence.
- Rollback succeeds, HTTP 503 is restored, temporary leases expire/revoke, and zero sessions remain.
- All evidence is correlated to the same job/attempt/command; delivery completion alone is insufficient.

**Current disposition: PARTIAL / NO-GO until the full definition of done is met.**


## 9. Source-level reconciliation (follow-up audit, 2026-12-02)

The source tree already contains a deliberately separated worker-attestation issuer and a custody verifier. Therefore, "Publisher missing" must be stated precisely:

- Existing Owner-only issuer route: `POST /api/ai/agent-runtime/credentials/:id/custody-attestation`.
- It validates a signed Owner session, Owner role, exact DEV host/origin, credential ID and expected purpose-derived binding.
- The issuer signs with the protected worker-attestor key and records a durable issuance audit.
- The route explicitly returns the signed envelope as public evidence only. Its source comment says later authorized custody installation is separate; the audit intentionally records `delivery=response_only` and `activeProofPublished=false`.
- The existing runtime verifier reads only fixed protected paths for worker and DBA public envelopes, checks current authenticated service-token ID/binding, both signatures, freshness and the reader mount metadata.
- The existing DBA Custodian independently verifies the worker proof, authenticates the dedicated reader, checks TLS/native role/read-only/least privilege, and then signs/publishes the DBA receipt atomically.
- The coordination broker grants only four bounded coordination actions; it is not a publisher, DBA provisioner, role mutator or signer.

Consequently, do not add a second generic issuer or duplicate the existing worker issuer. The missing/unfinished integration is the **authorized proof handoff/publication lifecycle** between the existing Owner issuance response and the fixed protected runtime proof file, plus its independent readback and evidence correlation. Any implementation must preserve the separate issuer domains and the existing DBA Custodian as the only publisher of the DBA receipt.

### Source paths inspected

- `artifacts/api-server/src/routes/gpt02-reader-custody-worker-issuer.ts`
- `artifacts/api-server/src/services/gpt02ReaderCustodyWorkerIssuer.ts`
- `artifacts/api-server/src/services/gpt02ReaderCustodyAttestation.ts`
- `artifacts/api-server/src/services/gpt02ReaderCustodyVerifiedAdapter.ts`
- `artifacts/api-server/src/routes/gpt02-reader-custody-broker.ts`
- `artifacts/api-server/src/services/gpt02ReaderCustodyDbaIssuer.ts`
- `artifacts/api-server/src/services/gpt02OpenClawReaderCustodyPolicy.ts`

### Corrected implementation boundary

1. Keep the Owner worker issuer response-only. Do not silently turn its HTTP response into a runtime file write or imply that issuance equals publication.
2. Implement/complete a separate, explicitly authorized, narrowly scoped handoff mechanism for the already-signed worker envelope. It must verify exact principal, credential ID/binding, source digest, target path, expiry, nonce/replay and revocation before atomic publication.
3. The publisher must not access either private signing key and must not be able to create a DBA receipt, provision credentials, change database roles, or dispatch work.
4. After publication, independently read the fixed runtime file and compare its canonical digest/signature with the exact Owner-issued envelope. Record a non-secret publication receipt/audit with the same correlation identifiers.
5. Only then may the existing DBA Custodian run its own separately authorized probe and issue its own DBA receipt. Do not merge the two issuer identities or bypass the native TLS/backend SSL requirement.
6. Preserve all current fail-closed runtime checks. The current worker proof and issuer receipt remain stale until the full chain is legitimately renewed.

This correction narrows the source work and prevents duplicate issuer implementations. It does not change the evidence snapshot or authorize a live publication.


### Host-side publication service inventory (read-only VPS audit)

The authorized VPS inventory contained the existing Owner worker-attestation issuer/key-loader, runtime verifier inputs and separate DBA Custodian, but no dedicated GPT02 worker-proof publisher systemd unit or publisher executable was identified by the bounded name/path inventory. This supports the source-level finding that issuance and DBA receipt publication exist while the worker-envelope handoff to the fixed runtime proof path is not represented as a dedicated installed publisher service.

This inventory is a bounded name/path check, not proof that no publisher implementation exists anywhere on the host. Before implementation, reconcile the full deployment manifest and mount ownership. Do not infer permission to install/start a publisher from this finding.


### Host-to-worker handoff transport finding (read-only runtime verification)

The actual container `ai-workers-dev-openclaw-work-consumer-1` has only these mounts:
- `/app/external-agent-supervisor.py` (read-only bind)
- `/var/lib/consumer-state` (named volume)

It has **no mount** for `/run/credentials/gpt02-reader-custody`. The host custody directory is root-owned mode 0700. No dedicated GPT02 worker-proof publisher systemd service was found in the bounded systemd unit inventory. The public Owner Ledger gate remains HTTP 503.

This means a publisher cannot be implemented as a simple write from the OpenClaw container, and the API container must not be granted broad host filesystem access. The worker container must not receive root access or a bind mount to the whole custody directory.

Before coding the handoff, select and test one narrow transport contract:
1. Prefer a host-owned, root-run, one-shot publisher endpoint with a narrowly scoped Unix socket or authenticated private transport. The endpoint accepts only the signed public worker envelope, validates the exact fixed target, pinned issuer signature, active credential ID/binding against a fresh authenticated DEV broker request, freshness, nonce/replay and revocation, then atomically writes only `worker-attestation.json`.
2. If a Unix socket is selected, the socket must be mounted alone into the worker container (not the custody directory), with a dedicated unprivileged group/ACL and peer-credential checks. This requires an explicitly reviewed compose change and container recreation; do not assume the existing OpenClaw container already has this socket.
3. If a private HTTP transport is selected, bind only to the dedicated Docker control network/host-gateway interface, authenticate the caller using the existing worker token and verify its live token generation through the DEV broker. Do not expose the endpoint publicly or add a reusable root/admin token.
4. Do not persist the envelope in a generic audit table or use the worker token alone as proof of Owner approval. The Owner-issued signature is the approval evidence; the worker token proves current credential possession. Both must match the same credential ID/binding.
5. Publication must be idempotent for the same digest and reject stale/replayed or conflicting envelopes. It must not touch `issuer-receipt.json`, the reader credential, PostgreSQL roles, Nginx or dispatch.

This is a design dependency, not an authorization to install a socket, add a mount, create a service, expose a listener, or publish a live proof. The implementation PR must include isolated tests for transport authentication, token rotation/revocation, replay, wrong target, invalid signature, path/symlink/race resistance, atomic write and independent readback.
