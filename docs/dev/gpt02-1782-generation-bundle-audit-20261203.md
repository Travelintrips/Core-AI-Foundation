# GPT02-1782 CST-DEV — reviewed generation bundle audit

Scope: only the original CST-DEV GPT02-1782 reader generation source family.
This is an inventory and source-integrity gate, NOT a ready-to-run installer,
live reservation, issuer, Owner session or reader opening. Never touch PROD.

## Why this prerequisite exists

The original one-shot reader recovery used a source-pinned closed Nginx
configuration. The newer source includes a generation-specific boot/context
resolver, fallback and issuer observation contract, but the installed VPS
still contains the older single-generation guard files. Installing just
one new script without coordinating its partner hashes could break the
trusted closed-state boot or restore path. The CLI therefore cannot
authorize reservation when the complete source family has not been reviewed.

The new action is:

    gpt02_1782_reader_attempt.py audit-bundle

It is root-only, inspect-only and has no user-supplied source location.
It reads ten exact fixed paths without symlink traversal, checks root UID/GID,
regular/single-link type, exact modes and size bounds, compares each against
SHA-256 of the reviewed source bytes, and rechecks inode/timestamps after
reading. It emits only component keys as MATCHED, MISSING, MISMATCHED.
Even when all ten eventually match, the source cannot grant Owner authority,
issuer/private custody, lease/closeout, reserve, E2E, or job checkpoint.

## Actual VPS observation — 3 December 2026

CORE_SOURCE_FAMILY_INCOMPLETE: zero of ten component pins matched.

MISSING: context, nativeObservation, fallbackService, fallbackTimer.

MISMATCHED: boot, primary, readiness, fallback, negative, budget.

The missing instance service/timer are NOT the installed historical non-
instance fallback. Their filenames, source hash and generation identity
are distinct. Existing closed Nginx vhost SHA
65279449b8db413e3ff2f23c33290a87d4d47077235cdf1375cf119ed98e3e1c
is still the approved baseline; the live generation registry is absent.

## Coordinated installation design — not executed

1. Ensure all source and CI checks on the exact candidate commit pass, while
   PR #1922 remains Draft. Confirm the fixed root-owned release lock can be
   held and no other DEV deploy, reader window, native issuer or relock
   operation is active.
2. Stage exact reviewed files under a NEW root-owned, non-runtime directory
   with O_EXCL, fsync, single-link regular files and recorded per-file
   SHA. Keep a protected restore copy of every already-installed component.
   Never copy or expose service credentials or signer private keys.
3. Verify the boot -> context and primary/readiness -> boot source hash
   dependencies across the entire candidate bundle, not only the filenames.
   Verify all additional custodian/reader-loader, legacy backup/snippet and
   actual systemd dependencies, which this *ten-file* audit alone does
   not cover. Build a clear NO_GO report for missing prerequisites.
4. During a planned DEV maintenance scope, keep Nginx's exact Owner Ledger
   503 gate in place throughout any series of per-file atomic replacements.
   Multiple fixed installed paths CANNOT be swapped simultaneously, so
   never call this a physically atomic multi-file install. Use a bounded
   freeze, a rollback snapshot, no live opening, and fail-closed guards
   while the new matching files are being installed.
5. Reconcile exact installed hashes, root modes/inodes, original backup
   unchanged, disabled instance timers, no live registry, PostgreSQL
   reader/auditor NOLOGIN/limit0/zero sessions, fresh public HTTP503,
   and independent PROD identity/health unchanged. Roll back the DEV
   source family if any check fails.
6. Only after a separately authorized new Owner intent and signed worker
   publication is fresh may an actual one-shot reservation be attempted.
   Actual private issuer, lease/timer arming, authenticated positive
   HTTP200 + negative HTTP404, automatic close HTTP503, and relock are
   separate gates. No old nonce, old receipt, or consumed fence is reused.

## Current source-only test scope

The audit has no filesystem writes, subprocess launch, network, SQL, issuer,
credential loader, role alteration, systemd changes, Nginx reload,
or PROD access. Disposable unit tests cover exact SHA/mode, symlink and
hardlink, FIFOs, missing files, unprivileged admission denial and status
reporting. It is called by the existing read-only reader-attempt CLI;
the operational reserve, run-once, close and retire-closed phases remain
PHASE_NOT_IMPLEMENTED.
