# GPT02-1782: preserve the current DEV include through bounded closeout

Source candidate for Core `a439e1e56462ca773ef6722481d561071b13a284` (PR1919).
Scope: GPT02 CST-DEV, Issue #1782, Supabase `xssrfshdrtdfupgqwfdw`.
This package makes no live change and grants no custody, Owner, reader, Task183,
signing or dispatch authority. A source/test result is not reader E2E PASS.

## Concrete compatibility failure

The independently deployed Hub PR280 recovery include is part of the current
closed DEV vhost. Hub PR281 admitted its exact bytes without opening the protected
Owner Ledger location. The installed boot precheck is therefore valid for the
current **closed** configuration; its changed hash is not itself an authentication
failure.

Core's older restore/readiness code still pins the previous 6,986-byte boot
source. Its fallback additionally expects active mode0644, while the reviewed
current vhost is root0600. The historical PR254 backup omits the new include.
Simply relaxing a size/hash check or restoring that old whole vhost would not
provide a compatible bounded rollback.

Verified source provenance:

- [Hub PR280](https://github.com/Travelintrips/AI-Task-Hub/pull/280), merge
  `3bc328c07c1084d8c222b2debfabf83d17fd56e1`: exact additive snippet.
- [Hub PR281](https://github.com/Travelintrips/AI-Task-Hub/pull/281), reviewed head
  `52fb4d994a25455a17f5de8f5f772dfb2c3be8ce`, merge
  `d27668f1cba6e1c7460aa66d5831f1341ca64897`: exact closed-pair admission.
- Installed operator records:
  `/etc/ai-task/recovery-handover-20261203-dell/boot-admission-install-receipt.json`,
  SHA256 `e5ff033a1d84e11b3620b6139199234468bac77668b2b84697edac152ceee2cd`;
  follow-on `boot-admission-route-activation-receipt.json`,
  SHA256 `504f764be82812f81df0fec3ddc9d9a57206b1a2d1c99eb8669b8e8b009bcd0b`.
  They record exact-scope Owner chat approval, installation at 07:22 UTC and
  activation at 07:23 UTC on 3 December 2026. They expressly do not claim a
  cryptographic signature. These local operational records are not worker/DBA
  attestations or Task183 authorization.

| Public input | SHA256 |
| --- | --- |
| Hub281 boot source installed before this candidate | `a1c5d978e7dd73175141c0ab9dd9d7406ad65393b20ffc7d1182e502d043d899` |
| Current closed vhost, 50,740 bytes | `bdefed9bf4f35c6dc12a5c1bcb0d51dc7960c22fa02f843603fef6396a97ba60` |
| PR280 snippet, 3,268 bytes | `dbdd62263288ad8e7738924a7f8097cf43910ed1e9e7657de70a9fc88c9fd6e7` |
| Historical PR254 backup, 50,671 bytes | `c374469b7acfc95ed63179a184d10bd0503bd48e8da4e43dae0d08d3f2d51d06` |

## Changes and invariants

The candidate preserves the reviewed Hub281 canonical admission and adds a
fixed **window backup** path plus consistent closed-state snapshot binding.
An isolated regression reverses only those explicit window-binding edits and
requires exact equality with the upstream SHA above.
All old snapshot/four-upstream rules and the B001-04 full-vhost plus snippet
admission remain unchanged. The snippet still requires exact bytes/hash/size,
safe root metadata, one link and stable descriptor/path identity; an invalid
snippet cannot fall through to an older allowlist.

The historical file remains
`/etc/nginx/dev-ai-task.gpt02-1782-guard-backup.conf`.
The new one-window snapshot is
`/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf`.
Boot precheck, primary restore and fallback share that new path.
Preparation uses O_EXCL, mode0600 and fsync, and refuses an existing snapshot.
The historical path is explicitly refused by prepare/restore. It is never
overwritten, deleted or reused as the current window baseline.

For the PR280 vhost, primary restore requires the exact fresh snapshot after
replacing the single opening comment with the single closed gate. The fallback
and reboot guard require the same exact equality, including when either side
contains the current include. A canonical older vhost cannot silently replace
the PR280 snapshot even while already closed. This preserves the independent
include and all other current bytes. The previously supported legacy upstream
transition tests remain valid.

The pure `permitted_closed_to_open` helper checks the exact fresh snapshot and
round-trip equality. It returns bytes only: it does not open the gate, arm a
timer, reload Nginx or confer permission. All operational executors remain
close-only. The authorized root operator owns any bounded opening.

Fallback accepts only root0600 or root0644 active metadata, preserving the
current root0600 file through atomic closeout. Group/other writable modes,
symlinks, multiple links and changed files remain rejected.
Source-size bounds expand only to accommodate the new exact SHA-pinned source;
they never admit arbitrary code.

## Candidate source pins

| Source / root deployment target | Candidate SHA256 |
| --- | --- |
| `gpt02_1782_failclosed_boot_precheck.py` → `/usr/local/sbin/gpt02-1782-failclosed-boot-precheck.py` | `83adf6d6cb94eab7598b9d885614b8eeaebd35d2f7e019e447ec85a10a8e08a7` |
| `gpt02_owner_ledger_nginx_restore_guard.py` | `5c35ca1d508ea13b0e6a5a435a9067bb3a466effa3fa61f242c3f457a875e19d` |
| `gpt02_1782_close_only_fallback.py` | `237cdbe923d7d7def22978750e23e1c3eddc226d9c21f09f93497db088dfe4b9` |
| `gpt02_owner_ledger_fresh_readiness_readonly.py` | `22924c7fd36fdf3e913d13746489b1ef4ba8889fba4a1f24946c61e26defae44` |
| `gpt02_1782_negative_window_v10_readonly.py` | `be652a03bb8dd0425dde2ad40c70bdbb7d3a46e853b1468fcfab500e97a53fb7` |

Other listed scripts retain their basenames under `/usr/local/sbin/`.
All runtime code must be installed from the reviewed candidate as root-owned
mode0700. Do not install this source by replacing only a checksum constant in
an older live script. The boot/primary/fallback chain must agree before any
window is armed. The shared app, historical backup and Nginx unit remain separate.

## Operator sequence after existing authorization and source review

1. Verify current closed vhost, exact snippet, installed source and preserved
   historical backup. Establish exclusive maintenance of this shared DEV
   configuration; concurrent external edits and PID1 operations are not an
   atomic filesystem transaction.
2. Stage/review the complete candidate family; atomically install the approved
   boot source and its pinned consumers while the gate stays closed. Verify
   source hashes and pure closed-state checks. No reload/restart is necessary
   merely to verify code installation.
3. Verify fresh real worker proof/ACK, independent issuer receipt, native
   credential custody, dedicated reader lease/login and genuine signed Hub
   Owner session through their existing mechanisms. These are separate gates.
   Readiness examines absence of the **new** window snapshot; the preserved
   historical file is expected to remain present.
4. Use the primary guard's existing `--arm` path once: it creates the fresh
   snapshot and arms its early 30-second close-only timer, with actual
   AccuracySec=1s and RandomizedDelaySec=0 verified from PID1. Do not call
   `--prepare` first and then `--arm`: O_EXCL deliberately rejects reuse.
   Independently arm/verify the authorized fallback according to its existing
   unit. Its 110-second timer is not the primary 90-second bound.
5. Immediately before the authorized opening, recheck the timer, current bytes
   and fresh snapshot. Use only the exact single-gate transformation; the
   caller must atomically preserve root0600. The pure helper proves byte
   reversibility, not live authorization or a timing guarantee.
6. In the existing native Hub UI at
   `https://dev-ai-task.cstlogistic.co.id/gpt02-owner-approval`, use
   **Baca keputusan challenge asli**. The installed client performs the bearer
   GET with `credentials: "omit"`; browser navigation directly to the API does
   not supply this authentication. Do not extract or display the session.
7. Invoke the existing primary close-only restore promptly on success, failure
   or unknown read outcome; independently verify effective HTTPS503/no-store,
   the exact current closed digest and include, and unchanged historical bytes.
   Boot precheck restores the same fresh snapshot before a later Nginx start
   or refuses startup on missing/unrecognized inputs.
8. Retain the snapshot as evidence. A second `--arm` cannot silently reuse or
   overwrite it. Any separately authorized archival for another window must
   preserve the historical file and occur only after verified closeout.

Timing models and synthetic reboot tests are not a live host reboot, hard
real-time guarantee, signed approval or reader E2E result. Host failure can
delay recovery. The primary timer remains early; the operator must collect
actual timer, closeout and reader evidence before reporting the bounded window.

## Validation

Targeted source regression suite: **145/145 PASS as root and non-root**, including 20 new integrated
compatibility tests and the existing boot, restore, fallback, reboot, custody
diagnostic and negative-window checks. New coverage includes exact fresh
snapshot creation, no historical inode/byte changes, round-trip opening bytes,
primary/fallback/reboot agreement, downgrade refusal in both directions,
root0600 preservation, missing/stale backup,
unknown edits, modified/missing snippet, unsafe modes, symlink/hardlink and FIFO.
A previous test that assumed the runner was non-root now models the rejected
non-root uid explicitly, so it cannot enter maintenance on a root test runner.

Tests use disposable files and mocked service/HTTP boundaries. No live
configuration, timer, role, credential, approval, command or checkpoint is
created by the suite. Existing GitHub DEV source workflows run the new fixture.
Job `GPT02-1782` remains open until genuine E2E evidence; delivery of revision3
and source PR completion are separate observations.
