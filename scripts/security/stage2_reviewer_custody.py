#!/usr/bin/env python3
"""CST-DEV Issue1947 Stage2 P1 reviewer key custody handoff, default NO-GO.

Runs under a *separate non-root Linux reviewer system identity* only.
- init: create a new Stage2-only Ed25519 private key in restricted OS custody
- sign: sign an existing independently-authored exact-scope reviewer report
- verify: verify a signed report against a separately OWNER-PINNED root-owned trust file

Never invokes OpenClaw, sends email, approves Owner decisions, deploys, or dispatches.
The runtime verifier in engineeringStage2ReviewAttestation.ts stays unprovisioned.
"""
from __future__ import annotations

import argparse
import base64
from datetime import datetime, timedelta, timezone
import getpass
import hashlib
import json
import os
from pathlib import Path
try:
    import pwd  # Linux only; unit tests also run on DELL Windows
except ImportError:
    pwd = None
import re
import stat
import sys

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey, Ed25519PublicKey,
)
from cryptography.exceptions import InvalidSignature

REVIEWER_OS_USER = "cst-stage2-reviewer"
REVIEWER_PRINCIPAL = "cst-stage2-reviewer"
DATA_DIR = Path("/var/lib/cst-stage2-reviewer-1947")
PRIVATE_KEY_FILE = DATA_DIR / "stage2-p1-ed25519.private.pem"
OWNER_TRUST_FILE = Path("/etc/cst-stage2-reviewer-1947/trusted-reviewer.json")
DOMAIN = "CST_DEV_STAGE2_P1_INDEPENDENT_TECH_REVIEW_V2"
PURPOSE = "CST_DEV_ENGINEERING_INTELLIGENCE_P1_TERMINAL_E2E_TRUTH_DESIGN_REVIEW"
REVIEW_ID = "issue1947-p1-terminal-e2e-design-20261206"
PROJECT = "xssrfshdrtdfupgqwfdw"
SOURCE_SHA = "2e3ce873c919f01cd13db8ea1a1b813733926383"
DESIGN_SHA256 = "f8a50236abd8db83a69e45c8c8f264259ea37f27b835bd8b07c0464394ea8172"
EVIDENCE_TEMPLATE = {
    "reviewId": REVIEW_ID,
    "project": PROJECT,
    "environment": "development",
    "sourceSha": SOURCE_SHA,
    "manifestSha256": DESIGN_SHA256,
}
HEX64 = re.compile(r"^[a-f0-9]{64}$")
RUN_ID = re.compile(r"^[A-Za-z0-9-]{8,128}$")
UTC_MS = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
REPORT_MAX_BYTES = 1_000_000
REVIEW_TTL = timedelta(hours=24)


class Refuse(Exception):
    """Fixed, non-sensitive operational denial."""


def _now_utc_ms(now: datetime) -> str:
    if now.tzinfo is None:
        raise Refuse("UNTRUSTED_CLOCK")
    return now.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_utc_ms(text: str) -> datetime:
    if not isinstance(text, str) or not UTC_MS.fullmatch(text):
        raise Refuse("NONCANONICAL_REVIEW_TIME")
    try:
        value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError as exc:
        raise Refuse("INVALID_REVIEW_TIME") from exc
    if _now_utc_ms(value) != text:
        raise Refuse("NONCANONICAL_REVIEW_TIME")
    return value


