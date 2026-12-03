# GPT02-1782 closeout HTTPS convergence — source candidate

Scope: CST-DEV only, Travelintrips/Core-AI-Foundation #1782, job
`GPT02-1782`, Supabase project `xssrfshdrtdfupgqwfdw`.
Prepared from PR1920 head
`2d416acc3a15d6dd4a51dae189708855b5024769` in a separate worktree.
This change is source-only: no installation, timer, Nginx, issuer, role, reader,
credential or database operation is performed by preparing or testing it.

## Actual failed closeout remains failed

The following observations are from the bounded 2026-12-03 attempt. Times below
are UTC; the original native journal evidence is retained.

| Observation | Native evidence |
| --- | --- |
| Primary restore started | Invocation `a4da592736b04140b15832daeeadcef3`; PID1 start 09:29:34.051562Z |
| Reload signal helper completed | Nginx job 14188132 reported done at 09:29:34.265494Z |
| Anonymous sentinel reached Core with 401 | Exact sentinel GET, request id 1338, internal Pino time 09:29:34.331Z, response time 1ms |
| Primary public verification failed | `GPT02_GUARD=BLOCKED PUBLIC_GATE_NOT_VERIFIED_503` at 09:29:34.337441Z |
| Primary process exited unsuccessfully | PID1 `EXIT_CODE=exited`, `EXIT_STATUS=1` at 09:29:34.352680Z |
| Separate manual closeout later verified closed | Nginx job 14188343 completed 09:29:39.158687Z; subsequent native result `ALREADY_CLOSED_RELOADED_VERIFIED` |
| Later fallback separately completed | Invocation `f92750f3ee184333b1fb000f22c3e3fb`, approximately 09:30:53.603–09:30:54.145Z, exit 0 |
| Later effective gate check | Known Owner decision path returned 503 JSON/no-store at 09:32:13Z |

The sentinel is
`/api/gpt02-owner-ledger/decision/00000000-0000-4000-8000-000000000000`.
Its Docker collection timestamp 09:29:34.709860532Z is later than its internal
request time; it must not be mistaken for the request time.

The 401 falls between reload-helper completion and the primary failure. This
supports an asynchronous Nginx worker-convergence explanation. Attribution is
not conclusive: the original checker did not retain the wire failure category
or correlate a request identifier to the guard. The source one-shot check is
the demonstrated repair target; this patch does not assert a proven root cause
for that individual wire response.

The installed Nginx unit uses a signal-helper `ExecReload`. Successful helper
completion alone does not prove that a fresh HTTPS request observes the closed
configuration. A later missing transient unit or default `Result=success`
cannot override the recorded primary exit 1. The later manual/fallback successes
are separate events and do not make that failed primary invocation PASS.

The Owner reader positive GET also remains unverified. This patch supplies no
reader E2E, connected-session-termination or job-completion evidence.

## Minimal repair

Only the primary guard's read-only HTTPS verification phase changes behavior:

- Start one monotonic 7-second deadline before the first request.
- Make at most 3 attempts, complying with the repository transient-recovery limit.
- Use a new curl process for every attempt, retaining fixed DEV HTTPS origin,
  localhost `--resolve`, `--noproxy *`, HTTP/1.1, normal TLS verification and
  the one anonymous sentinel URL. `--disable` is curl's first option so an
  external curl configuration cannot inject requests, headers or credentials.
- Limit each process, connect timeout and total curl timeout to at most 2 seconds
  and to the remaining phase budget, rounded down to nonzero milliseconds.
- Use increasing backoffs of 0.5 and 1 second, both inside the same deadline.
- Apply the unchanged response predicate independently to every response:
  exit 0, at most 8192 bytes, HTTP/1.1 status 503, exact no-store header,
  application/json content type and the exact existing error body.
- Discard timeout partial output and previous-attempt output. A matching
  response at/after the deadline, including one whose parsing finishes late,
  remains `PUBLIC_GATE_NOT_VERIFIED_503`.
- Stop without another attempt or sleep when the budget is exhausted.
  A sleep/process delayed by the host cannot produce a late success.

There is no additional reload, atomic close, opening, timer arm, backup mutation
or authority decision in the retry loop. The existing backup lock, file
readback, whole-vhost allowlist, both include pins, historical snapshot,
fresh-window snapshot, boot behavior and fallback semantics remain unchanged.
The fallback only updates its exact primary source pin. The negative preflight
does the same. Their source-level authorization restrictions are preserved.

## Nominal timing and source-size correction

The existing timing model already recognizes the 3-second PID1 Nginx job probe.
The primary comment had omitted it. The corrected nominal envelope is:

