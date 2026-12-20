#!/usr/bin/env python3
"""JOB-08 synthetic, local-only acceptance fixture; NOT an AI Task/OpenClaw deployment.

A real child is killed after a durable checkpoint. An isolated supervisor observes
exit and lease expiry, resumes only B with a new fencing generation, and a distinct
receiver verifies one result and records one ACK. No network, credentials, model,
actual DEV database or operational authority is used. SQLite state is disposable.
No network code is invoked; this does not claim OS-enforced network isolation.
Distinct process identity is fixture-only, not independent credential authentication.
"""
from contextlib import contextmanager
import hashlib
import json
import multiprocessing as mp
import os
from pathlib import Path
import signal
import sqlite3
import sys
import tempfile
import time

JOB = "JOB08-SYNTHETIC-ONEJOB"
A_OWNER, B_OWNER, RECEIVER = "fixture-worker-a", "fixture-worker-b", "fixture-receiver"
LEASE_A_SECONDS, LEASE_B_SECONDS = 3.0, 5.0
CHILD_ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8", "TZ": "UTC",
             "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1"}
TIMEOUT_SECONDS = 25.0


class Denied(Exception):
    """Expected fixture denial; code is safe to report."""


def check(condition, code):
    if not condition:
        raise RuntimeError(code)


def require(condition, code):
    if not condition:
        raise Denied(code)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def computation_a():
    return sum((13, 11, 10, 8, 6, 5))


def computation_b(checkpoint):
    check(checkpoint == 53, "CHECKPOINT_VALUE_MISMATCH")
    return sum((6, 8))


def result_body(checkpoint, remaining, fence):
    return {"job": JOB, "checkpoint": checkpoint, "remaining": remaining,
            "total": checkpoint + remaining, "fence": fence}


def now():
    # Monotonic clock is common across processes on the same host. Real elapsed
    # time is used, not a manipulated clock or instant expiry.
    return time.monotonic()


@contextmanager
def txn(path):
    con = sqlite3.connect(path, timeout=0.5, isolation_level=None)
    con.row_factory = sqlite3.Row
    try:
        con.execute("PRAGMA foreign_keys=ON")
        con.execute("PRAGMA synchronous=FULL")
        con.execute("BEGIN IMMEDIATE")
        yield con
        con.execute("COMMIT")
    except BaseException:
        if con.in_transaction:
            con.execute("ROLLBACK")
        raise
    finally:
        con.close()


def setup(path):
    with txn(path) as con:
        con.execute("""CREATE TABLE job (
            id TEXT PRIMARY KEY, status TEXT NOT NULL, fence INTEGER NOT NULL,
            owner TEXT, owner_pid INTEGER, expires REAL,
            checkpoint INTEGER, checkpoint_hash TEXT, result TEXT, result_hash TEXT,
            result_worker_pid INTEGER, ack_receiver_pid INTEGER,
            CHECK (status IN ('QUEUED','RUNNING_A','CHECKPOINTED','RUNNING_B','WAITING_ACK','COMPLETE'))
        )""")
        con.execute("""CREATE TABLE event (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES job(id),
            kind TEXT NOT NULL, actor TEXT NOT NULL, pid INTEGER NOT NULL,
            fence INTEGER NOT NULL, payload_hash TEXT NOT NULL, UNIQUE(job_id,kind)
        )""")
        con.execute("INSERT INTO job(id,status,fence) VALUES (?, 'QUEUED', 0)", (JOB,))
        event(con, "REGISTERED", "fixture-supervisor", 0, {"job": JOB})


def row(con, job_id=JOB):
    found = con.execute("SELECT * FROM job WHERE id=?", (job_id,)).fetchone()
    require(found is not None, "JOB_NOT_FOUND")
    return found


def event(con, kind, actor, fence, payload):
    con.execute("INSERT INTO event(job_id,kind,actor,pid,fence,payload_hash) VALUES(?,?,?,?,?,?)",
                (JOB, kind, actor, os.getpid(), fence, digest(payload)))


