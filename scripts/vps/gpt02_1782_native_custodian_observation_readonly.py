#!/usr/bin/env python3
"""Fixed-unit public native custodian observation. No execution/issuer mode.

Only two readonly process shapes exist: literal systemctl show of the existing
custodian unit and PID1 journal metadata for that same unit within <=90 seconds.
No caller command, unit, file or journal field selector is accepted. No MESSAGE
or protected stderr is collected. No result authorizes opening or a checkpoint.
"""
from __future__ import annotations
import hashlib
import json
import re
import subprocess
import time

CUSTODIAN_UNIT = "gpt02-reader-custodian.service"
CUSTODIAN_FRAGMENT = "/etc/systemd/system/" + CUSTODIAN_UNIT
CUSTODIAN_DROPIN = CUSTODIAN_FRAGMENT + ".d/10-readonly-reader-namespace-bind.conf"
MAX_SAFE_INTEGER = (1 << 53) - 1

class NativeObservationRejected(RuntimeError):
    pass


def _integer(value):
    return type(value) is int and 0 <= value <= MAX_SAFE_INTEGER


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise NativeObservationRejected()
        result[key] = value
    return result


def _invalid_number(value):
    raise NativeObservationRejected()


def _json_bytes(data):
    value = json.loads(data.decode("utf-8", "strict"), object_pairs_hook=_unique,
                       parse_constant=_invalid_number, parse_float=_invalid_number)
    if type(value) is not dict:
        raise NativeObservationRejected()
    return value


INVOCATION = re.compile(r"^[0-9a-f]{32}$")


JOURNAL_START = "7d4958e842da4a758f6c1cdc7b36dcc5"


JOURNAL_SUCCESS = "7ad2d189f7e94e70a38c781354912448"


JOURNAL_DONE = "39f53479d3a045ac8e11786248231fbf"


JOURNAL_USAGE = "ae8f7b866b0347b9af31fe1c80b127c0"


JOURNAL_FIELDS = ("UNIT", "INVOCATION_ID", "OBJECT_SYSTEMD_INVOCATION_ID", "JOB_TYPE",
                  "JOB_RESULT", "SERVICE_RESULT", "_PID", "_COMM", "__REALTIME_TIMESTAMP",
                  "_BOOT_ID", "MESSAGE_ID")


def _native_terminal(iid):
    names = ("Id", "LoadState", "FragmentPath", "DropInPaths", "NeedDaemonReload",
             "InvocationID", "ActiveState", "SubState", "Job", "MainPID", "Result", "ExecMainStatus")
    result = subprocess.run(["/usr/bin/systemctl", "show", CUSTODIAN_UNIT, "--no-pager",
                             *("--property=" + name for name in names)],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3, check=False, shell=False, stdin=subprocess.DEVNULL)
    if result.returncode or len(result.stdout) > 8192:
        raise NativeObservationRejected()
    values = {}
    for line in result.stdout.decode("ascii", "strict").splitlines():
        key, sep, value = line.partition("=")
        if not sep or key in values:
            raise NativeObservationRejected()
        values[key] = value
    expected = {"Id": CUSTODIAN_UNIT, "LoadState": "loaded",
                "FragmentPath": CUSTODIAN_FRAGMENT, "DropInPaths": CUSTODIAN_DROPIN,
                "NeedDaemonReload": "no", "ActiveState": "inactive", "SubState": "dead",
                "Job": "", "MainPID": "0", "Result": "success", "ExecMainStatus": "0"}
    if (set(values) != set(names) or any(values[name] != value for name, value in expected.items()) or
            values["InvocationID"] not in ("", iid)):
        raise NativeObservationRejected()
    return {"invocationId": iid, "job": "", "mainPid": 0, "result": "success",
            "execMainStatus": 0, "activeState": "inactive", "subState": "dead"}