`30s due + 1s accuracy + 20s nginx -t + 3s job probe + 20s reload + 7s HTTPS phase + 6s modeled margin = 87s`.

The 7 seconds apply to the entire HTTPS phase, not each attempt. The two 20-second
maintenance timeouts, 30-second timer, 1-second accuracy, zero randomized delay
and fallback 110-second timer do not change. 87 seconds is a planning model,
not a hard real-time bound under host, scheduler, filesystem or daemon failure.
The fallback 110-second timer cannot establish a 90-second primary invariant.

The read-only timing auditor still used a 20,000-byte primary read cap although
the approved pre-patch primary was 20,595 bytes. It now imports the existing
`MAX_GUARD=24_576` limit from the fallback, retaining the real descriptor,
root mode 0700, single-link, stable metadata, bounded read and exact SHA checks.
The new primary is 22,351 bytes. Oversized input is denied independently of a
matching hash; source drift inside the bound is also denied.

## Coherent candidate pins

These are candidate source hashes, not a statement of live installation.

| Source | SHA256 |
| --- | --- |
| `gpt02_1782_failclosed_boot_precheck.py` (unchanged) | `c1b854f64e35f6024316c280ddaa115a7bdfd48e7a392da0cf34f786b8dd852a` |
| `gpt02_owner_ledger_nginx_restore_guard.py` | `ca5a918a1f21fb0aa17f990f8abe03c5c0ccce860c449ccc505d1d8a9d947f4e` |
| `gpt02_1782_close_only_fallback.py` | `89f3064fd9a32ac24a6c1cf6ae5b0c9d5479bfbe70f1dc1ad726424ecf95076f` |
| `gpt02_owner_ledger_fresh_readiness_readonly.py` (unchanged) | `fcc85beae8d5da39ae531667038f2ed4ad2e0ff34a764aa2083890bc3f357616` |
| `gpt02_1782_negative_window_v10_readonly.py` | `f76c05c17564a658c63f185208b6161e4766a7421a6dcd2fa16336c226daa8c6` |
| `gpt02_1782_primary_timer_budget_readonly.py` | `9f219a15041ebe2b9fb370b6365c7cf09c0c0950cbc2ebc7920e7fcdaee28987` |

The two CI assertions for the fallback/negative exact primary pin are updated
with the same hash. The original B005 source pins remain documented as historical
provenance in [the include compatibility record](gpt02-1782-current-include-closeout-20261203.md).

## Source validation and remaining gate

207/207 isolated tests pass both as root and as nobody in a sanitized
environment, without live network, systemd, Nginx, database or credential access.
This includes 20 new tests: 17 public verification/restore regressions and 3
real bounded-source reader fixtures. Existing boot, full-vhost/include,
snapshot, lock, fallback, negative-readiness and timing-model regressions pass.

New cases cover immediate exact 503, transient 401→503, transport error,
timeout→503, rejection of partial timeout output, every existing response
requirement, oversized response, fresh processes, deadline and parsing overrun,
sleep overrun, total-timeout exhaustion, submillisecond remaining time,
independence from wall clock, exactly one reload/atomic close, actual pinned
source size, independently rejected oversize and rejected SHA drift.

Local source tests are not remote CI or runtime proof. Root review must decide
whether to integrate this candidate into PR1920; commit/push/deploy are separate
actions. The original once-only issuer/opener result, attempt fences and
consumed window snapshot are not edited, removed or replayed. New custody,
fresh genuine Owner authority and any legitimate new window generation remain
separate prerequisites.

```json
{
  "caseId": "GPT02-1782-20261203-PRIMARY-HTTPS-CONVERGENCE",
  "jobId": "GPT02-1782",
  "commandId": null,
  "intendedStage": "verify public closed gate after native restore",
  "observedCode": "BLOCKED PUBLIC_GATE_NOT_VERIFIED_503; exit 1",
  "expectedCode": "RESTORED_GATE_CLOSED_VERIFIED",
  "evidenceReference": "journal invocation a4da592736b04140b15832daeeadcef3",
  "rootCause": "one-shot verification after asynchronous reload; exact wire attribution remains unproven",
  "fixPr": "1920 integration proposed; source review required",
  "ci": "local offline 207/207 root and nobody; remote CI pending integration",
  "runtimeVerification": "not performed for this candidate",
  "regressionTestReference": "scripts/vps/test_gpt02_owner_ledger_nginx_restore_guard.py",
  "learningStatus": "LEARNING_CANDIDATE"
}
```

No new command or structured checkpoint is created by this source repair.
