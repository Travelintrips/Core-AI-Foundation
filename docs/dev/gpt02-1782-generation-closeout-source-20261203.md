# GPT02-1782 CST-DEV — generation-bound closeout source integration

**Scope:** source / CI only for project `xssrfshdrtdfupgqwfdw` and Issue #1782. Parent is the staged signed reader lifecycle source in draft PR #1922, with older closeout provenance in draft PR #1920. No live runtime file, systemd unit, timer, credential, database role, Owner session, bridge command or PROD environment is changed by this source branch.

## What this source change can do

- The fail-closed boot guard loads an exact-hash-pinned generation context from the fixed root-owned registry and closes only the matching generation snapshot; if the pointer is damaged, the boot admission fails, rather than silently falling back to a historic unrelated snapshot.
- The primary guard binds a one-attempt transient `systemd-run` timer to the immutable generation ID and context SHA. Its operation fence uses `O_EXCL`. The timer is one-shot, with explicit `AccuracySec=1s`, `RandomizedDelaySec=0` and 30-second arm delay; a 90-second hard deadline **is not proven** from this model.
- The primary transient unit is hardened (no new privileges, restricted system files, fixed Nginx write path, namespace and resource limits). It can only close the exact generation.
- The secondary fallback template is explicit close-only, fixed instance bound, normally fires after 110 seconds as defense-in-depth, has no Install target, and **cannot** substitute for the 90-second primary bound.
- The independent read-only negative-window and timer-budget diagnostics inspect the same generation/primary source pins. The public-custody readiness applies the existing signed worker, issuer, mailbox and lease-observation checks, but never grants execution.
- Original B004/B005 snippet hashes and legacy closed baseline remain pinned. Offline tests reconstruct the complete original Hub283 boot source and verify its byte-for-byte SHA has not changed except for explicitly added generation functionality.

## Important unimplemented gates

The source is **not deployable live by itself**. The generation writer `reserve` and actual `run-once` are still disabled in the existing reader-attempt CLI; independent authentic database intent read, native fresh Owner authorization, exact generation creation/lease/receipt proof, and safe completion workflow must be implemented and reviewed first.

No code in this branch publishes a worker proof, issues a DBA receipt, changes `ALTER ROLE`, starts a service, opens Nginx, or reuses a consumed canonical intent. Opening a 90-second live window is **not authorized** by source CI success. Real positive HTTP 200 and negative HTTP 404 have not passed.

## Verification expectations

- Targeted local source tests: **315** offline unit/compatibility cases PASS as root, including generation-only restoration, corrupt/mismatched pointer refusal, immutable timer fence, and preservation of the old boot body.
- Separate PR-only CI invokes the same suite unprivileged and with isolated root fixtures in a disposable hosted runner. It does not dispatch a deployment or use PROD.
- The current public gate must remain HTTP 503 JSON/no-store, role `gpt02_owner_ledger_reader_1782_dev` must remain NOLOGIN/limit0/0 sessions, and the live generation registry must remain absent until a complete reviewed live operator protocol exists.

## Exact source pin family

| Source | SHA-256 |
|---|---|
| `scripts/vps/gpt02_1782_attempt_context.py` | `2545fae8aa4e00f4bf335be1fe90ce426a48e32575d3592c1c362b0cf6e1a96e` |
| `scripts/vps/gpt02_1782_failclosed_boot_precheck.py` | `e448d371230bfebb6c8b713f7d09ab0e83c1682ff18806068666951742ddd76b` |
| `scripts/vps/gpt02_owner_ledger_nginx_restore_guard.py` | `d87f3dcc272e0c82d5b40965ff0408facb99c764e0332f8dc7915b7238909479` |
| `scripts/vps/gpt02_1782_close_only_fallback.py` | `289e7aecc0beaea4545f263dbcc36171f46b0720f140d5579d1cdb6193e5cc9d` |
| `scripts/vps/gpt02_owner_ledger_fresh_readiness_readonly.py` | `663d04d5b9ecd51330360514fa9b4fc0c18f910b4c80d57014ef428e6814f8b8` |
| `scripts/vps/gpt02_1782_negative_window_v10_readonly.py` | `dd194c18cfff314a8a0ffd6829401348c194d61c2be1ef47eeb48f57c27775e6` |
| `scripts/vps/gpt02_1782_primary_timer_budget_readonly.py` | `4daed19973f9d1f4274b210f40ce873ac93ad25eda286e86b9341650b808cacc` |
| `scripts/vps/gpt02_1782_signed_evidence_preflight.py` | `7354d97ffe668ab925671ac80959b742068c4e37e3e86c771cd68a1f3f657de3` |
| `scripts/vps/gpt02_1782_native_custodian_observation_readonly.py` | `8b3bba88070d98d887020c16660173d0f8d091278d8f56ec6ae65d5c024e95ba` |


## Exact-format disposable reservation rehearsal (additional source tests)

`gpt02_1782_disposable_registry.py` now writes the **real generation resolver disk
layout** under root-owned `/var/lib/.test-gpt02-reserve-*` only, never under
the operational registry `/var/lib/gpt02-1782-reader-attempts-dev`.
It creates a durable intent fence before snapshot and pending/active pointers,
fsyncs each step, serializes concurrent writers with an inode lock, and tests
every crash boundary. A source-only test proves the native
`resolve_active(purpose="boot")` and `resolve_fenced_bound` can read the
completed fixture. A failed/partial fixture is not retried or silently removed.

This **does not** establish a trusted canonical DB-origin proof, actual Owner
authorization, sourceHash provenance for a live window, runtime credential
lease, issuer, or automatic-close guarantee. In particular, the ordinary CLI
still rejects `reserve`, `run-once`, `close` and `retire-closed`. No
disposable result can grant authorization, and neither real gate nor role
is changed by these offline tests.
