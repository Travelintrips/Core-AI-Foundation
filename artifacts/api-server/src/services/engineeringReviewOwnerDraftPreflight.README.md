# CST-DEV #1947 — Draft-only Owner engineering review preflight

**NOT a working approval endpoint. DO NOT MOUNT THIS HELPER. NO GO.**

This review branch introduces an isolated, pure TypeScript preflight helper and synthetic unit tests. It deliberately does **not** change `app.ts`, `routes/index.ts`, any API router mount, database schema, RLS/grants, existing login, Owner sessions, worker/lease, application task status, CI workflows, deployment, or PROD.

## Objective

Prepare a minimal fail-closed *verification predicate* to help close the bootstrap circularity identified in Issue #1947, without forging an Owner approval before a valid authenticated approval channel exists.

The helper accepts only **server-trusted** configuration and verified callback ports. The external caller must never be permitted to supply the `server` or `review` fields directly from an HTTP body. It checks the CST-DEV-only feature flag, HTTPS origin, exact draft-only purpose, immutable source/design hashes, protected job conflicts, distinct technical reviewer/executor identity, current signed Owner session, freshness and role from a fresh DB lookup, and independently verified technical review proof.

The current real design-review recommendation for v4.1 is **REVISE**, so it fails the preflight intentionally. A positive *synthetic fixture* exercises proof logic only and returns `DRAFT_PREFLIGHT_ELIGIBLE`, **never** `APPROVED` or permission to merge, deploy, write to DB, dispatch, or change PROD.

## Explicitly not implemented

There is no route, handler registration, feature flag enablement, signed/one-time challenge, durable nonce store, audit ledger, owner decision receipt, downstream task-completion status change, release decision, or production behavior change. This helper is a candidate security predicate, not sufficient to record consent or bootstrap authorization.

A future approved design must independently verify Owner identity, challenge/CSRF, exact pinned digest, audit transaction uniqueness, idempotency and readback, actual backend DB role, and full writer/consumer regression scope. All implementation must await the authenticated Super Admin's explicit authorization using a suitable channel.

## Synthetic regression test

From the repository root, using the existing workspace dependencies:

```shell
pnpm --filter @workspace/api-server exec vitest run src/services/__tests__/engineeringReviewOwnerDraftPreflight.test.ts
```

This test never contacts DEV/PROD infrastructure, creates sessions, or writes any real approval. CI PASS is not implementation or target E2E PASS.

## Safety envelope

- Fixed baseline: `6581745a9149ef5d6998b9f8ece11c697f5dba9c`
- Owner approval: **NOT_RECORDED**
- Technical review: **REVISE**
- Implementation / release: **NO_GO**
- Protected: GPT02-1782, B001-06, Batch B001-01..05 historical PASS evidence
- No Codex, new AI provider, rebuild, PROD or database mutation

This PR should remain **DRAFT**, with no automatic merge and no deployment. Review source and tests independently before requesting additional scope.
