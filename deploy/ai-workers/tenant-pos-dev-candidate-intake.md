# Tenant POS DEV candidate intake (read-only)

Tracking: Core AI Foundation #2011; Tenant POS #87.

The installed operator documented in [Tenant POS DEV operational adapter](tenant-pos-dev.md)
was intentionally pinned to a one-time historical transition. This source-only
preflight is a separate validation stage for the next reviewed DEV artifact.
It does not extend the installed operator's privileges or activation behavior.

The reviewed source pin identifies the official Tenant POS develop candidate
`5c95696ed8c29aa91bc18eaed906b5490d7abbf5`, Release Gate run
[49604954310](https://github.com/divarestorxr-dev/Tenant-POS/actions/runs/49604954310),
and [artifact 16910612641](https://github.com/divarestorxr-dev/Tenant-POS/actions/runs/49604954310/artifacts/16910612641).
The verifier checks the exact ZIP and inner archive hashes, the exact source
marker and manifest, confined archive entries, supported file types and the
two application entrypoints. It never unpacks the archive or reads runtime
credentials. A different candidate requires a separately reviewed source pin.

Run the local unit tests using Python's unittest from this directory. The
standalone candidate-intake module accepts the local official ZIP as its only
argument; no configuration, secret, release-authorization flag, or remote
destination is accepted.

A successful `ARTIFACT_VALIDATED` result describes bytes tested locally.
It is **not** a release authorization, executor acceptance, deployment
receipt, or runtime verification. In particular the output always sets
`releaseAuthorized`, `executorAccepted`, `runtimeActivated`, and
`prodAuthorized` to false.

Remaining work is a separately reviewed update to the existing DEV-only
operator's supported activation procedure for the exact approved new
candidate, preserving existing controls and rollback. Require evidence of
the actual predecessor, compatibility with the existing DEV runtime,
genuine release-gate authorization and exact post-activation health
before reporting deployment. The Issue #87 correction is limited to
removing the explicitly empty Sheets override; no historic company-ID
adjustment is to be repeated. Verify Sheets with read-only or synthetic
data, preserve OAuth and all actual data, and keep PROD unchanged.

No worker-pool change, remote command, service installation, deployment,
or production operation is part of this preflight.