def claim(path, owner):
    with txn(path) as con:
        job = row(con)
        if owner == A_OWNER:
            require(job["status"] == "QUEUED" and job["fence"] == 0, "INITIAL_ALREADY_CLAIMED")
            fence, state, seconds = 1, "RUNNING_A", LEASE_A_SECONDS
            kind = "CLAIM_A"
        elif owner == B_OWNER:
            require(job["status"] == "CHECKPOINTED" and job["fence"] == 1, "RECOVERY_STATE_MISMATCH")
            require(job["expires"] is not None and job["expires"] <= now(), "LEASE_ACTIVE")
            require(job["checkpoint"] == 53 and job["checkpoint_hash"] == digest({"job": JOB, "A": 53}), "CHECKPOINT_MISMATCH")
            fence, state, seconds = 2, "RUNNING_B", LEASE_B_SECONDS
            kind = "CLAIM_B"
        else:
            raise Denied("OWNER_DENIED")
        expiry = now() + seconds
        con.execute("UPDATE job SET status=?,fence=?,owner=?,owner_pid=?,expires=? WHERE id=?",
                    (state, fence, owner, os.getpid(), expiry, JOB))
        event(con, kind, owner, fence, {"job": JOB, "fence": fence})
        return fence, expiry


def guard_lease(job, owner, fence):
    require(job["owner"] == owner and job["owner_pid"] == os.getpid() and job["fence"] == fence,
            "FENCE_OWNER_MISMATCH")
    require(job["expires"] is not None and job["expires"] > now(), "LEASE_EXPIRED")


def write_a(path, owner, fence, value):
    with txn(path) as con:
        job = row(con)
        guard_lease(job, owner, fence)
        require(job["status"] == "RUNNING_A" and fence == 1, "CHECKPOINT_STATE_MISMATCH")
        require(job["checkpoint"] is None and value == 53, "CHECKPOINT_INVALID")
        checkpoint = {"job": JOB, "A": value}
        con.execute("UPDATE job SET status='CHECKPOINTED',checkpoint=?,checkpoint_hash=? WHERE id=?",
                    (value, digest(checkpoint), JOB))
        event(con, "CHECKPOINT_A", owner, fence, checkpoint)
        return digest(checkpoint)


def read_checkpoint(path, owner, fence):
    with txn(path) as con:
        job = row(con)
        guard_lease(job, owner, fence)
        require(job["status"] == "RUNNING_B" and fence == 2, "RECOVERY_STATE_MISMATCH")
        value = job["checkpoint"]
        require(value == 53 and job["checkpoint_hash"] == digest({"job": JOB, "A": value}), "CHECKPOINT_MISMATCH")
        return value


def write_b(path, owner, fence, value):
    with txn(path) as con:
        job = row(con)
        guard_lease(job, owner, fence)
        require(job["status"] == "RUNNING_B" and fence == 2 and job["result"] is None, "RESULT_STATE_MISMATCH")
        require(job["checkpoint"] == 53 and job["checkpoint_hash"] == digest({"job": JOB, "A": 53}) and value == 14,
                "RESULT_INVALID")
        result = result_body(job["checkpoint"], value, fence)
        encoded = json.dumps(result, sort_keys=True, separators=(",", ":"))
        result_hash = digest(result)
        con.execute("UPDATE job SET status='WAITING_ACK', result=?,result_hash=?,result_worker_pid=?,owner=NULL,owner_pid=NULL,expires=NULL WHERE id=?",
                    (encoded, result_hash, os.getpid(), JOB))
        event(con, "RESULT_B", owner, fence, result)
        return result_hash


def ack(path, job_id, receiver, fence, result_hash):
    with txn(path) as con:
        job = row(con, job_id)
        require(receiver == RECEIVER and job["result_worker_pid"] != os.getpid(), "RECEIVER_NOT_DISTINCT")
        require(job["status"] != "COMPLETE", "DUPLICATE_ACK")
        require(fence == job["fence"] == 2, "ACK_STALE_FENCE")
        require(job["status"] == "WAITING_ACK", "ACK_STATE_MISMATCH")
        require(job["result_hash"] == result_hash, "ACK_RESULT_HASH_MISMATCH")
        # Receiver independently specifies expected values, validates persisted
        # canonical result and checkpoint, and checks prior event provenance.
        expected = {"job": JOB, "checkpoint": 53, "remaining": 14, "total": 67, "fence": 2}
        require(job["checkpoint_hash"] == digest({"job": JOB, "A": 53}), "ACK_CHECKPOINT_MISMATCH")
        require(json.loads(job["result"]) == expected and digest(expected) == result_hash, "ACK_RESULT_INVALID")
        receipts = con.execute("SELECT kind,pid,fence,payload_hash FROM event WHERE job_id=? ORDER BY seq", (JOB,)).fetchall()
        require([r["kind"] for r in receipts] == ["REGISTERED", "CLAIM_A", "CHECKPOINT_A", "CLAIM_B", "RESULT_B"], "ACK_EVENT_CHAIN_INVALID")
        require(receipts[2]["payload_hash"] == job["checkpoint_hash"] and receipts[2]["pid"] == receipts[1]["pid"] and receipts[2]["fence"] == 1, "ACK_CHECKPOINT_PROVENANCE")
        require(receipts[4]["payload_hash"] == result_hash and receipts[4]["pid"] == job["result_worker_pid"] == receipts[3]["pid"] and receipts[4]["fence"] == 2, "ACK_RESULT_PROVENANCE")
        require(receipts[2]["pid"] != receipts[4]["pid"] != os.getpid() and receipts[2]["pid"] != os.getpid(), "ACK_PROCESS_NOT_DISTINCT")
        con.execute("UPDATE job SET status='COMPLETE',ack_receiver_pid=? WHERE id=?", (os.getpid(), JOB))
        event(con, "FINAL_ACK", receiver, fence, {"job": JOB, "result_hash": result_hash})