def _strict_report(report: bytes, run_id: str) -> str:
    if not isinstance(report, bytes) or not 0 < len(report) <= REPORT_MAX_BYTES:
        raise Refuse("REVIEW_REPORT_SIZE_INVALID")
    if not RUN_ID.fullmatch(run_id):
        raise Refuse("REVIEW_RUN_ID_INVALID")
    try:
        doc = report.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise Refuse("REVIEW_REPORT_NOT_UTF8") from exc
    # A prior PASS_ADVISORY_SOURCE_ONLY is NOT a formal reviewer approval.
    # Require exactly one value per mandatory field. A set-membership check
    # would accept contradictory verdicts or a second source SHA.
    required = {
        "REVIEWER_VERDICT": "APPROVED",
        "REVIEWER_RUN_ID": run_id,
        "SOURCE_SHA": SOURCE_SHA,
        "DESIGN_SHA256": DESIGN_SHA256,
        "REVIEW_PURPOSE": PURPOSE,
        "REVIEWER_PRINCIPAL": REVIEWER_PRINCIPAL,
    }
    lines = [line.strip() for line in doc.splitlines()]
    for name, value in required.items():
        matches = [line for line in lines if line.startswith(name + "=")]
        if matches != [name + "=" + value]:
            raise Refuse("EXACT_SCOPE_APPROVED_REVIEW_REPORT_REQUIRED")
    return hashlib.sha256(report).hexdigest()


def _spki(private_or_public: Ed25519PrivateKey | Ed25519PublicKey) -> tuple[str, str]:
    public = (private_or_public.public_key()
              if isinstance(private_or_public, Ed25519PrivateKey)
              else private_or_public)
    der = public.public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    pem = public.public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("ascii")
    return pem, hashlib.sha256(der).hexdigest()


