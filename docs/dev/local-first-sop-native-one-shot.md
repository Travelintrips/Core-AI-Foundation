# CST-DEV SOP_READ native one-shot integration candidate

Status: **source candidate, default OFF, no live Final ACK**. Stacked follow-up
to exact human-approved pilot #2039 HEAD `0f9f5c51e2ff3d9ff5e868ae5c911a85b7d7585d`.
Owner review was verified directly from the GitHub review API: bizportal,
review 6457986512, exact HEAD, APPROVED. #2040 review 6457235224 is also
APPROVED on exact HEAD 5356e4f8d6c3b160dbf4dbc6ea11e9d0ffc40335.
Both candidates remain unmerged in order to preserve shared deployment custody.

## New implementation

- `local-first-sop-native-client.mjs`: explicit one-shot command only; dedicated
  producer or receiver token per process; independently provisioned job/command/
  correlation/event, scope, policy and credential/lease binding; exact HTTPS
  endpoint, no redirects, bounded responses, no retry of uncertain receipt POST.
  Local immutable Git blob reads precede optional explicitly permitted GitHub
  content reads. A known checkout with a wrong pin never falls back.
- `local-first-sop-native-authority.mjs`: disabled unless exact CST-DEV enablement
  and all ports are available. Requires exactly one of the new purpose scopes
  (producer or independent receiver); rejects generic worker/wildcard/extra
  scopes, expired/revoked credentials, wrong authoritative credential generation,
  event and lease. No credential creation or grant. The authoritative CAS port
  MUST atomically recheck current credential generation/expiry, job, policy and
  lease/fence with the unique receipt, not just verify a prior read.
- Source tests verify new code, not the previously passed PostgreSQL experiment.
  One real, local TLS experiment used separate actual CLI subprocesses, distinct
  disposable producer and independent receiver tokens, verified local Git object
  bytes after working-tree modification, refused invalid TLS trust, denied
  producer token on the receiver endpoint, and matched an independent ACK.
  The experiment used a test-double credential registry/CAS store: it is NOT a
  native GPT02/AI Task/OpenClaw service E2E or a new durable database PASS.

New focused source tests: client 11/11 PASS, authority 6/6 PASS, TLS subprocess
1/1 PASS, Node 24.24.0. No prior retained PASS suite or previous PostgreSQL
experiment replayed. Workflow runs only these new tests, no deploy or secrets.

## Explicit safety / release boundary

The existing Core DEV deployed SHA was independently observed at
5d6ed39a4e7fc531c74f12d6d36b56dbc82b5453 (HTTP 200). Exact GitHub compare to
#2039 is ahead/6 commits/10 files; compare to #2040 is ahead/4 commits/2 files.
Neither path set is in the installed source-only gate allowlist. The official
current Hostinger DEV workflow triggers on develop push; VPS
`dev_ci_watcher.py` independently starts a release after healthy exact CI if
its current classifier returns NORMAL_DEV_RELEASE. This is not safe to merge
during a conflicting shared DEV recovery; GitHub approval is not release
authority. Do not bypass, disable, modify or race the watcher/gates. On the
active VPS, Core + Hub effective worker and dispatcher environment values
were read back false. Hub had just restarted under other custody. No change
to active runtime, DELL, any active DB/credentials/OTP/grants, or PROD.

Do not use an existing B001-06, GPT02 reader-custody or UJI-10 model grant.
The new source has no live route registration, automatic dispatch or real
native credentials. It needs reviewed, dedicated server-side credential
lookup and binding from actual Core/Hub authority, independent durable receipt
store/readback, actual native GPT02 and OpenClaw instances outside recovery
custody, and separately authorized short-lived one-job credentials. No live
credential lookup or provisioning, no use of existing GPT02 DELL session.

## Next steps

1. Preserve #2039 and #2040 exact approvals; retain the release HOLD only where
   automatic deploy would overlap recovery. Do not merge this stacked candidate.
2. Wire the dedicated scope to real authority/store ports and actual GPT02 and
   OpenClaw native one-shot readers in a reviewed, truly isolated DEV path;
   avoid generic claim routes and active database writes.
3. Complete actual scoped native read-only E2E with independent receiver readback
   and the real authority/correlation; only then mark Final ACK and proceed to
   six existing project adoption PRs. Before release, retarget/rebase this
   distinct candidate once its reviewed parent is safely integrated and verify
   mandatory exact-HEAD CI and official human review.
