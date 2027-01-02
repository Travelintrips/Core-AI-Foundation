"""Source-only verifier of independently supplied authority evidence.

Dependencies and pins must be installed by the separately reviewed service.
This adapter cannot issue signatures, open a listener or authorize delivery.
"""
from dataclasses import dataclass
import hashlib
import re

from cst_gemini_reviewer_custody_admission import (
    BINDINGS, GrantDenied, is_hex, public_pin, verify_grant,
)
from cst_gemini_reviewer_custody_ledger_contract import (
    CONTEXT_DOMAIN, CONTEXT_FIELDS, NAMESPACE, check_time, signed_object,
)
from cst_gemini_reviewer_custody_runtime import AuthorityEvidence


@dataclass(frozen=True)
class AuthorityLookup:
    read_envelopes: object
    read_artifacts: object
    clock: object
    context_key: object
    context_pin: str
    grant_key: object
    grant_pin: str
    ledger_pin: str

    def __post_init__(self):
        pins = (self.context_pin, self.grant_pin, self.ledger_pin)
        if (not all(is_hex(p, 64) for p in pins) or len(set(pins)) != 3
                or public_pin(self.context_key) != self.context_pin
                or public_pin(self.grant_key) != self.grant_pin):
            raise GrantDenied("AUTHORITY_LOOKUP_TRUST")

    def __call__(self, run_id, source_sha, workflow_sha):
        try:
            if (type(run_id) is not str or re.fullmatch(r"[1-9][0-9]{0,19}", run_id) is None
                    or not is_hex(source_sha, 40) or not is_hex(workflow_sha, 40)):
                raise GrantDenied("AUTHORITY_LOOKUP_SCOPE")
            ref = (run_id, source_sha, workflow_sha)
            first = self.read_envelopes(*ref)
            if (type(first) is not tuple or len(first) != 2
                    or any(type(x) is not bytes or not 0 < len(x) <= 8192 for x in first)):
                raise GrantDenied("AUTHORITY_LOOKUP_ENVELOPES")
            context, grant = first
            ctx = signed_object(context, key=self.context_key, pin=self.context_pin,
                                domain=CONTEXT_DOMAIN, field="context", fields=CONTEXT_FIELDS)
            if type(ctx["version"]) is not int or ctx["version"] != 1 or ctx["namespace"] != NAMESPACE:
                raise GrantDenied("AUTHORITY_LOOKUP_CONTEXT")
            now = self.clock()
            check_time(ctx["issuedAt"], ctx["expiresAt"], now)
            binding = ctx["binding"]
            if (type(binding) is not dict or set(binding) != BINDINGS
                    or tuple(binding[k] for k in ("runId", "sourceSha", "workflowSha")) != ref):
                raise GrantDenied("AUTHORITY_LOOKUP_BINDING")
            checked = verify_grant(grant, trusted_key=self.grant_key, trusted_pin=self.grant_pin,
                                   expected=binding, now=now)
            if checked.expires_at > ctx["expiresAt"]:
                raise GrantDenied("AUTHORITY_LOOKUP_EXPIRY")
            # The independent artifact reader must obtain actual Git/workflow identity,
            # not echo requested hashes. These dependencies are not caller inputs.
            artifacts = self.read_artifacts(*ref)
            if type(artifacts) is not tuple or len(artifacts) != 4:
                raise GrantDenied("AUTHORITY_LOOKUP_ARTIFACTS")
            bundle, workflow, actual_source, actual_workflow = artifacts
            if (actual_source, actual_workflow) != (source_sha, workflow_sha):
                raise GrantDenied("AUTHORITY_LOOKUP_GIT")
            for value, field, limit in (
                (bundle, "sourceBundleSha256", 32 * 1024 * 1024),
                (workflow, "workflowArtifactSha256", 1024 * 1024),
            ):
                if (type(value) is not bytes or not 0 < len(value) <= limit
                        or hashlib.sha256(value).hexdigest() != binding[field]):
                    raise GrantDenied("AUTHORITY_LOOKUP_DIGEST")
            second = self.read_envelopes(*ref)
            if type(second) is not tuple or len(second) != 2 or any(type(x) is not bytes for x in second) or second != first:
                raise GrantDenied("AUTHORITY_LOOKUP_CHANGED")
            now = self.clock()
            check_time(ctx["issuedAt"], ctx["expiresAt"], now)
            check_time(checked.issued_at, checked.expires_at, now)
            return AuthorityEvidence(context, grant, bundle, workflow, actual_source, actual_workflow)
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("AUTHORITY_LOOKUP_DENIED") from None
