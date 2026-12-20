# UJI-10 / #483 — VPS mobile Owner approval (DEV only)

This is an opt-in extension of PR #2022's exact one-time QA grant, not a new worker, dispatcher, account, model allowlist, or B001-06 recovery. Production must never be armed.

## Owner workflow

1. Release only after the sensitive PR review, CI, exact-SHA DEV release gates and isolation checks pass.
2. Operator starts the reviewed, disposable VPS-only native runner from the existing local OpenClaw image, specifying the **approved DEV merge SHA**. No DELL, password, session cookie, or generic agent service credential is transferred to the VPS.
3. The native runner generates three independent 384-bit random secrets in memory. Only SHA-256 commitments and a bounded approval deadline are written to its restricted evidence directory. The reviewed release process must inject those *commitments*, not secrets, into **only** the DEV container. Keep the flag absent/off in persistent configuration and PROD.
4. After exact-SHA health and readiness checks, Owner opens `https://dev.cstlogistic.co.id/uji10-qa` on HP. This uses the existing Portal AI login (password or existing magic link); after magic-link sign-in, reopen that same DEV page. Owner explicitly clicks **Setujui pengujian DEV**.
5. Only the server-authenticated active internal Owner with changed password, the exact DEV host and same-origin POST may activate the pre-pinned hashes. Requests cannot supply hashes, roles, scopes, limits, tokens, or task IDs. The existing atomic fixed IDs prevent duplicate issuance and renewal. No credential material is returned to the browser.
6. The VPS runner polls read-only provider health; after both distinct QA principals are authorized for OpenAI only, it performs one synthetic delegation. Server-side budget stays 4 coordinator + 2 reviewer requests and 15 minutes from issuance. Global dispatch/safe workers/production workers and B001-06 reviewer issuance must be OFF.
7. Runner stops its isolated gateway and calls a narrowly scoped cleanup endpoint authenticated by the third independent proof. This endpoint can only disable the exact mobile-pinned QA rows, never authorize inference or impersonate Owner. Owner can also use the existing revoke endpoint from the page. Expiry remains fail-closed even if cleanup fails. No restart, reissue, or automatic retry of a model request or child assignment.
8. Independently verify result evidence, provider response, single child/session, final receipt and cleanup. #195 final ACK is retained; never redispatch #195. Quota classifier or a QA credit rejection is not proof of an actual upstream quota incident. Keep UJI-10 #11/#13 and #483 subtargets PARTIAL unless actual acceptance evidence justifies PASS.

## Configuration (names only)

- `UJI10_QA_OPENAI_GRANT_ID=uji10-483-20261220` (existing)
- `UJI10_QA_VPS_MOBILE_ENABLED=true` (temporary DEV only)
- `UJI10_QA_VPS_APPROVAL_EXPIRES_AT` (ISO time, no more than 15 minutes from approval readiness)
- `UJI10_QA_VPS_COORDINATOR_TOKEN_SHA256`, `UJI10_QA_VPS_REVIEWER_TOKEN_SHA256`, `UJI10_QA_VPS_REVOKE_TOKEN_SHA256` (distinct, exact 64-char hex commitments)

While the mobile mode is enabled, legacy plaintext issuance is denied. Missing/invalid/expired/duplicate commitments, wrong environment, wrong origin, incompatible global flags or non-Owner access fail closed. Existing Owner revoke remains available. Live CST-DEV has a narrow runtime INSERT RLS allowlist and previously rejected the mobile grant with HTTP 503. Before arming, verify the reviewed manual migration `scripts/migrations/20261220_uji10_mobile_qa_exact_insert_DEV_ONLY.sql` is applied to the independently verified CST-DEV project only. It adds a single exact mobile INSERT policy, not a grant or change to existing policies. Confirm zero pre-existing fixed QA identities, preserve RLS, and verify the disposable PG17 fixture before review. Never run the SQL on PROD or automatically at startup. Following the one-time run and revocation, remove only this new policy through the authorized database migration route. If an issuance response is uncertain, verify both fixed identities and audit before any further pairing; never reset or reissue an existing grant. Do not store plaintext tokens in GitHub, logs, shell history, browser, or persistent environment. Do not alter authorization settings to make the QA pass.

## Native runner

Source: `scripts/dev/uji10-vps-mobile-qa.cjs`. The runner must execute in a newly isolated disposable container, no host ports, no Docker socket, no shared/production volume or gateway, read-only code mount, tmpfs state/cache, nonroot image user, bounded CPU/memory/PID limits, no elevated permissions. Use the existing locally verified `openclaw-browser-node:2026.9.8` image only if its published locally validated digest matches the operator's preflight. Mount a new restricted writable evidence directory at `/evidence`. Use `--preflight` with network none, synthetic placeholders and no model requests; use `--expected-sha=<exact reviewed DEV merge SHA>` only after review. The live runner initiates no deployment or worker claim. It publishes the commitment file and waits at most 15 minutes for the exact release/Owner activation. If approval is not observed, it stops. Do not start it with an arbitrary SHA, on PROD, or when an earlier grant/runner is active.

## Evidence gates

- Synthetic route tests: authentication, role, same origin, host, flags, invalid body, expired/unpinned commitments, one-time fixed rows, hash-only persistence, proof-only cleanup with exact role IDs and hashes. Legacy budget/issuer regression must pass.
- Browser form: small-screen login, accessible explicit approval, no secret response, denied non-Owner/wrong host, clear uncertain/duplicate state.
- Live prerequisites: official PR review + all required CI, exact deployed DEV SHA and release evidence, verified PROD unchanged, prior DELL prompt cancelled, no duplicate grant. Owner approval through official browser page required.
- No production or B001-06 changes are granted by this document.
