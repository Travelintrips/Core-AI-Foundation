"""Root custodian for one reviewed CST-DEV JOB-08. No generic deploy/worker.
Run only with the exact reviewed Core release after both fresh Owner admissions.
All secrets originate in protected local files, never command arguments/output.
Any uncertainty after the launch marker is persisted is HOLD_NO_RETRY.
"""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
from urllib.parse import urlsplit, unquote

ROOT = Path("/etc/job08-dev-supervisor")
SOURCE = Path("/opt/cst-vps-dev-release/source")
RECEIPTS = Path("/var/lib/job08-dev-supervisor/receipts")
SIGNER = Path("/etc/job08-dev-custody-20261221/supervisor-signer/witness-private.pem")
NETWORK = "ai-core-workers_control"
PROJECT = "xssrfshdrtdfupgqwfdw"
SHA = re.compile("[a-f0-9]{40}")
HEX = re.compile("[a-f0-9]{64}")
UUID = re.compile("[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
KEYS = {"jobId","hubTaskId","coreTaskId","commandId","coreSha","hubSha","sourceSha256","caSha256",
        "supervisorKeySha256","deadline","coreImageId","supervisorUid","supervisorGid"}
CORE = "core-ai-dev"
HUB = "ai-task-development"

class Hold(Exception): pass

def need(ok, reason):
    if not ok: raise Hold(reason)

def command(*args):
    return subprocess.check_output(args, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)

def inspect(name):
    item, = json.loads(command("docker","inspect","--type","container",name))
    return item

def digest(b):
    return hashlib.sha256(b).hexdigest()

def protected(path, mode, limit):
    s = path.lstat()
    need(stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_gid==0 and s.st_nlink==1
         and stat.S_IMODE(s.st_mode)==mode and 0<s.st_size<=limit, "CUSTODY_FILE")
    for parent in path.parents:
        t=parent.lstat()
        need(stat.S_ISDIR(t.st_mode) and t.st_uid==0 and not t.st_mode&0o022,"CUSTODY_PARENT")
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(fd)
        need((opened.st_dev,opened.st_ino,opened.st_size,opened.st_mtime_ns)==(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns),"CUSTODY_DRIFT")
        data=os.read(fd,limit+1)
        need(len(data)==s.st_size,"CUSTODY_DRIFT")
        return data
    finally: os.close(fd)

def validate_manifest(m, now):
    need(isinstance(m,dict) and set(m)==KEYS,"MANIFEST_KEYS")
    need(all(isinstance(m[k],str) and UUID.fullmatch(m[k]) for k in ("jobId","coreTaskId","commandId"))
         and len({m["jobId"],m["coreTaskId"],m["commandId"]})==3 and type(m["hubTaskId"]) is int and m["hubTaskId"]>195,
         "MANIFEST_ID")
    need(all(isinstance(m[k],str) and SHA.fullmatch(m[k]) for k in ("coreSha","hubSha"))
         and all(isinstance(m[k],str) and HEX.fullmatch(m[k]) for k in ("sourceSha256","caSha256","supervisorKeySha256"))
         and isinstance(m["coreImageId"],str) and re.fullmatch(r"sha256:[a-f0-9]{64}",m["coreImageId"]),"MANIFEST_SHA")
    need(all(type(m[k]) is int and 1<=m[k]<=65534 for k in ("supervisorUid","supervisorGid")),"MANIFEST_UID")
    try: deadline=dt.datetime.fromisoformat(m["deadline"].replace("Z","+00:00"))
    except (ValueError,TypeError,AttributeError): raise Hold("MANIFEST_DEADLINE") from None
    need(deadline.tzinfo is not None and 120<(deadline-now).total_seconds()<=1800,"MANIFEST_DEADLINE")

def validate_worker_file(raw):
    text=raw.decode("utf-8")
    need(text.count("\n")==1 and text.endswith("\n") and text.startswith("JOB08_WORKER_DATABASE_URL="),"WORKER_ENV_KEYS")
    u=urlsplit(text.rstrip("\n").split("=",1)[1])
    name=unquote(u.username or "")
    need(u.scheme in ("postgres","postgresql") and u.path=="/postgres" and not u.query and not u.fragment
        and bool(u.password) and u.hostname=="aws-1-ap-southeast-2.pooler.supabase.com"
        and u.port==6543 and name=="job08_dev_worker_login."+PROJECT,"WORKER_DSN_SCOPE")

def effective(name, keys):
    # Only nonsecret known keys are read.
    js="const ks=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(Object.fromEntries(ks.map(k=>[k,process.env[k]??null]))));"
    return json.loads(command("docker","exec",name,"node","-e",js,json.dumps(keys)))

def require_profile(m):
    c,h=inspect(CORE),inspect(HUB)
    need(c["Name"]=="/"+CORE and h["Name"]=="/"+HUB and c["State"]["Health"]["Status"]==h["State"]["Health"]["Status"]=="healthy"
         and c["Image"]==m["coreImageId"] and c["Config"]["Labels"].get("cst.dev.commit")==m["coreSha"],"LIVE_CORE")
    need(command("docker","exec",HUB,"cat","/app/artifacts/api-server/dist/build-sha").decode().strip()==m["hubSha"],"LIVE_HUB")
    common={"APP_ENV":"development","NODE_ENV":"development","AI_DISPATCHER_ENABLED":"false","AI_DEV_SAFE_WORKERS_ENABLED":"false","AI_PRODUCTION_WORKERS_ALLOWED":"false"}
    cp={**common,"B00106_REVIEWER_ISSUANCE_ENABLED":"false","JOB08_CORE_ADMISSION_ENABLED":"true","JOB08_CORE_EXPECTED_JOB_ID":m["jobId"],
        "JOB08_CORE_REVIEWED_SHA":m["coreSha"],"JOB08_CORE_ACTIVATION_DEADLINE":m["deadline"]}
    hp={**common,"AI_TASK_DEV_B00106_ADMIN_HOLD":"true","AI_TASK_DEV_B00107_NEXT_INTENT_ENABLED":"false","JOB08_DEV_ENABLED":"true",
        "JOB08_DEV_JOB_ID":m["jobId"],"JOB08_DEV_RELEASE_SHA":m["hubSha"],"JOB08_DEV_CORE_RELEASE_SHA":m["coreSha"],
        "JOB08_DEV_ACTIVATION_DEADLINE":m["deadline"],"JOB08_DEV_EXIT_PUBLIC_KEY_SHA256":m["supervisorKeySha256"]}
    need(effective(CORE,list(cp))==cp and effective(HUB,list(hp))==hp,"LIVE_PROFILE")
    need(NETWORK in c["NetworkSettings"]["Networks"] and NETWORK in h["NetworkSettings"]["Networks"],"DEV_NETWORK")
    for name in ("ai-core-prod-api","ai-task-production"):
        need(NETWORK not in inspect(name)["NetworkSettings"]["Networks"],"PROD_NETWORK")

def prepare(m):
    validate_manifest(m,dt.datetime.now(dt.timezone.utc))
    need(Path("/proc/sys/kernel/yama/ptrace_scope").read_text().strip() in ("1","2","3"),"PTRACE_GUARD")
    identity=pwd.getpwnam("job08-dev-supervisor")
    need(identity.pw_uid==m["supervisorUid"] and identity.pw_gid==m["supervisorGid"] and identity.pw_shell.endswith("/nologin"),"SUPERVISOR_UID")
    st=RECEIPTS.lstat()
    need(stat.S_ISDIR(st.st_mode) and st.st_uid==identity.pw_uid and st.st_gid==identity.pw_gid and stat.S_IMODE(st.st_mode)==0o700
         and not any(RECEIPTS.glob(m["jobId"]+"-*")),"RECEIPTS_NOT_EMPTY_OR_INVALID")
    need(command("git","-C",str(SOURCE),"rev-parse","HEAD").decode().strip()==m["coreSha"],"SOURCE_RELEASE")
    for name in ("job08-live-supervisor.mjs","job08-custodian-entry.sh"):
        raw=protected(ROOT/"runtime"/name,0o444,65536)
        need(raw==command("git","-C",str(SOURCE),"show",m["coreSha"]+":scripts/dev/"+name),"SOURCE_MISMATCH")
        if name=="job08-live-supervisor.mjs": need(digest(raw)==m["sourceSha256"],"SUPERVISOR_HASH")
    need(digest(protected(ROOT/"dev-ca.pem",0o444,200000))==m["caSha256"],"CA_HASH")
    cert=command("openssl","x509","-in",str(ROOT/"dev-ca.pem"),"-noout","-fingerprint","-sha256").decode().strip().split("=")[-1]
    need(cert.upper()=="80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA","CA_PIN")
    protected(SIGNER,0o400,16384)
    pub=command("openssl","pkey","-in",str(SIGNER),"-pubout","-outform","DER")
    need(digest(pub)==m["supervisorKeySha256"],"SIGNER_PIN")
    validate_worker_file(protected(ROOT/"worker.env",0o600,8192))
    require_profile(m)

def build_args(m):
    values={"APP_ENV":"development","NODE_ENV":"development","JOB08_LIVE_SUPERVISOR_ENABLED":"true",
      "AI_DISPATCHER_ENABLED":"false","AI_DEV_SAFE_WORKERS_ENABLED":"false","AI_PRODUCTION_WORKERS_ALLOWED":"false",
      "B00106_REVIEWER_ISSUANCE_ENABLED":"false","JOB08_JOB_ID":m["jobId"],"JOB08_HUB_TASK_ID":str(m["hubTaskId"]),
      "JOB08_CORE_TASK_ID":m["coreTaskId"],"JOB08_CORE_COMMAND_ID":m["commandId"],"JOB08_CORE_RELEASE_SHA":m["coreSha"],
      "JOB08_HUB_RELEASE_SHA":m["hubSha"],"JOB08_SUPERVISOR_SOURCE_SHA256":m["sourceSha256"],
      "JOB08_WORKER_CA_SHA256":m["caSha256"],"JOB08_SUPERVISOR_PUBKEY_SHA256":m["supervisorKeySha256"],
      "JOB08_SUPERVISOR_UID":str(m["supervisorUid"]),"JOB08_SUPERVISOR_GID":str(m["supervisorGid"])}
    args=["docker","run","--pull","never","--name","job08-dev-supervisor-"+m["jobId"],"--restart","no",
      "--network",NETWORK,"--init","--read-only","--cap-drop","ALL","--cap-add","SETUID","--cap-add","SETGID",
      "--security-opt","no-new-privileges","--user","0:0","--pids-limit","32","--memory","384m","--cpus","0.5",
      "--tmpfs","/tmp:rw,noexec,nosuid,nodev,size=16m","--env-file",str(ROOT/"worker.env")]
    for k,v in values.items(): args.extend(("--env",k+"="+v))
    for a,b,ro in ((ROOT/"runtime","/app/scripts/dev",True),(ROOT/"dev-ca.pem","/etc/job08-dev-supervisor/dev-ca.pem",True),
                    (SIGNER,"/run/job08-private/witness.pem",True),(RECEIPTS,"/var/lib/job08-dev-supervisor/receipts",False)):
        args.extend(("--mount","type=bind,src="+str(a)+",dst="+b+(",readonly" if ro else "")))
    return args+["--entrypoint","/bin/sh",m["coreImageId"],"/app/scripts/dev/job08-custodian-entry.sh"]

def main():
    need(os.geteuid()==0 and len(sys.argv)==1,"ROOT_FIXED_ENTRY")
    m=json.loads(protected(ROOT/"launch.json",0o400,16384))
    prepare(m)
    marker=ROOT/"one-launch.marker"
    fd=os.open(marker,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o400)
    try:
        os.write(fd,(m["jobId"]+"\n").encode());os.fsync(fd)
    finally: os.close(fd)
    dirfd=os.open(ROOT,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:os.fsync(dirfd)
    finally:os.close(dirfd)
    # Never retry, remove container/evidence, or print Docker errors that might include secrets.
    r=subprocess.run(build_args(m),stdin=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=120)
    need(r.returncode==0,"SUPERVISOR_NOT_CONFIRMED")

if __name__=="__main__":
    try: main()
    except Exception as e:
        print("HOLD_NO_RETRY:"+(str(e) if isinstance(e,Hold) else "CUSTODY_OR_UNKNOWN_OUTCOME"),file=sys.stderr)
        sys.exit(1)
