"""Protected, read-only evidence-store adapter; no publisher or provisioning.

Directory descriptors must be independently opened and validated by the
reviewed service. The run identifier can never supply an absolute pathname.
Separate publisher identities are required for signed envelopes and artifacts.
"""
import json
import os
import re
import stat
from contextlib import contextmanager

from cst_gemini_reviewer_custody_admission import GrantDenied, canonical, is_hex, strict_object


def _check(st, owner, *, directory):
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if (not kind(st.st_mode) or st.st_uid != owner
            or st.st_mode & 0o027 or (not directory and st.st_nlink != 1)):
        raise GrantDenied("EVIDENCE_STORE_METADATA")


def _run_name(run_id, source_sha, workflow_sha):
    if (type(run_id) is not str or re.fullmatch(r"[1-9][0-9]{0,19}", run_id) is None
            or not is_hex(source_sha, 40) or not is_hex(workflow_sha, 40)):
        raise GrantDenied("EVIDENCE_STORE_SCOPE")
    return "-".join((run_id, source_sha, workflow_sha))


@contextmanager
def _run_directory(rootfd, owner, ref):
    _check(os.fstat(rootfd), owner, directory=True)
    fd = os.open(_run_name(*ref), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                 dir_fd=rootfd)
    try:
        _check(os.fstat(fd), owner, directory=True)
        yield fd
    finally:
        os.close(fd)


def _read(fd, name, owner, limit):
    f = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=fd)
    try:
        before = os.fstat(f)
        _check(before, owner, directory=False)
        if not 0 < before.st_size <= limit:
            raise GrantDenied("EVIDENCE_STORE_SIZE")
        out = bytearray()
        while len(out) <= limit:
            data = os.read(f, min(65536, limit + 1 - len(out)))
            if not data:
                break
            out.extend(data)
        after = os.fstat(f)
        _check(after, owner, directory=False)
        attrs = ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns")
        if (len(out) != before.st_size or len(out) > limit
                or any(getattr(before, k) != getattr(after, k) for k in attrs)):
            raise GrantDenied("EVIDENCE_STORE_CHANGED")
        return bytes(out)
    finally:
        os.close(f)


class ProtectedEvidenceStore:
    def __init__(self, *, envelope_fd, envelope_owner, artifact_fd, artifact_owner):
        if (any(type(x) is not int or x <= 0 for x in (envelope_owner, artifact_owner))
                or envelope_owner == artifact_owner or envelope_fd == artifact_fd):
            raise GrantDenied("EVIDENCE_STORE_DISTINCT_PUBLISHERS")
        _check(os.fstat(envelope_fd), envelope_owner, directory=True)
        _check(os.fstat(artifact_fd), artifact_owner, directory=True)
        self._envelope = (envelope_fd, envelope_owner)
        self._artifact = (artifact_fd, artifact_owner)

    def read_envelopes(self, *ref):
        try:
            root, owner = self._envelope
            with _run_directory(root, owner, ref) as fd:
                return (_read(fd, "context.json", owner, 8192),
                        _read(fd, "grant.json", owner, 8192))
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("EVIDENCE_STORE_DENIED") from None

    def read_artifacts(self, *ref):
        try:
            root, owner = self._artifact
            with _run_directory(root, owner, ref) as fd:
                before = _read(fd, "identity.json", owner, 1024)
                obj = json.loads(before.decode("ascii"), object_pairs_hook=strict_object)
                if (type(obj) is not dict or set(obj) != {"runId", "actualSourceSha", "actualWorkflowSha"}
                        or canonical(obj) != before
                        or (obj["runId"], obj["actualSourceSha"], obj["actualWorkflowSha"]) != ref):
                    raise GrantDenied("EVIDENCE_STORE_IDENTITY")
                bundle = _read(fd, "source.bundle", owner, 32 * 1024 * 1024)
                workflow = _read(fd, "workflow.artifact", owner, 1024 * 1024)
                if _read(fd, "identity.json", owner, 1024) != before:
                    raise GrantDenied("EVIDENCE_STORE_CHANGED")
                return bundle, workflow, obj["actualSourceSha"], obj["actualWorkflowSha"]
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("EVIDENCE_STORE_DENIED") from None