def expect_denied(call, code):
    try:
        call()
    except Denied as e:
        check(str(e) == code, "UNEXPECTED_DENIAL:" + str(e))
        return code
    raise RuntimeError("MISSING_DENIAL:" + code)


def snapshot(path):
    with txn(path) as con:
        return dict(row(con)), [dict(r) for r in con.execute("SELECT * FROM event ORDER BY seq")]


def verify_child_env():
    check(dict(os.environ) == CHILD_ENV, "CHILD_ENV_NOT_MINIMAL")


def worker_a(path, pipe):
    verify_child_env()
    fence, expiry = claim(path, A_OWNER)
    checkpoint_hash = write_a(path, A_OWNER, fence, computation_a())
    pipe.send({"pid": os.getpid(), "fence": fence, "expiry": expiry, "checkpoint_hash": checkpoint_hash})
    pipe.close()
    # Never execute B. Wait for supervisor's actual SIGKILL after commit.
    while True:
        time.sleep(0.1)


def worker_b(path, pipe):
    verify_child_env()
    fence, _ = claim(path, B_OWNER)
    a = read_checkpoint(path, B_OWNER, fence)
    denied = expect_denied(lambda: write_a(path, B_OWNER, fence, a), "CHECKPOINT_STATE_MISMATCH")
    stale = expect_denied(lambda: write_b(path, B_OWNER, 1, 14), "FENCE_OWNER_MISMATCH")
    result_hash = write_b(path, B_OWNER, fence, computation_b(a))
    pipe.send({"pid": os.getpid(), "fence": fence, "checkpoint": a, "result_hash": result_hash, "a_replay": denied, "stale_fence": stale})
    pipe.close()


def receiver(path, pipe, result_hash):
    verify_child_env()
    denied = [
        expect_denied(lambda: ack(path, "OTHER-JOB", RECEIVER, 2, result_hash), "JOB_NOT_FOUND"),
        expect_denied(lambda: ack(path, JOB, B_OWNER, 2, result_hash), "RECEIVER_NOT_DISTINCT"),
        expect_denied(lambda: ack(path, JOB, RECEIVER, 1, result_hash), "ACK_STALE_FENCE"),
        expect_denied(lambda: ack(path, JOB, RECEIVER, 2, "0" * 64), "ACK_RESULT_HASH_MISMATCH"),
    ]
    ack(path, JOB, RECEIVER, 2, result_hash)
    denied.append(expect_denied(lambda: ack(path, JOB, RECEIVER, 2, result_hash), "DUPLICATE_ACK"))
    pipe.send({"pid": os.getpid(), "denials": denied})
    pipe.close()


