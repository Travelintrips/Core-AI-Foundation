"""Offline, read-only intake validation for one reviewed Tenant POS DEV build.

This tool does not authorize releases, write candidate files, invoke the executor,
read runtime configuration, or contact infrastructure.
"""
from dataclasses import dataclass
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import stat
import sys
import tarfile
import zipfile


@dataclass(frozen=True)
class Candidate:
    commit: str
    artifact_id: int
    workflow_run_id: int
    zip_sha256: str
    tar_sha256: str


# The pin is reviewed source data, not an approval receipt.
PIN = Candidate(
    "5c95696ed8c29aa91bc18eaed906b5490d7abbf5",
    16910612641,
    49604954310,
    "3264bdf0930d68d3da856dc1b23f6ced7f3a70fe21629a125dd28f0e8e2a6ad6",
    "9a09a038964736e2074c1554fc02216b5729586efbccc72604b5b5d876ac7198",
)
ARCHIVE = "tenant-pos-dev-dist.tar.gz"
MEMBERS = {ARCHIVE, "source-commit.txt", "SHA256SUMS"}
ENTRYPOINTS = {"dist/index.mjs", "dist/public/index.html"}
MAX_ZIP = 16 * 1024 * 1024
MAX_TAR_CONTENT = 64 * 1024 * 1024
MAX_TAR_MEMBERS = 1024


class IntakeError(ValueError):
    pass


def require(condition, code):
    if not condition:
        raise IntakeError(code)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def _validate_tar(payload):
    seen = set()
    files = set()
    total = 0
    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as archive:
        for member in archive:
            name = member.name
            path = PurePosixPath(name)
            require(
                bool(name) and not path.is_absolute()
                and path.parts and path.parts[0] == "dist"
                and all(part not in ("", ".", "..") for part in name.split("/"))
                and "\\" not in name and all(ord(c) >= 32 and ord(c) != 127 for c in name),
                "TAR_PATH_REJECTED",
            )
            require(name not in seen, "TAR_DUPLICATE")
            require(member.isfile() or member.isdir(), "TAR_TYPE_REJECTED")
            require((member.mode & 0o7000) == 0, "TAR_SPECIAL_MODE")
            require(not member.issparse(), "TAR_SPARSE_REJECTED")
            require(member.size >= 0 and (not member.isdir() or member.size == 0), "TAR_SIZE")
            total += member.size
            seen.add(name)
            require(len(seen) <= MAX_TAR_MEMBERS and total <= MAX_TAR_CONTENT, "TAR_LIMIT")
            if member.isfile():
                files.add(name)
    require(ENTRYPOINTS <= files, "ENTRYPOINTS_MISSING")
    return len(seen)


def _validate(data, pin):
    """Pure verifier shared by the pinned CLI and isolated synthetic tests."""
    require(len(data) <= MAX_ZIP, "ZIP_LIMIT")
    require(sha256(data) == pin.zip_sha256, "ZIP_DIGEST_MISMATCH")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        require(len(entries) == len(MEMBERS) and {x.filename for x in entries} == MEMBERS, "ZIP_MEMBERS")
        for entry in entries:
            mode = stat.S_IFMT(entry.external_attr >> 16)
            require(not entry.is_dir() and mode in (0, stat.S_IFREG), "ZIP_TYPE_REJECTED")
            require(not (entry.flag_bits & 1) and entry.file_size <= MAX_ZIP, "ZIP_MEMBER_REJECTED")
        require(archive.read("source-commit.txt") == ("commit=" + pin.commit + "\n").encode(), "COMMIT_MISMATCH")
        require(archive.read("SHA256SUMS") == (pin.tar_sha256 + "  " + ARCHIVE + "\n").encode(), "TAR_MANIFEST_MISMATCH")
        payload = archive.read(ARCHIVE)
    require(sha256(payload) == pin.tar_sha256, "TAR_DIGEST_MISMATCH")
    count = _validate_tar(payload)
    return {
        "stage": "ARTIFACT_VALIDATED",
        "environment": "DEV",
        "repository": "divarestorxr-dev/Tenant-POS",
        "commit": pin.commit,
        "workflowRunId": pin.workflow_run_id,
        "artifactId": pin.artifact_id,
        "tarMemberCount": count,
        "releaseAuthorized": False,
        "executorAccepted": False,
        "runtimeActivated": False,
        "prodAuthorized": False,
    }


def verify_pinned_bytes(data):
    """Verify bytes against the fixed reviewed-source pin; never authorize."""
    return _validate(data, PIN)


def verify_file(path):
    # The CLI accepts a file path, never a caller-selected trust pin or command.
    with Path(path).open("rb") as source:
        return verify_pinned_bytes(source.read(MAX_ZIP + 1))


def main(args):
    if len(args) != 1:
        print(json.dumps({"stage": "INTAKE_REJECTED", "code": "EXPECTED_ARCHIVE",
                          "releaseAuthorized": False, "prodAuthorized": False}))
        return 2
    try:
        result = verify_file(args[0])
    except IntakeError as exc:
        print(json.dumps({"stage": "INTAKE_REJECTED", "code": str(exc),
                          "releaseAuthorized": False, "prodAuthorized": False}))
        return 2
    except (OSError, ValueError, EOFError, zipfile.BadZipFile, tarfile.TarError, RuntimeError):
        print(json.dumps({"stage": "INTAKE_REJECTED", "code": "UNREADABLE_ARCHIVE",
                          "releaseAuthorized": False, "prodAuthorized": False}))
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
