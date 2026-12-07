#!/usr/bin/env python3
"""Issue #1968: pure offline, fail-closed single-route Nginx patch and rollback.

No Docker, file writes, Nginx reload, credentials, or authorization. The exact
chat endpoint is inserted only inside the unique TLS server block for CST-DEV.
"""
from __future__ import annotations

import hashlib
import re

DOMAIN = "dev.cstlogistic.co.id"
BACKEND_ORIGINAL = "http://127.0.0.1:18082"
BACKEND_CANDIDATE = "http://127.0.0.1:18085"
ENDPOINT = "/api/ai/agent-runtime/v1/chat/completions"
MARK = "# ISSUE1968_ISOLATED_CHAT_GATEWAY_CANDIDATE_REVIEW_ONLY"
ANCHOR = "    location ^~ /api/ {"
SERVER_REGEX = re.compile(r"(?m)^\s*server_name\s+dev\.cstlogistic\.co\.id\s*;")
EXACT_RE = re.compile(r"(?m)^\s*location\s*=\s*/api/ai/agent-runtime/v1/chat/completions\s*\{")
# The canonical live site uses top-level server blocks and four-space direct
# child locations. Reject unfamiliar syntax instead of guessing ownership.
TOP_LEVEL_SERVERS = re.compile(r"(?ms)^server \{\n.*?^\}[ \t]*(?:\n|\Z)")
API_DIRECT_CHILD = re.compile(r"(?ms)^    location \^~ /api/ \{\n(.*?)^    \}[ \t]*$")
ROUTE = """    # ISSUE1968_ISOLATED_CHAT_GATEWAY_CANDIDATE_REVIEW_ONLY
    location = /api/ai/agent-runtime/v1/chat/completions {
        proxy_pass http://127.0.0.1:18085;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
"""


class GateError(ValueError):
    pass


def validate(config: str) -> None:
    if not isinstance(config, str) or len(config) > 262144:
        raise GateError("INVALID_CONFIG")
    if "\r" in config or "\x00" in config:
        raise GateError("UNEXPECTED_CONTROL_CHAR")
    if len(SERVER_REGEX.findall(config)) != 2:
        raise GateError("DOMAIN_SERVER_COUNT_CHANGED")
    if EXACT_RE.search(config):
        raise GateError("EXACT_ENDPOINT_ALREADY_ROUTED")
    if MARK in config:
        raise GateError("ALREADY_PATCHED")
    if config.count(ANCHOR) != 1:
        raise GateError("API_LOCATION_ANCHOR_NOT_UNIQUE")

    servers = list(TOP_LEVEL_SERVERS.finditer(config))
    if len(servers) != 2 or config.count("server {") != 2:
        raise GateError("UNKNOWN_SERVER_BLOCK_STRUCTURE")
    targets = []
    for match in servers:
        text = match.group()
        if not re.search(r"(?m)^    server_name dev\.cstlogistic\.co\.id;$", text):
            raise GateError("UNEXPECTED_SERVER_DOMAIN")
        if re.search(r"(?m)^    listen 443 ssl;$", text):
            targets.append(text)
    if len(targets) != 1:
        raise GateError("HTTPS_DEV_SERVER_NOT_UNIQUE")

    target = targets[0]
    if target.count(ANCHOR) != 1:
        raise GateError("API_LOCATION_NOT_IN_HTTPS_DEV_SERVER")
    api = list(API_DIRECT_CHILD.finditer(target))
    if len(api) != 1:
        raise GateError("HTTPS_API_DIRECT_CHILD_NOT_UNIQUE")
    proxy_lines = re.findall(r"(?m)^        proxy_pass\s+(\S+);$", api[0].group(1))
    if proxy_lines != [BACKEND_ORIGINAL]:
        raise GateError("HTTPS_API_UPSTREAM_MISMATCH")
    if config.count("proxy_pass " + BACKEND_ORIGINAL + ";") < 2:
        raise GateError("EXPECTED_ORIGINAL_PORT_MISSING")


def patch(config: str) -> str:
    validate(config)
    output = config.replace(ANCHOR, ROUTE + ANCHOR, 1)
    if output.count(ROUTE) != 1 or output.replace(ROUTE, "", 1) != config:
        raise GateError("OTHER_CONFIG_CHANGED")
    return output


def rollback(original: str, patched: str) -> str:
    validate(original)
    if patched != patch(original):
        raise GateError("PATCHED_CONFIG_TAMPERED")
    restored = patched.replace(ROUTE, "", 1)
    if restored != original:
        raise GateError("BYTE_EXACT_ROLLBACK_MISMATCH")
    return restored


def receipt(original: str, patched: str) -> dict:
    restored = rollback(original, patched)
    sha = lambda text: hashlib.sha256(text.encode("utf8")).hexdigest()
    return {
        "kind": "CST_DEV_ISSUE1968_ROUTE_ONLY_PATCH_CONTRACT",
        "target": DOMAIN,
        "endpoint": ENDPOINT,
        "existingBackend": BACKEND_ORIGINAL,
        "candidateBackend": BACKEND_CANDIDATE,
        "originalSha256": sha(original),
        "proposedSha256": sha(patched),
        "rollbackSha256": sha(restored),
        "rollbackByteExact": restored == original,
        "otherRoutesPreserved": True,
        "liveConfigWritten": False,
        "nginxReloaded": False,
        "releaseAuthorized": False,
        "decision": "NO_GO",
    }


# These are instructions for a human to repair drift in a reviewed deployment
# candidate, NOT a mechanism for self-authorizing deployment. No guessed edits.
_REMEDIATION = {
    "DOMAIN_SERVER_COUNT_CHANGED": "Inspect the canonical DEV site: expected one HTTP and one HTTPS server_name line; refuse unknown virtual hosts.",
    "UNKNOWN_SERVER_BLOCK_STRUCTURE": "Stop. Have an independent reviewer compare all top-level virtual hosts with the pinned canonical site before proceeding.",
    "HTTPS_DEV_SERVER_NOT_UNIQUE": "Stop. Require exactly one explicit listen 443 ssl DEV server; do not pick an arbitrary matching block.",
    "API_LOCATION_ANCHOR_NOT_UNIQUE": "Stop. The reviewed four-space API location anchor must appear exactly once; indentation drift requires a new reviewed candidate.",
    "API_LOCATION_NOT_IN_HTTPS_DEV_SERVER": "Stop. Locate the /api/ route inside the unique DEV TLS server; never apply a textual patch to an unrelated virtual host.",
    "HTTPS_API_DIRECT_CHILD_NOT_UNIQUE": "Stop. Restore the reviewed direct-child /api/ structure or obtain independent review of a new shape.",
    "HTTPS_API_UPSTREAM_MISMATCH": "Stop. Verify that the existing DEV API upstream is exactly the pinned 127.0.0.1:18082 before proposing a cutover.",
    "PATCHED_CONFIG_TAMPERED": "Stop. Candidate differs from the reviewed in-memory transform; do not attempt an automatic rollback from untrusted text.",
}


def remediation_hint(error: GateError) -> str:
    """Return an explanatory review hint; never apply or authorize a fix."""
    if not isinstance(error, GateError):
        raise TypeError("EXPECTED_GATE_ERROR")
    return _REMEDIATION.get(
        str(error),
        "Stop. Reject the unknown configuration or validation state and request independent review.",
    )
