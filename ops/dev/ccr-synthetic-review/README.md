# CCR isolated source-review candidate

HOLD / default OFF. Review-only files; no app import, route, migration integration, deployment configuration or live DB access. Never apply `exact-staging.sql` or SQL fixtures to an active database. The scope restriction is not an operational grant or proof of tenant isolation.

The Core candidate adds scope-bound advisory evidence, private broker composition, signed synthetic-only event and review checks, single-scope enforcement and negative tests. Pure identity test helpers are isolated fixtures with a non-operational provider issuer; they are not the deployed Hub binding or an authentication proof. No real identities, private database results, credentials, tokens, or runtime configuration are included.

Reproduce using Node 24:
```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
cd native-pg
npm ci --ignore-scripts --no-audit --no-fund
bash run-disposable-native.sh
```

The native Linux x64 PostgreSQL fixture starts a randomly named isolated loopback cluster with ephemeral SCRAM credentials, validates the cluster marker, then destroys the fixture. It checks actual separate PostgreSQL connections, concurrent deduplication, expired-claim denial after real advisory lock waiting, and revocation. This does not create or authorize any actual broker, grant, worker, or job. No merge/deploy. Independent current-head review and authorized DEV runtime verification are still required.
