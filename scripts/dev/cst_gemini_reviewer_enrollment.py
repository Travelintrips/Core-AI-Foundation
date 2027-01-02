"""Source-only enrollment gate for the existing Gemini DEV custody broker.

Only a separately authorized custodian service may originate this signed
attestation and the independent installation readback. This module never
loads private keys, creates a service/account/role, installs sockets, issues a
credential/grant, writes a ledger, or authorizes deployment. A fresh service
attestation is not another human approval; its lifetime bounds this pilot.
"""
from dataclasses import dataclass
import hashlib
import re
from types import MappingProxyType

from cst_gemini_reviewer_custody_admission import (
    GrantDenied, VerifiedGrant, is_hex, public_pin,
)
from cst_gemini_reviewer_custody_ledger_contract import (
    NAMESPACE, UUID, check_time, signed_object,
)
from cst_gemini_reviewer_custody_repository import WRITER, READER
from cst_gemini_reviewer_delivery import SOCKET

ENROLLMENT_DOMAIN = b"CST-DEV-GEMINI-CUSTODY-ENROLLMENT-V1\x00"
FIXED = MappingProxyType(dict(
    version=1, namespace=NAMESPACE, environment="development",
    purpose="gemini-reviewer-custody-enrollment",
    reviewer="cst-engineering-reviewer", profile="google:default",
    writerRole=WRITER, readerRole=READER,
    authoritySocket="/run/cst-reviewer-dev/authority.sock",
    ledgerSocket="/run/cst-reviewer-dev/ledger.sock",
    credentialSocket=SOCKET,
))
CONTEXT_FIELDS = (
    "sourceSha", "workflowSha", "sourceBundleSha256", "workflowArtifactSha256",
    "policySha256", "approvalSha256", "isolationSha256", "receiverUid", "receiverGid", "brokerUid", "brokerGid",
)
PEER_FIELDS = ("brokerUid", "brokerGid", "receiverUid", "receiverGid",
               "authorityUid", "authorityGid", "ledgerUid", "ledgerGid")
PIN_FIELDS = ("contextPin", "grantPin", "ledgerPin")
SCOPE_FIELDS = frozenset(CONTEXT_FIELDS + PEER_FIELDS + PIN_FIELDS +
                         ("custodianId", "servicePrincipalId"))
FIELDS = frozenset(FIXED) | {"scope", "issuedAt", "expiresAt"}


@dataclass(frozen=True)
class EnrollmentEvidence:
    """Verified metadata only; not an operational grant or native receipt."""
    digest: str
    issued_at: int
    expires_at: int


def _same(actual, expected):
    return (type(actual) is dict and set(actual) == set(expected)
            and all(type(actual[k]) is type(v) and actual[k] == v
                    for k, v in expected.items()))


