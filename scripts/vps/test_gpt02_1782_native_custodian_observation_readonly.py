#!/usr/bin/env python3
"""Offline native-observation contracts: no real process, unit or journal call."""
import ast
import copy
import json
from pathlib import Path
from subprocess import CompletedProcess, TimeoutExpired
import unittest
from unittest.mock import patch, mock_open

import gpt02_1782_native_custodian_observation_readonly as m

IID = "2cc3e4e82b0d4804a95a9e29dfb65d7f"
OTHER = "1" * 32
BOOT = "283d52982c3f42e68303945089ea1245"
START = 1796289727000
END = 1796289731600
NOW = END + 1000


def records():
    # Public PID1 event shapes observed on the completed historical invocation.
    common = {"UNIT": m.CUSTODIAN_UNIT, "_PID": "1", "_COMM": "systemd",
              "_BOOT_ID": BOOT, "INVOCATION_ID": IID}
    return [
        {**common, "MESSAGE_ID": m.JOURNAL_START, "JOB_TYPE": "start", "__REALTIME_TIMESTAMP": "1796289727031943"},
        {**common, "MESSAGE_ID": m.JOURNAL_SUCCESS, "__REALTIME_TIMESTAMP": "1796289731584347"},
        {**common, "MESSAGE_ID": m.JOURNAL_DONE, "JOB_TYPE": "start", "JOB_RESULT": "done", "__REALTIME_TIMESTAMP": "1796289731584623"},
        {**common, "MESSAGE_ID": m.JOURNAL_USAGE, "__REALTIME_TIMESTAMP": "1796289731586578"},
    ]


def wire(rows):
    return b"\n".join(json.dumps(row).encode() for row in rows) + b"\n"


def state(iid="", **changes):
    values = {"Id": m.CUSTODIAN_UNIT, "LoadState": "loaded", "FragmentPath": m.CUSTODIAN_FRAGMENT,
              "DropInPaths": m.CUSTODIAN_DROPIN, "NeedDaemonReload": "no", "InvocationID": iid,
              "ActiveState": "inactive", "SubState": "dead", "Job": "", "MainPID": "0",
              "Result": "success", "ExecMainStatus": "0"}
    values.update(changes)
    return ("\n".join(key + "=" + value for key, value in values.items()) + "\n").encode()


class JournalTests(unittest.TestCase):
    def check(self, rows=None, **kw):
        args = dict(iid=IID, started_at_ms=START, completed_at_ms=END, observed_until_ms=NOW, boot_id=BOOT)
        args.update(kw)
        return m.verify_native_journal(wire(records() if rows is None else rows), **args)

    def test_exact_native_events_are_evidence_only(self):
        result = self.check()
        self.assertEqual(result["nativeInvocationId"], IID)
        self.assertEqual(result["jobDoneAtUs"], "1796289731584623")
        self.assertEqual(result["recordCount"], 4)
        self.assertNotIn("authorizationGranted", result)
        self.assertNotIn("readerE2eVerified", result)

    def test_missing_each_required_native_event_denies(self):
        for index in range(3):
            rows = records(); del rows[index]
            with self.subTest(index=index), self.assertRaises(m.NativeObservationRejected): self.check(rows)

    def test_other_invocation_even_after_done_denies(self):
        rows = records()
        rows.append({**rows[0], "INVOCATION_ID": OTHER, "__REALTIME_TIMESTAMP": str(NOW * 1000)})
        with self.assertRaises(m.NativeObservationRejected): self.check(rows)

    def test_other_unit_pid_comm_boot_or_object_iid_denies(self):
        for field, value in (("UNIT", "other.service"), ("_PID", "2"), ("_COMM", "other"),
                             ("_BOOT_ID", OTHER), ("OBJECT_SYSTEMD_INVOCATION_ID", OTHER)):
            rows = records(); rows[1][field] = value
            with self.subTest(field=field), self.assertRaises(m.NativeObservationRejected): self.check(rows)

    def test_failed_job_service_or_unknown_terminal_event_denies(self):
        for index, field, value in ((2, "JOB_RESULT", "failed"), (1, "SERVICE_RESULT", "exit-code"),
                                    (0, "JOB_TYPE", "stop"), (1, "MESSAGE_ID", "f" * 32)):
            rows = records(); rows[index][field] = value
            with self.subTest(field=field), self.assertRaises(m.NativeObservationRejected): self.check(rows)

    def test_duplicate_required_event_or_reordered_timestamps_denies(self):
        rows = records(); rows.append(dict(rows[2]))
        with self.assertRaises(m.NativeObservationRejected): self.check(rows)
        rows = records(); rows[0]["__REALTIME_TIMESTAMP"] = rows[2]["__REALTIME_TIMESTAMP"]
        with self.assertRaises(m.NativeObservationRejected): self.check(rows)

    def test_future_event_and_completion_outside_wrapper_interval_denies(self):
        rows = records(); rows[3]["__REALTIME_TIMESTAMP"] = str((NOW + 1) * 1000)
        with self.assertRaises(m.NativeObservationRejected): self.check(rows)
        with self.assertRaises(m.NativeObservationRejected): self.check(completed_at_ms=END - 1000)

    def test_bounds_and_duplicate_json_deny(self):
        for args in ({"started_at_ms": True}, {"observed_until_ms": START + 90001}, {"iid": "x"}, {"boot_id": "bad"}):
            with self.subTest(args=args), self.assertRaises(m.NativeObservationRejected): self.check(**args)
        with self.assertRaises(m.NativeObservationRejected): self.check(records() * 16)
        with self.assertRaises(m.NativeObservationRejected):
            m.verify_native_journal(b" " * 32769, IID, START, END, NOW, BOOT)
        data = wire(records()).replace(b'"_PID": "1"', b'"_PID": "1", "_PID": "1"', 1)
        with self.assertRaises(m.NativeObservationRejected): m.verify_native_journal(data, IID, START, END, NOW, BOOT)


