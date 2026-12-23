#!/usr/bin/env python3
"""Synthetic native-psql password tests in the existing network-none fixture.

Never invokes the human DEV launcher, loads a host credential, or contacts DEV.
Only fixed, disposable test strings enter an isolated PTY. Captured transcripts
remain in memory and are never printed; results contain fixed test codes only.
"""

from __future__ import annotations

import ast
import errno
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import sys
import time

from test_gpt02_relock_executor_pg17 import FixtureFailure, HERE, EXECUTOR
from test_gpt02_relock_executor_owner_stage_pg17 import OwnerStageHarness


SYNTHETIC_PASSWORD = "gpt02SyntheticNativePromptOnly20261203_" + "A" * 27
SYNTHETIC_DIFFERENT = "gpt02SyntheticNativePromptOnly20261203_" + "B" * 27
SYNTHETIC_ADMIN_INPUT = "synthetic_admin_prompt_unused_by_fixture_trust"
PSQL_NAME = "gpt02_relock_executor_password.MANUAL.psql"
CONTAINER_SOURCE = "/tmp/gpt02-password.MANUAL.psql"
RECEIPT_SCOPE = "EXECUTOR_PASSWORD_STORED_NOLOGIN"


class PasswordHarness(OwnerStageHarness):
    def passed_case(self, name: str) -> None:
        self.passed += 1
        print(json.dumps({"stage": "DISPOSABLE_PASSWORD_PG17", "case": name, "status": "PASS"}), flush=True)

    def source_checks(self) -> None:
        source_bytes = (HERE / PSQL_NAME).read_bytes()
        source = source_bytes.decode("utf-8")
        launcher = (HERE / "gpt02_relock_executor_password.MANUAL.sh").read_text()
        digest = hashlib.sha256(source_bytes).hexdigest()
        if f"gpt02_expected_sha={digest}\n" not in launcher:
            raise FixtureFailure("PASSWORD_TEST_LAUNCHER_SOURCE_HASH_MISMATCH")
        attestation = (HERE / "gpt02_relock_executor_attest_readonly.sql").read_bytes().decode("utf-8")
        expected_cte = attestation[attestation.index("WITH expected("):
                                   attestation.index("\nSELECT json_build_object(") + 1]
        actual_cte = source.split("-- BEGIN EXACT ATTESTATION CTE\n", 1)[1].split("-- END EXACT ATTESTATION CTE\n", 1)[0]
        if actual_cte != expected_cte:
            raise FixtureFailure("PASSWORD_TEST_STAGED_CATALOG_GUARD_DRIFT")
        if (re.findall(r"^\\password.*$", source, re.M) != [f"\\password {EXECUTOR}"]
                or re.findall(r"^(?:BEGIN|COMMIT);$", source, re.M) != ["BEGIN;", "COMMIT;"]
                or source.index("COMMIT;") > source.index("SELECT '{\"stage\":\"RESULT_VERIFIED\"")):
            raise FixtureFailure("PASSWORD_TEST_PROMPT_OR_COMMIT_BOUNDARY_INVALID")
        for required in ("\\set ON_ERROR_STOP on", "\\set ON_ERROR_ROLLBACK off", "\\set ECHO none",
                         "\\set ECHO_HIDDEN off", "SET LOCAL password_encryption = 'scram-sha-256';"):
            if required not in source:
                raise FixtureFailure("PASSWORD_TEST_REQUIRED_PSQL_SETTING_MISSING")
        for required in ("--pull never", "--network host", "--read-only", "--cap-drop ALL",
                         "--security-opt no-new-privileges", "--user 65534:65534", "psql -X -W -q -n",
                         "sslmode=verify-full", "user=postgres", "db.xssrfshdrtdfupgqwfdw.supabase.co",
                         "--set=ON_ERROR_STOP=1", "--set=ON_ERROR_ROLLBACK=off"):
            if required not in launcher:
                raise FixtureFailure("PASSWORD_TEST_FIXED_LAUNCHER_CONTRACT_MISSING")
        if launcher.count("--mount ") != 2 or "PGPASSWORD=" in launcher or "--env" in launcher:
            raise FixtureFailure("PASSWORD_TEST_LAUNCHER_SECRET_INPUT_SURFACE_INVALID")
        self.passed_case("reviewed_source_hash_exact_staged_guard_and_fixed_human_launcher")

    def setup_password_fixture(self) -> None:
        self.setup_existing_owner_memberships()
        self.query("postgres", self.manual)
        copied = self.docker("cp", str(HERE / PSQL_NAME), self.name + ":" + CONTAINER_SOURCE)
        if copied.returncode:
            raise FixtureFailure("PASSWORD_TEST_PUBLIC_SOURCE_COPY_FAILED")
        if self.attest()["stagedCatalogMatches"] is not True:
            raise FixtureFailure("PASSWORD_TEST_INERT_STAGED_FIXTURE_MISSING")

    def prompt_run(self, *, user: str = "postgres", first: str = SYNTHETIC_PASSWORD,
                   second: str = SYNTHETIC_PASSWORD, cancel: bool = False) -> tuple[int, str]:
        if user not in ("postgres", "supabase_admin"):
            raise FixtureFailure("PASSWORD_TEST_ACTOR_INVALID")
        command = ["docker", "exec", "-it", "--user", "65534:65534", self.name,
                   "psql", "-X", "-W", "-q", "-n", "--set=ON_ERROR_STOP=1", "--set=VERBOSITY=terse",
                   "-h", "127.0.0.1", "-U", user, "-d", "postgres", "--file=" + CONTAINER_SOURCE]
        master, slave = pty.openpty()
        process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave,
                                   start_new_session=True, close_fds=True)
        os.close(slave)
        transcript = bytearray()
        prompt_stage = 0
        deadline = time.monotonic() + 20
        eof = False
        try:
            while time.monotonic() < deadline:
                ready, _, _ = select.select([master], [], [], 0.05)
                if ready:
                    try:
                        chunk = os.read(master, 4096)
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
                        chunk = b""
                    if not chunk:
                        eof = True
                    transcript.extend(chunk)
                    if len(transcript) > 65536:
                        raise FixtureFailure("PASSWORD_TEST_PTY_OUTPUT_BOUND_EXCEEDED")
                text = transcript.decode("utf-8", errors="replace")
                if prompt_stage == 0 and ("Password:" in text or "Password for user" in text):
                    os.write(master, (SYNTHETIC_ADMIN_INPUT + "\n").encode())
                    prompt_stage = 1
                elif prompt_stage == 1 and "Enter new password for user" in text:
                    os.write(master, (first + "\n").encode())
                    prompt_stage = 2
                elif prompt_stage == 2 and "Enter it again:" in text:
                    os.write(master, b"\x03" if cancel else (second + "\n").encode())
                    prompt_stage = 3
                if process.poll() is not None and (eof or not ready):
                    break
            else:
                raise FixtureFailure("PASSWORD_TEST_NATIVE_PROMPT_TIMEOUT")
            returncode = process.wait(timeout=3)
            text = transcript.decode("utf-8", errors="replace")
            for hidden in (SYNTHETIC_PASSWORD, SYNTHETIC_DIFFERENT, SYNTHETIC_ADMIN_INPUT, "SCRAM-SHA-256$"):
                if hidden in text:
                    raise FixtureFailure("PASSWORD_TEST_TRANSCRIPT_EXPOSED_SYNTHETIC_SECRET")
            return returncode, text
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            os.close(master)

    def denied_prompt(self, name: str, **kwargs) -> None:
        before = self.full_state()
        result, transcript = self.prompt_run(**kwargs)
        if result == 0 or RECEIPT_SCOPE in transcript or self.full_state() != before:
            raise FixtureFailure("PASSWORD_TEST_DENIAL_OR_ROLLBACK_FAILED_" + name.upper())
        self.require(f"SELECT NOT rolcanlogin AND rolconnlimit=1 AND rolpassword IS NULL FROM pg_authid WHERE rolname='{EXECUTOR}';",
                     "PASSWORD_TEST_FAILED_PROMPT_CHANGED_INERT_EXECUTOR")
        self.passed_case(name)

    def denial_tests(self) -> None:
        self.denied_prompt("wrong_native_actor_rejected_before_new_password", user="supabase_admin")
        self.query("fixture_root", f"ALTER ROLE {EXECUTOR} CONNECTION LIMIT 2;")
        before = self.full_state()
        result, transcript = self.prompt_run()
        if (result == 0 or RECEIPT_SCOPE in transcript or "Enter new password for user" in transcript
                or self.full_state() != before):
            raise FixtureFailure("PASSWORD_TEST_NONINERT_PRECONDITION_DID_NOT_DENY")
        self.query("fixture_root", f"ALTER ROLE {EXECUTOR} CONNECTION LIMIT 1;")
        self.passed_case("noninert_role_precondition_denied_before_new_password")
        self.denied_prompt("wrong_confirmation_rolls_back_without_success", second=SYNTHETIC_DIFFERENT)
        self.denied_prompt("empty_native_password_is_rejected_without_success", first="", second="")
        self.denied_prompt("cancelled_confirmation_rolls_back_without_success", cancel=True)

    def success_and_repeat_tests(self) -> None:
        before = self.full_state()
        result, transcript = self.prompt_run()
        if result != 0:
            # Do not print the transcript, even on an unexpected failure.
            fixed_code = re.search(r"EXECUTOR_PASSWORD_[A-Z_]+", transcript)
            line = re.search(r"\.psql:(\d+):", transcript)
            detail = fixed_code.group(0) if fixed_code else ("LINE_" + line.group(1) if line else "NATIVE_FAILURE")
            raise FixtureFailure("PASSWORD_TEST_SUCCESS_PATH_" + detail)
        receipts = [json.loads(line) for line in transcript.splitlines() if line.startswith('{"stage":')]
        if len(receipts) != 1 or receipts[0].get("scope") != RECEIPT_SCOPE:
            raise FixtureFailure("PASSWORD_TEST_COMMITTED_RECEIPT_MISSING")
        receipt = receipts[0]
        if receipt.get("commitConfirmedByThisReceipt") is not True or receipt.get("passwordPresent") is not True:
            raise FixtureFailure("PASSWORD_TEST_RECEIPT_COMMIT_BOUNDARY_INVALID")
        for field in ("executorCanLogin", "credentialFileChecked", "passwordFileMatchVerified",
                      "serviceOrTimerChecked", "authorizationGranted", "signingPermitted", "dispatchPermitted"):
            if receipt.get(field) is not False:
                raise FixtureFailure("PASSWORD_TEST_RECEIPT_EXCEEDS_PASSWORD_ONLY_SCOPE")
        self.require(f"""
          SELECT NOT rolcanlogin AND rolconnlimit=1 AND rolpassword IS NOT NULL
            AND rolpassword LIKE 'SCRAM-SHA-256$%'
          FROM pg_authid WHERE rolname='{EXECUTOR}';
        """, "PASSWORD_TEST_SCRAM_NOT_COMMITTED_OR_EXECUTOR_NOT_INERT")
        stored_state = self.full_state()
        result, transcript = self.prompt_run()
        if (result == 0 or RECEIPT_SCOPE in transcript or "Enter new password for user" in transcript
                or self.full_state() != stored_state):
            raise FixtureFailure("PASSWORD_TEST_REPEAT_OVERWROTE_EXISTING_VERIFIER")
        self.passed_case("existing_executor_verifier_prevents_repeat_or_overwrite")
        # Fixture-only reset lets the complete catalog digest prove the password
        # was the sole lasting change; no raw verifier is read into Python.
        self.query("fixture_root", f"ALTER ROLE {EXECUTOR} PASSWORD NULL;")
        if self.full_state() != before or self.attest()["stagedCatalogMatches"] is not True:
            raise FixtureFailure("PASSWORD_TEST_PROTECTED_CATALOG_OR_ROLE_STATE_CHANGED")
        self.passed_case("native_hidden_password_commits_scram_only_and_preserves_protected_state")


def main() -> int:
    if len(sys.argv) != 1:
        print("Synthetic fixture accepts no live target, password or credential arguments.", file=sys.stderr)
        return 2
    harness = PasswordHarness()
    try:
        harness.source_checks()
        harness.setup_password_fixture()
        harness.denial_tests()
        harness.success_and_repeat_tests()
        print(json.dumps({"stage": "DISPOSABLE_PASSWORD_PG17", "status": "PASS",
                          "passed_cases": harness.passed, "postgres": "17.6",
                          "live_database_contacted": False}), flush=True)
        return 0
    except (FixtureFailure, subprocess.SubprocessError, OSError) as error:
        # No PTY transcript, input, verifier or subprocess command is emitted.
        reason = str(error) if isinstance(error, FixtureFailure) else "PASSWORD_TEST_LOCAL_PROCESS_FAILURE"
        print(json.dumps({"stage": "DISPOSABLE_PASSWORD_PG17", "status": "FAIL",
                          "passed_cases": harness.passed, "reason": reason[:180],
                          "live_database_contacted": False}), flush=True)
        return 1
    finally:
        harness.close()


if __name__ == "__main__":
    raise SystemExit(main())
