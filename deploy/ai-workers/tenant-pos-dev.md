# Tenant POS DEV operational adapter

AI Core owns execution. OpenClaw coordinates and reviews evidence without Docker or systemd access. An authenticated VPS administrator invokes the local AI Core unit. No listener, timer, arbitrary shell input, model provider, or production operation is included. This adapter does not update legacy dispatchers or give the AI Core web container host privileges.

The root-owned copies of tenant_pos_dev_executor.py and tenant_pos_dev_storage_smoke.mjs live in /usr/local/lib/ai-core-tenant-pos-dev (0700 directory, 0600 files). The matching unit lives in /etc/systemd/system. Install from reviewed source only. Do not point the unit at a writable checkout.

| Unit instance | Behavior |
| --- | --- |
| ai-core-tenant-pos-dev@verify | Verify active container, networks, database hostname, release, restart policy and OAuth metadata |
| ai-core-tenant-pos-dev@storage | Verify then write and read uniquely named fixtures via the application driver, check public HTTP responses and remove fixtures |
| ai-core-tenant-pos-dev@activate | One transition from the pinned original container. Subsequent calls verify the live target. |

Use systemctl start for one instance at a time. Read its journal for results. The local lock serializes calls. Preserve the stopped predecessor for recovery. On a failed switch the adapter removes only its own candidate and restarts the predecessor. If interrupted, inspect both containers and the upstream address before any retry. Egress uses the existing DEV bridge and is not a destination allowlist.

## Evidence from 14 December 2026 WIB

Tenant POS release ea5b2ec, container 674c26a087ba. Browser Google Identity Services returned HTTP 200 on the ID token endpoint and the session role was owner. The public and private 68-byte fixtures round-tripped with SHA-256 431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460. Public HTTP returned 200 and 404 respectively. The storage unit completed at 02:39:39 WIB. Repeated activation retained the same container with zero restarts. Seven Python tests passed including simulated rollback. This evidence covers the application driver and HTTP reads. It does not certify a browser multipart upload or fleet-wide enforcement.


## Proposed next-candidate intake (source-only until reviewed and installed)

The separate `intake` operator mode is a read-only integration of the
[pinned candidate preflight](tenant-pos-dev-candidate-intake.md).
Its fixed input is the exact official candidate ZIP, under a dedicated
private staging subdirectory of the root-owned operator directory. It refuses
missing, linked, nonregular, non-root-owned, incorrectly permissioned or
oversized input. It reads through a single descriptor without extraction.

The mode returns only `ARTIFACT_VALIDATED` on successful byte validation.
It does not invoke Docker, verify or switch a container, modify configuration,
accept an activation approval, change the worker pool, or claim a genuine
release-job receipt. The existing historical `activate`, `verify`, and
`storage` operations retain their prior behavior and lock.

No staging, installation, daemon reload, service start, or runtime change is
authorized by this source change. The reviewed operator and preflight module
must be installed together through the existing authorized administrative
process before intake is available. The activation procedure for the new
candidate remains separately gated and requires its own reviewed transition,
genuine approval, health checks, Issue #87 verification, and rollback evidence.
