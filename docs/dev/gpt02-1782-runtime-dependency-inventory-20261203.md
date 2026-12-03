# GPT02-1782 CST-DEV — observed dependency inventory (NON-AUTHORIZING)

Date: 2026-12-03. This is a read-only observation on VPS `srv1792369`, not an approved install manifest, deployment instruction or E2E receipt. Do not touch PROD.

## Confirmed installed dependencies

| Context key / relationship | Actual installed path or effective state | SHA-256 observed | Interpretation |
| --- | --- | --- | --- |
| `custodianBundle` candidate | `/usr/local/sbin/gpt02-reader-custodian-start.py` (root 0755) | `62287d453a83c6d47dd4ed9acb202da229a8bf61c6664c4a3c56bd505ef16076` | Observed, **not** an approved generation pin |
| `mountGate` candidate | `/usr/local/sbin/gpt02_superadmin_reader_mount_gate.py` (root 0644) | `2fadd277611b476743693dabbc85f4f48fc6d53da9825604e660337323fa4d31` | Observed, **not** an approved generation pin |
| `custodianUnit` candidate | `/etc/systemd/system/gpt02-reader-custodian.service` (root 0644) | `7667012242a7f56ae3d9f5e46fa5f5ffb88e97b5d4f8a72d4464a8ee490f1990` | Inactive at observation |
| `custodianDropIn` candidate | `/etc/systemd/system/gpt02-reader-custodian.service.d/10-readonly-reader-namespace-bind.conf` (root 0644) | `983692e127cd546ec901204cd1277205ce5b3f80d18548e7b5fffc38c34fae72` | **Active** systemd drop-in, as confirmed by `DropInPaths` |
| historical copy, **not active** | `/etc/systemd/system/gpt02-reader-custodian.service.d/10-readonly-reader-namespace-bind.conf.before-custody-output-bind` (root 0600) | `ca2a6b66ad29a780c9f0aaeb7396cc61725098ab010551ccd5aa8c4aa3d1893c` | Not eligible to substitute for effective drop-in |
| credential loader unit | `/etc/systemd/system/gpt02-owner-ledger-credential-loader.service` (root 0644) | `9802cf5433c26848f2e398fc0c666cd18fbf7700c0a1df11164a783ebbf4d246` | Active at observation; mapping to context key still requires review |
| closed Nginx active + backup | `/etc/nginx/sites-enabled/dev-ai-task.cstlogistic.co.id` and `/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf` (root 0600) | `65279449b8db413e3ff2f23c33290a87d4d47077235cdf1375cf119ed98e3e1c` each | Identical closed baseline; fixed dummy Owner Ledger decision path HTTP503 + no-store |

Legacy `gpt02-1782-close-only-fallback.timer` active; this is **not** the new per-generation `@.timer`. New generation registry absent.

## Not yet attested

The authoritative context defines seven uncovered source hash keys: `wrapper`, `loader`, `mountGate`, `custodianUnit`, `readerLoaderUnit`, `custodianBundle`, `custodianDropIn`. Candidate path names above are **hypotheses grounded in installed naming**, not verified mappings. Especially `wrapper`, `loader` and `readerLoaderUnit` require definitive runtime path, source bytes and approved reference hashes, not guesses.

Historical predecessor pins (`legacySnapshot`, `historicalSnapshot`, `openerSource`, `issuerSource`, `issuerAttempt`, `issuerResult`, `b004Snippet`, `b005Snippet`) also remain independently unverified. Merely observing a file or a digest does not establish signer custody, Owner session, lease permissions, timer success, approved installer manifest or an executable credential path.

## Safe gate and follow-up

1. Independently establish approved source identities and exact pins for **all** seven keys, the eight predecessors and effective unit/drop-in source, including symlink/mode/UID checks. Treat mismatches and missing mappings as NO_GO.
2. Re-audit the core ten-file family: currently 0/10 matched on VPS (4 missing, 6 mismatched), despite source-only CI passes.
3. Before any DEV maintenance install, verify exclusive release lock, intact restore snapshot and reliable fail-closed guards. Keep Owner Ledger HTTP503 throughout staged changes. Multiple installed paths cannot be swapped atomically as a group.
4. After a separately reviewed bundle and recovery procedure, independently verify service/timer closure, PostgreSQL reader/auditor NOLOGIN/limit0/no sessions, immutable nonce anti-replay, and effective closed endpoint. No fresh Owner intent or HTTP200/404 window until these pass.

**Decision: NO_GO** for reader opening, reserve, run-once, close/retire runtime, new live generation, or any PROD action. This report carries **no authorization** and only documents audited external observations.
