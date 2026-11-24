"""Import-only Gate-A composition. No connection, credential or dispatch entrypoint.

Dependencies are privileged composition-root capabilities, not caller request
parameters. They require independent authorization before operational use.
A supervisor must invoke recover() after worker death/reboot, and enforce the
signed deadline independently: Python finally and VALID UNTIL do not terminate
established sessions or recover a killed process. This module installs none.
"""
from __future__ import annotations

from contextlib import contextmanager

from cst_onejob_stage_jit_open_controller import run_signed_one_stage
from cst_onejob_stage_relock_controller import relock_once


class RuntimeDenied(RuntimeError):
    pass


class StageRuntime:
    """One fixed stage capability; no per-launch SQL, command, or action input.

    recovery_guard() must establish externally supervised crash/deadline
    coverage BEFORE yielding exactly True and keep it through relock. Failure
    to establish coverage denies opening. It must survive this process dying.
    The adapter cannot authenticate a supplied capability or prove a watchdog
    exists: a mock True is test evidence only, never deployment authority.
    All instances and recovery workers must share the same durable lock/nonce
    domain. Production composition should reuse make_stage_lock and
    make_stage_nonce_reserver with a separately provisioned private directory.
    """

    def __init__(self, *, query, stage_once, reserve_nonce,
                 acquire_single_flight, recovery_guard, envelope_path,
                 public_key_path, approved_public_pin, approved_source_sha):
        if not all(callable(x) for x in (
                query, stage_once, reserve_nonce, acquire_single_flight,
                recovery_guard)):
            raise RuntimeDenied("RUNTIME_CAPABILITIES_REQUIRED")
        self._query = query
        self._stage = stage_once
        self._reserve = reserve_nonce
        self._lock = acquire_single_flight
        self._guard = recovery_guard
        self._permit = dict(envelope_path=envelope_path,
                            public_key_path=public_key_path,
                            approved_public_pin=approved_public_pin,
                            approved_source_sha=approved_source_sha)

    def run(self):
        # The existing controller validates the signed permit before entering
        # this context, then rechecks DB time inside it. No alternate verifier.
        failure = []
        completed = []

        @contextmanager
        def guarded_lock():
            with self._lock():
                with self._guard() as covered:
                    if covered is not True:
                        raise RuntimeDenied("RUNTIME_CRASH_COVERAGE_UNCONFIRMED")
                    try:
                        try:
                            yield
                        except BaseException as error:
                            # A dependency context must not suppress a failed
                            # stage/relock and let the controller return success.
                            failure.append(error)
                            raise
                    finally:
                        # Also contain uncertain pre-open catalog/nonce failures.
                        # The controller's own relock remains intact. Repeated
                        # containment is intentional, under the same lock.
                        self._relock()
                    completed.append(True)

        result = run_signed_one_stage(
            self._query, self._stage, reserve_nonce=self._reserve,
            acquire_single_flight=guarded_lock, **self._permit)
        if failure or not completed:
            cause = failure[0] if failure else None
            raise RuntimeDenied("RUNTIME_SUPPRESSED_FAILURE") from cause
        return result

    def _relock(self):
        result = relock_once(self._query)
        if (result.get("status") != "PASS"
                or result.get("roleLogin") is not False
                or result.get("residualRoleSessions") != 0):
            raise RuntimeDenied("RUNTIME_RELOCK_UNCONFIRMED")
        return result

    def recover(self):
        """Contain only; never validate a permit, reserve a nonce or run a stage.

        Callable by a separately authorized supervisor after crash/reboot.
        Uses the same exclusion domain, so cannot relock a competing live
        stage. Errors propagate; never replay the stage or consume new permits.
        No clean marker is trusted: every recovery rechecks actual role state.
        """
        confirmed = False
        with self._lock():
            self._relock()
            confirmed = True
        if not confirmed:
            raise RuntimeDenied("RUNTIME_RECOVERY_UNCONFIRMED")
        return {"status": "SOURCE_ONLY_RECOVERED", "stageLogin": False,
                "releaseDecision": "NO_GO", "operationalPermission": False,
                "realE2ePass": False}


if __name__ == "__main__":
    raise SystemExit("CST_STAGE_RUNTIME_SOURCE_ONLY_NO_OPERATIONAL_ENTRYPOINT")
