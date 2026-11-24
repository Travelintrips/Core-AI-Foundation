# CST-DEV Gate A — source-preserving JIT/relock QA port

**Source-only, never an operational runner or a release authorization.**

This directory records the previously tested isolated CST-DEV controller,
single-flight lock, durable nonce adapter, relock primitive, signed permit
verifier dependencies, and their regression tests. The eight implementation
Python files were copied byte-for-byte from the VPS QA snapshot
`/opt/cst-onejob-dev/qa/gatea-jit-db-clock-20261123/`
and independently compared against that snapshot during the port.

The three regression test files were also copied from that snapshot.
Two regression test fixtures originally passed an obsolete `now=`
parameter to `run_signed_one_stage`; their tests were updated to supply
the controller's actual PostgreSQL `CLOCK_SQL` response instead. Production
controller logic was **not changed**. All 36 tests pass from this tracked
source tree.

For source-only QA:

```sh
cd qa/gatea-jit
python3 -B -m unittest -q \
  test_cst_onejob_stage_jit_open_controller \
  test_cst_onejob_stage_nonce_adapter \
  test_cst_onejob_stage_single_flight
```

The nonce adapter deliberately reuses only the pre-existing signer
`consume_nonce` primitive in
`deploy/cst-onejob-vps/cst_onejob_vps_signer.py`. It does not run a signer,
create credentials, connect to any DB, or enable LOGIN.

**Never deploy this folder directly as a systemd service.** The JIT,
single-flight, nonce and relock modules still deny operational CLI execution.
An authorized and independently tested runtime bridge, narrowly scoped SQL
identity, short-lived signed lease, permanent single-flight/nonce state,
crash/reboot relock recovery, protected existing session credential,
Supavisor session drain, and authenticated Owner readback are prerequisites.
No signed stage permit, QA fixture, or local root-owned evidence grants
automatic runtime authority. Gate A remains **NO_GO**; PROD untouched.

## Bounded runtime composition candidate (#1768)

`cst_onejob_stage_runtime_adapter.py` provides import-only `StageRuntime.run()`
and containment-only `recover()`. It reuses the existing signed JIT controller
and relock reader unchanged. Fixed dependencies are supplied at construction;
there is no per-request SQL/command/action entrypoint, connection factory,
credential reader, signer, dispatch, service installation or automatic retry.

A shared exclusive lock covers coverage admission, stage and relock. The
composition root must use the existing persistent `make_stage_lock` and
`make_stage_nonce_reserver` adapters; test doubles are not durable custody.
The mandatory `recovery_guard` capability must independently supervise the
signed deadline and worker death/reboot before yielding exactly `True`. It
must retain recovery responsibility on failed cleanup. This source does not
implement or provision that supervisor and cannot prove a supplied capability
is genuine. `finally` is normal-exception cleanup, not hard-crash recovery;
PostgreSQL `VALID UNTIL` alone does not terminate existing sessions.

A separately authorized supervisor can call `recover()` after an interrupted
worker. It takes the same lock and always rechecks/contains actual DB state,
without a permit, stage replay, new nonce or trusted clean-marker shortcut.
It never reports success on uncertain readback or cleanup failure. Recovery
requires independent administrative custody; it is not an unauthenticated API.

Isolated portable adapter + controller regressions (no DB/network):

~~~sh
cd qa/gatea-jit
python -B -m unittest -v test_cst_onejob_stage_runtime_adapter test_cst_onejob_stage_jit_open_controller
~~~

Adapter fixtures exercise the real signature/pin/scope/time verifier using
ephemeral synthetic signing material and mock only trust-file reads. Mock DB,
lock, nonce and supervisor tests cover competing launch/recovery, orphan
containment, repeated recovery, uncertain acknowledgments and cleanup errors.
These tests do not establish Linux flock/fsync, trust-file custody, actual
SIGKILL/reboot, real supervisor timing or live session-drain correctness.
Those remain independent authorized Linux/integration gates; no runtime GO.
