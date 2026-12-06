import importlib.util
from pathlib import Path

spec=importlib.util.spec_from_file_location("route",Path(__file__).with_name("issue1968_nginx_route_patch.py"))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
BASE="""server {
    listen 80;
    server_name dev.cstlogistic.co.id;
    location / { return 301 https://$host$request_uri; }
}
server {
    listen 443 ssl;
    server_name dev.cstlogistic.co.id;
    location ^~ /.well-known/ {
        proxy_pass http://127.0.0.1:18082;
    }
    location ^~ /api/ {
        proxy_pass http://127.0.0.1:18082;
    }
    location / {
        root /var/www/dev-aicore;
    }
}
"""
patch=m.patch(BASE)
receipt=m.receipt(BASE,patch)
assert receipt["rollbackByteExact"] and receipt["originalSha256"]==receipt["rollbackSha256"]
assert patch.count(m.BACKEND_CANDIDATE)==1
assert patch.count(m.ENDPOINT)==1
assert patch.replace(m.ROUTE,"",1)==BASE
print("CASE_01_TARGET_ONLY_AND_BYTE_EXACT_ROLLBACK_PASS")
def rejects(name,action,code):
    try: action()
    except m.GateError as e:
        assert str(e)==code,(name,str(e))
        print(name+"=PASS")
        return
    raise AssertionError("ACCEPTED_"+name)
rejects("CASE_02_ALREADY_PATCHED",lambda:m.patch(patch),"EXACT_ENDPOINT_ALREADY_ROUTED")
rejects("CASE_03_BAD_DOMAIN",lambda:m.patch(BASE.replace("dev.cstlogistic.co.id","attacker.example")),"DOMAIN_SERVER_COUNT_CHANGED")
rejects("CASE_04_DUPLICATE_API_ANCHOR",lambda:m.patch(BASE.replace(m.ANCHOR,m.ANCHOR+"\n"+m.ANCHOR)),"API_LOCATION_ANCHOR_NOT_UNIQUE")
rejects("CASE_05_WRONG_ORIGINAL_UPSTREAM",lambda:m.patch(BASE.replace(m.BACKEND_ORIGINAL,"http://127.0.0.1:9999")),"EXPECTED_ORIGINAL_PORT_MISSING")
rejects("CASE_06_TAMPERED_PATCH",lambda:m.rollback(BASE,patch.replace("300s","301s")),"PATCHED_CONFIG_TAMPERED")
rejects("CASE_07_EXTRA_LOCATION",lambda:m.rollback(BASE,patch+"# unsafe\n"),"PATCHED_CONFIG_TAMPERED")
rejects("CASE_08_CONTROL_CHARACTER",lambda:m.patch(BASE+"\x00"),"UNEXPECTED_CONTROL_CHAR")
rejects("CASE_09_LARGE_CONFIG",lambda:m.patch(BASE+"x"*270000),"INVALID_CONFIG")
assert receipt["decision"]=="NO_GO" and receipt["releaseAuthorized"] is False and receipt["liveConfigWritten"] is False
print("CASE_10_NO_RELEASE_PERMISSION_PASS")
print("ISSUE1968_ROUTE_ONLY_OFFLINE_QA=10/10_PASS")