class EnrollmentGate:
    """Construct only from protected, operator-provisioned dependencies.

    read_attestation supplies the current custodian-signed immutable statement.
    read_installation must independently read the actual live purpose-bound
    service identity, role/pin/socket setup and approved source/policy, never
    echo expected configuration or request input; missing/revoked is a denial.
    No enrollment action occurs here. Actual enrollment, revocation and
    independent trust-root/pin provisioning remain official custodian duties.
    """

    def __init__(self, *, expected, custodian_key, custodian_pin,
                 read_attestation, read_installation):
        if type(expected) is not dict or set(expected) != SCOPE_FIELDS:
            raise GrantDenied("ENROLLMENT_SCOPE")
        if (type(expected["custodianId"]) is not str
                or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}",
                                expected["custodianId"]) is None
                or type(expected["servicePrincipalId"]) is not str
                or UUID.fullmatch(expected["servicePrincipalId"]) is None):
            raise GrantDenied("ENROLLMENT_PRINCIPAL")
        if not all(is_hex(expected[k],40) for k in ("sourceSha","workflowSha")):
            raise GrantDenied("ENROLLMENT_SHA")
        if not all(is_hex(expected[k],64) for k in
                   ("sourceBundleSha256","workflowArtifactSha256","policySha256","approvalSha256","isolationSha256",*PIN_FIELDS)):
            raise GrantDenied("ENROLLMENT_DIGEST")
        ids = tuple(expected[k] for k in PEER_FIELDS)
        if (any(type(n) is not int or not 0 < n <= 60000 for n in ids)
                or len(set(ids[0::2])) != 4 or len(set(ids[1::2])) != 4):
            raise GrantDenied("ENROLLMENT_PEERS")
        pins = (custodian_pin, *(expected[k] for k in PIN_FIELDS))
        if (not all(is_hex(p,64) for p in pins) or len(set(pins)) != 4
                or public_pin(custodian_key) != custodian_pin):
            raise GrantDenied("ENROLLMENT_TRUST")
        if not callable(read_attestation) or not callable(read_installation):
            raise GrantDenied("ENROLLMENT_READERS")
        self._expected = MappingProxyType(dict(expected))
        self._key, self._pin = custodian_key, custodian_pin
        self._attestation, self._installation = read_attestation, read_installation

    @staticmethod
    def _read(reader):
        try:
            return reader()
        except Exception:
            # Custodian/backend errors may contain sensitive infrastructure data.
            raise GrantDenied("ENROLLMENT_READ_DENIED") from None

    def verify(self, *, source_sha, workflow_sha, peers, pins, clock):
        try:
            e = self._expected
            if ((source_sha,workflow_sha) != (e["sourceSha"],e["workflowSha"])
                    or type(peers) is not tuple
                    or len(peers) != 8
                    or any(type(v) is not int for v in peers)
                    or peers != tuple(e[k] for k in PEER_FIELDS)
                    or type(pins) is not tuple
                    or pins != tuple(e[k] for k in PIN_FIELDS)):
                raise GrantDenied("ENROLLMENT_RUNTIME_BINDING")
            raw = self._read(self._attestation)
            s = signed_object(raw,key=self._key,pin=self._pin,
                              domain=ENROLLMENT_DOMAIN,field="enrollment",fields=FIELDS)
            if not _same({k:s[k] for k in FIXED},FIXED) or not _same(s["scope"],e):
                raise GrantDenied("ENROLLMENT_STATEMENT_SCOPE")
            check_time(s["issuedAt"],s["expiresAt"],self._read(clock))
            # The service-owned independent readback includes all fixed role/
            # socket metadata and every pinned enrollment scope value.
            expected_live = dict(FIXED,scope=dict(e))
            def check_installation():
                actual = self._read(self._installation)
                if (type(actual) is not dict or set(actual) != set(expected_live)
                        or not _same({k:actual[k] for k in FIXED},FIXED)
                        or not _same(actual["scope"],e)):
                    raise GrantDenied("ENROLLMENT_INSTALLATION_MISMATCH")
            check_installation()
            second = self._read(self._attestation)
            if type(second) is not bytes or second != raw:
                raise GrantDenied("ENROLLMENT_CHANGED")
            check_installation()
            check_time(s["issuedAt"],s["expiresAt"],self._read(clock))
            return EnrollmentEvidence(hashlib.sha256(raw).hexdigest(),
                                      s["issuedAt"],s["expiresAt"])
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("ENROLLMENT_DENIED") from None

    def verify_context(self, evidence, binding, grant, now):
        """Before the existing immutable reservation; no new ledger/store."""
        if (type(evidence) is not EnrollmentEvidence or type(binding) is not dict
                or type(grant) is not VerifiedGrant):
            raise GrantDenied("ENROLLMENT_CONTEXT_SHAPE")
        check_time(evidence.issued_at,evidence.expires_at,now)
        if any(type(binding.get(k)) is not type(self._expected[k])
               or binding[k] != self._expected[k] for k in CONTEXT_FIELDS):
            raise GrantDenied("ENROLLMENT_CONTEXT_BINDING")
        if grant.expires_at > evidence.expires_at:
            raise GrantDenied("ENROLLMENT_GRANT_OUTLIVES_ATTESTATION")
