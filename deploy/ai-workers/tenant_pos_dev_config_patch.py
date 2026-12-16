"""Pure, non-executing Issue #87 configuration candidate.

Input is an already parsed DEV release manifest. No file, credential, network,
Docker, or release operation is performed. Callers must separately verify the
approved env-file source, restricted egress policy, exact release and authority.
"""
from dataclasses import dataclass, field

CANDIDATE_SHA = "5c95696ed8c29aa91bc18eaed906b5490d7abbf5"
SHEETS_ENV = "GOOGLE_SERVICE_ACCOUNT_JSON"


class CandidateRejected(ValueError):
    """Static error codes only; never include manifest values."""


@dataclass(frozen=True)
class ConfigProjection:
    manifest: dict = field(repr=False)
    changed: bool
    classification: str


def project_issue87(manifest: dict) -> ConfigProjection:
    """Project precisely one omission; never mutate the provided manifest.

    Omitted keys are already compliant. An explicit empty string is the only
    value we may remove. Null, whitespace, other values and alternate schemas
    are rejected rather than guessing how Compose would interpret them.
    """
    if type(manifest) is not dict:
        raise CandidateRejected("MANIFEST_NOT_MAPPING")
    services = manifest.get("services")
    if type(services) is not dict or type(services.get("api")) is not dict:
        raise CandidateRejected("DEV_API_NOT_MAPPING")
    api = services["api"]
    env = api.get("environment")
    if type(env) is not dict:
        raise CandidateRejected("ENVIRONMENT_NOT_MAPPING")
    if env.get("APP_ENV") != "development" or env.get("NODE_ENV") != "development":
        raise CandidateRejected("DEV_MARKERS_REQUIRED")
    if env.get("DEPLOY_COMMIT_SHA") != CANDIDATE_SHA:
        raise CandidateRejected("EXACT_CANDIDATE_REQUIRED")
    env_file = api.get("env_file")
    # Only a declared source is checked here; its existence, contents and
    # authorization are explicitly outside the projection's scope.
    if not (
        type(env_file) is str and bool(env_file.strip())
        or type(env_file) is list and bool(env_file)
        and all(type(p) is str and bool(p.strip()) for p in env_file)
    ):
        raise CandidateRejected("EXISTING_ENV_FILE_REQUIRED")
    if SHEETS_ENV not in env:
        return ConfigProjection(manifest, False, "ALREADY_OMITTED")
    if type(env[SHEETS_ENV]) is not str or env[SHEETS_ENV] != "":
        raise CandidateRejected("SHEETS_OVERRIDE_NOT_EXPLICITLY_EMPTY")
    revised_env = dict(env)
    del revised_env[SHEETS_ENV]
    revised_api = dict(api, environment=revised_env)
    revised_services = dict(services, api=revised_api)
    return ConfigProjection(
        dict(manifest, services=revised_services), True, "EXACT_EMPTY_OVERRIDE_OMITTED"
    )