class ProcessBoundaryTests(unittest.TestCase):
    def invoke(self, statuses=None, journal=None):
        statuses = statuses or [state(), state()]
        journal = wire(records()) if journal is None else journal
        replies = [CompletedProcess([], 0, statuses[0]), CompletedProcess([], 0, journal), CompletedProcess([], 0, statuses[1])]
        with patch.object(m.subprocess, "run", side_effect=replies) as run, \
             patch.object(m.time, "time", return_value=NOW / 1000), \
             patch("builtins.open", mock_open(read_data="283d5298-2c3f-42e6-8303-945089ea1245\n")):
            result = m.reconcile_custodian_invocation(IID, START, END, "")
        return result, run.call_args_list

    def test_cleared_current_iid_requires_three_real_journal_events(self):
        result, calls = self.invoke()
        self.assertEqual(result["unitTerminal"]["invocationId"], IID)
        self.assertEqual(result["journalEvidence"]["recordCount"], 4)
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[0].args[0][:3], ["/usr/bin/systemctl", "show", m.CUSTODIAN_UNIT])
        self.assertEqual(calls[1].args[0][0], "/usr/bin/journalctl")
        self.assertIn("_PID=1", calls[1].args[0])
        self.assertIn("UNIT=" + m.CUSTODIAN_UNIT, calls[1].args[0])
        self.assertIn("--lines=64", calls[1].args[0])
        fields = next(arg for arg in calls[1].args[0] if arg.startswith("--output-fields="))
        self.assertNotIn("MESSAGE", fields.split("=", 1)[1].split(","))
        for call in calls:
            self.assertFalse(call.kwargs["shell"])
            self.assertEqual(call.kwargs["stderr"], m.subprocess.DEVNULL)
            self.assertEqual(call.kwargs["stdin"], m.subprocess.DEVNULL)
            self.assertEqual(call.kwargs["timeout"], 3)

    def test_same_current_iid_also_requires_independent_journal(self):
        self.invoke([state(IID), state(IID)])
        with self.assertRaises(m.NativeObservationRejected): self.invoke(journal=b"")

    def test_notfound_or_default_success_alone_is_never_proof(self):
        for changes in ({"LoadState": "not-found"}, {"FragmentPath": ""}, {"DropInPaths": ""},
                        {"NeedDaemonReload": "yes"}, {"Job": "123"}, {"MainPID": "4"},
                        {"ActiveState": "active"}, {"ExecMainStatus": "1"}):
            with self.subTest(changes=changes), self.assertRaises(m.NativeObservationRejected): self.invoke([state(**changes), state()])

    def test_other_iid_at_either_state_observation_denies(self):
        for statuses in ([state(OTHER), state()], [state(), state(OTHER)]):
            with self.subTest(statuses=statuses), self.assertRaises(m.NativeObservationRejected): self.invoke(statuses)

    def test_reused_iid_is_denied_before_process(self):
        with patch.object(m.subprocess, "run") as run, self.assertRaises(m.NativeObservationRejected):
            m.reconcile_custodian_invocation(IID, START, END, IID)
        run.assert_not_called()

    def test_process_failure_timeout_and_oversized_state_fail_closed(self):
        for outcome in (CompletedProcess([], 1, b""), CompletedProcess([], 0, b"x" * 8193), TimeoutExpired("fixed", 3)):
            with self.subTest(kind=type(outcome).__name__), patch.object(m.subprocess, "run", side_effect=outcome if isinstance(outcome, Exception) else None, return_value=outcome):
                with self.assertRaises((m.NativeObservationRejected, TimeoutExpired)):
                    m.reconcile_custodian_invocation(IID, START, END, "")

    def test_source_only_two_fixed_readonly_process_sites_and_no_cli(self):
        source = Path(m.__file__).read_text(); tree = ast.parse(source)
        functions = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
        sites = []
        for name, fn in functions.items():
            for node in ast.walk(fn):
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.func.value.id == "subprocess":
                    self.assertEqual(node.func.attr, "run")
                    sites.append(name)
                    keys = {x.arg: x.value for x in node.keywords}
                    self.assertIsInstance(keys["shell"], ast.Constant); self.assertIs(keys["shell"].value, False)
                    self.assertEqual(ast.literal_eval(keys["timeout"]), 3)
        self.assertEqual(sorted(sites), ["_native_terminal", "reconcile_custodian_invocation"])
        self.assertEqual([x.arg for x in functions["reconcile_custodian_invocation"].args.args],
                         ["native_iid", "started_at_ms", "completed_at_ms", "prior_iid"])
        for forbidden in ("os.system", "Popen", "--start", "--stop", "systemd-run", "ALTER ROLE", "password", "requests."):
            self.assertNotIn(forbidden, source)
        self.assertNotIn("__main__", source)


if __name__ == "__main__": unittest.main()
