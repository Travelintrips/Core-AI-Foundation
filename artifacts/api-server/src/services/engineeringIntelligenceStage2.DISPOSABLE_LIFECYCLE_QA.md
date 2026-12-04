# CST-DEV Issue #1947 — Stage 2 Disposable Docker Lifecycle & GCP Wake Security Contract

**Date:** 2026-12-05 | **Scope:** REVIEW DOCUMENT / QA ONLY | **PR:** #1948 DRAFT | **Environment:** CST-DEV | **Decision:** `NO_GO`.

This addendum is intentionally **documentation only**. It is **not** an active Docker executor, GCP policy deployment, signer implementation, reviewer attestation, Super Admin decision, worker trigger, migration or authorization to merge/deploy. Existing GPT02-1782, B001-06, B001-01..05 and PROD must remain untouched.

## A. Exact host source identities and limitations

Read-only SHA-256 obtained on VPS `srv1792369`, from files under `/opt/ai-coding-standalone-dev/`:

| File | SHA-256 |
|---|---|
| `coding_runner.py` | `69046c41606ee448de2bd939d2ddcf97df9238a90a405b6de00aa24eb4a0bde0` |
| `gcp_dev_controller.py` | `1d0179c4afcf63b07fc4c8f01cc72613efda07070042e1035fcbb437e1e9d59f` |
| `durable_worker.py` | `16e758abcfbc7642991d4601413538eef300304cd84940aa594552506f3e7728` |

The original coding runner executes a *fixed argv list* for `docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 128m --cpus 0.5 --user 65534:65534`, with a read-only temporary workspace and Python `unittest`. It uses `subprocess.run(..., timeout=40)` but does not track a Docker container ID or explicitly stop it on CLI timeout.

The standalone worker calls `ensure_for_dev_job(jid,data)` **before** `run_coding(data)` if a `coding_test` job contains `requires_ollama=true`; the runner itself runs Python unit tests and does not call an Ollama model in this inspected path. `GCP_OLLAMA_AUTOSTART_DEV_ENABLED=true` was observed on the currently running standalone worker through a boolean-only environment check; no credential values were read.

## B. Real disposable Docker Engine QA (operator run; **not** a CI suite)

On 2026-12-05, Docker Engine 29.9.3 on VPS `srv1792369` used the already-cached `python:3.13-slim` image. Both test containers were explicitly unique-named, labelled with a fresh per-run audit identifier, `--rm`, `--network none`, **zero published ports**, non-root, no-new-privileges, capabilities dropped, read-only rootfs, tmpfs, ≤64 MB memory and ≤0.25 CPU. They ran only `python -B -c 'import time; time.sleep(15)'`; the Docker CLI process was given a 2-second timeout, shorter than the container workload. This test did not use any application worker, GPT02 job or target database.

| Case | Observation | Disposal |
|---|---|---|
| D-REAL-01: unmodified `docker run --rm` CLI timeout | CLI raised `TimeoutExpired`; matching labelled container was **still running** after CLI termination | `finally` removed the **exact labelled** container; subsequent `inspect` absent |
| D-REAL-02: proposed `--cidfile` and scoped cleanup | CLI raised `TimeoutExpired`; CID file existed, matched the exact container ID and audit label; scoped `docker rm -f` removed it | subsequent `inspect` absent; final cleanup found it already absent |

**Result:** 2/2 **bounded disposable tests PASS**, 0 QA containers left. This **demonstrates** that `--rm` alone does not guarantee synchronous container cleanup when Docker CLI times out. It does **not** prove an orphan previously occurred in a live customer task, a kernel isolation guarantee, or that the active source is repaired.

### Mandatory implementation contract (future, separately authorized)

1. Before invocation create a private scratch directory, unpredictable unique container name, immutable per-invocation label, and private `--cidfile`. Use only approved fixed Docker args; never accept request-controlled container name, Docker CLI flags or images.
2. On normal completion, timeout, signal or uncertain return, check and reconcile **only** that invocation's container using an ID validated against exact name+label. Do not run global `docker prune`, `docker rm $(docker ps ...)`, or remove any unmatched container.
3. On timeout, terminate the Docker CLI process, issue bounded exact-container stop/removal, then independently read back container absence. If CID file is missing or inconsistent, fall back only to **exact-name + exact-label** verification. If identity/cleanup cannot be verified, return `CLEANUP_UNCERTAIN / NO_GO` and preserve diagnostics; never report success.
4. Limit retry, resource consumption, workspace files, source/test bytes and log bytes. No host port publishing or unreviewed network/GPU access. Add fail-closed tests for missing CID, tampered label, daemon unavailable, concurrent jobs, process kill, and container created after CID read.
5. Do not modify existing live services until signed scope and real integration QA are separately authorized.

## C. GCP wake gating: 15/15 **design-only contract checks PASS**

A pure local reference predicate was exercised with 15 deterministic inputs. **No actual GCP HTTP call, cloud credential, approved signer or live source change.** Tested:

- CPU-only `coding_test` and `repository_inspection` produce `CPU_ONLY_NO_WAKE` when no GPU request is present.
- Either CPU-only class with `requires_ollama=true` produces `DENY_CPU_ONLY_WANTS_GPU`.
- PROD, foreign repository, unknown class, or nonboolean flag is rejected.
- Hypothetical `MODEL_INFERENCE_DEV` with `requires_ollama=false`: no wake.
- Hypothetical `MODEL_INFERENCE_DEV` with missing verified policy, absent actual GPU consumer, expired approval, absent budget guard, or absent human authorization: deny.
- Synthetic **fully approved** test fixture: `WAKE_ELIGIBLE_DESIGN_ONLY` (this is **not** real authorization or a job kind currently accepted by the standalone service).

