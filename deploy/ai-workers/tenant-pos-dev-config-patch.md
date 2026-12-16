# Tenant POS DEV Issue #87 configuration projection — source-only

Tracking: Core AI Foundation #2011, Tenant-POS #87.
SOP version 1.1.0 (13 Dec 2026); source under Core develop at
`2951f3ab6c0bc91bab2816cae3e716f0b3c5ea9c`.
Tenant POS candidate remains `5c95696ed8c29aa91bc18eaed906b5490d7abbf5`.

This pure module projects precisely one omission from a parsed candidate DEV
Compose mapping: the explicitly empty `GOOGLE_SERVICE_ACCOUNT_JSON` key under
`services.api.environment`. It accepts the exact DEV markers and candidate
SHA, and requires an existing declared env-file source, without reading it.
Ambiguous schemas, nonempty and null values, missing env-file declarations,
wrong source SHA and non-DEV markers are rejected. An already absent key is
a no-op. No other service, setting, network, volume, credential, or data is
changed by the projection.

The tests use synthetic settings only. Run the new test module in an isolated
local checkout. Passing tests classify a source projection only; they do not
certify the actual rendered manifest, env-file provenance, credentials, network
policy or the runtime.

The current live DEV runtime has confirmed Google DNS egress failure. It must
not be switched to an unrestricted egress bridge. The required, separately
authorized restricted Google connectivity and the exact release transition
remain operational prerequisites. Validate real env-file provenance, network
policy, candidate/rollback, receipt and the live non-destructive Sheets/OAuth
checks before activation. Do not log or commit generated manifests containing
secrets. Do not apply this module to PROD. No CLI, privileged execution,
service installation, approval bypass, network configuration or release
dispatch is included.
