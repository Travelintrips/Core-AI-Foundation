# B001-06 Isolated DEV Backport Release Path

## Scope

This is a one-shot, root-only deployment path for exactly one candidate:

- Repository: `Travelintrips/Core-AI-Foundation`
- PR: #1982
- Candidate: `fa66f31238bb0024f077fea19af6e1286a116b6e`
- Exact-head OpenClaw Advisory Review workflow PASS for PR #1982 and
  independent `bizportal` approval on the exact candidate SHA are both
  mandatory. The workflow checks the current-head advisory packet format and
  human review state; it does not cryptographically authenticate OpenClaw
  provenance. The release receipt records the workflow run while keeping
  `openClawAdvisoryReceiptVerified=false`, `reviewerProvenanceVerified=false`,
  and `reviewerSignatureVerified=false`.
- Required live DEV rollback baseline: `387c802f8b2d6e92d6653b88ccb72496fec16510`
- Target: `https://dev.cstlogistic.co.id`
- PROD is never a target.

It does not merge the candidate to `develop`, does not deploy the current `develop` HEAD, and does not import the unrelated 88-commit line. The candidate must remain a strict descendant of the deployed baseline with exactly fourteen commits and the exact thirteen-file allowlist embedded in the script.

## Gates enforced by the script

1. PR #1982 must remain open, non-draft, unmerged, at the exact candidate SHA and expected backport base.
2. The latest review from `bizportal` on that exact SHA must be `APPROVED`. An approval on another SHA is rejected.
3. The latest `OpenClaw Advisory Review` workflow run must be completed-success for PR #1982, the exact candidate SHA, exact PR base, exact source branch, and the pinned workflow ID. Missing, stale, queued, in-progress, or failed advisory checks block preflight and execution.
4. CI Verify, PostgreSQL 17 QA, and Task 189 delegation runs must all be completed-success on the exact candidate SHA.
5. The CI build artifact must exist, be unexpired, and match its pinned artifact ID and SHA-256 digest.
6. GitHub Compare must prove the exact PR-base-to-candidate scope: eleven commits and the exact twelve PR paths. Before execution, the VPS validates its root-owned live source checkout at the exact deployed baseline with no tracked modifications, imports that baseline commit into the isolated candidate checkout, then verifies baseline-to-candidate ancestry of exactly fourteen commits and the exact thirteen-file allowlist.
7. Public and local DEV health must still report the exact rollback baseline before deployment.
8. PROD AI Core must pass its public health/SHA check. AI Task PROD must have Docker health `healthy` and `https://ai-task.cstlogistic.co.id/api/healthz` must return HTTP 200 with `status=ok`. Both PROD container identities are rechecked after the DEV swap; AI Task public health is rechecked as well.
9. OpenAI approval must be explicitly disabled in the new DEV container; approved service IDs must be empty; B001-06 reviewer credential issuance must be explicitly false.
10. Preflight reads the exact root-owned DEV Nginx site file (directly under sites-enabled or through an approved sites-available symlink), parses the model-completions location, resolves its loopback port to exactly one running, Docker-healthy core-ai-usage-policy-dev* container, and verifies its network, read-only filesystem, no-new-privileges, dropped capabilities, OpenAI Default-OFF flags and empty allowlist. The routed gateway container ID/name/port are rechecked before the live API swap and after the swap, and recorded in the non-secret release receipt. A healthy but non-routed rollback container is not mistaken for the active gateway.
11. Both the canary and replacement live DEV API container explicitly set `AI_DEV_SAFE_WORKERS_ENABLED=false` and `AI_DISPATCHER_ENABLED=false`, regardless of the baseline values. The current baseline has both flags true; the release intentionally turns these API-level DEV worker/dispatcher gates off to honor the Owner's all-workers-OFF scope. The preflight records the prior values for audit and verifies the candidate values are false. Production worker access remains false. Separate worker containers are not stopped or reconfigured by this release path.
12. No database migration, OTP issuance, event13 operation, PROD change, or B001-06 worker/dispatch activation is performed.

## Operator procedure

Install the reviewed file `scripts/vps/deploy_b00106_backport_dev.py` as root-owned mode 0700 at:

