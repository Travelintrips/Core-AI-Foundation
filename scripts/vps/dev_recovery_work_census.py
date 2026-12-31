"""DEV runtime-role visible persistent-work census; never a fencing receipt.

Read under a single repeatable-read, read-only transaction. No row identifiers,
payloads, credentials, mutation, or assumed coverage of hidden RLS/host work.
A zero here cannot authorize recovery.
"""
import json
import subprocess
from urllib.parse import urlsplit

from dev_recovery_ingress_fence import PROJECT, NAME

ROLE = "aicore_dev_runtime"
# Report conservative nonterminal counts, including unknown statuses.
QUERIES = {
    "engine_nonterminal": """SELECT count(*) FROM ai_platform.ai_jobs
        WHERE status IS NULL OR status NOT IN ('completed','failed','cancelled')""",
    "analyzer_terminal_parent": """SELECT count(*) FROM ai_platform.ai_jobs j
        JOIN ai_platform.ai_coding_runs r ON r.id::text=j.payload_json->>'codingRunId'
        WHERE j.job_type='coding_repository_analyzer'
          AND j.status IN ('queued','running','retrying','waiting','blocked')
          AND r.status IN ('COMPLETED','FAILED','CANCELLED')""",
    "coding_runs_nonterminal": """SELECT count(*) FROM ai_platform.ai_coding_runs
        WHERE status IS NULL OR status NOT IN ('COMPLETED','FAILED','CANCELLED')""",
    "autonomous_nonterminal": """SELECT count(*) FROM ai_platform.ai_coding_autonomous_tasks
        WHERE status IS NULL OR status NOT IN ('COMPLETED','FAILED','CANCELLED')""",
    "bridge_nonterminal": """SELECT count(*) FROM ai_platform.ai_coding_bridge_commands
        WHERE status IS NULL OR status NOT IN ('COMPLETED','FAILED','CANCELLED')""",
    "bridge_passive_binding": """SELECT count(*) FROM ai_platform.ai_coding_bridge_commands
        WHERE status='RECEIVED' AND command_type='EVENT_BINDING'
          AND metadata_json->'passiveEventBinding'='true'::jsonb""",
    "bridge_live_presence": """SELECT count(*) FROM ai_platform.ai_coding_bridge_presence
        WHERE lease_expires_at > transaction_timestamp()""",
    "publication_nonterminal": """SELECT count(*) FROM ai_platform.gpt02_canonical_publication_intents
        WHERE state IS NULL OR state <> 'VERIFIED'""",
    "workflow_nonterminal": """SELECT count(*) FROM ai_platform.ai_workflow_executions
        WHERE status IS NULL OR upper(status) NOT IN ('COMPLETED','FAILED','CANCELLED')""",
}


def require_idle(cursor):
    # psycopg/libpq TransactionStatus.IDLE == 0. No driver import required
    # for offline tests. Do not accept already-started or autocommit sessions.
    connection = cursor.connection
    if connection.autocommit is not False or connection.info.transaction_status != 0:
        raise RuntimeError("CENSUS_CONNECTION_NOT_IDLE")


def verify_read_transaction(cursor):
    cursor.execute("""SELECT current_user, current_setting('transaction_read_only'),
                             current_setting('transaction_isolation')""")
    if (cursor.fetchone() != (ROLE, "on", "repeatable read")
            or cursor.connection.info.transaction_status != 2):
        raise RuntimeError("CENSUS_ROLE_OR_TRANSACTION_UNVERIFIED")


def read_counts(cursor):
    require_idle(cursor)
    # First SQL in a fresh non-autocommit transaction, never swallow errors.
    cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
    cursor.execute("SET LOCAL statement_timeout = '5s'")
    cursor.execute("SET LOCAL lock_timeout = '1s'")
    verify_read_transaction(cursor)
    counts = {}
    for key, sql in QUERIES.items():
        cursor.execute(sql)
        row = cursor.fetchone()
        if type(row) is not tuple or len(row) != 1 or type(row[0]) is not int or row[0] < 0:
            raise RuntimeError("CENSUS_COUNT_INVALID")
        counts[key] = row[0]
    if counts["bridge_passive_binding"] > counts["bridge_nonterminal"]:
        raise RuntimeError("CENSUS_COUNT_INCONSISTENT")
    verify_read_transaction(cursor)
    return {"scope": "CST_DEV_RUNTIME_ROLE_VISIBLE_ONLY", "counts": counts,
            "complete_admission_coverage": False}


def runtime_dsn():
    # Never print Docker env or DSN; only the fixed existing DEV runtime.
    raw = subprocess.check_output(["docker", "inspect", NAME], timeout=10)
    items = json.loads(raw)
    if len(items) != 1 or items[0]["Name"] != "/" + NAME:
        raise RuntimeError("CENSUS_RUNTIME_UNVERIFIED")
    c = items[0]
    env = dict(x.split("=", 1) for x in c["Config"]["Env"])
    if (not c["State"]["Running"] or env.get("APP_ENV") != "development"
            or env.get("NODE_ENV") != "development"
            or urlsplit(env.get("SUPABASE_URL_DEV", "")).hostname != PROJECT + ".supabase.co"):
        raise RuntimeError("CENSUS_PROJECT_UNVERIFIED")
    dsn = env.get("SUPABASE_DATABASE_URL_DEV")
    if not dsn:
        raise RuntimeError("CENSUS_DSN_UNAVAILABLE")
    from psycopg.conninfo import conninfo_to_dict
    parsed = conninfo_to_dict(dsn)
    # Supabase pooler users are suffixed by project; direct users are
    # bound by the exact project hostname. Do not accept arbitrary DSNs.
    user, host = parsed.get("user", ""), parsed.get("host", "")
    if not ((user == ROLE + "." + PROJECT and host.endswith(".pooler.supabase.com"))
            or (user == ROLE and host == "db." + PROJECT + ".supabase.co")):
        raise RuntimeError("CENSUS_DSN_PROJECT_UNVERIFIED")
    return dsn


def main():
    import psycopg
    try:
        with psycopg.connect(runtime_dsn(), connect_timeout=5) as connection:
            with connection.cursor() as cursor:
                print(json.dumps(read_counts(cursor), sort_keys=True))
    except Exception as exc:
        # Driver diagnostics may embed connection details; never emit them.
        print("CENSUS_DENIED:" + type(exc).__name__)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