def verify_native_journal(data, iid, started_at_ms, completed_at_ms, observed_until_ms, boot_id):
    """Pure parser for bounded, metadata-only PID1 observations; not authority."""
    if (type(iid) is not str or not INVOCATION.fullmatch(iid) or
            type(boot_id) is not str or not INVOCATION.fullmatch(boot_id) or
            not all(_integer(x) for x in (started_at_ms, completed_at_ms, observed_until_ms)) or
            not started_at_ms <= completed_at_ms <= observed_until_ms or
            observed_until_ms - started_at_ms > 90000 or not 0 < len(data) <= 32768):
        raise NativeObservationRejected()
    lines = data.splitlines()
    if not 3 <= len(lines) < 64:
        raise NativeObservationRejected()
    selected, events = [], {}
    for line in lines:
        raw = _json_bytes(line)
        row = {key: raw[key] for key in JOURNAL_FIELDS if key in raw}
        stamp = row.get("__REALTIME_TIMESTAMP", "")
        if type(stamp) is not str or not stamp.isascii() or not stamp.isdecimal():
            raise NativeObservationRejected()
        when = int(stamp)
        if when < started_at_ms * 1000:
            # journalctl second granularity may include the immediately prior line.
            continue
        if when > observed_until_ms * 1000 + 999:
            raise NativeObservationRejected()
        if (row.get("_PID") != "1" or row.get("_COMM") != "systemd" or
                row.get("UNIT") != CUSTODIAN_UNIT or row.get("_BOOT_ID") != boot_id or
                row.get("INVOCATION_ID") != iid or
                row.get("OBJECT_SYSTEMD_INVOCATION_ID", iid) != iid or
                row.get("MESSAGE_ID") not in (JOURNAL_START, JOURNAL_SUCCESS, JOURNAL_DONE, JOURNAL_USAGE) or
                row.get("JOB_TYPE", "start") != "start" or
                row.get("JOB_RESULT", "done") != "done" or
                row.get("SERVICE_RESULT", "success") != "success"):
            raise NativeObservationRejected()
        selected.append(row)
        event = row["MESSAGE_ID"]
        if event != JOURNAL_USAGE:
            if event in events or when > completed_at_ms * 1000 + 999:
                raise NativeObservationRejected()
            events[event] = when
        if event == JOURNAL_START and row.get("JOB_TYPE") != "start":
            raise NativeObservationRejected()
        if event == JOURNAL_DONE and (row.get("JOB_TYPE") != "start" or row.get("JOB_RESULT") != "done"):
            raise NativeObservationRejected()
    if (set(events) != {JOURNAL_START, JOURNAL_SUCCESS, JOURNAL_DONE} or
            not events[JOURNAL_START] < events[JOURNAL_SUCCESS] <= events[JOURNAL_DONE]):
        raise NativeObservationRejected()
    encoded = json.dumps(selected, sort_keys=True, separators=(",", ":")).encode()
    return {"schema": "gpt02-reader-attempt-native-journal/v1", "unit": CUSTODIAN_UNIT,
            "nativeInvocationId": iid, "startAtUs": str(events[JOURNAL_START]),
            "deactivatedAtUs": str(events[JOURNAL_SUCCESS]), "jobDoneAtUs": str(events[JOURNAL_DONE]),
            "bootId": boot_id, "observedUntilMs": observed_until_ms, "recordCount": len(selected),
            "recordsSha256": hashlib.sha256(encoded).hexdigest()}


def reconcile_custodian_invocation(native_iid, started_at_ms, completed_at_ms, prior_iid):
    """Independently observe this native unit; no start/stop, secrets or MESSAGE."""
    if (type(native_iid) is not str or not INVOCATION.fullmatch(native_iid) or
            type(prior_iid) is not str or (prior_iid and not INVOCATION.fullmatch(prior_iid)) or
            native_iid == prior_iid or not all(_integer(x) for x in (started_at_ms, completed_at_ms))):
        raise NativeObservationRejected()
    before = _native_terminal(native_iid)
    now = int(time.time() * 1000)
    if not started_at_ms <= completed_at_ms <= now or now - started_at_ms > 90000:
        raise NativeObservationRejected()
    # Fixed kernel public identity only, bounded read; never a credential source.
    with open("/proc/sys/kernel/random/boot_id", "r", encoding="ascii") as source:
        boot_id = source.read(64).strip().replace("-", "")
    command = ["/usr/bin/journalctl", "--no-pager", "--output=json", "--lines=64",
               "--output-fields=" + ",".join(JOURNAL_FIELDS),
               "--since=@" + str(started_at_ms // 1000),
               "_PID=1", "UNIT=" + CUSTODIAN_UNIT]
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=3, check=False, shell=False, stdin=subprocess.DEVNULL)
    if result.returncode:
        raise NativeObservationRejected()
    observed_until = int(time.time() * 1000)
    evidence = verify_native_journal(result.stdout, native_iid, started_at_ms,
                                     completed_at_ms, observed_until, boot_id)
    after = _native_terminal(native_iid)
    if before != after:
        raise NativeObservationRejected()
    return {"unitTerminal": after, "journalEvidence": evidence}
