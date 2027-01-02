"""Disposable synthetic CI binding projection test; no live database or writes."""
from dev_recovery_db_barrier_disposable_test import main, require
import dev_baseline_recovery_admission as gate
from psycopg.rows import dict_row

def verify(connect, psycopg):
    def uid(ch):
        return f"{ch*8}-{ch*4}-{ch*4}-{ch*4}-{ch*12}"
    with connect("postgres") as c:
        c.execute("""
          CREATE SCHEMA fixture;
          CREATE TABLE fixture.workstreams(id uuid PRIMARY KEY,graph_id uuid NOT NULL,head_sha text NOT NULL,status text NOT NULL);
          CREATE TABLE fixture.ci_bindings(id uuid PRIMARY KEY,workstream_id uuid UNIQUE REFERENCES fixture.workstreams(id),repository text NOT NULL,pull_request_number text NOT NULL,head_sha text NOT NULL);
          CREATE ROLE aicore_dev_runtime LOGIN;
          GRANT USAGE ON SCHEMA fixture TO aicore_dev_runtime;
          GRANT SELECT ON fixture.ci_bindings,fixture.workstreams TO aicore_dev_runtime;
        """)
        for ch,gh,repo,pr,head in [
          ("a","d",gate.REPO,str(gate.PR),gate.HEAD),
          ("b","e","fixture/other",str(gate.PR),gate.HEAD),
          ("c","e",gate.REPO,str(gate.PR),"1"*40),
        ]:
            c.execute("INSERT INTO fixture.workstreams VALUES(%s,%s,%s,'READY')",(uid(ch),uid(gh),head))
            c.execute("INSERT INTO fixture.ci_bindings VALUES(%s,%s,%s,%s,%s)",(uid({"a":"1","b":"2","c":"3"}[ch]),uid(ch),repo,pr,head))
    def projection():
        # Simulated existing ordinary CI-binding read path, no custodian query.
        with connect() as c:
            with c.cursor(row_factory=dict_row) as q:
                q.execute('''SELECT id::text,workstream_id::text AS "workstreamId",repository,
                  pull_request_number AS "pullRequestNumber",head_sha AS "headSha"
                  FROM fixture.ci_bindings WHERE repository=%s AND pull_request_number=%s AND head_sha=%s''',
                  (gate.REPO,str(gate.PR),gate.HEAD))
                rows=q.fetchall()
                if len(rows)!=1:
                    return rows, {}
                q.execute('''SELECT id::text,graph_id::text AS "graphId",head_sha AS "headSha"
                   FROM fixture.workstreams WHERE id=%s''',(rows[0]["workstreamId"],))
                return rows,q.fetchone()
    def expect_denial(reason):
        try:
            gate.validate_target_ci_binding(*projection())
        except gate.Denied as exc:
            require(reason in str(exc),"unexpected denial")
        else:
            raise RuntimeError("unexpected scope acceptance")
    proof=gate.validate_target_ci_binding(*projection())
    require(proof["scope"]==gate.TARGET_CI_SCOPE and not proof["graph_dispatch_authorized"] and not proof["complete_admission_coverage"],"scope proof expanded")
    print("REAL_PG17_EXISTING_CI_BINDING_SHAPE_EXACT_MATCH_ONLY=PASS",flush=True)
    with connect("postgres") as c:
        c.execute("UPDATE fixture.workstreams SET head_sha=%s WHERE id=%s",("0"*40,uid("a")))
    expect_denial("SCOPE_MISMATCH")
    with connect("postgres") as c:
        c.execute("UPDATE fixture.workstreams SET head_sha=%s WHERE id=%s",(gate.HEAD,uid("a")))
        c.execute("INSERT INTO fixture.workstreams VALUES(%s,%s,%s,'READY')",(uid("f"),uid("d"),gate.HEAD))
        c.execute("INSERT INTO fixture.ci_bindings VALUES(%s,%s,%s,%s,%s)",(uid("4"),uid("f"),gate.REPO,str(gate.PR),gate.HEAD))
    expect_denial("MISSING_OR_AMBIGUOUS")
    print("REAL_PG17_STALE_AND_MULTIPLE_MATCHING_BINDINGS_DENIED=PASS",flush=True)
    with connect() as c:
        row=c.execute("SELECT count(*) FROM fixture.workstreams WHERE status='READY'").fetchone()
        require(row==(4,),"diagnostic changed work")
    print("REAL_PG17_SCOPE_DIAGNOSTIC_NO_WORK_MUTATION=PASS",flush=True)

if __name__=="__main__":
    main(verify)
