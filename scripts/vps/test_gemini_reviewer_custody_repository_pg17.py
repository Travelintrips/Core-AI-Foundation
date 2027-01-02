"""Actual disposable PG17 transactions; ephemeral crypto and mocked OS peer only."""
import pathlib
import sys
from unittest.mock import patch
import psycopg
import cst_gemini_reviewer_custody_ledger_contract as contract
import cst_gemini_reviewer_custody_repository as repo
import cst_gemini_reviewer_custody_readback as readback
from cst_gemini_reviewer_custody_admission import GrantDenied
from cst_team_onejob_peercred import PeerVerdict
import test_cst_gemini_reviewer_custody_ledger_contract as fixture

sock=pathlib.Path(sys.argv[1]).resolve()
assert sock.parent.parent==pathlib.Path("/tmp") and sock.parent.name.startswith("cst-gemini-pg17-qa.") and sock.name=="socket"
assert (sock/".s.PGSQL.5432").is_socket()
with psycopg.connect(host=str(sock),dbname="postgres",user="postgres",autocommit=True) as w, \
     psycopg.connect(host=str(sock),dbname="postgres",user="postgres",autocommit=True) as r:
    assert w.info.server_version//10000==17
    now=w.execute("SELECT floor(extract(epoch from clock_timestamp()))::bigint").fetchone()[0]
    f=fixture.LedgerContractTest()
    f.setUp()
    f.ctx.update(issuedAt=now-10,expiresAt=now+100)
    f.grant.update(issuedAt=now-5,expiresAt=now+80)
    args=f.make()
    args.pop("receipt_raw")
    args.pop("readback_raw")
    args.pop("ledger_key")
    args.pop("now")
    w.execute("SET ROLE cst_dev_gemini_custody_writer")
    r.execute("SET ROLE cst_dev_gemini_custody_reader")
    with patch.object(contract.os,"geteuid",return_value=1002), \
         patch.object(contract.os,"getegid",return_value=1002), \
         patch.object(contract,"verify_unix_peer",return_value=PeerVerdict(True,"qa-fixture")):
        committed=repo.reserve_verified_context(w,r,**args)
        try:
            repo.reserve_verified_context(w,r,**args)
            raise AssertionError("replay accepted")
        except GrantDenied:
            pass
    s=readback.LedgerReadback(reader=r,signer=f.lk,ledger_pin=args["ledger_pin"],
        context_pin=args["context_pin"],grant_pin=args["grant_pin"],broker_uid=1002,
        broker_gid=1002,service_uid=1003,service_gid=1003)
    with patch.object(readback.os,"geteuid",return_value=1003), \
         patch.object(readback.os,"getegid",return_value=1003), \
         patch.object(readback,"verify_unix_peer",return_value=PeerVerdict(True,"qa-fixture")):
        lookup=dict(reservation_id=committed.reservation_id,run_id=committed.run_id,
                    nonce=committed.nonce,digest=committed.digest)
        signed=s.read(object(),**lookup)
        assert signed==s.read(object(),**lookup)
        try:
            s.read(object(),**dict(lookup,digest="0"*64))
            raise AssertionError("mismatch accepted")
        except GrantDenied:
            pass
    with patch.object(contract.os,"geteuid",return_value=1002), \
         patch.object(contract.os,"getegid",return_value=1002), \
         patch.object(contract,"verify_unix_peer",return_value=PeerVerdict(True,"qa-fixture")):
        verified=contract.verify_reservation_evidence(**args,ledger_key=f.lk.public_key(),receipt_raw=signed,
            readback_raw=signed,now=now+2)
        assert verified.reservation_id==committed.reservation_id
    assert r.execute("SELECT count(*) FROM ai_platform.gemini_reviewer_custody_reservations WHERE run_id='123'").fetchone()[0]==1
print("PASS repository PG17 commit + separate readback; ephemeral QA signature/replay/mismatch (NOT native receipt)")