def run_fixture(path):
    setup(path)
    ctx = mp.get_context("spawn")
    deadline = now() + TIMEOUT_SECONDS
    children = []

    def remaining():
        seconds = deadline - now()
        check(seconds > 0, "FIXTURE_TIMEOUT")
        return seconds

    def start(target, *args):
        receive, send = ctx.Pipe(duplex=False)
        child = ctx.Process(target=target, args=(path, send, *args))
        child.start()
        send.close()
        children.append((child, receive))
        return child, receive

    def read(receive):
        check(receive.poll(remaining()), "CHILD_RECEIPT_TIMEOUT")
        return receive.recv()

    def joined(child, expected=0):
        child.join(remaining())
        check(child.exitcode == expected, "CHILD_EXIT_MISMATCH")

    try:
        a_proc, a_recv = start(worker_a)
        a = read(a_recv)
        check(a["pid"] == a_proc.pid and a["fence"] == 1 and a_proc.is_alive(), "A_PROCESS_NOT_ACTIVE")
        state, events = snapshot(path)
        check(state["checkpoint"] == 53 and state["status"] == "CHECKPOINTED" and state["checkpoint_hash"] == a["checkpoint_hash"], "A_CHECKPOINT_NOT_DURABLE")
        check([r["kind"] for r in events] == ["REGISTERED", "CLAIM_A", "CHECKPOINT_A"], "INITIAL_EVENT_CHAIN")
        # Denials occur before stopping the live child. No replacement lease is
        # created, and an unrelated process cannot use the same stated owner.
        denials = [expect_denied(lambda: claim(path, B_OWNER), "LEASE_ACTIVE"),
                   expect_denied(lambda: write_b(path, A_OWNER, 1, 14), "FENCE_OWNER_MISMATCH")]
        os.kill(a_proc.pid, signal.SIGKILL)
        joined(a_proc, -signal.SIGKILL)
        state, _ = snapshot(path)
        check(state["checkpoint_hash"] == a["checkpoint_hash"] and state["status"] == "CHECKPOINTED", "KILL_LOST_CHECKPOINT")
        while now() <= state["expires"]:
            time.sleep(min(0.05, remaining()))
        check(now() >= a["expiry"], "LEASE_TIMEOUT_NOT_OBSERVED")
        b_proc, b_recv = start(worker_b)
        b = read(b_recv)
        joined(b_proc)
        check(b["pid"] == b_proc.pid != a_proc.pid and b["fence"] == 2 and b["checkpoint"] == 53, "RECOVERY_IDENTITY_MISMATCH")
        denials.extend([b["a_replay"], b["stale_fence"]])
        denials.append(expect_denied(lambda: write_b(path, A_OWNER, 1, 14), "FENCE_OWNER_MISMATCH"))
        denials.append(expect_denied(lambda: claim(path, B_OWNER), "RECOVERY_STATE_MISMATCH"))
        r_proc, r_recv = start(receiver, b["result_hash"])
        r = read(r_recv)
        joined(r_proc)
        check(len({os.getpid(), a_proc.pid, b_proc.pid, r_proc.pid}) == 4 and r["pid"] == r_proc.pid, "PROCESS_IDENTITIES_NOT_DISTINCT")
        denials.extend(r["denials"])
        state, events = snapshot(path)
        kinds = [e["kind"] for e in events]
        check(kinds == ["REGISTERED", "CLAIM_A", "CHECKPOINT_A", "CLAIM_B", "RESULT_B", "FINAL_ACK"], "FINAL_EVENT_CHAIN")
        check(state["status"] == "COMPLETE" and state["fence"] == 2 and state["checkpoint_hash"] == a["checkpoint_hash"] and state["ack_receiver_pid"] == r_proc.pid, "FINAL_READBACK_MISMATCH")
        check(state["result_hash"] == digest(json.loads(state["result"])) == b["result_hash"], "FINAL_RESULT_HASH_MISMATCH")
        check(len(denials) == 11, "DENIAL_COUNT_MISMATCH")
        return {"status": "PASS_ISOLATED_FIXTURE", "job": JOB, "actual_sigkill": True, "lease_timeout_observed": True,
                "fences": [a["fence"], b["fence"]], "checkpoint_retained": 53, "result": json.loads(state["result"]),
                "checkpoint_count": kinds.count("CHECKPOINT_A"), "result_count": kinds.count("RESULT_B"), "ack_count": kinds.count("FINAL_ACK"),
                "event_sequence": kinds, "distinct_processes": True, "child_env_minimal": True, "rejected": denials, "network_calls": 0, "model_calls": 0,
                "scope": "disposable SQLite synthetic one-job; NOT operational Hub/OpenClaw/Batch 001 proof"}
    finally:
        for child, receive in children:
            receive.close()
            if child.is_alive():
                child.kill()
                child.join(1)
            child.close()


def main():
    check(os.name == "posix" and hasattr(signal, "SIGKILL"), "POSIX_REQUIRED")
    check(len(sys.argv) == 1, "NO_CALLER_ARGUMENTS_ALLOWED")
    # Process-local environment; no caller credentials or provider config reach
    # newly spawned child interpreters or the multiprocessing resource tracker.
    os.environ.clear()
    os.environ.update(CHILD_ENV)
    with tempfile.TemporaryDirectory(prefix="job08-isolated-", dir="/tmp") as directory:
        receipt = run_fixture(str(Path(directory) / "onejob.sqlite"))
    print(json.dumps(receipt, sort_keys=True))


if __name__ == "__main__":
    main()