def _signing_bytes(evidence: dict[str, str], claim: dict[str, str]) -> bytes:
    """Byte-identical to TypeScript stage2ReviewerSigningBytes() V2."""
    return json.dumps([
        DOMAIN, PURPOSE,
        evidence["reviewId"], evidence["project"], evidence["environment"],
        evidence["sourceSha"], evidence["manifestSha256"],
        evidence["reviewerReportSha256"], evidence["reviewerRunId"],
        evidence["reviewerVerdict"], claim["reviewerPrincipal"],
        claim["reviewedAtUtc"], claim["expiresAtUtc"],
    ], separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sign_review_report(
    key: Ed25519PrivateKey, report: bytes, run_id: str, at: datetime
) -> dict[str, object]:
    """Pure function for synthetic tests; CLI custody checks before calling."""
    digest = _strict_report(report, run_id)
    claim = {
        "reviewerPrincipal": REVIEWER_PRINCIPAL,
        "reviewedAtUtc": _now_utc_ms(at),
        "expiresAtUtc": _now_utc_ms(at + REVIEW_TTL),
    }
    evidence = {
        **EVIDENCE_TEMPLATE,
        "reviewerReportSha256": digest,
        "reviewerRunId": run_id,
        "reviewerVerdict": "APPROVED",
    }
    public_pem, fingerprint = _spki(key)
    signature = base64.urlsafe_b64encode(key.sign(
        _signing_bytes(evidence, claim),
    )).rstrip(b"=").decode("ascii")
    # A self-reported fingerprint does not establish identity; Owner must
    # verify the fingerprint independently before any source pin/release.
    return {
        "kind": "CST_DEV_STAGE2_P1_REVIEWER_SIGNATURE_CANDIDATE_V1",
        "purpose": PURPOSE,
        "evidence": evidence,
        "attestation": {
            "publicKeyPem": public_pem,
            "pinnedPublicKeySha256": fingerprint,
            "signatureBase64url": signature,
            **claim,
        },
        "authority": {
            "independentReviewerIdentityVerified": False,
            "ownerDesignApprovalRecorded": False,
            "implementationAuthorized": False,
            "liveDeploymentPermitted": False,
        },
    }


def verify_review_candidate(
    packet: dict[str, object],
    report: bytes,
    trusted: dict[str, object] | None,
    now: datetime,
) -> bool:
    """Verify only when given a SEPARATE custodian pin. Never self-pin."""
    if not isinstance(packet, dict):
        return False
    if not isinstance(trusted, dict) or trusted.get("revoked") is not False:
        return False
    pin, principal = trusted.get("spkiSha256"), trusted.get("principal")
    if not isinstance(pin, str) or not HEX64.fullmatch(pin):
        return False
    if principal != REVIEWER_PRINCIPAL:
        return False
    try:
        if packet.get("kind") != "CST_DEV_STAGE2_P1_REVIEWER_SIGNATURE_CANDIDATE_V1":
            return False
        if packet.get("purpose") != PURPOSE:
            return False
        if set(packet) != {"kind", "purpose", "evidence", "attestation", "authority"}:
            return False
        # These fields are deliberately NOT part of the signed V2 payload;
        # reject any claim of Owner approval or deployment authority here.
        if packet.get("authority") != {
            "independentReviewerIdentityVerified": False,
            "ownerDesignApprovalRecorded": False,
            "implementationAuthorized": False,
            "liveDeploymentPermitted": False,
        }:
            return False
        e = packet["evidence"]
        a = packet["attestation"]
        if not isinstance(e, dict) or not isinstance(a, dict):
            return False
        if set(e) != set(EVIDENCE_TEMPLATE) | {
            "reviewerReportSha256", "reviewerRunId", "reviewerVerdict",
        }:
            return False
        if set(a) != {
            "publicKeyPem", "pinnedPublicKeySha256", "signatureBase64url",
            "reviewerPrincipal", "reviewedAtUtc", "expiresAtUtc",
        }:
            return False
        if not isinstance(a["publicKeyPem"], str):
            return False
        if any(e.get(k) != v for k, v in EVIDENCE_TEMPLATE.items()):
            return False
        if e.get("reviewerVerdict") != "APPROVED":
            return False
        if e.get("reviewerReportSha256") != _strict_report(
                report, str(e.get("reviewerRunId", ""))):
            return False
        if a.get("reviewerPrincipal") != principal:
            return False
        if a.get("pinnedPublicKeySha256") != pin:
            return False
        public = serialization.load_pem_public_key(
            a["publicKeyPem"].encode("ascii"),
        )
        if not isinstance(public, Ed25519PublicKey):
            return False
        if _spki(public)[1] != pin:
            return False
        issued = _parse_utc_ms(a["reviewedAtUtc"])
        expires = _parse_utc_ms(a["expiresAtUtc"])
        utc_now = now.astimezone(timezone.utc)
        if (issued > utc_now + timedelta(minutes=5) or
                expires <= utc_now or expires <= issued or
                expires - issued > timedelta(days=30)):
            return False
        raw64 = a["signatureBase64url"]
        if not isinstance(raw64, str) or not re.fullmatch(r"[A-Za-z0-9_-]{80,256}", raw64):
            return False
        raw = base64.urlsafe_b64decode(raw64 + "==")
        if len(raw) != 64 or base64.urlsafe_b64encode(raw).rstrip(b"=").decode() != raw64:
            return False
        public.verify(raw, _signing_bytes(e, a))
        return True
    except (KeyError, TypeError, ValueError, UnicodeError, InvalidSignature, Refuse):
        return False


def _reviewer_uid() -> int:
    if os.name != "posix" or pwd is None:
        raise Refuse("REVIEWER_SIGNER_MUST_RUN_UNDER_SEPARATE_LINUX_OS_IDENTITY")
    try:
        target = pwd.getpwnam(REVIEWER_OS_USER).pw_uid
    except KeyError as exc:
        raise Refuse("REVIEWER_SYSTEM_ACCOUNT_NOT_PROVISIONED") from exc
    if target == 0 or os.getuid() != target or os.geteuid() != target:
        raise Refuse("REVIEWER_SIGNER_OS_IDENTITY_MISMATCH")
    return target


def _custody_dir() -> int:
    uid = _reviewer_uid()
    try:
        st = os.lstat(DATA_DIR)
    except FileNotFoundError as exc:
        raise Refuse("REVIEWER_KEY_CUSTODY_DIRECTORY_NOT_PROVISIONED") from exc
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or
            stat.S_IMODE(st.st_mode) != 0o700):
        raise Refuse("REVIEWER_KEY_CUSTODY_ACL_MISMATCH")
    return uid


