#!/usr/bin/env python3
"""Test the human-admin owner-stage file only in isolated PostgreSQL 17.6.

Reuses the existing network-none Docker fixture. Its bootstrap superuser is
named supabase_admin to reproduce grantor semantics; fixture_root control calls
are mapped to that synthetic bootstrap identity. The wrapper itself always runs
as the real, non-superuser postgres role with its existing ADMIN membership.
No live target, credential, host path or provisioning argument is accepted.
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys

from test_gpt02_relock_executor_pg17 import FixtureFailure, Harness, HERE


STAGE_SHA256 = "1337183386cd467a13a643d8f82906d828bfed40e08fedeb0edbdb907abb6034"
BEGIN_MARKER = "-- BEGIN EXACT REVIEWED STAGE BODY\n"
END_MARKER = "-- END EXACT REVIEWED STAGE BODY\n"
FAULT_MARKERS = {
    "after_set": "-- OWNER_STAGE_TEST_BOUNDARY_AFTER_SET",
    "after_stage": "-- OWNER_STAGE_TEST_BOUNDARY_AFTER_STAGE",
}


class OwnerStageHarness(Harness):
    def __init__(self) -> None:
        super().__init__()
        self.manual = (HERE / "gpt02_relock_executor_owner_stage.MANUAL.sql").read_bytes().decode("utf-8")

    def docker(self, *args: str, timeout: int = 45) -> subprocess.CompletedProcess[str]:
        # This changes only the disposable image's bootstrap role name. It does
        # not change any endpoint, isolation setting or native postgres privilege.
        args = tuple("POSTGRES_USER=supabase_admin" if value == "POSTGRES_USER=fixture_root"
                     else value for value in args)
        return super().docker(*args, timeout=timeout)

    def psql_command(self, user: str) -> list[str]:
        return super().psql_command("supabase_admin" if user == "fixture_root" else user)

    def passed_case(self, name: str) -> None:
        self.passed += 1
        print(json.dumps({"stage": "DISPOSABLE_OWNER_STAGE_PG17", "case": name, "status": "PASS"}), flush=True)

    def source_integrity(self) -> None:
        stage_bytes = (HERE / "gpt02_relock_executor_stage.CANDIDATE.sql").read_bytes()
        if hashlib.sha256(stage_bytes).hexdigest() != STAGE_SHA256:
            raise FixtureFailure("reviewed stage source hash changed")
        stage = stage_bytes.decode("utf-8")
        if re.findall(r"^(?:BEGIN|COMMIT);$", stage, re.M) != ["BEGIN;", "COMMIT;"]:
            raise FixtureFailure("reviewed stage outer boundaries changed")
        if not stage.endswith("COMMIT;\n"):
            raise FixtureFailure("reviewed stage trailing boundary changed")
        body = stage.replace("BEGIN;\n", "", 1).removesuffix("COMMIT;\n")
        if self.manual.count(BEGIN_MARKER) != 1 or self.manual.count(END_MARKER) != 1:
            raise FixtureFailure("manual stage embed markers are ambiguous")
        embedded = self.manual.split(BEGIN_MARKER, 1)[1].split(END_MARKER, 1)[0]
        if embedded != body or f"-- Reviewed stage SHA256: {STAGE_SHA256}\n" not in self.manual:
            raise FixtureFailure("manual wrapper changed reviewed stage bytes beyond outer delimiters")
        if re.findall(r"^(?:BEGIN|COMMIT);$", self.manual, re.M) != ["BEGIN;", "COMMIT;"]:
            raise FixtureFailure("manual wrapper does not have one outer transaction")
        for marker in FAULT_MARKERS.values():
            if self.manual.count(marker) != 1:
                raise FixtureFailure("fixture fault boundary is ambiguous")
        self.passed_case("exact_reviewed_stage_hash_and_bytes_with_one_outer_transaction")

    def setup_existing_owner_memberships(self) -> None:
        self.bootstrap()
        self.query("fixture_root", """
          GRANT gpt02_store_owner TO postgres
            WITH ADMIN TRUE, INHERIT FALSE, SET FALSE GRANTED BY supabase_admin;
        """)
        # Real native postgres, using its existing ADMIN right. This setup models
        # the already-present live self-granted row; the manual wrapper is never
        # permitted to create the row if it is absent.
        self.query("postgres", """
          GRANT gpt02_store_owner TO postgres
            WITH ADMIN FALSE, INHERIT FALSE, SET FALSE GRANTED BY postgres;
        """)
        self.require("""
          SELECT (SELECT rolcreaterole AND NOT rolsuper FROM pg_roles WHERE rolname='postgres')
            AND NOT pg_has_role('postgres','gpt02_store_owner','SET')
            AND (SELECT count(*) FROM pg_auth_members WHERE roleid='gpt02_store_owner'::regrole)=2
            AND EXISTS(SELECT 1 FROM pg_auth_members
              WHERE roleid='gpt02_store_owner'::regrole AND member='postgres'::regrole
                AND grantor='supabase_admin'::regrole AND admin_option
                AND NOT inherit_option AND NOT set_option)
            AND EXISTS(SELECT 1 FROM pg_auth_members
              WHERE roleid='gpt02_store_owner'::regrole AND member='postgres'::regrole
                AND grantor='postgres'::regrole AND NOT admin_option
                AND NOT inherit_option AND NOT set_option);
        """, "fixture does not reproduce exact two existing memberships and native ADMIN authority")

    def owner_rows(self) -> str:
        # OIDs and every logical catalog field are compared, not just flags.
        return self.scalar("""
          SELECT COALESCE(json_agg(row_to_json(m) ORDER BY m.oid),'[]'::json)
          FROM pg_auth_members m WHERE m.roleid='gpt02_store_owner'::regrole;
        """)

    def full_state(self) -> tuple[str, str]:
        return self.state(), self.owner_rows()

    def rejected(self, script: str, error: str, case: str, user: str = "postgres") -> None:
        before = self.full_state()
        self.query(user, script, expect_error=error)
        if self.full_state() != before:
            raise FixtureFailure("rejected owner stage changed roles, source, ACLs or owner membership rows")
        self.passed_case(case)

    def fault_script(self, point: str) -> tuple[str, str]:
        marker = FAULT_MARKERS[point]
        error = "OWNER_STAGE_FIXTURE_FAILURE_" + point.upper()
        failure = f"\nDO $fixture_fault$ BEGIN RAISE EXCEPTION '{error}'; END $fixture_fault$;\n"
        return self.manual.replace(marker, marker + failure, 1), error

    def denial_tests(self) -> None:
        self.rejected(self.manual, "OWNER_STAGE_NATIVE_DEV_ADMIN_REQUIRED",
                      "wrong_native_actor_cannot_stage_or_change_owner_access", user="fixture_root")
        self.query("postgres", "REVOKE gpt02_store_owner FROM postgres GRANTED BY postgres;")
        self.rejected(self.manual, "OWNER_STAGE_EXACT_EXISTING_MEMBERSHIPS_REQUIRED",
                      "missing_self_granted_row_is_denied_without_adding_membership")
        self.query("postgres", """
          GRANT gpt02_store_owner TO postgres
            WITH ADMIN FALSE, INHERIT FALSE, SET FALSE GRANTED BY postgres;
          GRANT gpt02_store_owner TO postgres WITH INHERIT TRUE GRANTED BY postgres;
        """)
        self.rejected(self.manual, "OWNER_STAGE_EXACT_EXISTING_MEMBERSHIPS_REQUIRED",
                      "altered_existing_membership_is_denied_without_partial_changes")
        self.query("postgres", "GRANT gpt02_store_owner TO postgres WITH INHERIT FALSE GRANTED BY postgres;")
        for point in ("after_set", "after_stage"):
            script, error = self.fault_script(point)
            self.rejected(script, error, "transaction_rollback_" + point + "_restores_exact_catalog")
            self.require("SELECT NOT pg_has_role('postgres','gpt02_store_owner','SET');",
                         "failed owner stage left effective SET enabled")

    def continue_on_error_tests(self) -> None:
        command = [part.replace("ON_ERROR_STOP=1", "ON_ERROR_STOP=0")
                   for part in self.psql_command("postgres")]
        for point in ("after_set", "after_stage"):
            script, error = self.fault_script(point)
            before = self.full_state()
            result = subprocess.run(command, input=script, text=True, capture_output=True, timeout=30)
            if error not in result.stderr or "RESULT_VERIFIED" in result.stdout:
                raise FixtureFailure("continue-on-error client emitted false owner-stage success")
            if self.full_state() != before:
                raise FixtureFailure("continue-on-error client committed partial owner-stage changes")
        self.passed_case("continue_on_error_cannot_emit_success_or_commit_partial_owner_stage")

    def success_test(self) -> None:
        original_owner_rows = self.owner_rows()
        result = json.loads(self.query("postgres", self.manual))
        if (result.get("stage") != "RESULT_VERIFIED" or result.get("scope") != "MANUAL_OWNER_STAGE_INERT"
                or result.get("reviewedStageSha256") != STAGE_SHA256
                or result.get("ownerMembershipRowsRestored") != 2 or result.get("functionsMatched") != 5):
            raise FixtureFailure("owner-stage receipt did not match exact reviewed scope")
        for key in ("commitConfirmedByThisRow", "ownerSetBefore", "ownerSetAfter", "executorCanLogin", "executorPasswordPresent",
                    "authorizationGranted", "signingPermitted", "dispatchPermitted"):
            if result.get(key) is not False:
                raise FixtureFailure("owner-stage receipt claimed activation or retained owner access")
        if self.owner_rows() != original_owner_rows:
            raise FixtureFailure("successful owner stage changed an original membership row or OID")
        self.require("SELECT NOT pg_has_role('postgres','gpt02_store_owner','SET');",
                     "successful owner stage left effective SET enabled")
        if self.attest()["stagedCatalogMatches"] is not True:
            raise FixtureFailure("successful owner stage did not produce exact inert five-function state")
        self.passed_case("native_admin_stages_exact_functions_and_restores_both_membership_rows")
        self.rejected(self.manual, "EXECUTOR_STAGE_FUNCTION_SOURCE_OR_ACL_DRIFT",
                      "repeated_manual_stage_is_denied_without_reopening_owner_access")


def main() -> int:
    if len(sys.argv) != 1:
        print("This disposable harness accepts no host, credential or provisioning arguments.", file=sys.stderr)
        return 2
    harness = OwnerStageHarness()
    try:
        harness.source_integrity()
        harness.setup_existing_owner_memberships()
        harness.denial_tests()
        harness.continue_on_error_tests()
        harness.success_test()
        print(json.dumps({"stage": "DISPOSABLE_OWNER_STAGE_PG17", "status": "PASS",
                          "passed_cases": harness.passed, "postgres": "17.6",
                          "live_database_contacted": False}), flush=True)
        return 0
    except (FixtureFailure, subprocess.SubprocessError, OSError) as error:
        print(json.dumps({"stage": "DISPOSABLE_OWNER_STAGE_PG17", "status": "FAIL",
                          "passed_cases": harness.passed, "reason": str(error)[:300],
                          "live_database_contacted": False}), flush=True)
        return 1
    finally:
        harness.close()


if __name__ == "__main__":
    raise SystemExit(main())
