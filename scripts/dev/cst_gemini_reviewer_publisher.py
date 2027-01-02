"""DEV source-only protected publication adapters.

This does not issue signatures or establish an issuer. Each independently
authorized publisher runs as its own unprivileged identity with a service-owned
directory FD and authenticated readers. Never mount these adapters as a
generic request-driven endpoint. No runtime provisioning or key loading.
"""
import os

from cst_gemini_reviewer_custody_admission import GrantDenied, canonical
from cst_gemini_reviewer_evidence_store import _check, _run_name
from cst_gemini_reviewer_authority_lookup import AuthorityLookup


def _check_publisher(rootfd, owner):
    if type(owner) is not int or not 0 < owner <= 60000 or os.geteuid() != owner:
        raise GrantDenied("PUBLISHER_IDENTITY")
    _check(os.fstat(rootfd), owner, directory=True)


def _publish(rootfd, owner, ref, entries):
    """Write a single run exactly once. A partial directory is a tombstone.

    Readers fail closed on incomplete publication; an uncertain failure must
    not be blindly replayed. No replacement, symlink following or cleanup of
    an existing run. FDs and identity are installed by the authorized service.
    """
    try:
        _check_publisher(rootfd, owner)
        name = _run_name(*ref)
        os.mkdir(name, 0o750, dir_fd=rootfd)
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                     dir_fd=rootfd)
        try:
            _check(os.fstat(fd), owner, directory=True)
            for filename, raw in entries:
                if type(raw) is not bytes or not raw:
                    raise GrantDenied("PUBLISHER_PAYLOAD")
                out = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                              os.O_NOFOLLOW | os.O_CLOEXEC, 0o640, dir_fd=fd)
                try:
                    _check(os.fstat(out), owner, directory=False)
                    remaining = memoryview(raw)
                    while remaining:
                        n = os.write(out, remaining)
                        if n <= 0:
                            raise GrantDenied("PUBLISHER_WRITE")
                        remaining = remaining[n:]
                    os.fchmod(out, 0o440)
                    os.fsync(out)
                    _check(os.fstat(out), owner, directory=False)
                finally:
                    os.close(out)
            os.fchmod(fd, 0o550)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(rootfd)
    except GrantDenied:
        raise
    except Exception:
        raise GrantDenied("PUBLISHER_DENIED") from None


class ArtifactPublisher:
    """Distinct artifact publisher, reading actual Git/workflow evidence."""
    def __init__(self, *, rootfd, owner, authoritative_reader):
        self._rootfd, self._owner = rootfd, owner
        self._reader = authoritative_reader

    def publish(self, run_id, source_sha, workflow_sha):
        ref = (run_id, source_sha, workflow_sha)
        _run_name(*ref)
        try:
            _check_publisher(self._rootfd, self._owner)
            bundle, workflow, actual_source, actual_workflow = self._reader(*ref)
            if (actual_source, actual_workflow) != (source_sha, workflow_sha):
                raise GrantDenied("PUBLISHER_ARTIFACT_IDENTITY")
            if (type(bundle) is not bytes or not 0 < len(bundle) <= 32 * 1024 * 1024
                    or type(workflow) is not bytes or not 0 < len(workflow) <= 1024 * 1024):
                raise GrantDenied("PUBLISHER_ARTIFACT_SIZE")
            identity = canonical(dict(runId=run_id, actualSourceSha=actual_source,
                                      actualWorkflowSha=actual_workflow))
            _publish(self._rootfd, self._owner, ref,
                     (("source.bundle", bundle), ("workflow.artifact", workflow),
                      ("identity.json", identity)))
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("PUBLISHER_ARTIFACT_DENIED") from None


class EnvelopePublisher:
    """Publish existing official signed context/grant only after full lookup.

    The resolver independently verifies both signatures, fixed distinct pins,
    exact run/artifact digests and expiry. No unsigned request, caller pin,
    or local signing key can be promoted to an issuer mandate.
    """
    def __init__(self, *, rootfd, owner, lookup):
        if type(lookup) is not AuthorityLookup:
            raise GrantDenied("PUBLISHER_LOOKUP_SCOPE")
        self._rootfd, self._owner, self._lookup = rootfd, owner, lookup

    def publish(self, run_id, source_sha, workflow_sha):
        ref = (run_id, source_sha, workflow_sha)
        _run_name(*ref)
        try:
            _check_publisher(self._rootfd, self._owner)
            material = self._lookup(*ref)
            _publish(self._rootfd, self._owner, ref,
                     (("context.json", material.context_raw), ("grant.json", material.grant_raw)))
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("PUBLISHER_ENVELOPE_DENIED") from None