def _read_private_key() -> Ed25519PrivateKey:
    uid = _custody_dir()
    st = os.lstat(PRIVATE_KEY_FILE)
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != uid or
            stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1):
        raise Refuse("REVIEWER_PRIVATE_KEY_PERMISSION_DRIFT")
    # Never follow a swapped symlink; check ownership again after opening.
    fd = os.open(PRIVATE_KEY_FILE, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if opened.st_ino != st.st_ino or opened.st_dev != st.st_dev:
            raise Refuse("REVIEWER_PRIVATE_KEY_RACE")
        with os.fdopen(fd, "rb") as f:
            fd = -1
            key = serialization.load_pem_private_key(f.read(), password=None)
    finally:
        if fd >= 0:
            os.close(fd)
    if not isinstance(key, Ed25519PrivateKey):
        raise Refuse("REVIEWER_PRIVATE_KEY_ALGORITHM_MISMATCH")
    return key


def _read_reviewer_owned_report(report_path: str, run_id: str) -> bytes:
    """Read only the restricted reviewer's own fixed-path report, no symlinks."""
    uid = _custody_dir()
    if not RUN_ID.fullmatch(run_id):
        raise Refuse("REVIEW_RUN_ID_INVALID")
    directory = DATA_DIR / "reports"
    path = directory / (run_id + ".md")
    if Path(report_path) != path:
        raise Refuse("REVIEW_REPORT_OUTSIDE_REVIEWER_CUSTODY")
    st_dir = os.lstat(directory)
    if (not stat.S_ISDIR(st_dir.st_mode) or st_dir.st_uid != uid or
            stat.S_IMODE(st_dir.st_mode) != 0o700):
        raise Refuse("REVIEW_REPORT_DIRECTORY_ACL_DRIFT")
    st = os.lstat(path)
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != uid or
            stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1 or
            st.st_size <= 0 or st.st_size > REPORT_MAX_BYTES):
        raise Refuse("REVIEW_REPORT_OWNER_OR_ACL_DRIFT")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if opened.st_dev != st.st_dev or opened.st_ino != st.st_ino:
            raise Refuse("REVIEW_REPORT_RACE")
        with os.fdopen(fd, "rb") as f:
            fd = -1
            return f.read(REPORT_MAX_BYTES + 1)
    finally:
        if fd >= 0:
            os.close(fd)


def _new_private_key() -> None:
    _custody_dir()
    # New, separate Stage2-only key; never read or reuse OneJob signer key.
    key = Ed25519PrivateKey.generate()
    pem = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    fd = os.open(
        PRIVATE_KEY_FILE,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600,
    )
    try:
        with os.fdopen(fd, "wb") as f:
            fd = -1
            f.write(pem)
            f.flush()
            os.fsync(f.fileno())
    finally:
        if fd >= 0:
            os.close(fd)
    # Only PUBLIC output is shown. This is not independent Owner attestation.
    _, pin = _spki(key)
    print("STAGE2_REVIEWER_PUBLIC_SPKI_SHA256=" + pin)
    print("REVIEWER_KEY_CUSTODY_CREATED_NOT_OWNER_APPROVED")


def _check_owner_trust_fd(st: os.stat_result, *, directory: bool) -> None:
    """Trust only the opened inode: root-owned and never group/world-writable."""
    right_type = stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode)
    if (not right_type or st.st_uid != 0 or stat.S_IMODE(st.st_mode) & 0o022):
        raise Refuse("OWNER_TRUST_ROOT_INSECURE_OR_UNPROVISIONED")
    if not directory and (st.st_nlink != 1 or st.st_size < 1 or st.st_size > 4096):
        raise Refuse("OWNER_TRUST_ROOT_INSECURE_OR_UNPROVISIONED")