`/usr/local/sbin/cst-vps-b00106-backport-release.py`

The existing VPS deployment engine must already be installed at `/usr/local/sbin/cst-vps-dev-release.py`. The new script reuses its existing isolated canary, Docker build, static preservation, exact-SHA health check, and rollback functions. During execution it refuses to start pre-existing credential-loader units; if a required existing unit is not already active, execution blocks before creating the canary instead of starting that unit.

Run the read-only check first:

```bash
sudo -n /usr/bin/python3 /usr/local/sbin/cst-vps-b00106-backport-release.py --preflight
```

The preflight does not build an image, create a container, change files, or restart services. The read-only preflight requires both the exact-head OpenClaw Advisory Review workflow PASS and independent `bizportal` approval, along with all other pinned evidence. It blocks if the latest advisory run is missing, stale, in progress, or failed.

Only after exact-head OpenClaw advisory PASS, independent approval, and all other gates pass, the Owner's separate release authorization is represented by the explicit command flag:

```bash
sudo -n /usr/bin/python3 /usr/local/sbin/cst-vps-b00106-backport-release.py --execute --owner-approved
```

The script has no user-supplied SHA parameter. It cannot be redirected to another branch, commit, environment, or domain.

## Execution and rollback

- A shared deployment lock prevents overlap with the normal DEV release.
- The exact live baseline commit is imported from the root-owned `/opt/cst-vps-dev-release/source` checkout, whose tracked tree must have no modifications, using a shallow-aware local fetch before the PR head is fetched. Pre-existing untracked artifacts are ignored and are neither imported, deleted, nor modified. The isolated candidate checkout then verifies the fourteen-commit ancestry and thirteen-file baseline diff. The existing DEV source checkout is not modified.
- Source is prepared in a separate root-owned path under `/opt/cst-vps-b00106-backport/`.
- The image is built from the exact candidate SHA using the VPS's existing pinned offline Corepack cache and constrained Docker builder.
- The image must contain the exact `.cst-build-sha` marker.
- A no-dispatch canary is started and checked before the current DEV container is renamed.
- The live container receives explicit OpenAI/reviewer default-OFF overrides and sets both `AI_DEV_SAFE_WORKERS_ENABLED=false` and `AI_DISPATCHER_ENABLED=false`. Previous DEV worker/dispatcher values are recorded for audit only; they are not preserved in the replacement container.
- Existing DEV static approval pages are retained.
- The prior DEV container and static tree are kept as rollback snapshots; this path does not prune them.
- Rollback verifies that the retained backup exists and has the original container ID before removing the replacement. Recovery runs before best-effort canary/static staging cleanup. Cleanup exceptions are reported without masking rollback failures. The recovery-ordering tests use only mocks.
- A handled Python exception or keyboard interrupt after the live swap runs the in-process rollback path and restores the prior container and static tree. Abrupt `SIGTERM`, `SIGKILL`, host reboot, or power loss are not covered by this in-process guarantee; this one-shot path must be operator-supervised and must not be run unattended.
- On success, a non-secret receipt is written mode 0600 under `/var/lib/cst-b00106-backport-release/receipts/`.

## Current status

The source and unit tests are prepared locally. This path is not installed at `/usr/local/sbin` and has not been executed in deployment mode. On 2026-12-12, PR #1982 received exact-head `bizportal` approval for `fa66f31238bb0024f077fea19af6e1286a116b6e` at 2026-12-12T04:55:46Z. Exact-head CI Verify run `48887988051`, PostgreSQL 17 QA run `48887988162`, and Task 189 run `48887988598` all completed successfully. The CI build artifact is `16575282192`, SHA-256 `95b04de80f2e3dc6b598436fe8e331da1056d5b05a63169485600c29bc5fdc7c`. PR-base compare is exactly eleven commits and twelve paths; deployed-baseline ancestry is exactly fourteen commits and thirteen paths. The exact-head OpenClaw Advisory Review PASS is not yet available for PR #1982; preflight and execution must block until it is. The reviewer agent's missing `ai-core` credential currently prevents the local OpenClaw review from running. This does not replace the Owner's separate release authorization for this exact SHA. No DEV or PROD runtime changes have been made by creating or reviewing this path.
