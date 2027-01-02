"""SOURCE-ONLY post-drain PostgreSQL write barrier for named DEV work tables.

This is not a complete admission fence, not a live invocation CLI, and not
suitable while any persistent work (including passive bindings) is active.
A SHARE lock blocks all row writes in these tables, not just admissions.
It is intended as a bounded cutover primitive after an independently
verified drain. A connection loss releases locks; a future coordinator
must keep traffic fenced on loss and reverify before any replacement step.
"""
from dev_recovery_work_census import ROLE, QUERIES, require_idle

# Fixed AI Core work stores only; never auth/session/OTP/business tables.
# Bridge presence and responses are included to close lease/response writes
# during the bounded post-drain cutover. This means no live passive traffic
# can be assumed safe while this barrier is held.
TABLES = (
    "ai_coding_autonomous_tasks",
    "ai_coding_bridge_commands",
    "ai_coding_bridge_presence",
    "ai_coding_bridge_responses",
    "ai_coding_runs",
    "ai_jobs",
    "ai_workflow_executions",
    "gpt02_canonical_publication_intents",
)
LOCK_SQL = "LOCK TABLE " + ", ".join("ai_platform." + name for name in TABLES) + " IN SHARE MODE NOWAIT"


class BarrierDenied(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise BarrierDenied(reason)


def visible_counts(cursor):
    counts = {}
    for key, sql in QUERIES.items():
        cursor.execute(sql)
        row = cursor.fetchone()
        require(type(row) is tuple and len(row) == 1 and type(row[0]) is int
                and row[0] >= 0, "DB_BARRIER_COUNT_INVALID")
        counts[key] = row[0]
    return counts


def identity(cursor):
    require(cursor.connection.info.transaction_status == 2, "DB_BARRIER_TRANSACTION_UNVERIFIED")
    cursor.execute("""SELECT current_user, current_setting('transaction_read_only'),
                     current_setting('transaction_isolation'), pg_backend_pid(),
                     (SELECT virtualtransaction FROM pg_catalog.pg_locks
                       WHERE pid=pg_backend_pid() AND locktype='virtualxid' AND granted)""")
    row = cursor.fetchone()
    require(type(row) is tuple and len(row) == 5
            and row[:3] == (ROLE, "off", "read committed")
            and type(row[3]) is int and row[3] > 0
            and isinstance(row[4], str) and bool(row[4])
            and cursor.connection.info.transaction_status == 2,
            "DB_BARRIER_TRANSACTION_UNVERIFIED")
    return row[3], row[4]


def held_tables(cursor):
    cursor.execute("""SELECT c.relname FROM pg_catalog.pg_locks l
      JOIN pg_catalog.pg_class c ON c.oid=l.relation
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE l.pid=pg_backend_pid() AND l.locktype='relation'
      AND l.mode='ShareLock' AND l.granted AND n.nspname='ai_platform'
      ORDER BY c.relname""")
    return tuple(row[0] for row in cursor.fetchall())


class PostDrainWriteBarrier:
    """Caller owns connection lifetime and external DEV release lock.

    No auto-commit, SQL mutations, arbitrary relations, or generated
    global fence receipt. Only uses an already authenticated DEV
    connection; the future caller must bind its project/DSN via the
    existing runtime_dsn guard and hold the external release lock.
    """
    def __init__(self, cursor):
        self.cursor = cursor
        self.pid = None

    def acquire(self):
        require(self.pid is None, "DB_BARRIER_ALREADY_ACQUIRED")
        cursor = self.cursor
        require_idle(cursor)
        try:
            cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ WRITE")
            cursor.execute("SET LOCAL statement_timeout = '5s'")
            cursor.execute("SET LOCAL lock_timeout = '1s'")
            pid = identity(cursor)
            # Do not take write locks while work is visible. No passive rows
            # subtracted; another adapter must establish safe reconciliation.
            require(all(v == 0 for v in visible_counts(cursor).values()),
                    "DB_BARRIER_PRE_DRAIN_WORK_PRESENT")
            cursor.execute(LOCK_SQL)
            # READ COMMITTED is intentional: see any rows committed between
            # first census and lock acquisition. A stale repeatable snapshot
            # would create false zero evidence.
            require(all(v == 0 for v in visible_counts(cursor).values()),
                    "DB_BARRIER_WORK_APPEARED")
            self.pid = pid
            return self.readback()
        except BaseException as failure:
            self.pid = None
            try:
                cursor.connection.rollback()
            except Exception as cleanup:
                failure.add_note("DB_BARRIER_ROLLBACK_UNVERIFIED:" + type(cleanup).__name__)
            raise

    def readback(self):
        require(self.pid is not None, "DB_BARRIER_NOT_ACQUIRED")
        require(identity(self.cursor) == self.pid, "DB_BARRIER_BACKEND_CHANGED")
        actual = held_tables(self.cursor)
        require(len(actual) == len(TABLES) and set(actual) == set(TABLES),
                "DB_BARRIER_LOCK_SCOPE_UNVERIFIED")
        require(identity(self.cursor) == self.pid, "DB_BARRIER_BACKEND_CHANGED")
        return {"scope": "CST_DEV_ENUMERATED_POST_DRAIN_WRITE_LOCKS_ONLY",
                "backend_pid": self.pid[0], "virtual_transaction": self.pid[1], "relations": list(TABLES),
                "complete_admission_coverage": False}
