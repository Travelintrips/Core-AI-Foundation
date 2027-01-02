"""Source-only enrollment attestation issuer for the existing custody gate.

The official custodian service owns all dependencies. An independent technical
mandate reader must authenticate the actual mandate and current revocation state;
the installation reader must independently observe the real installation. Neither
may be assembled from request data or the expected configuration. The isolated
signer owns the key; this module never loads it or creates accounts, grants,
sockets, credentials, reservations or native receipts. No runtime entry point.
"""
import base64
from types import MappingProxyType

from cst_gemini_reviewer_custody_admission import GrantDenied, canonical, is_hex, MAX_TTL
from cst_gemini_reviewer_custody_ledger_contract import check_time, signed_object
from cst_gemini_reviewer_enrollment import EnrollmentGate, ENROLLMENT_DOMAIN, FIXED, FIELDS, _same


class EnrollmentAttestationIssuer:
    """Issue only from an existing authenticated, purpose-specific mandate.

    No wire/request parameters are accepted. The protected expected scope and
    technical mandate digest are provisioned out of band by the custodian, not
    inferred from R63 or a source review. Issuance does not enroll a machine;
    independent live enrollment and a protected signer are prerequisites.
    """

    def __init__(self, *, expected, mandate_digest, custodian_key, custodian_pin,
                 read_mandate, read_installation, sign, clock):
        if not is_hex(mandate_digest, 64):
            raise GrantDenied("ENROLLMENT_MANDATE_BINDING")
        if not all(callable(x) for x in (read_mandate, read_installation, sign, clock)):
            raise GrantDenied("ENROLLMENT_ISSUER_DEPENDENCIES")
        # Reuse the exact consumer's scope, UID/GID and distinct-pin validation.
        # The constructor performs no reads, signatures or operational actions.
        EnrollmentGate(expected=expected, custodian_key=custodian_key,
                       custodian_pin=custodian_pin, read_attestation=lambda: None,
                       read_installation=read_installation)
        self._scope = MappingProxyType(dict(expected))
        if mandate_digest == self._scope["approvalSha256"]:
            raise GrantDenied("ENROLLMENT_BUSINESS_APPROVAL_NOT_MANDATE")
        self._digest, self._key, self._pin = mandate_digest, custodian_key, custodian_pin
        self._mandate, self._installation = read_mandate, read_installation
        self._sign, self._clock = sign, clock

    def _read(self, reader):
        try:
            return reader()
        except Exception:
            raise GrantDenied("ENROLLMENT_ISSUER_BACKEND_DENIED") from None

    def _snapshot(self):
        m = self._read(self._mandate)
        if type(m) is not dict or set(m) != {"mandateSha256", "active", "scope", "notBefore", "expiresAt"}:
            raise GrantDenied("ENROLLMENT_MANDATE_SHAPE")
        now = self._read(self._clock)
        if (m["mandateSha256"] != self._digest or m["active"] is not True
                or not _same(m["scope"], self._scope)
                or any(type(x) is not int for x in (now, m["notBefore"], m["expiresAt"]))
                or not 0 < m["notBefore"] <= now < m["expiresAt"]):
            raise GrantDenied("ENROLLMENT_MANDATE_DENIED")
        actual = self._read(self._installation)
        expected_live = dict(FIXED, scope=dict(self._scope))
        if (type(actual) is not dict or set(actual) != set(expected_live)
                or not _same({k: actual[k] for k in FIXED}, FIXED)
                or not _same(actual["scope"], self._scope)):
            raise GrantDenied("ENROLLMENT_INSTALLATION_MISMATCH")
        # Take a detached copy before invoking the separate signer; mutable
        # backend objects must not allow a post-sign comparison to alias itself.
        return canonical(m), now, m["expiresAt"]

    def issue(self):
        """Return verified attestation bytes only, never an approval or grant."""
        try:
            before, now, deadline = self._snapshot()
            statement = dict(FIXED, scope=dict(self._scope), issuedAt=now,
                             expiresAt=min(deadline, now + MAX_TTL))
            check_time(statement["issuedAt"], statement["expiresAt"], now)
            try:
                signature = self._sign(ENROLLMENT_DOMAIN + canonical(statement))
            except Exception:
                raise GrantDenied("ENROLLMENT_SIGNER_DENIED") from None
            if type(signature) is not bytes or len(signature) != 64:
                raise GrantDenied("ENROLLMENT_SIGNATURE_SHAPE")
            raw = canonical({"enrollment": statement,
                             "signature": base64.b64encode(signature).decode("ascii")})
            verified = signed_object(raw, key=self._key, pin=self._pin,
                                     domain=ENROLLMENT_DOMAIN, field="enrollment", fields=FIELDS)
            if canonical(verified) != canonical(statement):
                raise GrantDenied("ENROLLMENT_SIGNER_BINDING")
            after, observed, _ = self._snapshot()
            if before != after or observed < now:
                raise GrantDenied("ENROLLMENT_MANDATE_CHANGED")
            check_time(statement["issuedAt"], statement["expiresAt"], observed)
            return raw
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("ENROLLMENT_ISSUER_DENIED") from None