**Future source contract:** for the two *currently supported* standalone job kinds, do not accept client-provided `requires_ollama=true` as an independent reason to start the VM. A future GPU-requiring job class must be separately implemented, server-classified, scoped to an actually verified existing local Ollama consumer, independently reviewed, owner authorized where required, bounded by a cost/budget policy and audited. No new cloud provider, uncontrolled bootstrap or silent code-path default allowing GPU wake.

## D. Existing baseline synthetic QA (different evidence)

Previous operator-run exact-source function mock tests: **26/26 PASS**; Docker subprocess stub, GCP HTTP stub, no real Docker daemon or Google API used. These are distinct from the **two** real disposable Docker tests above and from the **15** reference policy checks. None of these tests ran as GitHub Actions CI or produced a formal independent reviewer signature.

## E. Independent review and security gate checklist

Independent reviewer must read exact source and this pinned design; check container ID provenance, missing-CID races, timeout uncertainty, cleanup collateral, path/argv limits, GCP necessity, cost guard, task-class policy and Issue159 purpose isolation. Reviewer JSON alone is not a cryptographically verified attestation.

Until full Stage-2 architecture approval by authenticated CST-DEV Super Admin, reviewer signer provenance, complete writer inventory, appropriate DBA signer/approval path and target E2E: `DESIGN_IN_REVIEW`, `SUPERADMIN_DECISION_NOT_RECORDED`, `IMPLEMENTATION_NO_GO`, `MERGE_NO_GO`, `DEPLOY_NO_GO`, `PROD_UNCHANGED`.

## F. Independent OpenClaw bounded document review and response

On 2026-12-05, separate reviewer `cst-engineering-reviewer` (run `5ddc4bca-b060-4cc3-901c-5b267e550a07`) used read-only `read` on a DELL reviewer-workspace copy matching this document's **pre-addendum** Git blob `e431465e2cad9885321cccdd09e971c995018af4`, raw SHA256 `349891caaf76564aa26ccc22a5725d415c9d9e81378a6020fe07f0df4caac059`. Technical verdict **REVISE**: missing CID/late creation/concurrent cleanup race cases, insufficient operational GPU necessity evidence and no authenticated Owner authorization. Reviewer identity/signing custody is **not cryptographically attested**. Review applies to prior bytes and does not pre-approve this revised addendum.

## G. Follow-up disposable Docker QA, additional 12/12 PASS (not CI)

A **second** controlled Docker Engine 29.9.3 test used only the existing cached `python:3.13-slim` image. Each test container was uniquely named and uniquely labelled under an unpredictable Issue1947 run prefix, with `--network none`, no published ports, read-only rootfs, dropped capabilities, non-root UID/GID, no-new-privileges, capped CPU/memory and Python `sleep` only. There was no contact with an application worker or target DB.

A two-phase **`docker create` → verify ID/label/name → `docker start --attach`** protocol was tested. After a 2-second attach timeout, the exact created container was still running, and bounded ID+label/name-verified cleanup removed it. Two additional containers were started concurrently; wrong-label and wrong-CID cleanup attempts were rejected without removing the target; fallback with no CID was permitted only after exact name+label inspection; stopping one did **not** stop the peer. Both were then removed by their own identities.

| ID | Check | Result |
|---|---|---|
| C01–C05 | Two-phase create receipt, attach timeout, same-ID running state, scoped cleanup and no residue | **5/5 PASS** |
| C06–C12 | Two independent containers, wrong-label deny, wrong-CID deny, missing-CID exact-name fallback, peer unaffected, scoped peer cleanup, both absent | **7/7 PASS** |
| Disposal | Three QA containers verified absent after final `finally` cleanup | **PASS** |

**Important limitation:** this does not prove that an arbitrarily delayed **Docker daemon create** can never complete *after* the CLI-side verification has declared absence. The final implementation must account for that uncertainty with bounded rechecks and a janitor/reconciliation receipt; an unresolved create/cleanup race remains `CLEANUP_UNCERTAIN / NO_GO`. It also does not test loss of the daemon itself or actual GCP API IAM/billing. Any subsequently changed document digest requires independent re-review.

## H. Revised rollout and evidence restrictions

The minimal future implementation may adopt the two-phase identity-fenced protocol **only after separate approval and negative tests** for delayed daemon creation, missing CID, process kill, concurrent jobs, mismatched label/ID, daemon disconnect and unknown cleanup. No unchecked global prune. The GCP CPU-only no-wake guard remains **design-only**, not installed. No existing login, reviewer key, approval DB role, OneJob/Issue159 custody or runtime service may be reused or modified without scope-specific authorization.

**Stage-2 decision unchanged:** `DOCUMENT_ADDENDUM_QA_ONLY` / `REVIEWER_REVISE` / `SUPERADMIN_APPROVAL_NOT_RECORDED` / `IMPLEMENTATION_NO_GO` / `MERGE_NO_GO` / `DEPLOY_NO_GO` / `PROD_UNCHANGED`.
