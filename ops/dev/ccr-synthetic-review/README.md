# CCR synthetic source review candidate

Isolated fixture-only package; not a runtime integration, migration release or deployment authorization. All users, identities, scopes, events and signing keys in tests are synthetic; keys are generated ephemerally. No real transcript, credentials, private evidence or production endpoint. SQL under `sql-fixtures/` is for disposable in-memory PGlite only; it must not be applied to any active database. No API routes, root workspace dependency, deployment workflow, or operational lifecycle changes are included.

## Reproduce
From this directory, with Node 22+ and npm:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

This candidate tests the capture, role boundaries, scoped grant lifecycle, expiry, deduplication, and readback contracts. It does not implement a real identity/scope/issuer broker, real PostgREST, UI integration, classifier, independently authenticated acceptance or a multi-backend concurrency proof. All ports remain unmounted and default OFF. Do not deploy or merge based on fixture results. Review sensitive SQL and authentication assumptions independently before any future integration proposal.
