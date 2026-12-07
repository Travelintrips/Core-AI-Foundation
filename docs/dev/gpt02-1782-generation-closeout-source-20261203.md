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
| `scripts/vps/gpt02_1782_attempt_context.py` | `66fb302b4b4b22fba5d9dc19f6cfecd1e702b3c950834afbe3edd6a984f76287` |
| `scripts/vps/gpt02_1782_failclosed_boot_precheck.py` | `3acc06aada7f139280ba7d80296e00699b4c004ecf9edf698fe84ca9fac18d90` |
| `scripts/vps/gpt02_owner_ledger_nginx_restore_guard.py` | `67813c266d7aab9dfff3395cee3b645f8d9d1c0c4591199a2be34e07cd8281fe` |
| `scripts/vps/gpt02_1782_close_only_fallback.py` | `9e091afa110e8b6e543a0e6985ccc2ba62df08cc39c1b07c2973b2f302bc3d4a` |
| `scripts/vps/gpt02_owner_ledger_fresh_readiness_readonly.py` | `c7dd31c804f6ba4cb0ec5fec3fd4c1b0d6e71cc8768e6d447294f442c2c92bd5` |
| `scripts/vps/gpt02_1782_negative_window_v10_readonly.py` | `38d495475f223c059fb1b22d6e6aaa0ad79c84375ac63b80c38c5901b7152d23` |
| `scripts/vps/gpt02_1782_primary_timer_budget_readonly.py` | `4daed19973f9d1f4274b210f40ce873ac93ad25eda286e86b9341650b808cacc` |
| `scripts/vps/gpt02_1782_signed_evidence_preflight.py` | `ddff8e89e9ca0b2e867008528ecf1b5f6b2b0870e40b4f4de22f3973267f20af` |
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

## Crash boundary hardening — orphan intent fence

An O_EXCL fence can be durable while the matching generation directory has
not yet been created. The prior _assert_no_orphan scanned generations/ but
could classify the root as idle when only an unmatched entry in used-intents/
remained. The resolver now requires exact equality of the generation UUID set
and the permanent fence filename set before accepting a fully closed/retired
idle registry. A missing/unsafe fence directory, rogue file, or unexpected
UUID rejects admission; it never reuses the old intent or authorizes the
legacy boot branch.

Root-only fixture cases verify crash-after-fence, mismatched extra fence
after a retired generation, and missing fence directory. Exact source hashes
were revised to preserve the entire context/boot/guard pin chain. These
changes are source-only, not live registry mutation or permission to open
the reader.


## Terminal closeout order (disposable only)

The independent disposable retirement implementation writes an immutable
terminal.json record (the exact native terminal schema with
readerE2eVerified=false and jobCheckpointChanged=false) and fsyncs it BEFORE
removing pending.json and active.json in that order. After both pointers
are removed, the existing resolver recognizes a terminally retired
generation as idle, but the used-intents UUID fence remains permanently
present and refuses replay.

All crash points before/after writing terminal or removing either pointer
are tested. Interrupted closeout never silently resumes, erases a fence,
chooses another generation or claims actual ledger completion.

This test module ONLY accepts root-owned /var/lib/.test-gpt02-reserve-*
fixtures. It does not verify real HTTPS 503 or zero PostgreSQL sessions:
an input evidence hash is not authority. The live operational CLI keeps
retire-closed (as well as reserve and run-once) explicitly disabled.


## Retired history and next intent (disposable sequence)

A second **different** intent can be appended only after the prior
generation has an immutable TERMINAL_CLOSED record, both active/pending
pointers are absent, and the native resolver verifies all historic
generation UUIDs match permanent used-intents fences exactly. The
disposable reserve writer no longer treats valid retired history as an
unresolved active window.

The disposable closeout verifies every previous generation and fence,
refuses a damaged terminal, missing old fence, active pointer, or reused
ID, and preserves the complete append-only record. In a two-generation
fixture, both generations close and become idle, but attempts to
replay either consumed intent continue to be denied.

This is source-only compatibility logic. It is NOT proof of a new
Owner intent, signed native issuer receipt, authenticated transport,
90-second enforcement or a completed live Owner Ledger GET.
Operational reserve/run-once/retire-closed remain disabled.


## Generation-bound secondary closure modeled within the 90-second lease

The historical, non-instance legacy fallback remains at 110 seconds and
cannot be accepted as the 90-second gate. The separate, still-uninstalled
generation-bound gpt02-1782-close-only-fallback@.timer candidate now
starts at 25 seconds (AccuracySec=1s, zero randomized delay). Its matching
instance service has a 55-second start timeout and 5-second stop timeout.
The static modeled total is 25+1+55+5 = 86 seconds, giving four seconds
of theoretical headroom under the 90-second role lease.

The independent read-only checker
gpt02_1782_secondary_closeout_budget_readonly.py refuses source drift,
late timers, changed instance identity, unsafe ExecStart, extra service
precommands, auto-install targets, and relaxed systemd filesystem guards.
No running host unit is replaced or armed by these source changes.

A model is not a real-time guarantee. PID1 scheduler pauses, Docker/host
load, lock contention, nginx reload duration and the independent PostgreSQL
lease can still exceed this calculation. Moreover, the secondary can start
before the 30-second primary. This requires a later real supervised
window rehearsal with a fresh Owner intent, native issuer, positive/negative
HTTP readback, and exact close/relock evidence. The operational
reserve/run-once/retire-closed CLI remains disabled.
