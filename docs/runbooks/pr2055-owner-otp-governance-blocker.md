# PR #2055 — Owner OTP governance blocker

Status: NO_GO / RELEASE HOLD. No Owner OTP implementation is retained in this PR.

## Local verification performed on DELL

A local-only candidate based on the historical CST-DEV Owner OTP prototype was temporarily assembled and tested. Its disposable checks reported:

- Owner OTP unit tests: 58/58 PASS.
- Offline role/SCRAM guard tests: 14/14 PASS.
- PostgreSQL 17.12 disposable schema, RLS, V2/V3 transitions and security negative gates: PASS.
- PostgreSQL 17.12 core-store E2E: PASS for challenge issue, wrong OTP attempt accounting, UUID normalization, receipt HMAC readback, wrong/tampered key rejection and replay denial.
- HTTP router E2E: PASS for host/session denial, CSRF/origin/input validation, issue and memory delivery test double, OTP confirmation, receipt readback and exactly-one receipt/replay denial.
- API TypeScript project check: exit 0 using `allowImportingTsExtensions` and `skipLibCheck`.
- `git diff --check`: PASS.

All tests were synthetic. The disposable PostgreSQL cluster was stopped and removed. No real SMTP, Owner session, OTP delivery, receipt issuance, active database, worker, receiver, runtime configuration, merge, deployment or PROD operation occurred.

## Governance conflict found in official CI

After the candidate was pushed to PR #2055, the official `Verify Issue1947 isolated Phase0 cutover source` workflow failed at `test_issue1947_standalone_retirement.py::test_retired_sources_are_absent`.

The repository's `scripts/vps/dev_source_only_release_gate.py` explicitly holds the historical Owner OTP path families, including:

- `artifacts/api-server/src/engineering-owner-otp*`
- `artifacts/api-server/src/routes/engineering-owner-otp*`
- `artifacts/api-server/src/services/engineeringOwnerOtp*`
- `artifacts/api-server/scripts/security/engineering-owner-otp*`
- selected historical Owner session and standalone-isolation test files.

This is an explicit retirement policy. Renaming these files, weakening the test, or changing the denylist to make CI green would bypass governance and is not authorized.

The candidate commit `baa557ab4f3ab1fae589de300921f563ffef8d8b` was therefore reverted in full. The local branch now contains only a governance record; the cleanup commit must be pushed to the existing PR #2055 branch. No additional PR is created.

## Current blockers

1. OpenClaw Advisory Evidence still fails with `MISSING_OR_DUPLICATED_OPENCLAW_RECEIPT`; its immutable checker reports reviewer provenance/signature unverified and Owner design approval absent.
2. The historical Owner OTP implementation is explicitly retired by the Phase0 source gate. No active authorized Owner OTP route/receipt issuer is available in this PR.
3. Any new Owner receipt mechanism requires a separately authorized design and governance path that does not resurrect or rename the retired prototype.
4. Owner approval on the previous SHA `253667b5f1b0c1f3d352c7565297704611941d60` does not approve a later cleanup HEAD. Owner must review the exact new HEAD after it is pushed.

## Non-actions and release boundary

- PR #2055 remains OPEN.
- No merge or deployment.
- No database migration or mutation.
- No SMTP send or real OTP.
- No Owner receipt or OpenClaw receipt fabricated.
- No worker/receiver activation or runtime configuration changes.
- No PROD changes.

Decision remains `NO_GO` until the retired-source governance conflict is resolved through an authorized path and a genuine OpenClaw receipt is accepted by the immutable checker.