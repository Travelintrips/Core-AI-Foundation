# GPT02 DEV — exact PR488-derived closed-vhost boot pin

**SOURCE-ONLY / DRAFT REVIEW. No VPS installation, Nginx mutation, service action, credential, database, worker, or PROD change is authorized by this change.**

## Provenance

- AI Task Hub PR #488 merge: `9fab724254bc9c8091a298fdcedfebaf93e04c44`. Its reviewed candidate changed exactly three upstream references from `127.0.0.1:18499` to `127.0.0.1:18181`; its exact output digest was `114637e53e5110ce962439677c94b6b5383518884d076493bc0ccc8f136720be`.
- AI Task Hub PR #509 explicitly leaves legacy successor OTP HTTP OFF and B001-06 worker/receiver/coordinator OFF; its DEV verify was cancelled and deploy jobs skipped.
- The reconciled candidate is derived from the PR #488 output by removing exactly the one `ai-task-dev-b00106-successor-otp.conf` include line. The candidate fixture is 51,641 bytes and SHA-256 `afd4b981ec636d9738940d324ada4b65e2cd0444bd16605b99adb07f61ccc424`.
- It retains exactly one B001-04 include, exactly one B001-05 include, both exact PR254 route blocks, and the exact full-vhost byte digest. The B001-06 successor OTP include is absent.

## Change

The boot precheck admits only this exact full-vhost digest, and only when the two existing B001-04/B001-05 snippet files pass their independent root-owned size/mode/SHA checks. Any byte drift, missing pinned include, or reintroduction of the B001-06 include remains denied. The restore guard's source pin is updated to the new boot source SHA `fe47c10714f857fbffd0160ad2bdc02ef8e61712b5ddc784b8f44b9893dc9656`.

## Validation boundary

Offline fixture regression checks the exact candidate and negative cases for drift, missing includes, changed upstream, and reintroduced B001-06 include. This is not a live boot-gate PASS or cutover authorization. The current VPS restore backup must be independently re-baselined to the candidate in a separately approved maintenance window; the existing backup mismatch must not be bypassed. The separate public-readiness and generation-install audit source bundle also retains its own existing source pins and must be reconciled before any installation.

## Review follow-up — PR2051 source-only

The follow-up regression matrix now exercises the exact 51,641-byte PR488 candidate through: matching boot snapshot acceptance; exact gate-to-comment restoration; primary restore/readback and the existing public 503 verification hook; rejection of an older canonical snapshot by boot, primary and fallback paths; fallback planning; and generation-bound boot closeout. It also loads byte-exact copies of the two production snippets as test fixtures and checks their pinned sizes, SHA-256 digests and metadata rejection paths.

The fallback, negative-window and closed-pin workflows now trigger on the boot precheck, restore guard, readiness dependency where applicable, candidate fixture, both snippet fixtures and the closeout test. The fallback and negative-window workflows execute the current include closeout matrix as a consumer regression. Latest local offline run after the snippet-fixture expansion: **251/251 tests PASS**.