def _load_separate_owner_trust() -> dict[str, object]:
    """Read only a separately pinned Owner trust file through verified FDs.

    /, /etc and the dedicated directory must all be real root-owned
    directories that cannot be modified by the executor or reviewer.
    O_NOFOLLOW and dir_fd block symlink and rename substitution. The file
    read uses the SAME fstat-checked descriptor; no second pathname open.
    """
    if os.name != "posix" or not hasattr(os, "O_NOFOLLOW"):
        raise Refuse("OWNER_TRUST_ROOT_REQUIRES_LINUX")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fds = []
    try:
        root_fd = os.open("/", flags)
        fds.append(root_fd)
        _check_owner_trust_fd(os.fstat(root_fd), directory=True)
        etc_fd = os.open("etc", flags, dir_fd=root_fd)
        fds.append(etc_fd)
        _check_owner_trust_fd(os.fstat(etc_fd), directory=True)
        dir_fd = os.open("cst-stage2-reviewer-1947", flags, dir_fd=etc_fd)
        fds.append(dir_fd)
        _check_owner_trust_fd(os.fstat(dir_fd), directory=True)
        file_fd = os.open(
            "trusted-reviewer.json",
            os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0),
            dir_fd=dir_fd,
        )
        fds.append(file_fd)
        _check_owner_trust_fd(os.fstat(file_fd), directory=False)
        with os.fdopen(file_fd, "rb", closefd=False) as trust_file:
            raw = trust_file.read(4097)
        if not 0 < len(raw) <= 4096:
            raise Refuse("OWNER_TRUST_ROOT_INVALID")
        trust = json.loads(raw.decode("utf-8"))
        if not isinstance(trust, dict):
            raise Refuse("OWNER_TRUST_ROOT_INVALID")
        return trust
    except OSError as exc:
        raise Refuse("OWNER_TRUST_ROOT_INSECURE_OR_UNPROVISIONED") from exc
    finally:
        for fd in reversed(fds):
            os.close(fd)


def main() -> int:
    parser = argparse.ArgumentParser(description="CST-DEV Issue1947 Stage2 scoped reviewer signer.")
    parser.add_argument("action", choices=("init", "sign", "verify"))
    parser.add_argument("--report")
    parser.add_argument("--run-id")
    parser.add_argument("--packet")
    args = parser.parse_args()
    try:
        if args.action == "init":
            _new_private_key()
            return 0
        if args.action == "sign":
            _reviewer_uid()
            if not args.report or not args.run_id:
                raise Refuse("REPORT_AND_RUN_ID_REQUIRED")
            report = _read_reviewer_owned_report(args.report, args.run_id)
            packet = sign_review_report(
                _read_private_key(), report, args.run_id, datetime.now(timezone.utc),
            )
            # Emit public proof candidate, not private key, not owner approval.
            print(json.dumps(packet, sort_keys=True, separators=(",", ":")))
            return 0
        if not args.packet or not args.report:
            raise Refuse("REPORT_AND_SIGNED_PACKET_REQUIRED")
        packet = json.loads(Path(args.packet).read_text(encoding="utf-8"))
        trust = _load_separate_owner_trust()
        valid = verify_review_candidate(
            packet, Path(args.report).read_bytes(), trust,
            datetime.now(timezone.utc),
        )
        if not valid:
            raise Refuse("REVIEWER_SIGNATURE_OR_TRUST_NOT_VALID")
        print("CRYPTOGRAPHIC_REVIEW_CANDIDATE_VALID_ONLY")
        print("HUMAN_OWNER_STAGE2_APPROVAL_NOT_RECORDED")
        print("LIVE_STAGE2_ACTIVATION_PERMITTED=false")
        return 0
    except (Refuse, OSError, json.JSONDecodeError, ValueError) as exc:
        # Do not print absolute filesystem paths, OS secrets or exception text.
        reason = str(exc) if isinstance(exc, Refuse) else "REVIEWER_CUSTODY_OR_INPUT_UNAVAILABLE"
        print("NO_GO_" + reason, file=sys.stderr)
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
